const { cloneRepository } = require('./gitService');
const {
    checkDockerHealth,
    buildAndRunContainer,
    stopContainer
} = require('./dockerService');
const {
    applyCaddyRoute,
    removeCaddyRoute,
    normalizeServiceName,
    BASE_DOMAIN,
    CADDY_ENABLED,
    USE_HTTPS
} = require('./caddyService');
const { updateProjectDeployResult } = require('./dbService');
const { prepareHardcodedSqlitePersistence } = require('./dbProvisionService');
const { createBuildLogger, classifyError } = require('./buildLogger');
const { runStartupHealthCheck } = require('./pipeline/httpHealthProbe');
const { runStaticDeployPipeline } = require('./pipeline/staticPipeline');

const activeDeploys = new Set();

function buildPrimaryServiceUrl(serviceName, networking = {}, computePlan = 'standard') {
    const safeName = normalizeServiceName(serviceName);

    if (computePlan === 'static' || !CADDY_ENABLED) {
        return `/preview/${safeName}/`;
    }

    if (networking.customDomain && String(networking.customDomain).trim()) {
        const custom = String(networking.customDomain).trim();
        const protocol = USE_HTTPS ? 'https' : 'http';
        return `${protocol}://${custom}`;
    }

    if (networking.enableSubdomain !== false) {
        const protocol = USE_HTTPS && BASE_DOMAIN !== 'localhost' ? 'https' : 'http';
        return `${protocol}://${safeName}.${BASE_DOMAIN}`;
    }

    return `/preview/${safeName}/`;
}

async function runDeployPipeline(serviceName, config, hostPort, existedBefore) {
    const logger = createBuildLogger(serviceName);
    const computePlan = config?.general?.computePlan || 'standard';

    if (computePlan === 'static') {
        try {
            await runStaticDeployPipeline(serviceName, config, logger, buildPrimaryServiceUrl);
        } finally {
            activeDeploys.delete(serviceName);
        }
        return;
    }

    let currentStage = 'INIT';
    let builtContainerId = null;
    let builtDockerfilePath = null;

    try {
        logger.step('INIT', `Deployment started for service "${serviceName}".`);

        const dockerHealth = await checkDockerHealth();
        if (!dockerHealth.ok) {
            throw new Error(dockerHealth.error);
        }
        logger.step('INIT', 'Docker Engine is online.');

        if (config.database?.engine) {
            const dbEngineLabel = String(config.database.engine).toUpperCase();
            const seedNote = config.database.importedSeedName
                ? ` (imported seed: ${config.database.importedSeedName})`
                : '';

            if (config.database.engine === 'sqlite' && config.database.containerFilePath) {
                logger.step('DB', `Provisioned ${dbEngineLabel} database at ${config.database.containerFilePath}${seedNote}.`);
            } else {
                logger.step('DB', `Provisioned ${dbEngineLabel} database on internal network${seedNote}.`);
            }
        }

        currentStage = 'CLONE';
        const branch = config.build.branch || 'main';
        logger.step('CLONE', `Cloning repository (branch: ${branch})...`);
        const buildDir = await cloneRepository(
            serviceName,
            config.build.repoUrl,
            branch,
            (raw) => logger.internal(raw)
        );
        logger.step('CLONE', 'Repository cloned successfully.');

        currentStage = 'STORAGE';
        const managedSqliteContainerPath =
            config.database?.engine === 'sqlite' && config.database?.containerFilePath
                ? config.database.containerFilePath
                : null;

        const persistence = prepareHardcodedSqlitePersistence(serviceName, buildDir, {
            explicitPaths: config.storage?.persistentPaths,
            managedSqliteContainerPath
        });
        config.persistentStorage = persistence;
        logger.step('STORAGE', `Persistent storage attached at ${persistence.baseMount.containerDir}.`);

        for (const bind of persistence.extraBinds) {
            logger.step('STORAGE', `Auto-mounted hardcoded SQLite folder ${bind.containerDir} -> persistent storage.`);
        }
        for (const link of persistence.symlinks) {
            logger.step('STORAGE', `Auto-linked hardcoded SQLite file ${link.containerLinkPath} -> ${link.containerTargetPath}.`);
        }

        currentStage = 'BUILD';
        const { containerId, dockerfilePath } = await buildAndRunContainer(
            buildDir,
            config,
            hostPort,
            {
                allowReplaceUnmanaged: existedBefore,
                onStep: (stage, message) => {
                    currentStage = stage;
                    logger.step(stage, message);
                },
                onRaw: (raw) => logger.internal(raw)
            }
        );
        builtContainerId = containerId ? containerId.slice(0, 12) : null;
        builtDockerfilePath = dockerfilePath || null;

        currentStage = 'HEALTH';
        await runStartupHealthCheck(serviceName, config, hostPort, logger);

        currentStage = 'ROUTE';
        logger.step('ROUTE', 'Configuring reverse proxy routing...');
        const caddyResult = await applyCaddyRoute(config, hostPort, (raw) => logger.internal(raw));
        const liveUrl = caddyResult?.domains?.[0] || buildPrimaryServiceUrl(serviceName, config.networking, computePlan);
        logger.step('ROUTE', `Routing active at ${liveUrl}.`);

        const finalStatus = config.operations?.maintenanceMode ? 'maintenance' : 'live';
        updateProjectDeployResult(serviceName, {
            status: finalStatus,
            containerId: builtContainerId,
            dockerfilePath: builtDockerfilePath,
            lastError: null
        });

        logger.step('DONE', `Deployment completed successfully. Service is ${finalStatus.toUpperCase()}.`);
    } catch (err) {
        if (currentStage === 'HEALTH') {
            try {
                if (typeof stopContainer === 'function') {
                    await stopContainer(serviceName).catch(() => {});
                }
                if (existedBefore) {
                    await removeCaddyRoute(serviceName).catch(() => {});
                }
            } catch (_) {}
        }

        const rawDetail = err.rawOutput || err.message;
        const publicReason = classifyError(currentStage, rawDetail);
        logger.fail(currentStage, publicReason, rawDetail);

        updateProjectDeployResult(serviceName, {
            status: 'failed',
            containerId: builtContainerId,
            dockerfilePath: builtDockerfilePath,
            lastError: `[${currentStage}] ${publicReason}`
        });
    } finally {
        activeDeploys.delete(serviceName);
    }
}

module.exports = {
    activeDeploys,
    buildPrimaryServiceUrl,
    runDeployPipeline
};