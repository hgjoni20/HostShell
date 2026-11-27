const Docker = require('dockerode');
const {
    CADDY_IN_DOCKER,
    CADDY_CONTAINER
} = require('../caddyService');

const docker = new Docker({ socketPath: '/var/run/docker.sock' });

const COMPUTE_PLANS = {
    micro: { memoryBytes: 256 * 1024 * 1024, nanoCpus: 500000000 },
    standard: { memoryBytes: 512 * 1024 * 1024, nanoCpus: 1000000000 },
    pro: { memoryBytes: 1024 * 1024 * 1024, nanoCpus: 2000000000 }
};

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
    checkDockerHealth,
    resolveDockerNetwork
};