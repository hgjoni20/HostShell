const { normalizeServiceName } = require('../caddyService');
const {
    docker,
    COMPUTE_PLANS,
    buildIsolatedNetworkName,
    ensureIsolatedNetwork,
    resolveDockerNetwork
} = require('./client');
const { generateDockerfile, runDockerBuild } = require('./builder');
const { PRUNE_ON_DEPLOY, pruneDockerArtifacts, removeServiceImage } = require('./cleanup');

async function buildAndRunContainer(buildDir, config, hostPort, callbacks = {}) {
    const onStep = callbacks.onStep || (() => {});
    const onRaw = callbacks.onRaw || (() => {});
    const allowReplaceUnmanaged = Boolean(callbacks.allowReplaceUnmanaged);

    const { general, networking, environment, database } = config;
    const containerName = normalizeServiceName(general.name);
    const imagePrefix = (process.env.IMAGE_PREFIX || 'minipaas').trim() || 'minipaas';
    const imageTag = `${imagePrefix}/${containerName}:latest`;
    const plan = COMPUTE_PLANS[general.computePlan] || COMPUTE_PLANS.standard;

    const dockerfilePath = generateDockerfile(buildDir, config, onStep);

    onStep('BUILD', 'Building container image...');
    await runDockerBuild(imageTag, buildDir, onRaw, general.computePlan);
    onStep('BUILD', 'Container image built successfully.');

    onStep('DEPLOY', `Starting container on internal port ${networking.internalPort}...`);

    // Prevent overwriting an unrelated container running on the host
    try {
        const existing = docker.getContainer(containerName);
        const info = await existing.inspect();
        const isManaged = info?.Config?.Labels?.['minipaas.managed'] === 'true';
        if (!isManaged && !allowReplaceUnmanaged) {
            throw new Error(`Container name "${containerName}" conflicts with an unmanaged host container.`);
        }
        await existing.stop().catch(() => {});
        await existing.remove({ force: true }).catch(() => {});
    } catch (err) {
        if (err.statusCode !== 404) {
            throw err;
        }
    }

    // Keep PORT last so user env cannot break port mapping
    const mergedEnv = {
        ...(environment || {}),
        PORT: String(networking.internalPort)
    };
    const envArray = Object.entries(mergedEnv).map(([k, v]) => `${k}=${v}`);
    const internalPortStr = `${networking.internalPort}/tcp`;

    const needsManagedDbNetwork = database?.engine === 'postgres' || database?.engine === 'mysql';
    let dockerNetwork = null;

    if (needsManagedDbNetwork) {
        dockerNetwork = await resolveDockerNetwork(onRaw);
        if (!dockerNetwork) {
            dockerNetwork = (process.env.DOCKER_NETWORK && process.env.DOCKER_NETWORK.trim()) || 'paas-net';
            onRaw(`Managed database (${database.engine}) requires Docker network; attaching to "${dockerNetwork}".`);
        }
    } else {
        const isolatedName = buildIsolatedNetworkName({
            serviceName: containerName,
            userId: config.userId
        });
        dockerNetwork = isolatedName
            ? await ensureIsolatedNetwork(isolatedName, onRaw)
            : await resolveDockerNetwork(onRaw);
    }

    const hostConfig = {
        PortBindings: {
            [internalPortStr]: [{ HostIp: '127.0.0.1', HostPort: String(hostPort) }]
        },
        RestartPolicy: { Name: 'unless-stopped' },
        Memory: plan.memoryBytes,
        MemorySwap: plan.memoryBytes,
        NanoCpus: plan.nanoCpus,
        PidsLimit: 128,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true']
    };

    if (database?.engine === 'sqlite' && database.mountHostDir && database.mountContainerDir) {
        hostConfig.Binds = [
            ...(hostConfig.Binds || []),
            `${database.mountHostDir}:${database.mountContainerDir}:rw`
        ];
        onStep('DEPLOY', `Mounting persistent SQLite storage at ${database.mountContainerDir}...`);
    }

    if (dockerNetwork) {
        hostConfig.NetworkMode = dockerNetwork;
    }

    const container = await docker.createContainer({
        Image: imageTag,
        name: containerName,
        Tty: true,
        Env: envArray,
        Labels: {
            'minipaas.managed': 'true',
            'minipaas.service': containerName
        },
        ExposedPorts: { [internalPortStr]: {} },
        HostConfig: hostConfig
    });

    await container.start();
    onStep('DEPLOY', `Container started (ID: ${container.id.slice(0, 12)}).`);

    if (PRUNE_ON_DEPLOY) {
        pruneDockerArtifacts({ onRaw }).catch(() => {});
    }

    return { containerId: container.id, dockerfilePath };
}

async function inspectContainerState(serviceName) {
    try {
        const container = docker.getContainer(normalizeServiceName(serviceName));
        const info = await container.inspect();
        return {
            exists: true,
            running: info.State.Running,
            exitCode: info.State.ExitCode,
            status: info.State.Status,
            containerId: info.Id.slice(0, 12)
        };
    } catch (_) {
        return { exists: false, running: false, exitCode: null, status: 'missing', containerId: null };
    }
}

async function restartContainer(serviceName) {
    const container = docker.getContainer(normalizeServiceName(serviceName));
    await container.restart();
}

async function renameContainer(oldServiceName, newServiceName) {
    const oldName = normalizeServiceName(oldServiceName);
    const newName = normalizeServiceName(newServiceName);
    if (!oldName || !newName || oldName === newName) return;

    try {
        const container = docker.getContainer(oldName);
        await container.rename({ name: newName });
    } catch (err) {
        if (err.statusCode !== 404) {
            throw err;
        }
    }
}

async function removeContainer(serviceName) {
    const container = docker.getContainer(normalizeServiceName(serviceName));
    await container.stop().catch(() => {});
    await container.remove({ force: true }).catch(() => {});
    await removeServiceImage(serviceName);
}

module.exports = {
    buildAndRunContainer,
    inspectContainerState,
    restartContainer,
    renameContainer,
    removeContainer
};