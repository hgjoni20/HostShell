const { cloneRepository } = require('./gitService');
const {
    checkDockerHealth,
    buildAndRunContainer,
    waitForContainerStability,
    stopContainer,
    restartContainer,
    getContainerLogs,
    CONTAINER_HEALTH_MAX_ATTEMPTS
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
const { prepareHardcodedSqlitePersistence } = require('./dbProvisionService');
const { createBuildLogger, classifyError } = require('./buildLogger');
const {
    resolveSafePublishDir,
    stageStaticFiles,
    clearStaticPreviewCache
} = require('./staticService');

const activeDeploys = new Set();

function extractAppLogLines(rawLogs, maxLines = 15) {
    if (!rawLogs || typeof rawLogs !== 'string') return [];
    const cleaned = rawLogs.replace(/\x1b\[[0-9;]*m/g, '');
    const lines = cleaned
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => line.trim().length > 0);
    return lines.slice(-maxLines);
}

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

        currentStage = 'STORAGE';
        const persistence = prepareHardcodedSqlitePersistence(serviceName, buildDir, {
            explicitPaths: config.storage?.persistentPaths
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
        const maxHealthAttempts = Math.max(1, Number(CONTAINER_HEALTH_MAX_ATTEMPTS || 5));
        let healthPassed = false;
        let lastStabilityState = null;

        for (let attempt = 1; attempt <= maxHealthAttempts; attempt++) {
            logger.step('HEALTH', `Running startup health check (${attempt}/${maxHealthAttempts})...`);

            if (attempt > 1) {
                await restartContainer(serviceName);
            }

            const stability = await waitForContainerStability(serviceName);
            lastStabilityState = stability.state || {};

            if (stability.stable) {
                healthPassed = true;
                logger.step('HEALTH', `Startup health check passed on attempt ${attempt}/${maxHealthAttempts}.`);
                break;
            }

            let attemptLogs = '';
            try {
                attemptLogs = await getContainerLogs(serviceName, 25);
            } catch (_) {}

            if (attemptLogs && attemptLogs.trim()) {
                logger.internal(`--- App output (attempt ${attempt}/${maxHealthAttempts}) ---\n${attemptLogs.trim()}`);
            }

            if (attempt < maxHealthAttempts) {
                logger.step(
                    'HEALTH',
                    `Attempt ${attempt}/${maxHealthAttempts} failed (exitCode=${lastStabilityState.exitCode ?? 'unknown'}). Retrying container start...`
                );
            }
        }

        if (!healthPassed) {
            await stopContainer(serviceName).catch(() => {});

            let finalCrashLogs = '';
            try {
                finalCrashLogs = await getContainerLogs(serviceName, 50);
            } catch (_) {}

            const st = lastStabilityState || {};
            const summary = `Container failed to stay healthy after ${maxHealthAttempts}/${maxHealthAttempts} attempts (status=${st.status || 'exited'}, exitCode=${st.exitCode ?? 'unknown'}${st.oomKilled ? ', OOMKilled=true' : ''}). Deployment aborted.`;

            const snippetLines = extractAppLogLines(finalCrashLogs, 15);
            if (snippetLines.length > 0) {
                logger.step('HEALTH', 'Last application logs before aborting deployment:');
                for (const line of snippetLines) {
                    logger.step('APP', line);
                }
            }

            const err = new Error(summary);
            err.rawOutput = finalCrashLogs && finalCrashLogs.trim()
                ? `${summary}\n\n--- Application Logs ---\n${finalCrashLogs.trim()}`
                : summary;
            throw err;
        }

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