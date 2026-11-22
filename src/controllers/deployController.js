const fs = require('fs');
const http = require('http');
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

function buildPrimaryServiceUrl(serviceName, networking = {}) {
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

async function runDeployPipeline(serviceName, config, hostPort, existedBefore) {
    const logger = createBuildLogger(serviceName);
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
        const liveUrl = caddyResult?.domains?.[0] || buildPrimaryServiceUrl(serviceName, config.networking);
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

    if (activeDeploys.has(serviceName)) {
        return res.status(409).json({
            success: false,
            error: `A deployment is already in progress for "${serviceName}".`
        });
    }

    activeDeploys.add(serviceName);

    try {
        const url = buildPrimaryServiceUrl(serviceName, config.networking);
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
                container_port: Number(config.networking.internalPort),
                host_port: allocatedPort,
                url,
                compute_plan: config.general.computePlan || 'standard',
                maintenance_mode: config.operations?.maintenanceMode ? 1 : 0,
                container_id: null,
                status: 'building',
                config_json: JSON.stringify(config),
                build_logs: '',
                last_error: null,
                updated_at: now
            })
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

        await removeContainer(name);
        await removeCaddyRoute(name);
        deleteProjectByNameForUser(name, req.user.id);

        const buildDir = resolveSafeBuildDir(name);
        await fs.promises.rm(buildDir, { recursive: true, force: true });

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
        const logs = await getContainerLogs(name, req.query.tail || 150);
        res.json({ success: true, logs });
    } catch (_) {
        res.json({
            success: true,
            logs: `No active container logs available for "${name}".`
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

function proxyToService(req, res) {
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