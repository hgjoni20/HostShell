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

const parsedMaxAttempts = Number(
    process.env.CONTAINER_HEALTH_MAX_ATTEMPTS ?? process.env.CONTAINER_MAX_RESTARTS
);
const CONTAINER_HEALTH_MAX_ATTEMPTS =
    Number.isFinite(parsedMaxAttempts) && parsedMaxAttempts >= 1
        ? Math.floor(parsedMaxAttempts)
        : 5;
const CONTAINER_MAX_RESTARTS = CONTAINER_HEALTH_MAX_ATTEMPTS;

const parsedStabilityMs = Number(process.env.CONTAINER_STARTUP_STABILITY_MS);
const STARTUP_STABILITY_MS =
    Number.isFinite(parsedStabilityMs) && parsedStabilityMs >= 0
        ? Math.floor(parsedStabilityMs)
        : 2000;

function buildPersistentBinds(config = {}) {
    const { database, persistentStorage } = config;
    const bindsByContainerDir = new Map();

    if (database?.engine === 'sqlite' && database.mountHostDir && database.mountContainerDir) {
        bindsByContainerDir.set(
            database.mountContainerDir,
            `${database.mountHostDir}:${database.mountContainerDir}:rw`
        );
    }

    const baseMount = persistentStorage?.baseMount;
    if (baseMount?.hostDir && baseMount?.containerDir && !bindsByContainerDir.has(baseMount.containerDir)) {
        bindsByContainerDir.set(
            baseMount.containerDir,
            `${baseMount.hostDir}:${baseMount.containerDir}:rw`
        );
    }

    for (const mount of persistentStorage?.extraBinds || []) {
        if (!mount?.hostDir || !mount?.containerDir) continue;
        const containerDir = String(mount.containerDir).replace(/\/+$/, '');
        // Never allow binding directly onto / or /app (would shadow source code)
        if (!containerDir.startsWith('/app/') || containerDir.includes('..')) {
            continue;
        }
        if (!bindsByContainerDir.has(containerDir)) {
            bindsByContainerDir.set(containerDir, `${mount.hostDir}:${containerDir}:rw`);
        }
    }

    return Array.from(bindsByContainerDir.values());
}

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
        RestartPolicy: { Name: 'no' },
        Memory: plan.memoryBytes,
        MemorySwap: plan.memoryBytes,
        NanoCpus: plan.nanoCpus,
        PidsLimit: 128,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true']
    };

    const persistentBinds = buildPersistentBinds(config);
    if (persistentBinds.length > 0) {
        hostConfig.Binds = [...(hostConfig.Binds || []), ...persistentBinds];
        onStep('DEPLOY', `Mounted persistent storage (${persistentBinds.length} volume${persistentBinds.length > 1 ? 's' : ''}).`);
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
        const state = info.State || {};
        const restartCount = Number(info.RestartCount || 0);
        const restarting = Boolean(state.Restarting) || state.Status === 'restarting';

        return {
            exists: true,
            running: Boolean(state.Running) && !restarting,
            restarting,
            restartCount,
            exitCode: state.ExitCode ?? null,
            oomKilled: Boolean(state.OOMKilled),
            status: state.Status || 'unknown',
            stateError: state.Error || '',
            startedAt: state.StartedAt || null,
            finishedAt: state.FinishedAt || null,
            containerId: info.Id ? info.Id.slice(0, 12) : null
        };
    } catch (_) {
        return {
            exists: false,
            running: false,
            restarting: false,
            restartCount: 0,
            exitCode: null,
            oomKilled: false,
            status: 'missing',
            stateError: '',
            startedAt: null,
            finishedAt: null,
            containerId: null
        };
    }
}

async function stopContainer(serviceName) {
    const container = docker.getContainer(normalizeServiceName(serviceName));
    await container.stop({ t: 5 }).catch(() => {});
}

async function waitForContainerStability(serviceName, options = {}) {
    const stabilityMs =
        Number.isFinite(Number(options.stabilityMs)) && Number(options.stabilityMs) >= 0
            ? Number(options.stabilityMs)
            : STARTUP_STABILITY_MS;
    const pollIntervalMs = Math.max(50, Number(options.pollIntervalMs) || 500);
    const inspectFn = options.inspectFn || inspectContainerState;
    const stopFn = options.stopFn || stopContainer;

    const deadline = Date.now() + stabilityMs;
    let state = await inspectFn(serviceName);

    while (true) {
        const crashed =
            !state.exists ||
            state.restarting ||
            state.restartCount > 0 ||
            state.oomKilled ||
            !state.running ||
            state.status === 'exited' ||
            state.status === 'dead';

        if (crashed) {
            if (state.exists && (state.restarting || state.running)) {
                await stopFn(serviceName).catch(() => {});
            }
            return { stable: false, state };
        }

        if (Date.now() >= deadline) {
            return { stable: true, state };
        }

        const remaining = Math.max(10, deadline - Date.now());
        await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
        state = await inspectFn(serviceName);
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
    CONTAINER_HEALTH_MAX_ATTEMPTS,
    CONTAINER_MAX_RESTARTS,
    STARTUP_STABILITY_MS,
    buildPersistentBinds,
    buildAndRunContainer,
    inspectContainerState,
    waitForContainerStability,
    stopContainer,
    restartContainer,
    renameContainer,
    removeContainer
};