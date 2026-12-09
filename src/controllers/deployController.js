const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { resolveSafeBuildDir } = require('../services/gitService');
const {
    checkDockerHealth,
    inspectContainerState,
    restartContainer,
    renameContainer,
    removeContainer,
    getContainerLogs
} = require('../services/dockerService');
const {
    applyCaddyRoute,
    renameCaddyRoute,
    removeCaddyRoute,
    resolveSafeStaticDir
} = require('../services/caddyService');
const {
    db,
    createDbDraft,
    getValidDbDraftForUser,
    attachSeedToDbDraft,
    consumeDbDraft,
    listProjectDraftsByUser,
    countProjectDraftsByUser,
    getProjectDraftByIdForUser,
    upsertProjectDraft,
    deleteProjectDraftForUser,
    prepareDeploymentAtomic,
    updateProjectDatabaseInfo,
    getProjectsByUser,
    getProjectByName,
    getProjectByNameForUser,
    findProjectByCustomDomain,
    updateProjectStatus,
    updateProjectMaintenance,
    updateProjectSettings,
    renameProjectAtomic,
    deleteProjectByNameForUser
} = require('../services/dbService');
const {
    IDENTIFIER_REGEX,
    SQLITE_CONTAINER_DIR,
    DRAFT_ID_REGEX,
    resolveSafeSqliteServiceDir,
    generateDraftCredentials,
    stageDatabaseSeedFile,
    provisionDatabaseFromDraft,
    removeSqliteServiceDir,
    dropProvisionedDatabase
} = require('../services/dbProvisionService');
const { verifyAllContainers } = require('../services/healthService');
const { clearStaticPreviewCache } = require('../services/staticService');
const {
    activeDeploys,
    buildPrimaryServiceUrl,
    runDeployPipeline
} = require('../services/deployPipelineService');
const { proxyToService } = require('../services/proxyService');

const SERVICE_SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
const PROJECT_DRAFT_ID_REGEX = /^pdr_[a-f0-9]{24}$/;
const MAX_DRAFTS_PER_USER = Number(process.env.MAX_DRAFTS_PER_USER || 30);

function sanitizeHealthCheckPath(raw) {
    const val = String(raw || '/').trim();
    if (!val || !val.startsWith('/') || val.length > 200 || /[\s\r\n\0]/.test(val)) {
        return '/';
    }
    return val;
}

async function renameDirIfExists(oldDir, newDir) {
    if (!oldDir || !newDir || oldDir === newDir) return;
    if (fs.existsSync(oldDir) && !fs.existsSync(newDir)) {
        await fs.promises.rename(oldDir, newDir);
    }
}

function resolveProvisionedDbIdentity(project, userId) {
    const engine = project?.db_engine;
    if (engine !== 'postgres' && engine !== 'mysql') {
        return null;
    }

    let dbName = null;
    let dbUser = null;

    if (project.db_storage_path && IDENTIFIER_REGEX.test(project.db_storage_path)) {
        dbName = project.db_storage_path;
    }

    let cfgObj = null;
    try {
        cfgObj = JSON.parse(project.config_json || '{}');
        if (!dbName && cfgObj?.database?.dbName && IDENTIFIER_REGEX.test(cfgObj.database.dbName)) {
            dbName = cfgObj.database.dbName;
        }
        if (!dbUser && cfgObj?.database?.dbUser && IDENTIFIER_REGEX.test(cfgObj.database.dbUser)) {
            dbUser = cfgObj.database.dbUser;
        }
    } catch (_) {}

    if (!dbName || !dbUser) {
        try {
            const draftRow = db.prepare(`
                SELECT db_name, db_user
                FROM db_drafts
                WHERE service_name = ? AND user_id = ? AND engine = ?
                ORDER BY created_at DESC
                LIMIT 1
            `).get(project.name, userId, engine);

            if (draftRow?.db_name && !dbName) dbName = draftRow.db_name;
            if (draftRow?.db_user && !dbUser) dbUser = draftRow.db_user;
        } catch (_) {}
    }

    if (dbName && dbUser) {
        return { dbName, dbUser };
    }

    // Fallback: parse connection URL or DB_NAME/DB_USER from project env_json / config_json
    const envObjects = [];
    try {
        const envObj = JSON.parse(project.env_json || '{}');
        if (envObj && typeof envObj === 'object') envObjects.push(envObj);
    } catch (_) {}
    if (cfgObj?.environment && typeof cfgObj.environment === 'object') {
        envObjects.push(cfgObj.environment);
    }

    const expectedProtocols = engine === 'postgres'
        ? new Set(['postgresql:', 'postgres:'])
        : new Set(['mysql:']);

    for (const envObj of envObjects) {
        if (!dbName) {
            const directName = envObj.DB_NAME || envObj.PGDATABASE || envObj.MYSQL_DATABASE;
            if (directName && IDENTIFIER_REGEX.test(String(directName).trim())) {
                dbName = String(directName).trim();
            }
        }
        if (!dbUser) {
            const directUser = envObj.DB_USER || envObj.PGUSER || envObj.MYSQL_USER;
            if (directUser && IDENTIFIER_REGEX.test(String(directUser).trim())) {
                dbUser = String(directUser).trim();
            }
        }

        for (const rawVal of Object.values(envObj)) {
            if (typeof rawVal !== 'string') continue;
            try {
                const parsed = new URL(rawVal.trim());
                if (!expectedProtocols.has(parsed.protocol)) continue;
                const parsedName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
                const parsedUser = parsed.username ? decodeURIComponent(parsed.username) : null;
                if (!dbName && parsedName && IDENTIFIER_REGEX.test(parsedName)) {
                    dbName = parsedName;
                }
                if (!dbUser && parsedUser && IDENTIFIER_REGEX.test(parsedUser)) {
                    dbUser = parsedUser;
                }
            } catch (_) {}
        }
    }

    return dbName ? { dbName, dbUser } : null;
}

function buildRestoredDatabaseConfig(project, userId) {
    if (!project?.db_engine) return null;

    if (project.db_engine === 'sqlite' && project.db_storage_path) {
        return {
            engine: 'sqlite',
            dbName: path.basename(project.db_storage_path, path.extname(project.db_storage_path)),
            dbUser: null,
            mountHostDir: path.dirname(project.db_storage_path),
            mountContainerDir: SQLITE_CONTAINER_DIR,
            containerFilePath: `${SQLITE_CONTAINER_DIR}/${path.basename(project.db_storage_path)}`,
            importedSeedName: null
        };
    }

    if (project.db_engine === 'postgres' || project.db_engine === 'mysql') {
        const identity = resolveProvisionedDbIdentity(project, userId);
        return {
            engine: project.db_engine,
            dbName: identity?.dbName || null,
            dbUser: identity?.dbUser || null,
            mountHostDir: null,
            mountContainerDir: null,
            containerFilePath: null,
            importedSeedName: null
        };
    }

    return null;
}

async function systemStatus(req, res) {
    const docker = await checkDockerHealth();
    const baseDomain = String(process.env.BASE_DOMAIN || process.env.CADDY_BASE_DOMAIN || '').trim();
    res.json({
        success: true,
        docker: { ok: docker.ok },
        baseDomain
    });
}

async function listServices(req, res, next) {
    try {
        res.json({ success: true, services: getProjectsByUser(req.user.id) });
    } catch (err) {
        next(err);
    }
}

async function checkServiceNameAvailability(req, res, next) {
    try {
        const candidate = String(req.query?.name || '').trim().toLowerCase();
        if (!SERVICE_SLUG_REGEX.test(candidate)) {
            return res.json({
                success: true,
                available: false,
                reason: 'Use 2–50 lowercase letters, digits, or hyphens.'
            });
        }

        const existing = getProjectByName(candidate);
        res.json({
            success: true,
            available: !existing,
            reason: existing ? `Project name "${candidate}" is already taken.` : null
        });
    } catch (err) {
        next(err);
    }
}

// --- Project Wizard Drafts ---
async function listProjectDrafts(req, res, next) {
    try {
        const drafts = listProjectDraftsByUser(req.user.id);
        res.json({ success: true, drafts });
    } catch (err) {
        next(err);
    }
}

async function saveProjectDraft(req, res, next) {
    try {
        const userId = req.user.id;
        const rawId = req.body?.id ? String(req.body.id).trim() : '';
        const payloadObj = req.body?.payload;

        if (!payloadObj || typeof payloadObj !== 'object' || Array.isArray(payloadObj)) {
            return res.status(400).json({
                success: false,
                error: 'Draft payload must be a valid object.'
            });
        }

        if (rawId && !PROJECT_DRAFT_ID_REGEX.test(rawId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid project draft identifier.'
            });
        }

        const existing = rawId ? getProjectDraftByIdForUser(rawId, userId) : null;
        if (!existing && countProjectDraftsByUser(userId) >= MAX_DRAFTS_PER_USER) {
            return res.status(400).json({
                success: false,
                error: `Maximum saved drafts limit (${MAX_DRAFTS_PER_USER}) reached. Delete an older draft first.`
            });
        }

        const draftId = existing ? existing.id : `pdr_${crypto.randomBytes(12).toString('hex')}`;
        const rawServiceName = String(
            req.body?.serviceName || payloadObj.serviceName || 'untitled-draft'
        ).trim().slice(0, 60) || 'untitled-draft';

        const parsedStep = Number(req.body?.currentStep ?? payloadObj.currentStep ?? 1);
        const currentStep = Number.isInteger(parsedStep) && parsedStep >= 1 && parsedStep <= 5
            ? parsedStep
            : 1;

        const cleanPayload = {
            ...payloadObj,
            draftId,
            currentStep
        };

        const draft = upsertProjectDraft({
            id: draftId,
            userId,
            serviceName: rawServiceName,
            currentStep,
            payloadObj: cleanPayload
        });

        res.status(existing ? 200 : 201).json({
            success: true,
            draft
        });
    } catch (err) {
        next(err);
    }
}

async function deleteProjectDraft(req, res, next) {
    try {
        const draftId = String(req.params?.draftId || '').trim();
        if (!PROJECT_DRAFT_ID_REGEX.test(draftId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid project draft identifier.'
            });
        }

        const deleted = deleteProjectDraftForUser(draftId, req.user.id);
        if (!deleted) {
            return res.status(404).json({
                success: false,
                error: 'Draft not found.'
            });
        }

        res.json({ success: true, message: 'Draft deleted.' });
    } catch (err) {
        next(err);
    }
}

async function previewDatabaseUrl(req, res, next) {
    try {
        const engine = String(req.body?.engine || '').trim().toLowerCase();
        const rawServiceName = String(req.body?.serviceName || req.body?.name || '').trim().toLowerCase();
        const creds = generateDraftCredentials(engine, rawServiceName || null);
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
            dbName: creds.dbName,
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
    const isStatic = computePlan === 'static';
    const draftId = config.databaseDraftId || config.database?.draftId || null;
    const projectDraftId = config.projectDraftId ? String(config.projectDraftId).trim() : '';

    if (activeDeploys.has(serviceName)) {
        return res.status(409).json({
            success: false,
            error: `A deployment is already in progress for "${serviceName}".`
        });
    }

    const customDomain = String(config.networking?.customDomain || '').trim().toLowerCase();
    if (customDomain) {
        const domainOwner = findProjectByCustomDomain(customDomain, serviceName);
        if (domainOwner) {
            return res.status(409).json({
                success: false,
                error: `Custom domain "${customDomain}" is already in use by another project.`
            });
        }
    }

    if (draftId && isStatic) {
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

        config.environment = isStatic ? {} : { ...(config.environment || {}) };
        config.deploy = {
            ...(config.deploy || {}),
            healthCheckPath: isStatic ? '/' : sanitizeHealthCheckPath(config.deploy?.healthCheckPath)
        };

        if (validDraft) {
            const provisioned = await provisionDatabaseFromDraft(validDraft, serviceName);
            consumeDbDraft(validDraft.id, userId, serviceName);

            // No auto-injection into config.environment — user configures DB env vars manually
            config.database = {
                engine: provisioned.engine,
                dbName: provisioned.dbName,
                dbUser: provisioned.dbUser || null,
                mountHostDir: provisioned.hostDir,
                mountContainerDir: provisioned.containerDir,
                containerFilePath: provisioned.containerFilePath,
                importedSeedName: provisioned.importedSeedName || null
            };
        } else if (existingOwned && !isStatic) {
            // Preserve existing SQLite mounts AND Postgres/MySQL network identity across redeploys
            const restoredDb = buildRestoredDatabaseConfig(existingOwned, userId);
            if (restoredDb) {
                config.database = restoredDb;
            }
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
                container_port: isStatic ? null : Number(config.networking.internalPort || 3000),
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
            { isStatic }
        );

        if (validDraft) {
            let storagePath = null;
            if (validDraft.engine === 'sqlite' && config.database?.mountHostDir && config.database?.containerFilePath) {
                storagePath = path.join(config.database.mountHostDir, path.basename(config.database.containerFilePath));
            } else if (validDraft.engine === 'postgres' || validDraft.engine === 'mysql') {
                // Store exact database name so backups, redeploys, renames, and deletes never lose track of it
                storagePath = validDraft.db_name;
            }
            updateProjectDatabaseInfo(serviceName, validDraft.engine, storagePath);
        }

        if (projectDraftId && PROJECT_DRAFT_ID_REGEX.test(projectDraftId)) {
            deleteProjectDraftForUser(projectDraftId, userId);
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

async function redeployService(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }

        if (activeDeploys.has(name)) {
            return res.status(409).json({
                success: false,
                error: `A deployment is already in progress for "${name}".`
            });
        }

        let config = {};
        try {
            config = JSON.parse(project.config_json || '{}');
        } catch (_) {
            config = {};
        }

        let envObj = {};
        try {
            envObj = JSON.parse(project.env_json || '{}');
        } catch (_) {}
        if (Object.keys(envObj).length === 0 && config.environment && typeof config.environment === 'object') {
            envObj = config.environment;
        }

        const computePlan = project.compute_plan || config.general?.computePlan || 'standard';
        const isStatic = computePlan === 'static';

        config.general = {
            ...(config.general || {}),
            name: project.name,
            computePlan
        };

        config.build = {
            ...(config.build || {}),
            repoUrl: project.repo_url || config.build?.repoUrl || '',
            branch: project.branch || config.build?.branch || 'main'
        };

        config.deploy = {
            ...(config.deploy || {}),
            healthCheckPath: isStatic ? '/' : sanitizeHealthCheckPath(config.deploy?.healthCheckPath)
        };

        config.networking = {
            ...(config.networking || {}),
            internalPort: isStatic
                ? 80
                : Number(config.networking?.internalPort || project.container_port || 3000)
        };

        config.operations = {
            ...(config.operations || {}),
            maintenanceMode: Boolean(project.maintenance_mode)
        };

        config.environment = envObj;

        if (!isStatic) {
            const restoredDb = buildRestoredDatabaseConfig(project, req.user.id);
            if (restoredDb) {
                config.database = restoredDb;
            }
        }

        const repoError = config.build.repoUrl ? null : 'Repository URL is missing for this service.';
        if (repoError) {
            return res.status(400).json({ success: false, error: repoError });
        }

        const url = buildPrimaryServiceUrl(name, config.networking, computePlan);
        const now = new Date().toISOString();

        activeDeploys.add(name);

        try {
            const { hostPort, dbRecord, existed } = prepareDeploymentAtomic(
                name,
                req.user.id,
                (allocatedPort) => ({
                    id: project.id || `srv-${Date.now().toString(36)}`,
                    user_id: req.user.id,
                    name: project.name,
                    repo_url: config.build.repoUrl,
                    branch: config.build.branch || 'main',
                    dockerfile_path: project.dockerfile_path || '',
                    env_json: JSON.stringify(config.environment || {}),
                    container_port: isStatic ? null : Number(config.networking.internalPort || 3000),
                    host_port: isStatic ? null : (project.host_port || allocatedPort),
                    url,
                    compute_plan: computePlan,
                    maintenance_mode: project.maintenance_mode ? 1 : 0,
                    container_id: project.container_id || null,
                    status: 'building',
                    config_json: JSON.stringify(config),
                    build_logs: '',
                    last_error: null,
                    updated_at: now
                }),
                { isStatic }
            );

            setImmediate(() => runDeployPipeline(name, config, hostPort, existed));

            res.status(202).json({
                success: true,
                message: `Manual redeploy started for "${name}".`,
                service: {
                    id: dbRecord.id,
                    status: 'building',
                    url,
                    previewUrl: `/preview/${name}/`,
                    updatedAt: now
                }
            });
        } catch (err) {
            activeDeploys.delete(name);
            throw err;
        }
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

const MASKED_SECRET_VALUE = '••••••••';

async function updateServiceSettings(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }

        if (activeDeploys.has(name)) {
            return res.status(409).json({
                success: false,
                error: `Cannot update settings for "${name}" while a deployment is in progress.`
            });
        }

        let existingConfig = {};
        try {
            existingConfig = JSON.parse(project.config_json || '{}');
        } catch (_) {}

        let existingEnv = {};
        try {
            existingEnv = JSON.parse(project.env_json || '{}');
        } catch (_) {}
        if (Object.keys(existingEnv).length === 0 && existingConfig.environment && typeof existingConfig.environment === 'object') {
            existingEnv = existingConfig.environment;
        }

        const computePlan = project.compute_plan || existingConfig.general?.computePlan || 'standard';
        const isStatic = computePlan === 'static';

        const { build, deploy, networking, environment } = req.body;

        const nextConfig = {
            ...existingConfig,
            general: {
                ...(existingConfig.general || {}),
                name: project.name,
                computePlan
            },
            build: {
                ...(existingConfig.build || {}),
                repoUrl: project.repo_url || existingConfig.build?.repoUrl || '',
                branch: project.branch || existingConfig.build?.branch || 'main'
            },
            deploy: {
                ...(existingConfig.deploy || {})
            },
            networking: {
                ...(existingConfig.networking || {}),
                internalPort: project.container_port || existingConfig.networking?.internalPort || (isStatic ? 80 : 3000)
            },
            operations: {
                ...(existingConfig.operations || {}),
                maintenanceMode: Boolean(project.maintenance_mode)
            },
            environment: { ...existingEnv }
        };

        if (build) {
            if (build.repoUrl !== undefined) nextConfig.build.repoUrl = build.repoUrl;
            if (build.branch !== undefined) nextConfig.build.branch = build.branch;
            if (build.rootDirectory !== undefined) nextConfig.build.rootDirectory = build.rootDirectory;
            if (build.buildCommand !== undefined) nextConfig.build.buildCommand = build.buildCommand;
            if (build.publishDirectory !== undefined) {
                nextConfig.build.publishDirectory = build.publishDirectory;
                nextConfig.deploy.publishDirectory = build.publishDirectory;
            }
        }

        if (deploy) {
            if (deploy.preDeployCommand !== undefined) {
                nextConfig.deploy.preDeployCommand = deploy.preDeployCommand;
            }
            if (deploy.healthCheckPath !== undefined && !isStatic) {
                nextConfig.deploy.healthCheckPath = sanitizeHealthCheckPath(deploy.healthCheckPath);
            }
            if (deploy.startCommand !== undefined) {
                if (!isStatic && !deploy.startCommand) {
                    return res.status(400).json({
                        success: false,
                        error: 'deploy.startCommand is required for container services.'
                    });
                }
                nextConfig.deploy.startCommand = deploy.startCommand;
            }
        }

        const prevCustomDomain = String(existingConfig.networking?.customDomain || '').trim().toLowerCase();
        if (networking) {
            if (networking.internalPort !== undefined && !isStatic) {
                nextConfig.networking.internalPort = networking.internalPort;
            }
            if (networking.customDomain !== undefined) {
                nextConfig.networking.customDomain = networking.customDomain;
            }
        }

        const nextCustomDomain = String(nextConfig.networking.customDomain || '').trim().toLowerCase();
        if (nextCustomDomain) {
            const domainOwner = findProjectByCustomDomain(nextCustomDomain, name);
            if (domainOwner) {
                return res.status(409).json({
                    success: false,
                    error: `Custom domain "${nextCustomDomain}" is already in use by another project.`
                });
            }
        }

        if (environment) {
            const mergedEnv = {};
            for (const [k, rawVal] of Object.entries(environment)) {
                const valStr = String(rawVal ?? '');
                const keepExisting =
                    (valStr === MASKED_SECRET_VALUE || valStr === '') &&
                    Object.prototype.hasOwnProperty.call(existingEnv, k);
                mergedEnv[k] = keepExisting ? existingEnv[k] : valStr;
            }
            nextConfig.environment = mergedEnv;
        }

        const nextUrl = buildPrimaryServiceUrl(name, nextConfig.networking, computePlan);
        let caddyApplied = false;

        // If customDomain changed, sync Caddy immediately without breaking the current container's live port
        if (prevCustomDomain !== nextCustomDomain) {
            const liveCaddyConfig = {
                ...nextConfig,
                networking: {
                    ...nextConfig.networking,
                    internalPort: project.container_port || (isStatic ? 80 : 3000)
                }
            };
            const caddyResult = await applyCaddyRoute(liveCaddyConfig, project.host_port);
            caddyApplied = Boolean(caddyResult?.applied);
        }

        const { updatedAt } = updateProjectSettings(name, req.user.id, {
            repoUrl: nextConfig.build.repoUrl,
            branch: nextConfig.build.branch || 'main',
            envJson: JSON.stringify(nextConfig.environment || {}),
            containerPort: isStatic ? null : Number(nextConfig.networking.internalPort || 3000),
            url: nextUrl,
            configJson: JSON.stringify(nextConfig)
        });

        res.json({
            success: true,
            redeployRequired: true,
            caddyApplied,
            updatedAt,
            message: caddyApplied
                ? `Settings saved and Caddy domains updated for "${name}". Run Manual Deploy to apply runtime changes.`
                : `Settings saved for "${name}". Run Manual Deploy to apply changes to the running service.`
        });
    } catch (err) {
        next(err);
    }
}

async function renameService(req, res, next) {
    const oldName = req.params.name;
    const newName = String(req.body?.newName || '').trim().toLowerCase();

    if (!SERVICE_SLUG_REGEX.test(newName)) {
        return res.status(400).json({
            success: false,
            error: 'Invalid project name. Use 2–50 lowercase letters, digits, and hyphens.'
        });
    }

    if (oldName === newName) {
        return res.status(400).json({
            success: false,
            error: 'New project name must be different from the current name.'
        });
    }

    if (activeDeploys.has(oldName) || activeDeploys.has(newName)) {
        return res.status(409).json({
            success: false,
            error: `Cannot rename "${oldName}" while a deployment is in progress.`
        });
    }

    activeDeploys.add(oldName);
    activeDeploys.add(newName);

    try {
        const project = getProjectByNameForUser(oldName, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${oldName}" not found.` });
        }

        if (getProjectByName(newName)) {
            return res.status(409).json({
                success: false,
                error: `Project name "${newName}" is already in use.`
            });
        }

        let config = {};
        try {
            config = JSON.parse(project.config_json || '{}');
        } catch (_) {}

        const computePlan = project.compute_plan || config.general?.computePlan || 'standard';
        const isStatic = computePlan === 'static';

        config.general = {
            ...(config.general || {}),
            name: newName,
            computePlan
        };

        let nextDbStoragePath = null;
        if (!isStatic) {
            const oldSqliteDir = resolveSafeSqliteServiceDir(oldName);
            const newSqliteDir = resolveSafeSqliteServiceDir(newName);
            await renameDirIfExists(oldSqliteDir, newSqliteDir);

            if (project.db_engine === 'sqlite' && project.db_storage_path) {
                const dbFileName = path.basename(project.db_storage_path);
                nextDbStoragePath = path.join(newSqliteDir, dbFileName);
                config.database = {
                    ...(config.database || {}),
                    engine: 'sqlite',
                    mountHostDir: newSqliteDir,
                    mountContainerDir: SQLITE_CONTAINER_DIR,
                    containerFilePath: `${SQLITE_CONTAINER_DIR}/${dbFileName}`
                };
            }
        }

        const nextUrl = buildPrimaryServiceUrl(newName, config.networking || {}, computePlan);

        const { updatedAt } = renameProjectAtomic(oldName, newName, req.user.id, {
            url: nextUrl,
            configJson: JSON.stringify(config),
            dbStoragePath: nextDbStoragePath
        });

        await renameDirIfExists(resolveSafeBuildDir(oldName), resolveSafeBuildDir(newName));
        await renameDirIfExists(resolveSafeStaticDir(oldName), resolveSafeStaticDir(newName));
        clearStaticPreviewCache(oldName);
        clearStaticPreviewCache(newName);

        if (!isStatic) {
            await renameContainer(oldName, newName).catch(() => {});
        }

        const caddyResult = await renameCaddyRoute(oldName, config, project.host_port);

        res.json({
            success: true,
            oldName,
            newName,
            url: nextUrl,
            previewUrl: `/preview/${newName}/`,
            caddyApplied: Boolean(caddyResult?.applied),
            updatedAt,
            message: !isStatic
                ? `Renamed to "${newName}". Run Manual Deploy to re-attach persistent storage.`
                : `Project renamed from "${oldName}" to "${newName}".`
        });
    } catch (err) {
        next(err);
    } finally {
        activeDeploys.delete(oldName);
        activeDeploys.delete(newName);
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

        if (project.db_engine === 'postgres' || project.db_engine === 'mysql') {
            const dbIdentity = resolveProvisionedDbIdentity(project, req.user.id);
            if (dbIdentity?.dbName) {
                await dropProvisionedDatabase({
                    engine: project.db_engine,
                    dbName: dbIdentity.dbName,
                    dbUser: dbIdentity.dbUser
                });
            }
        }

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
    checkServiceNameAvailability,
    listProjectDrafts,
    saveProjectDraft,
    deleteProjectDraft,
    previewDatabaseUrl,
    uploadDatabaseSeed,
    createOrDeployService,
    restartService,
    redeployService,
    setMaintenanceMode,
    updateServiceSettings,
    renameService,
    deleteService,
    fetchBuildLogs,
    fetchLogs,
    checkContainersEndpoint,
    proxyToService
};