const { cloneRepository } = require('./gitService');
const {
    checkDockerHealth,
    buildAndRunContainer,
    waitForContainerStability,
    stopContainer,
    getContainerLogs
} = require('./dockerService');
const {
    applyCaddyRoute,
    removeCaddyRoute,
    normalizeServiceName,
    resolveSafeStaticDir,
    BASE_DOMAIN,
    CADDY_ENABLED,
    USE_HTTPS
} = require('./caddyService');
const { updateProjectDeployResult } = require('./dbService');
const { createBuildLogger, classifyError } = require('./buildLogger');
const {
    resolveSafePublishDir,
    stageStaticFiles,
    clearStaticPreviewCache
} = require('./staticService');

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

async function runStaticDeployPipeline(serviceName, config, logger) {
    let currentStage = 'INIT';
    const safeName = normalizeServiceName(serviceName);

    try {
        logger.step('INIT', `Static deployment started for "${safeName}".`);

        currentStage = 'CLONE';
        const branch = config.build.branch || 'main';
        logger.step('CLONE', `Cloning repository (branch: ${branch})...`);
        const buildDir = await cloneRepository(
            safeName,
            config.build.repoUrl,
            branch,
            (raw) => logger.internal(raw)
        );
        logger.step('CLONE', 'Repository cloned successfully.');

        currentStage = 'STAGE';
        const publishRel = config.build?.publishDirectory || config.deploy?.publishDirectory || '.';
        const publishSource = resolveSafePublishDir(buildDir, publishRel);
        const destStaticDir = resolveSafeStaticDir(safeName);

        logger.step('STAGE', `Staging static assets from "${publishRel}"...`);
        await stageStaticFiles(publishSource, destStaticDir);
        clearStaticPreviewCache(safeName);
        logger.step('STAGE', `Static assets staged at ${destStaticDir}.`);

        currentStage = 'ROUTE';
        logger.step('ROUTE', 'Configuring static file serving route...');
        await applyCaddyRoute(config, null, (raw) => logger.internal(raw));
        const liveUrl = buildPrimaryServiceUrl(safeName, config.networking, 'static');
        logger.step('ROUTE', `Static service live at ${liveUrl}.`);

        const finalStatus = config.operations?.maintenanceMode ? 'maintenance' : 'static';
        updateProjectDeployResult(safeName, {
            status: finalStatus,
            containerId: null,
            dockerfilePath: '',
            lastError: null
        });

        logger.step('DONE', `Static deployment completed. Service is ${finalStatus.toUpperCase()}.`);
    } catch (err) {
        const rawDetail = err.rawOutput || err.message;
        const publicReason = classifyError(currentStage, rawDetail);
        logger.fail(currentStage, publicReason, rawDetail);

        updateProjectDeployResult(safeName, {
            status: 'failed',
            lastError: `[${currentStage}] ${publicReason}`
        });
    }
}

async function runDeployPipeline(serviceName, config, hostPort, existedBefore) {
    const logger = createBuildLogger(serviceName);
    const computePlan = config?.general?.computePlan || 'standard';

    if (computePlan === 'static') {
        try {
            await runStaticDeployPipeline(serviceName, config, logger);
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
        logger.step('HEALTH', 'Running startup stability check...');
        const stability = await waitForContainerStability(serviceName);

        if (!stability.stable) {
            let crashLogs = '';
            try {
                crashLogs = await getContainerLogs(serviceName, 40);
            } catch (_) {}

            const st = stability.state || {};
            const details = [
                `status=${st.status || 'unknown'}`,
                st.exitCode !== null && st.exitCode !== undefined ? `exitCode=${st.exitCode}` : null,
                st.restartCount ? `restarts=${st.restartCount}` : null,
                st.oomKilled ? 'OOMKilled=true' : null
            ].filter(Boolean).join(', ');

            const err = new Error(`Container crashed during startup (${details}). Stopped automatically to prevent restart loop.`);
            err.rawOutput = crashLogs || err.message;
            throw err;
        }
        logger.step('HEALTH', 'Startup health check passed.');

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
            await stopContainer(serviceName).catch(() => {});
            if (existedBefore) {
                await removeCaddyRoute(serviceName).catch(() => {});
            }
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