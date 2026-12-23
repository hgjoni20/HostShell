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
const { findForbiddenMountField } = require('../../middlewares/validate/serviceValidators');
const {
    PROJECT_DRAFT_ID_REGEX,
    sanitizeHealthCheckPath,
    buildRestoredDatabaseConfig
} = require('./helpers');

function buildSanitizedDeployConfig(raw = {}, options = {}) {
    const {
        userId,
        serviceName,
        computePlan = 'standard',
        isStatic = false,
        repoUrlOverride = null,
        branchOverride = null,
        internalPortOverride = null,
        envOverride = null,
        maintenanceModeOverride = null
    } = options;

    const rawGeneral = raw.general && typeof raw.general === 'object' ? raw.general : {};
    const rawBuild = raw.build && typeof raw.build === 'object' ? raw.build : {};
    const rawDeploy = raw.deploy && typeof raw.deploy === 'object' ? raw.deploy : {};
    const rawNetworking = raw.networking && typeof raw.networking === 'object' ? raw.networking : {};
    const rawOperations = raw.operations && typeof raw.operations === 'object' ? raw.operations : {};
    const rawEnv = envOverride !== null
        ? envOverride
        : (raw.environment && typeof raw.environment === 'object' && !Array.isArray(raw.environment)
            ? raw.environment
            : {});

    const publishDir = rawBuild.publishDirectory ?? rawDeploy.publishDirectory ?? (isStatic ? '.' : '');
    const normalizedPublishDir = String(publishDir || (isStatic ? '.' : '')).trim();
    const internalPort = isStatic
        ? 80
        : Number(internalPortOverride ?? rawNetworking.internalPort ?? 3000);

    // Strictly allowlisted configuration: never copies client-supplied database,
    // persistentStorage, mounts, volumes, binds, hostConfig, or spoofed userId.
    return {
        userId,
        general: {
            name: serviceName,
            computePlan,
            ...(typeof rawGeneral.runtime === 'string' && rawGeneral.runtime.trim()
                ? { runtime: rawGeneral.runtime.trim() }
                : {})
        },
        build: {
            repoUrl: String(repoUrlOverride ?? rawBuild.repoUrl ?? '').trim(),
            branch: String(branchOverride ?? rawBuild.branch ?? 'main').trim() || 'main',
            rootDirectory: String(rawBuild.rootDirectory || '').trim(),
            publishDirectory: normalizedPublishDir,
            buildCommand: String(rawBuild.buildCommand || '').trim()
        },
        deploy: {
            preDeployCommand: String(rawDeploy.preDeployCommand || '').trim(),
            startCommand: String(rawDeploy.startCommand || '').trim(),
            publishDirectory: normalizedPublishDir,
            healthCheckPath: isStatic ? '/' : sanitizeHealthCheckPath(rawDeploy.healthCheckPath)
        },
        networking: {
            internalPort,
            customDomain: String(rawNetworking.customDomain || '').trim().toLowerCase()
        },
        environment: isStatic ? {} : { ...rawEnv },
        operations: {
            maintenanceMode: maintenanceModeOverride !== null
                ? Boolean(maintenanceModeOverride)
                : Boolean(rawOperations.maintenanceMode)
        }
    };
}

async function createOrDeployService(req, res, next) {
    const rawBody = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

    // Defense-in-depth: refuse untrusted mount/storage/database fields even if middleware is bypassed
    const forbiddenField = findForbiddenMountField(rawBody);
    if (forbiddenField) {
        return res.status(400).json({
            success: false,
            error: `Client-supplied mount or storage configuration ("${forbiddenField}") is not allowed.`
        });
    }
    if (rawBody.database !== undefined && rawBody.database !== null) {
        const isPlainObj = typeof rawBody.database === 'object' && !Array.isArray(rawBody.database);
        const disallowedDbKeys = isPlainObj
            ? Object.keys(rawBody.database).filter((k) => k !== 'draftId')
            : ['database'];
        if (!isPlainObj || disallowedDbKeys.length > 0) {
            return res.status(400).json({
                success: false,
                error: 'Client-supplied database mount or engine configuration is not allowed.'
            });
        }
    }

    const serviceName = rawBody.general?.name;
    const userId = req.user.id;
    const computePlan = rawBody.general?.computePlan || 'standard';
    const isStatic = computePlan === 'static';
    const draftId = rawBody.databaseDraftId || rawBody.database?.draftId || null;
    const projectDraftId = rawBody.projectDraftId ? String(rawBody.projectDraftId).trim() : '';

    if (activeDeploys.has(serviceName)) {
        return res.status(409).json({
            success: false,
            error: `A deployment is already in progress for "${serviceName}".`
        });
    }

    const config = buildSanitizedDeployConfig(rawBody, {
        userId,
        serviceName,
        computePlan,
        isStatic
    });

    const customDomain = config.networking.customDomain;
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
                maintenance_mode: config.operations.maintenanceMode ? 1 : 0,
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

        let storedConfig = {};
        try {
            storedConfig = JSON.parse(project.config_json || '{}');
        } catch (_) {
            storedConfig = {};
        }

        let envObj = {};
        try {
            envObj = JSON.parse(project.env_json || '{}');
        } catch (_) {}
        if (Object.keys(envObj).length === 0 && storedConfig.environment && typeof storedConfig.environment === 'object') {
            envObj = storedConfig.environment;
        }

        const computePlan = project.compute_plan || storedConfig.general?.computePlan || 'standard';
        const isStatic = computePlan === 'static';

        // Reconstruct a clean allowlisted config, stripping any untrusted/legacy mounts or database fields
        const config = buildSanitizedDeployConfig(storedConfig, {
            userId: req.user.id,
            serviceName: project.name,
            computePlan,
            isStatic,
            repoUrlOverride: project.repo_url || storedConfig.build?.repoUrl || '',
            branchOverride: project.branch || storedConfig.build?.branch || 'main',
            internalPortOverride: isStatic
                ? 80
                : Number(storedConfig.networking?.internalPort || project.container_port || 3000),
            envOverride: envObj,
            maintenanceModeOverride: Boolean(project.maintenance_mode)
        });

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
    redeployService,
    buildSanitizedDeployConfig
};