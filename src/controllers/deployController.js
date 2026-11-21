const fs = require('fs');
const http = require('http');
const path = require('path');
const { cloneRepository, BUILDS_ROOT } = require('../services/gitService');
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
    allocateHostPort,
    upsertProject,
    appendBuildLog,
    updateProjectDeployResult,
    getAllProjects,
    getProjectByName,
    updateProjectStatus,
    deleteProjectByName
} = require('../services/dbService');
const { verifyAllContainers } = require('../services/healthService');

function buildPrimaryServiceUrl(serviceName, networking = {}) {
    const safeName = normalizeServiceName(serviceName);

    if (!CADDY_ENABLED) {
        return `/preview/${safeName}/`;
    }

    if (networking.customDomain && String(networking.customDomain).trim()) {
        const custom = String(networking.customDomain).trim();
        return /^https?:\/\//i.test(custom) ? custom : `http://${custom}`;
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
        docker,
        caddyEnabled: CADDY_ENABLED,
        caddyInDocker: CADDY_IN_DOCKER,
        baseDomain: BASE_DOMAIN
    });
}

async function listServices(req, res, next) {
    try {
        res.json({ success: true, services: getAllProjects() });
    } catch (err) {
        next(err);
    }
}

async function runDeployPipeline(serviceName, config, hostPort) {
    const log = (msg) => {
        console.log(`[DEPLOY:${serviceName}] ${msg}`);
        appendBuildLog(serviceName, msg);
    };

    try {
        log('=== NISJA E DEPLOYMENT-IT ===');

        // 1. Verifiko Docker Engine
        const dockerHealth = await checkDockerHealth();
        if (!dockerHealth.ok) {
            throw new Error(dockerHealth.error);
        }
        log(`Docker Engine aktiv (v${dockerHealth.version}).`);

        // 2. Klono kodin nga Git
        log(`[1/4] Duke klonuar ${config.build.repoUrl} (${config.build.branch || 'main'})...`);
        const buildDir = await cloneRepository(serviceName, config.build.repoUrl, config.build.branch, log);

        // 3. Ndërto dhe nis kontejnerin
        log('[2/4] Duke ndërtuar imazhin Docker dhe nisur kontejnerin...');
        const { containerId, dockerfilePath } = await buildAndRunContainer(buildDir, config, hostPort, log);

        // 4. Konfiguro Caddy (nëse është aktiv)
        log('[3/4] Duke konfiguruar routing-un...');
        const caddyResult = applyCaddyRoute(config, hostPort, log);
        const liveUrl = caddyResult?.domains?.[0] || buildPrimaryServiceUrl(serviceName, config.networking);

        // 5. Verifikim i shpejtë pas nisjes (kap crash-et e menjëhershme si MODULE_NOT_FOUND)
        log('[4/4] Duke verifikuar gjendjen e kontejnerit...');
        await new Promise(r => setTimeout(r, 2000));
        const state = await inspectContainerState(serviceName);

        if (!state.running) {
            let crashLogs = '';
            try {
                crashLogs = await getContainerLogs(serviceName, 40);
            } catch (_) {}
            log(`GABIM: Kontejneri u ndal menjëherë (exit code: ${state.exitCode}).`);
            if (crashLogs) log(`--- Log-et e kontejnerit ---\n${crashLogs}`);
            throw new Error(`Aplikacioni u rrëzua gjatë nisjes (exit code ${state.exitCode}). Shiko log-et.`);
        }

        const finalStatus = config.operations?.maintenanceMode ? 'maintenance' : 'live';
        updateProjectDeployResult(serviceName, {
            status: finalStatus,
            containerId: containerId.slice(0, 12),
            dockerfilePath,
            lastError: null
        });

        log(`=== DEPLOY U KRYE ME SUKSES! Aplikacioni është LIVE në ${liveUrl} (127.0.0.1:${hostPort}) ===`);
    } catch (err) {
        log(`❌ DËSHTIM: ${err.message}`);
        updateProjectDeployResult(serviceName, {
            status: 'failed',
            lastError: err.message
        });
    }
}

async function createOrDeployService(req, res, next) {
    const config = req.body;
    const serviceName = config.general.name;

    try {
        const hostPort = allocateHostPort(serviceName);
        const url = buildPrimaryServiceUrl(serviceName, config.networking);
        const now = new Date().toISOString();

        const dbRecord = {
            id: `srv-${Date.now().toString(36)}`,
            user_id: 1,
            name: serviceName,
            repo_url: config.build.repoUrl,
            branch: config.build.branch || 'main',
            dockerfile_path: '',
            env_json: JSON.stringify(config.environment || {}),
            container_port: Number(config.networking.internalPort),
            host_port: hostPort,
            url,
            compute_plan: config.general.computePlan || 'standard',
            maintenance_mode: config.operations?.maintenanceMode ? 1 : 0,
            container_id: null,
            status: 'building',
            config_json: JSON.stringify(config),
            build_logs: '',
            last_error: null,
            updated_at: now
        };

        upsertProject(dbRecord);

        // Nis build-in në sfond pa bllokuar kërkesën HTTP
        setImmediate(() => runDeployPipeline(serviceName, config, hostPort));

        res.status(202).json({
            success: true,
            message: `Deployment për '${serviceName}' nisi. Ndiq log-et live në panel.`,
            service: {
                id: dbRecord.id,
                status: 'building',
                url,
                previewUrl: `/preview/${serviceName}/`,
                hostPort,
                updatedAt: now,
                ...config
            }
        });
    } catch (err) {
        next(err);
    }
}

async function restartService(req, res, next) {
    const { name } = req.params;
    try {
        await restartContainer(name);
        updateProjectStatus(name, 'live');
        res.json({ success: true, message: `Shërbimi '${name}' u rinis.` });
    } catch (err) {
        next(err);
    }
}

async function deleteService(req, res, next) {
    const { name } = req.params;
    try {
        await removeContainer(name);
        removeCaddyRoute(name);
        deleteProjectByName(name);

        const buildDir = path.join(BUILDS_ROOT, name);
        if (fs.existsSync(buildDir)) {
            fs.rmSync(buildDir, { recursive: true, force: true });
        }

        res.json({ success: true, message: `Shërbimi '${name}' u fshi plotësisht.` });
    } catch (err) {
        next(err);
    }
}

async function fetchBuildLogs(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByName(name);
        if (!project) {
            return res.status(404).json({ success: false, error: `Shërbimi '${name}' nuk u gjet.` });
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
        const logs = await getContainerLogs(name, req.query.tail || 150);
        res.json({ success: true, logs });
    } catch (err) {
        res.json({
            success: true,
            logs: `(Kontejneri '${name}' nuk ka log-e aktive: ${err.message})`
        });
    }
}

async function checkContainersEndpoint(req, res, next) {
    try {
        const report = await verifyAllContainers();
        res.json({ success: true, report });
    } catch (err) {
        next(err);
    }
}

function proxyToService(req, res) {
    const { name } = req.params;
    const project = getProjectByName(name);

    if (!project) {
        return res.status(404).send(`<h1>404 - Shërbimi '${name}' nuk ekziston</h1>`);
    }

    // Siguro trailing slash që skedarët relativë (CSS/JS) të zgjidhen saktë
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

    proxyReq.on('error', (err) => {
        if (!res.headersSent) {
            res.status(502).send(`
                <h2>502 Bad Gateway — '${name}' nuk po përgjigjet në ${targetHost}:${targetPort}</h2>
                <p>Statusi aktual: <b>${project.status}</b></p>
                <p>Gabimi: <code>${err.message}</code></p>
                <p>Kontrollo nëse aplikacioni dëgjon realisht në portën <code>${project.container_port}</code> (0.0.0.0).</p>
            `);
        }
    });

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