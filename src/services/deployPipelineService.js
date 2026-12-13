const fs = require('fs');
const path = require('path');
const { cloneRepository, resolveSafeBuildDir, BUILDS_ROOT } = require('./gitService');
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
const { updateProjectDeployResult, updateProjectStatus } = require('./dbService');
const { prepareHardcodedSqlitePersistence } = require('./dbProvisionService');
const { createBuildLogger, classifyError } = require('./buildLogger');
const { runStartupHealthCheck } = require('./pipeline/httpHealthProbe');
const { runStaticDeployPipeline } = require('./pipeline/staticPipeline');

const parsedMaxConcurrentBuilds = Number(process.env.MAX_CONCURRENT_BUILDS);
const MAX_CONCURRENT_BUILDS =
    Number.isFinite(parsedMaxConcurrentBuilds) && parsedMaxConcurrentBuilds >= 1
        ? Math.floor(parsedMaxConcurrentBuilds)
        : 2;

const CLEAN_BUILD_DIR_AFTER_DEPLOY = !['false', '0', 'no', 'off'].includes(
    String(process.env.CLEAN_BUILD_DIR_AFTER_DEPLOY ?? 'true').trim().toLowerCase()
);

const activeDeploys = new Set();
let runningBuilds = 0;
const buildQueue = [];

async function cleanupBuildDir(serviceName) {
    const targetDir = resolveSafeBuildDir(serviceName);
    if (targetDir === BUILDS_ROOT || !targetDir.startsWith(BUILDS_ROOT + path.sep)) {
        return;
    }
    await fs.promises.rm(targetDir, { recursive: true, force: true });
}

function defaultSetProjectStatus(serviceName, status) {
    if (typeof updateProjectStatus === 'function') {
        updateProjectStatus(serviceName, status);
    } else if (typeof updateProjectDeployResult === 'function') {
        updateProjectDeployResult(serviceName, { status });
    }
}

function getBuildQueueStats() {
    return {
        runningBuilds,
        queuedCount: buildQueue.length,
        queuedServices: buildQueue.map((entry) => entry.serviceName),
        maxConcurrentBuilds: MAX_CONCURRENT_BUILDS
    };
}

function acquireBuildSlot(serviceName, logger, setStatusFn, maxConcurrent = MAX_CONCURRENT_BUILDS) {
    if (runningBuilds < maxConcurrent) {
        runningBuilds++;
        return Promise.resolve(false);
    }

    const position = buildQueue.length + 1;
    setStatusFn(serviceName, 'queued');
    logger.step(
        'QUEUE',
        `Build queued (position ${position} in queue; waiting for an available build slot)...`
    );

    return new Promise((resolve) => {
        buildQueue.push({
            serviceName,
            resolve: () => resolve(true)
        });
    });
}

function releaseBuildSlot() {
    if (buildQueue.length > 0) {
        const next = buildQueue.shift();
        next.resolve();
        return;
    }
    runningBuilds = Math.max(0, runningBuilds - 1);
}

function buildPrimaryServiceUrl(serviceName, networking = {}, _computePlan = 'standard') {
    const safeName = normalizeServiceName(serviceName);

    if (!CADDY_ENABLED) {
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

async function runDeployPipeline(serviceName, config, hostPort, existedBefore, deps = {}) {
    const createLoggerFn = deps.createBuildLogger || createBuildLogger;
    const setStatusFn = deps.setProjectStatus || defaultSetProjectStatus;
    const cloneFn = deps.cloneRepository || cloneRepository;
    const checkDockerFn = deps.checkDockerHealth || checkDockerHealth;
    const buildAndRunFn = deps.buildAndRunContainer || buildAndRunContainer;
    const stopFn = deps.stopContainer || stopContainer;
    const applyCaddyFn = deps.applyCaddyRoute || applyCaddyRoute;
    const removeCaddyFn = deps.removeCaddyRoute || removeCaddyRoute;
    const updateResultFn = deps.updateProjectDeployResult || updateProjectDeployResult;
    const prepareSqliteFn = deps.prepareHardcodedSqlitePersistence || prepareHardcodedSqlitePersistence;
    const healthCheckFn = deps.runStartupHealthCheck || runStartupHealthCheck;
    const staticPipelineFn = deps.runStaticDeployPipeline || runStaticDeployPipeline;
    const cleanupFn = deps.cleanupBuildDir || cleanupBuildDir;
    const cleanAfterDeploy =
        typeof deps.cleanBuildDirAfterDeploy === 'boolean'
            ? deps.cleanBuildDirAfterDeploy
            : CLEAN_BUILD_DIR_AFTER_DEPLOY;
    const maxConcurrent =
        Number.isFinite(Number(deps.maxConcurrentBuilds)) && Number(deps.maxConcurrentBuilds) >= 1
            ? Math.floor(Number(deps.maxConcurrentBuilds))
            : MAX_CONCURRENT_BUILDS;

    activeDeploys.add(serviceName);
    const logger = createLoggerFn(serviceName);
    let slotAcquired = false;

    try {
        const wasQueued = await acquireBuildSlot(serviceName, logger, setStatusFn, maxConcurrent);
        slotAcquired = true;

        if (wasQueued) {
            setStatusFn(serviceName, 'building');
            logger.step('QUEUE', 'Build slot acquired. Starting deployment...');
        }

        const computePlan = config?.general?.computePlan || 'standard';

        if (computePlan === 'static') {
            await staticPipelineFn(serviceName, config, logger, buildPrimaryServiceUrl);
            return;
        }

        let currentStage = 'INIT';
        let builtContainerId = null;
        let builtDockerfilePath = null;

        try {
            logger.step('INIT', `Deployment started for service "${serviceName}".`);

            const dockerHealth = await checkDockerFn();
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
            const buildDir = await cloneFn(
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

            const persistence = prepareSqliteFn(serviceName, buildDir, {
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
            const { containerId, dockerfilePath } = await buildAndRunFn(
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
            await healthCheckFn(serviceName, config, hostPort, logger);

            currentStage = 'ROUTE';
            logger.step('ROUTE', 'Configuring reverse proxy routing...');
            const caddyResult = await applyCaddyFn(config, hostPort, (raw) => logger.internal(raw));
            const liveUrl = caddyResult?.domains?.[0] || buildPrimaryServiceUrl(serviceName, config.networking, computePlan);
            logger.step('ROUTE', `Routing active at ${liveUrl}.`);

            const finalStatus = config.operations?.maintenanceMode ? 'maintenance' : 'live';
            updateResultFn(serviceName, {
                status: finalStatus,
                containerId: builtContainerId,
                dockerfilePath: builtDockerfilePath,
                lastError: null
            });

            logger.step('DONE', `Deployment completed successfully. Service is ${finalStatus.toUpperCase()}.`);
        } catch (err) {
            if (currentStage === 'HEALTH') {
                try {
                    if (typeof stopFn === 'function') {
                        await stopFn(serviceName).catch(() => {});
                    }
                    if (existedBefore) {
                        await removeCaddyFn(serviceName).catch(() => {});
                    }
                } catch (_) {}
            }

            const rawDetail = err.rawOutput || err.message;
            const publicReason = classifyError(currentStage, rawDetail);
            logger.fail(currentStage, publicReason, rawDetail);

            updateResultFn(serviceName, {
                status: 'failed',
                containerId: builtContainerId,
                dockerfilePath: builtDockerfilePath,
                lastError: `[${currentStage}] ${publicReason}`
            });
        }
    } finally {
        if (cleanAfterDeploy) {
            try {
                await cleanupFn(serviceName);
                logger.internal(`Cleaned temporary build directory for "${serviceName}".`);
            } catch (_) {}
        }
        if (slotAcquired) {
            releaseBuildSlot();
        }
        activeDeploys.delete(serviceName);
    }
}

module.exports = {
    MAX_CONCURRENT_BUILDS,
    CLEAN_BUILD_DIR_AFTER_DEPLOY,
    activeDeploys,
    cleanupBuildDir,
    getBuildQueueStats,
    buildPrimaryServiceUrl,
    runDeployPipeline
};