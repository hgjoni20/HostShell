const fs = require('fs');
const path = require('path');
const { cloneRepository } = require('../services/gitService');
const { buildAndRunContainer, removeContainer, getContainerLogs } = require('../services/dockerService');
const { applyCaddyRoute, removeCaddyRoute } = require('../services/caddyService');

const DATA_FILE = path.resolve(__dirname, '../../data/services.json');

function readServices() {
    if (!fs.existsSync(DATA_FILE)) return [];
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}

function writeServices(list) {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(list, null, 2));
}

async function listServices(req, res, next) {
    try {
        res.json({ success: true, services: readServices() });
    } catch (err) {
        next(err);
    }
}

async function createOrDeployService(req, res, next) {
    const config = req.body;
    const serviceName = config.general.name;

    try {
        // 1. Klonimi i kodit nga Git
        const buildDir = await cloneRepository(serviceName, config.build.repoUrl, config.build.branch);

        // 2. Ndërtimi dhe nisja e kontejnerit Docker
        const containerId = await buildAndRunContainer(buildDir, config);

        // 3. Përditësimi i Caddy Reverse Proxy
        applyCaddyRoute(config);

        // 4. Ruajtja e gjendjes së shërbimit
        const services = readServices().filter(s => s.general.name !== serviceName);
        const record = {
            id: `srv-${Date.now().toString(36)}`,
            containerId: containerId.slice(0, 12),
            updatedAt: new Date().toISOString(),
            status: config.operations.maintenanceMode ? 'maintenance' : 'live',
            url: `http://${serviceName}.192.168.1.21.nip.io`,
            ...config
        };
        services.push(record);
        writeServices(services);

        res.status(201).json({
            success: true,
            message: `Shërbimi '${serviceName}' u publikua me sukses.`,
            service: record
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

        const updated = readServices().filter(s => s.general.name !== name);
        writeServices(updated);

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

module.exports = { listServices, createOrDeployService, deleteService, fetchLogs };