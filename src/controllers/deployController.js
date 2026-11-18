const fs = require('fs');
const path = require('path');
const { cloneRepository, BUILDS_ROOT } = require('../services/gitService');
const { buildAndRunContainer, removeContainer, getContainerLogs } = require('../services/dockerService');
const { applyCaddyRoute, removeCaddyRoute, SERVER_IP } = require('../services/caddyService');
const {
    allocateHostPort,
    upsertProject,
    getAllProjects,
    deleteProjectByName
} = require('../services/dbService');
const { verifyAllContainers } = require('../services/healthService');

async function listServices(req, res, next) {
    try {
        res.json({ success: true, services: getAllProjects() });
    } catch (err) {
        next(err);
    }
}

async function createOrDeployService(req, res, next) {
    const config = req.body;
    const serviceName = config.general.name;

    try {
        // 1. Aloko një portë unike në 127.0.0.1 për këtë projekt
        const hostPort = allocateHostPort(serviceName);

        // 2. Klonimi i kodit nga Git
        const buildDir = await cloneRepository(serviceName, config.build.repoUrl, config.build.branch);

        // 3. Ndërtimi dhe nisja e kontejnerit Docker (127.0.0.1:hostPort -> internalPort)
        const { containerId, dockerfilePath } = await buildAndRunContainer(buildDir, config, hostPort);

        // 4. Përditësimi i Caddy Reverse Proxy
        applyCaddyRoute(config, hostPort);

        // 5. Ruajtja në SQLite (tabela projects)
        const status = config.operations?.maintenanceMode ? 'maintenance' : 'live';
        const url = `http://${serviceName}.${SERVER_IP}.nip.io`;
        const now = new Date().toISOString();

        const dbRecord = {
            id: `srv-${Date.now().toString(36)}`,
            user_id: 1,
            name: serviceName,
            repo_url: config.build.repoUrl,
            branch: config.build.branch || 'main',
            dockerfile_path: dockerfilePath,
            env_json: JSON.stringify(config.environment || {}),
            container_port: Number(config.networking.internalPort),
            host_port: hostPort,
            url,
            compute_plan: config.general.computePlan || 'standard',
            maintenance_mode: config.operations?.maintenanceMode ? 1 : 0,
            container_id: containerId.slice(0, 12),
            status,
            config_json: JSON.stringify(config),
            updated_at: now
        };

        upsertProject(dbRecord);

        res.status(201).json({
            success: true,
            message: `Shërbimi '${serviceName}' u publikua me sukses në portën e brendshme ${hostPort}.`,
            service: {
                id: dbRecord.id,
                containerId: dbRecord.container_id,
                updatedAt: now,
                status,
                url,
                hostPort,
                dockerfilePath,
                ...config
            }
        });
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

        // Pastro edhe skedarët e kodit të klonuar
        const buildDir = path.join(BUILDS_ROOT, name);
        if (fs.existsSync(buildDir)) {
            fs.rmSync(buildDir, { recursive: true, force: true });
        }

        res.json({ success: true, message: `Shërbimi '${name}' u fshi plotësisht.` });
    } catch (err) {
        next(err);
    }
}

async function fetchLogs(req, res, next) {
    const { name } = req.params;
    try {
        const logs = await getContainerLogs(name, req.query.tail || 100);
        res.json({ success: true, logs });
    } catch (err) {
        next(err);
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

module.exports = {
    listServices,
    createOrDeployService,
    deleteService,
    fetchLogs,
    checkContainersEndpoint
};