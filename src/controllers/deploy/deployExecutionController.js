const path = require('path');
const {
    getValidDbDraftForUser,
    consumeDbDraft,
    listProjectDraftsByUser,
    deleteProjectDraftForUser,
    prepareDeploymentAtomic,
    updateProjectDatabaseInfo,
    getProjectByNameForUser,
    findProjectByCustomDomain
} = require('../../services/dbService');
const { provisionDatabaseFromDraft } = require('../../services/dbProvisionService');
const {
    activeDeploys,
    buildPrimaryServiceUrl,
    runDeployPipeline
} = require('../../services/deployPipelineService');
const {
    PROJECT_DRAFT_ID_REGEX,
    sanitizeHealthCheckPath,
    buildRestoredDatabaseConfig
} = require('./helpers');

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
                storagePath = validDraft.db_name;
            }
            updateProjectDatabaseInfo(serviceName, validDraft.engine, storagePath);
        }

        if (projectDraftId && PROJECT_DRAFT_ID_REGEX.test(projectDraftId)) {
            deleteProjectDraftForUser(projectDraftId, userId);
        }
        const matchingDrafts = listProjectDraftsByUser(userId).filter(
            (d) => d.serviceName === serviceName || d.payload?.serviceName === serviceName
        );
        for (const staleDraft of matchingDrafts) {
            deleteProjectDraftForUser(staleDraft.id, userId);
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

        if (!config.build.repoUrl) {
            return res.status(400).json({
                success: false,
                error: 'Repository URL is missing for this service.'
            });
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

module.exports = {
    createOrDeployService,
    redeployService
};