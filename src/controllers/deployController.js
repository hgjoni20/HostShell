const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { resolveSafeBuildDir } = require('../services/gitService');
const {
    checkDockerHealth,
    inspectContainerState,
    restartContainer,
    removeContainer,
    getContainerLogs
} = require('../services/dockerService');
const {
    applyCaddyRoute,
    removeCaddyRoute,
    resolveSafeStaticDir
} = require('../services/caddyService');
const {
    createDbDraft,
    getValidDbDraftForUser,
    attachSeedToDbDraft,
    consumeDbDraft,
    prepareDeploymentAtomic,
    updateProjectDatabaseInfo,
    getProjectsByUser,
    getProjectByNameForUser,
    updateProjectStatus,
    updateProjectMaintenance,
    deleteProjectByNameForUser
} = require('../services/dbService');
const {
    SQLITE_CONTAINER_DIR,
    DRAFT_ID_REGEX,
    generateDraftCredentials,
    stageDatabaseSeedFile,
    provisionDatabaseFromDraft,
    removeSqliteServiceDir
} = require('../services/dbProvisionService');
const { verifyAllContainers } = require('../services/healthService');
const { clearStaticPreviewCache } = require('../services/staticService');
const {
    activeDeploys,
    buildPrimaryServiceUrl,
    runDeployPipeline
} = require('../services/deployPipelineService');
const { proxyToService } = require('../services/proxyService');

async function systemStatus(req, res) {
    const docker = await checkDockerHealth();
    res.json({
        success: true,
        docker: { ok: docker.ok }
    });
}

async function listServices(req, res, next) {
    try {
        res.json({ success: true, services: getProjectsByUser(req.user.id) });
    } catch (err) {
        next(err);
    }
}

async function previewDatabaseUrl(req, res, next) {
    try {
        const engine = String(req.body?.engine || '').trim().toLowerCase();
        const creds = generateDraftCredentials(engine);
        const draftId = `dbd_${crypto.randomBytes(12).toString('hex')}`;
        const ttlMs = Number(process.env.DB_DRAFT_TTL_MS || 60 * 60 * 1000);
        const expiresAtIso = new Date(Date.now() + ttlMs).toISOString();

        const draft = createDbDraft({
            id: draftId,
            userId: req.user.id,
            engine,
            dbName: creds.dbName,
            dbUser: creds.dbUser,
            dbPass: creds.dbPass,
            connectionUrl: creds.connectionUrl,
            expiresAtIso
        });

        res.status(201).json({
            success: true,
            draftId: draft.id,
            engine: draft.engine,
            connectionUrl: draft.connectionUrl,
            expiresAt: draft.expiresAt
        });
    } catch (err) {
        next(err);
    }
}

async function uploadDatabaseSeed(req, res, next) {
    try {
        const draftId = String(req.params?.draftId || '').trim();
        if (!DRAFT_ID_REGEX.test(draftId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid database draft identifier.'
            });
        }

        const draft = getValidDbDraftForUser(draftId, req.user.id);
        if (!draft) {
            return res.status(404).json({
                success: false,
                error: 'Database draft not found, expired, or already used.'
            });
        }

        const rawHeaderName = req.get('X-File-Name') || '';
        let decodedName = rawHeaderName;
        try {
            decodedName = decodeURIComponent(rawHeaderName);
        } catch (_) {}

        const staged = await stageDatabaseSeedFile({
            draftId: draft.id,
            engine: draft.engine,
            originalName: decodedName,
            buffer: req.body
        });

        const attached = attachSeedToDbDraft(
            draft.id,
            req.user.id,
            staged.stagingPath,
            staged.originalName
        );

        if (!attached) {
            await fs.promises.rm(staged.stagingPath, { force: true }).catch(() => {});
            return res.status(409).json({
                success: false,
                error: 'Database draft expired or was consumed during upload.'
            });
        }

        res.status(200).json({
            success: true,
            draftId: draft.id,
            engine: draft.engine,
            fileName: staged.originalName,
            sizeBytes: staged.sizeBytes
        });
    } catch (err) {
        next(err);
    }
}

async function createOrDeployService(req, res, next) {
    const config = req.body;
    const serviceName = config.general.name;
    const userId = req.user.id;
    const computePlan = config.general.computePlan || 'standard';
    const draftId = config.databaseDraftId || config.database?.draftId || null;

    if (activeDeploys.has(serviceName)) {
        return res.status(409).json({
            success: false,
            error: `A deployment is already in progress for "${serviceName}".`
        });
    }

    if (draftId && computePlan === 'static') {
        return res.status(400).json({
            success: false,
            error: 'Static websites cannot provision a backend database.'
        });
    }

    let validDraft = null;
    if (draftId) {
        validDraft = getValidDbDraftForUser(String(draftId).trim(), userId);
        if (!validDraft) {
            return res.status(400).json({
                success: false,
                error: 'Invalid, expired, or already used database draft. Please generate a new database URL.'
            });
        }
    }

    activeDeploys.add(serviceName);

    try {
        const existingOwned = getProjectByNameForUser(serviceName, userId);

        if (validDraft) {
            const provisioned = await provisionDatabaseFromDraft(validDraft, serviceName);
            consumeDbDraft(validDraft.id, userId, serviceName);

            config.database = {
                engine: provisioned.engine,
                mountHostDir: provisioned.hostDir,
                mountContainerDir: provisioned.containerDir,
                containerFilePath: provisioned.containerFilePath,
                importedSeedName: provisioned.importedSeedName || null
            };
        } else if (existingOwned?.db_engine === 'sqlite' && existingOwned?.db_storage_path) {
            // Preserve existing SQLite volume mount across redeploys
            config.database = {
                engine: 'sqlite',
                mountHostDir: path.dirname(existingOwned.db_storage_path),
                mountContainerDir: SQLITE_CONTAINER_DIR,
                containerFilePath: `${SQLITE_CONTAINER_DIR}/${path.basename(existingOwned.db_storage_path)}`,
                importedSeedName: null
            };
        }

        const url = buildPrimaryServiceUrl(serviceName, config.networking, computePlan);
        const now = new Date().toISOString();

        const { hostPort, dbRecord, existed } = prepareDeploymentAtomic(
            serviceName,
            userId,
            (allocatedPort) => ({
                id: `srv-${Date.now().toString(36)}`,
                user_id: userId,
                name: serviceName,
                repo_url: config.build.repoUrl,
                branch: config.build.branch || 'main',
                dockerfile_path: '',
                env_json: JSON.stringify(config.environment || {}),
                container_port: Number(config.networking.internalPort || 80),
                host_port: allocatedPort,
                url,
                compute_plan: computePlan,
                maintenance_mode: config.operations?.maintenanceMode ? 1 : 0,
                container_id: null,
                status: 'building',
                config_json: JSON.stringify(config),
                build_logs: '',
                last_error: null,
                updated_at: now
            }),
            { isStatic: computePlan === 'static' }
        );

        if (validDraft) {
            const storagePath = config.database?.mountHostDir && config.database?.containerFilePath
                ? path.join(config.database.mountHostDir, path.basename(config.database.containerFilePath))
                : null;
            updateProjectDatabaseInfo(serviceName, validDraft.engine, storagePath);
        }

        setImmediate(() => runDeployPipeline(serviceName, config, hostPort, existed));

        res.status(202).json({
            success: true,
            message: `Deployment started for "${serviceName}".`,
            service: {
                id: dbRecord.id,
                status: 'building',
                url,
                previewUrl: `/preview/${serviceName}/`,
                updatedAt: now
            }
        });
    } catch (err) {
        activeDeploys.delete(serviceName);
        next(err);
    }
}

async function restartService(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }
        if (project.compute_plan === 'static') {
            return res.status(400).json({ success: false, error: `Static service "${name}" does not use a runtime container.` });
        }
        await restartContainer(name);
        updateProjectStatus(name, 'live');
        res.json({ success: true, message: `Service "${name}" restarted.` });
    } catch (err) {
        next(err);
    }
}

async function setMaintenanceMode(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }

        if (activeDeploys.has(name)) {
            return res.status(409).json({
                success: false,
                error: `Cannot toggle maintenance mode for "${name}" while a deployment is in progress.`
            });
        }

        if (typeof req.body?.maintenanceMode !== 'boolean') {
            return res.status(400).json({
                success: false,
                error: 'Field "maintenanceMode" must be a boolean.'
            });
        }

        const enabled = req.body.maintenanceMode;

        let config;
        try {
            config = JSON.parse(project.config_json || '{}');
        } catch (_) {
            config = {};
        }

        config.general = {
            ...(config.general || {}),
            name: project.name,
            computePlan: project.compute_plan || config.general?.computePlan || 'standard'
        };
        config.networking = {
            ...(config.networking || {}),
            internalPort: project.container_port || config.networking?.internalPort || 3000
        };
        config.operations = {
            ...(config.operations || {}),
            maintenanceMode: enabled
        };

        const caddyResult = await applyCaddyRoute(config, project.host_port);
        updateProjectMaintenance(name, req.user.id, enabled, JSON.stringify(config));

        res.json({
            success: true,
            maintenanceMode: enabled,
            caddyApplied: Boolean(caddyResult?.applied),
            message: `Maintenance mode ${enabled ? 'enabled' : 'disabled'} for "${name}".`
        });
    } catch (err) {
        next(err);
    }
}

async function deleteService(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }

        if (activeDeploys.has(name)) {
            return res.status(409).json({
                success: false,
                error: `Cannot delete "${name}" while a deployment is in progress.`
            });
        }

        if (project.compute_plan !== 'static') {
            await removeContainer(name);
        }

        await removeCaddyRoute(name);
        deleteProjectByNameForUser(name, req.user.id);
        clearStaticPreviewCache(name);

        const buildDir = resolveSafeBuildDir(name);
        await fs.promises.rm(buildDir, { recursive: true, force: true });

        const staticDir = resolveSafeStaticDir(name);
        await fs.promises.rm(staticDir, { recursive: true, force: true });

        await removeSqliteServiceDir(name);

        res.json({ success: true, message: `Service "${name}" deleted successfully.` });
    } catch (err) {
        next(err);
    }
}

async function fetchBuildLogs(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }
        res.json({
            success: true,
            status: project.status,
            lastError: project.last_error,
            logs: project.build_logs || ''
        });
    } catch (err) {
        next(err);
    }
}

async function fetchLogs(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }

        if (project.compute_plan === 'static') {
            return res.status(400).json({
                success: false,
                error: `Static service "${name}" does not have a runtime container.`
            });
        }

        const state = await inspectContainerState(name);
        if (!state.exists) {
            return res.json({
                success: true,
                running: false,
                containerStatus: 'missing',
                logs: '',
                message: `No container exists yet for "${name}".`,
                fetchedAt: new Date().toISOString()
            });
        }

        const logs = await getContainerLogs(name, req.query.tail || 200);
        res.json({
            success: true,
            running: state.running,
            containerStatus: state.status,
            exitCode: state.exitCode,
            logs,
            fetchedAt: new Date().toISOString()
        });
    } catch (err) {
        console.error(`[CONTAINER_LOGS:${name}]`, err.message);
        res.status(500).json({
            success: false,
            error: `Failed to read container logs for "${name}".`
        });
    }
}

async function checkContainersEndpoint(req, res, next) {
    try {
        const report = await verifyAllContainers();
        const ownedNames = new Set(getProjectsByUser(req.user.id).map((p) => p.general?.name));
        res.json({
            success: true,
            report: report.filter((item) => ownedNames.has(item.name))
        });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    systemStatus,
    listServices,
    previewDatabaseUrl,
    uploadDatabaseSeed,
    createOrDeployService,
    restartService,
    setMaintenanceMode,
    deleteService,
    fetchBuildLogs,
    fetchLogs,
    checkContainersEndpoint,
    proxyToService
};