const crypto = require('crypto');
const Docker = require('dockerode');
const {
    CADDY_IN_DOCKER,
    CADDY_CONTAINER
} = require('../caddyService');

const docker = new Docker({ socketPath: '/var/run/docker.sock' });

const COMPUTE_PLANS = {
    micro: { memoryBytes: 256 * 1024 * 1024, nanoCpus: 500000000, pidsLimit: 128 },
    standard: { memoryBytes: 512 * 1024 * 1024, nanoCpus: 1000000000, pidsLimit: 256 },
    pro: { memoryBytes: 1024 * 1024 * 1024, nanoCpus: 2000000000, pidsLimit: 512 }
};

function sanitizeDockerNetworkName(raw) {
    const cleaned = String(raw || '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return cleaned.slice(0, 60) || 'minipaas-iso';
}

function buildIsolatedNetworkName({ serviceName, userId }) {
    const mode = String(process.env.DOCKER_NETWORK_ISOLATION || 'per-service').trim().toLowerCase();
    if (mode === 'off' || mode === 'shared') {
        return null;
    }
    if (mode === 'per-user' && userId !== undefined && userId !== null) {
        const hash = crypto.createHash('sha256').update(String(userId)).digest('hex').slice(0, 10);
        return sanitizeDockerNetworkName(`hs-u-${hash}`);
    }
    const slug = sanitizeDockerNetworkName(serviceName || 'svc');
    return sanitizeDockerNetworkName(`hs-s-${slug}`);
}

async function ensureIsolatedNetwork(networkName, onRaw = () => {}) {
    if (!networkName) return null;

    const existing = await docker.listNetworks({ filters: { name: [networkName] } });
    if (Array.isArray(existing) && existing.some((n) => n.Name === networkName)) {
        return networkName;
    }

    await docker.createNetwork({
        Name: networkName,
        Driver: 'bridge',
        Options: {
            'com.docker.network.bridge.enable_icc': 'false'
        },
        Labels: {
            'minipaas.managed': 'true',
            'minipaas.isolated': 'true'
        }
    });
    onRaw(`Created isolated Docker network: ${networkName}`);
    return networkName;
}

async function removeIsolatedNetwork(networkName, onRaw = () => {}) {
    if (!networkName || typeof networkName !== 'string') return false;

    const networks = await docker.listNetworks({ filters: { name: [networkName] } });
    const match = Array.isArray(networks)
        ? networks.find((n) => n.Name === networkName)
        : null;

    if (!match) return false;

    const network = docker.getNetwork(match.Id);
    let details;
    try {
        details = await network.inspect();
    } catch (err) {
        if (err && (err.statusCode === 404 || /not found/i.test(err.message || ''))) {
            return false;
        }
        throw err;
    }

    const labels = details?.Labels || {};
    if (labels['minipaas.isolated'] !== 'true') {
        return false;
    }

    const attachedContainers = Object.keys(details?.Containers || {});
    if (attachedContainers.length > 0) {
        return false;
    }

    try {
        await network.remove();
        onRaw(`Removed isolated Docker network: ${networkName}`);
        return true;
    } catch (err) {
        if (err && (err.statusCode === 404 || /not found/i.test(err.message || ''))) {
            return false;
        }
        throw err;
    }
}

async function cleanupOrphanIsolatedNetworks(onRaw = () => {}) {
    const networks = await docker.listNetworks({
        filters: { label: ['minipaas.isolated=true'] }
    });
    if (!Array.isArray(networks) || networks.length === 0) return 0;

    let removedCount = 0;
    for (const netSummary of networks) {
        const network = docker.getNetwork(netSummary.Id);
        let details;
        try {
            details = await network.inspect();
        } catch (err) {
            if (err && (err.statusCode === 404 || /not found/i.test(err.message || ''))) {
                continue;
            }
            throw err;
        }

        const attached = Object.keys(details?.Containers || {});
        if (attached.length > 0) continue;

        try {
            await network.remove();
            onRaw(`[CLEANUP] Removed orphan isolated network: ${details.Name || netSummary.Name}`);
            removedCount++;
        } catch (err) {
            if (!err || (err.statusCode !== 404 && !/not found/i.test(err.message || ''))) {
                throw err;
            }
        }
    }

    return removedCount;
}

async function checkDockerHealth() {
    try {
        const version = await docker.version();
        return { ok: true, version: version.Version };
    } catch (err) {
        return {
            ok: false,
            error: `Docker Engine is unreachable (/var/run/docker.sock): ${err.message}`
        };
    }
}

async function resolveDockerNetwork(onRaw = () => {}) {
    if (process.env.DOCKER_NETWORK && process.env.DOCKER_NETWORK.trim()) {
        return process.env.DOCKER_NETWORK.trim();
    }

    if (!CADDY_IN_DOCKER) {
        return null;
    }

    try {
        const caddyInfo = await docker.getContainer(CADDY_CONTAINER).inspect();
        const networks = Object.keys(caddyInfo?.NetworkSettings?.Networks || {});
        if (networks.length > 0) {
            const preferred = networks.find((n) => n.includes('paas')) || networks[0];
            onRaw(`Detected Caddy Docker network: ${preferred}`);
            return preferred;
        }
    } catch (err) {
        onRaw(`Could not inspect '${CADDY_CONTAINER}' network (${err.message}); falling back to 'paas-net'.`);
    }

    return 'paas-net';
}

module.exports = {
    docker,
    COMPUTE_PLANS,
    buildIsolatedNetworkName,
    ensureIsolatedNetwork,
    removeIsolatedNetwork,
    cleanupOrphanIsolatedNetworks,
    checkDockerHealth,
    resolveDockerNetwork
};