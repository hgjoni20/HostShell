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

function getManagedDbContainerNames() {
    return new Set(
        [
            (process.env.POSTGRES_CONTAINER || 'hostshell-postgres').trim(),
            (process.env.MYSQL_CONTAINER || 'hostshell-mysql').trim()
        ].filter(Boolean)
    );
}

function countNonManagedDbContainers(containersMap) {
    const dbNames = getManagedDbContainerNames();
    return Object.values(containersMap || {}).filter(
        (entry) => !dbNames.has(entry?.Name)
    ).length;
}

async function disconnectManagedDbFromNetwork(network, containersMap, onRaw = () => {}) {
    const dbNames = getManagedDbContainerNames();
    for (const [containerId, entry] of Object.entries(containersMap || {})) {
        if (!dbNames.has(entry?.Name)) continue;
        try {
            await network.disconnect({ Container: entry.Name || containerId, Force: true });
            onRaw(`Detached '${entry.Name || containerId}' from isolated network.`);
        } catch (err) {
            if (!err || (err.statusCode !== 404 && !/is not connected|not found/i.test(err.message || ''))) {
                throw err;
            }
        }
    }
}

function sanitizeDockerNetworkName(raw) {
    const cleaned = String(raw || '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return cleaned.slice(0, 60) || 'minipaas-iso';
}

function buildIsolatedNetworkName({ serviceName, userId, forcePerService = false }) {
    if (forcePerService) {
        const slug = sanitizeDockerNetworkName(serviceName || 'svc');
        return sanitizeDockerNetworkName(`hs-s-${slug}`);
    }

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

async function ensureIsolatedNetwork(networkName, onRaw = () => {}, options = {}) {
    if (!networkName) return null;

    const enableIcc = Boolean(options.enableIcc);
    const desiredIcc = enableIcc ? 'true' : 'false';

    const existing = await docker.listNetworks({ filters: { name: [networkName] } });
    const match = Array.isArray(existing)
        ? existing.find((n) => n.Name === networkName)
        : null;

    if (match) {
        if (enableIcc && match.Id) {
            try {
                const net = docker.getNetwork(match.Id);
                const details = await net.inspect();
                const currentIcc = details?.Options?.['com.docker.network.bridge.enable_icc'];
                const nonDbCount = countNonManagedDbContainers(details?.Containers);
                if (currentIcc === 'false' && nonDbCount === 0) {
                    await disconnectManagedDbFromNetwork(net, details?.Containers, onRaw);
                    await net.remove();
                    onRaw(`Recreated isolated Docker network '${networkName}' with ICC enabled for managed DB link.`);
                } else {
                    return networkName;
                }
            } catch (_) {
                return networkName;
            }
        } else {
            return networkName;
        }
    }

    await docker.createNetwork({
        Name: networkName,
        Driver: 'bridge',
        Options: {
            'com.docker.network.bridge.enable_icc': desiredIcc
        },
        Labels: {
            'minipaas.managed': 'true',
            'minipaas.isolated': 'true'
        }
    });
    onRaw(`Created isolated Docker network: ${networkName} (icc=${desiredIcc})`);
    return networkName;
}

async function connectContainerToNetwork(networkName, containerName, onRaw = () => {}) {
    if (!networkName || !containerName) return false;

    const network = docker.getNetwork(networkName);
    try {
        const details = await network.inspect();
        const attached = Object.values(details?.Containers || {});
        if (attached.some((c) => c?.Name === containerName)) {
            return true;
        }
    } catch (_) {
        // Proceed to connect attempt directly if inspect is unavailable
    }

    try {
        await network.connect({ Container: containerName });
        onRaw(`Attached '${containerName}' to isolated network '${networkName}'.`);
        return true;
    } catch (err) {
        if (err && /already exists in network/i.test(err.message || '')) {
            return true;
        }
        onRaw(`Failed to attach '${containerName}' to '${networkName}': ${err.message}`);
        throw err;
    }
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

    if (countNonManagedDbContainers(details?.Containers) > 0) {
        return false;
    }

    await disconnectManagedDbFromNetwork(network, details?.Containers, onRaw);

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

        if (countNonManagedDbContainers(details?.Containers) > 0) continue;

        await disconnectManagedDbFromNetwork(network, details?.Containers, onRaw);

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
    getManagedDbContainerNames,
    buildIsolatedNetworkName,
    ensureIsolatedNetwork,
    connectContainerToNetwork,
    removeIsolatedNetwork,
    cleanupOrphanIsolatedNetworks,
    checkDockerHealth,
    resolveDockerNetwork
};