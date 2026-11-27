const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { cloneRepository, resolveSafeBuildDir } = require('../services/gitService');
const {
    checkDockerHealth,
    buildAndRunContainer,
    inspectContainerState,
    restartContainer,
    removeContainer,
    getContainerLogs
} = require('../services/dockerService');
const {
    applyCaddyRoute,
    removeCaddyRoute,
    normalizeServiceName,
    resolveSafeStaticDir,
    BASE_DOMAIN,
    CADDY_ENABLED,
    CADDY_IN_DOCKER,
    USE_HTTPS
} = require('../services/caddyService');
const {
    prepareDeploymentAtomic,
    updateProjectDeployResult,
    getProjectsByUser,
    getProjectByName,
    getProjectByNameForUser,
    updateProjectStatus,
    deleteProjectByNameForUser
} = require('../services/dbService');
const { verifyAllContainers } = require('../services/healthService');
const { createBuildLogger, classifyError } = require('../services/buildLogger');
const { SERVICE_NAME_REGEX } = require('../middlewares/validateService');

const activeDeploys = new Set();
const staticPreviewHandlers = new Map();

function getStaticPreviewMiddleware(serviceName) {
    const safeName = normalizeServiceName(serviceName);
    const staticDir = resolveSafeStaticDir(safeName);

    let middleware = staticPreviewHandlers.get(safeName);
    if (!middleware) {
        middleware = express.static(staticDir, {
            dotfiles: 'deny',
            index: ['index.html'],
            fallthrough: true
        });
        staticPreviewHandlers.set(safeName, middleware);
    }
    return middleware;
}

function resolveSafePublishDir(baseDir, publishDirectory) {
    const rootReal = fs.realpathSync(baseDir);
    const cleaned = String(publishDirectory || '.').trim() || '.';

    if (
        cleaned.startsWith('/') ||
        cleaned.includes('\\') ||
        cleaned.split('/').includes('..') ||
        cleaned.includes('..')
    ) {
        throw new Error('Invalid publishDirectory path.');
    }

    const candidate = path.resolve(rootReal, cleaned);
    if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
        throw new Error('publishDirectory escapes build directory.');
    }

    if (!fs.existsSync(candidate)) {
        throw new Error(`Publish directory "${cleaned}" does not exist.`);
    }

    const targetReal = fs.realpathSync(candidate);
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
        throw new Error('publishDirectory resolves outside build directory via symlink.');
    }

    const stat = fs.statSync(targetReal);
    if (!stat.isDirectory()) {
        throw new Error('publishDirectory is not a directory.');
    }

    return targetReal;
}

async function stageStaticFiles(sourceRoot, destRoot) {
    await fs.promises.rm(destRoot, { recursive: true, force: true });
    await fs.promises.mkdir(destRoot, { recursive: true });

    async function copyRecursive(currentSrc, currentDest) {
        const entries = await fs.promises.readdir(currentSrc, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isSymbolicLink()) {
                continue;
            }
            const srcPath = path.join(currentSrc, entry.name);
            const destPath = path.join(currentDest, entry.name);

            if (entry.isDirectory()) {
                await fs.promises.mkdir(destPath, { recursive: true });
                await copyRecursive(srcPath, destPath);
            } else if (entry.isFile()) {
                await fs.promises.copyFile(srcPath, destPath);
            }
        }
    }

    await copyRecursive(sourceRoot, destRoot);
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
        staticPreviewHandlers.delete(safeName);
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

    try {
        logger.step('INIT', `Deployment started for service "${serviceName}".`);

        const dockerHealth = await checkDockerHealth();
        if (!dockerHealth.ok) {
            throw new Error(dockerHealth.error);
        }
        logger.step('INIT', 'Docker Engine is online.');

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

        currentStage = 'ROUTE';
        logger.step('ROUTE', 'Configuring reverse proxy routing...');
        const caddyResult = await applyCaddyRoute(config, hostPort, (raw) => logger.internal(raw));
        const liveUrl = caddyResult?.domains?.[0] || buildPrimaryServiceUrl(serviceName, config.networking, computePlan);
        logger.step('ROUTE', `Routing active at ${liveUrl}.`);

        currentStage = 'HEALTH';
        logger.step('HEALTH', 'Running startup health check...');
        await new Promise((r) => setTimeout(r, 2000));
        const state = await inspectContainerState(serviceName);

        if (!state.running) {
            let crashLogs = '';
            try {
                crashLogs = await getContainerLogs(serviceName, 40);
            } catch (_) {}
            const err = new Error(`Container exited with code ${state.exitCode}`);
            err.rawOutput = crashLogs;
            throw err;
        }
        logger.step('HEALTH', 'Startup health check passed.');

        const finalStatus = config.operations?.maintenanceMode ? 'maintenance' : 'live';
        updateProjectDeployResult(serviceName, {
            status: finalStatus,
            containerId: containerId.slice(0, 12),
            dockerfilePath,
            lastError: null
        });

        logger.step('DONE', `Deployment completed successfully. Service is ${finalStatus.toUpperCase()}.`);
    } catch (err) {
        const rawDetail = err.rawOutput || err.message;
        const publicReason = classifyError(currentStage, rawDetail);
        logger.fail(currentStage, publicReason, rawDetail);

        updateProjectDeployResult(serviceName, {
            status: 'failed',
            lastError: `[${currentStage}] ${publicReason}`
        });
    } finally {
        activeDeploys.delete(serviceName);
    }
}

async function createOrDeployService(req, res, next) {
    const config = req.body;
    const serviceName = config.general.name;
    const userId = req.user.id;
    const computePlan = config.general.computePlan || 'standard';

    if (activeDeploys.has(serviceName)) {
        return res.status(409).json({
            success: false,
            error: `A deployment is already in progress for "${serviceName}".`
        });
    }

    activeDeploys.add(serviceName);

    try {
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
        staticPreviewHandlers.delete(normalizeServiceName(name));

        const buildDir = resolveSafeBuildDir(name);
        await fs.promises.rm(buildDir, { recursive: true, force: true });

        const staticDir = resolveSafeStaticDir(name);
        await fs.promises.rm(staticDir, { recursive: true, force: true });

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

function proxyToService(req, res, next) {
    const { name } = req.params;

    if (typeof name !== 'string' || !SERVICE_NAME_REGEX.test(name)) {
        return res.status(400).type('text/plain').send('400 Bad Request: Invalid service name.');
    }

    const project = getProjectByName(name);
    if (!project) {
        return res.status(404).type('text/plain').send('404 Not Found: Service does not exist.');
    }

    if (req.originalUrl === `/preview/${name}`) {
        return res.redirect(301, `/preview/${name}/`);
    }

    if (project.compute_plan === 'static') {
        const middleware = getStaticPreviewMiddleware(name);
        return middleware(req, res, (err) => {
            if (err) return next(err);
            if (!res.headersSent) {
                res.status(404).type('text/plain').send('404 Not Found: Static asset not found.');
            }
        });
    }

    const containerName = normalizeServiceName(project.name);
    const targetHost = CADDY_IN_DOCKER ? containerName : '127.0.0.1';
    const targetPort = CADDY_IN_DOCKER ? project.container_port : project.host_port;

    const proxyReq = http.request(
        {
            hostname: targetHost,
            port: targetPort,
            path: req.url || '/',
            method: req.method,
            timeout: 30000,
            headers: {
                ...req.headers,
                host: req.headers.host || `${targetHost}:${targetPort}`
            }
        },
        (proxyRes) => {
            res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
            proxyRes.pipe(res, { end: true });
        }
    );

    proxyReq.on('timeout', () => {
        proxyReq.destroy();
        if (!res.headersSent) {
            res.status(504).type('text/plain').send('504 Gateway Timeout: Upstream service did not respond in time.');
        }
    });

    proxyReq.on('error', () => {
        if (!res.headersSent) {
            res.status(502).type('text/plain').send(
                `502 Bad Gateway: Service "${project.name}" is currently unavailable (status: ${project.status}).`
            );
        }
    });

    req.on('aborted', () => proxyReq.destroy());
    req.pipe(proxyReq, { end: true });
}

module.exports = {
    systemStatus,
    listServices,
    createOrDeployService,
    restartService,
    deleteService,
    fetchBuildLogs,
    fetchLogs,
    checkContainersEndpoint,
    proxyToService
};