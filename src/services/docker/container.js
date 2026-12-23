const fs = require('fs');
const path = require('path');
const { normalizeServiceName } = require('../caddyService');
const {
    docker,
    COMPUTE_PLANS,
    buildIsolatedNetworkName,
    ensureIsolatedNetwork,
    connectContainerToNetwork,
    removeIsolatedNetwork,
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

const DEFAULT_LOG_CONFIG = Object.freeze({
    Type: 'json-file',
    Config: Object.freeze({
        'max-size': '10m',
        'max-file': '3'
    })
});

const DEFAULT_CAP_ADD = Object.freeze([
    'NET_BIND_SERVICE',
    'CHOWN',
    'SETUID',
    'SETGID',
    'DAC_OVERRIDE'
]);

const DEFAULT_SECURITY_OPT = Object.freeze([
    'no-new-privileges:true'
]);

const FORBIDDEN_HOST_PATHS = Object.freeze([
    '/',
    '/etc',
    '/etc/hostshell',
    '/proc',
    '/sys',
    '/dev',
    '/boot',
    '/root',
    '/run',
    '/var/run',
    '/usr',
    '/bin',
    '/sbin',
    '/lib',
    '/lib64',
    '/opt/hostshell',
    '/var/lib/docker',
    '/var/lib/hostshell/data',
    '/var/lib/hostshell/backups',
    '/var/lib/hostshell/services-backups'
]);

const FORBIDDEN_CONTAINER_PATHS = Object.freeze([
    '/',
    '/app',
    '/etc',
    '/proc',
    '/sys',
    '/dev',
    '/boot',
    '/root',
    '/run',
    '/var/run',
    '/usr',
    '/bin',
    '/sbin',
    '/lib',
    '/lib64'
]);

function buildLogConfig() {
    return {
        Type: DEFAULT_LOG_CONFIG.Type,
        Config: { ...DEFAULT_LOG_CONFIG.Config }
    };
}

function isPathWithinRoot(targetPath, rootPath, { allowEqual = false } = {}) {
    const rel = path.relative(rootPath, targetPath);
    if (rel === '') {
        return allowEqual;
    }
    return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveCanonicalHostPath(rawPath) {
    if (typeof rawPath !== 'string') {
        throw new Error('Refused container bind mount: host path must be a string.');
    }
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.includes(':')) {
        throw new Error('Refused container bind mount: host path contains forbidden characters.');
    }
    if (!path.isAbsolute(trimmed)) {
        throw new Error('Refused container bind mount: host path must be absolute.');
    }

    const resolved = path.resolve(trimmed);
    let current = resolved;
    const trailingSegments = [];

    while (true) {
        let stat;
        try {
            stat = fs.lstatSync(current);
        } catch (err) {
            if (err && err.code === 'ENOENT') {
                const parent = path.dirname(current);
                if (parent === current) {
                    return resolved;
                }
                trailingSegments.unshift(path.basename(current));
                current = parent;
                continue;
            }
            throw new Error(`Refused container bind mount: unable to inspect host path (${err.code || err.message}).`);
        }

        let canonicalBase;
        if (stat.isSymbolicLink()) {
            try {
                canonicalBase = fs.realpathSync(current);
            } catch (_) {
                throw new Error('Refused container bind mount: dangling or unreadable symlink detected.');
            }
        } else {
            canonicalBase = fs.realpathSync(current);
        }

        return trailingSegments.length > 0
            ? path.join(canonicalBase, ...trailingSegments)
            : canonicalBase;
    }
}

function isSensitiveHostPath(canonicalPath) {
    if (canonicalPath.toLowerCase().includes('docker.sock')) {
        return true;
    }

    for (const rawForbidden of FORBIDDEN_HOST_PATHS) {
        if (rawForbidden === '/') {
            if (canonicalPath === '/') return true;
            continue;
        }
        let canonicalForbidden = rawForbidden;
        try {
            canonicalForbidden = resolveCanonicalHostPath(rawForbidden);
        } catch (_) {
            canonicalForbidden = path.resolve(rawForbidden);
        }
        if (
            isPathWithinRoot(canonicalPath, rawForbidden, { allowEqual: true }) ||
            isPathWithinRoot(canonicalPath, canonicalForbidden, { allowEqual: true })
        ) {
            return true;
        }
    }

    return false;
}

function getAllowedMountRoots(customRoots = null) {
    const candidates = Array.isArray(customRoots) && customRoots.length > 0
        ? customRoots
        : [
            process.env.SQLITE_DATA_DIR,
            process.env.PERSISTENT_STORAGE_DIR,
            process.env.SERVICE_STORAGE_DIR,
            process.env.STORAGE_DIR,
            process.env.VOLUMES_DIR,
            path.resolve(process.cwd(), 'data', 'service-dbs'),
            path.resolve(process.cwd(), 'data', 'persistent-storage'),
            path.resolve(process.cwd(), 'data', 'volumes'),
            path.resolve(process.cwd(), 'data', 'storage'),
            '/var/lib/hostshell/service-dbs',
            '/var/lib/hostshell/persistent-storage',
            '/var/lib/hostshell/volumes',
            '/var/lib/hostshell/storage'
        ];

    const normalized = new Set();
    for (const candidate of candidates) {
        if (typeof candidate !== 'string' || !candidate.trim()) continue;
        try {
            const canonical = resolveCanonicalHostPath(candidate);
            if (!isSensitiveHostPath(canonical)) {
                normalized.add(canonical);
            }
        } catch (_) {
            // Skip invalid/unreadable root candidates
        }
    }

    return Array.from(normalized);
}

function validateHostMountPath(rawHostDir, options = {}) {
    const { userId = null, allowedMountRoots = null } = options;

    if (typeof rawHostDir !== 'string' || !rawHostDir.trim()) {
        throw new Error('Refused container bind mount: missing host directory.');
    }

    const canonicalPath = resolveCanonicalHostPath(rawHostDir);

    if (isSensitiveHostPath(canonicalPath)) {
        throw new Error(`Refused unsafe container bind mount targeting sensitive host path: "${rawHostDir}".`);
    }

    const roots = getAllowedMountRoots(allowedMountRoots);
    const matchedRoot = roots.find((root) => isPathWithinRoot(canonicalPath, root, { allowEqual: false }));
    if (!matchedRoot) {
        throw new Error(`Refused unsafe container bind mount outside approved storage directories: "${rawHostDir}".`);
    }

    // If target already exists on disk, ensure it is strictly a directory (never a socket/device/file)
    try {
        const targetStat = fs.statSync(canonicalPath);
        if (!targetStat.isDirectory()) {
            throw new Error(`Refused container bind mount: host path must be a directory ("${rawHostDir}").`);
        }
    } catch (err) {
        if (err && err.code !== 'ENOENT') {
            throw err;
        }
    }

    // Enforce owner scoping when host path uses a user-prefixed directory under the storage root
    if (userId !== undefined && userId !== null && String(userId).trim() !== '') {
        const expectedOwnerId = String(userId).trim();
        const rel = path.relative(matchedRoot, canonicalPath);
        const firstSegment = rel.split(path.sep)[0] || '';
        const ownerMatch = firstSegment.match(/^(?:user[-_]?|u[-_]?)?(\d+)$/i);
        if (ownerMatch && ownerMatch[1] !== expectedOwnerId) {
            throw new Error(
                `Refused cross-tenant container bind mount: host path "${rawHostDir}" does not belong to user "${expectedOwnerId}".`
            );
        }
    }

    return canonicalPath;
}

function validateContainerMountPath(rawContainerDir, { requireUnderApp = false } = {}) {
    if (typeof rawContainerDir !== 'string') {
        throw new Error('Refused container bind mount: container path must be a string.');
    }
    const trimmed = rawContainerDir.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed.includes(':')) {
        throw new Error('Refused container bind mount: container path contains forbidden characters.');
    }
    if (!trimmed.startsWith('/')) {
        throw new Error('Refused container bind mount: container path must be absolute.');
    }
    if (trimmed.split('/').includes('..')) {
        throw new Error('Refused container bind mount: path traversal in container path is not allowed.');
    }

    const normalized = path.posix.normalize(trimmed).replace(/\/+$/, '') || '/';

    if (requireUnderApp) {
        if (!normalized.startsWith('/app/') || normalized.length <= '/app/'.length) {
            throw new Error(`Refused container bind mount: extra bind container path must reside under /app/ ("${rawContainerDir}").`);
        }
    }

    for (const forbidden of FORBIDDEN_CONTAINER_PATHS) {
        if (forbidden === '/' || forbidden === '/app') {
            if (normalized === forbidden) {
                throw new Error(`Refused container bind mount targeting protected container path: "${rawContainerDir}".`);
            }
            continue;
        }
        if (normalized === forbidden || normalized.startsWith(`${forbidden}/`)) {
            throw new Error(`Refused container bind mount targeting protected container path: "${rawContainerDir}".`);
        }
    }

    return normalized;
}

function buildPersistentBinds(config = {}, options = {}) {
    const { database, persistentStorage } = config;
    const bindsByContainerDir = new Map();
    const mountOpts = {
        userId: options.userId ?? config.userId ?? null,
        allowedMountRoots: options.allowedMountRoots ?? null
    };

    if (database?.engine === 'sqlite' && (database.mountHostDir || database.mountContainerDir)) {
        const safeHostDir = validateHostMountPath(database.mountHostDir, mountOpts);
        const safeContainerDir = validateContainerMountPath(database.mountContainerDir, { requireUnderApp: false });
        bindsByContainerDir.set(
            safeContainerDir,
            `${safeHostDir}:${safeContainerDir}:rw`
        );
    }

    const baseMount = persistentStorage?.baseMount;
    if (baseMount && (baseMount.hostDir || baseMount.containerDir)) {
        const safeHostDir = validateHostMountPath(baseMount.hostDir, mountOpts);
        const safeContainerDir = validateContainerMountPath(baseMount.containerDir, { requireUnderApp: false });
        if (!bindsByContainerDir.has(safeContainerDir)) {
            bindsByContainerDir.set(
                safeContainerDir,
                `${safeHostDir}:${safeContainerDir}:rw`
            );
        }
    }

    for (const mount of persistentStorage?.extraBinds || []) {
        if (!mount?.hostDir || !mount?.containerDir) continue;
        try {
            const safeHostDir = validateHostMountPath(mount.hostDir, mountOpts);
            const safeContainerDir = validateContainerMountPath(mount.containerDir, { requireUnderApp: true });
            if (!bindsByContainerDir.has(safeContainerDir)) {
                bindsByContainerDir.set(safeContainerDir, `${safeHostDir}:${safeContainerDir}:rw`);
            }
        } catch (_) {
            continue;
        }
    }

    return Array.from(bindsByContainerDir.values());
}

function buildContainerHostConfig({ config = {}, hostPort, dockerNetwork = null }) {
    const general = config.general || {};
    const networking = config.networking || {};
    const planKey = String(general.computePlan || 'standard').trim().toLowerCase();
    const plan = COMPUTE_PLANS[planKey] || COMPUTE_PLANS.standard;
    const internalPortStr = `${networking.internalPort}/tcp`;

    const hostConfig = {
        PortBindings: {
            [internalPortStr]: [{ HostIp: '127.0.0.1', HostPort: String(hostPort) }]
        },
        RestartPolicy: { Name: 'no' },
        Memory: plan.memoryBytes,
        MemorySwap: plan.memoryBytes,
        NanoCpus: plan.nanoCpus,
        PidsLimit: plan.pidsLimit || 128,
        CapDrop: ['ALL'],
        CapAdd: [...DEFAULT_CAP_ADD],
        SecurityOpt: [...DEFAULT_SECURITY_OPT],
        LogConfig: buildLogConfig()
    };

    const persistentBinds = buildPersistentBinds(config, { userId: config.userId ?? null });
    if (persistentBinds.length > 0) {
        hostConfig.Binds = [...persistentBinds];
    }

    if (dockerNetwork) {
        hostConfig.NetworkMode = dockerNetwork;
    }

    return hostConfig;
}

function resolveManagedDbContainerName(database) {
    if (database?.engine === 'postgres') {
        return (process.env.POSTGRES_CONTAINER || 'hostshell-postgres').trim();
    }
    if (database?.engine === 'mysql') {
        return (process.env.MYSQL_CONTAINER || 'hostshell-mysql').trim();
    }
    return null;
}

async function tagImageAsPrevious(sourceImageRef, imageRepo, onRaw = () => {}) {
    if (!sourceImageRef || !imageRepo) return false;
    try {
        const img = docker.getImage(sourceImageRef);
        await img.inspect();
        await img.tag({ repo: imageRepo, tag: 'previous' });
        onRaw(`Tagged previous working image as ${imageRepo}:previous`);
        return true;
    } catch (_) {
        return false;
    }
}

function captureContainerSnapshot(info, containerName, previousImageTag) {
    const cfg = info?.Config || {};
    const hostCfg = info?.HostConfig || {};

    return {
        Image: previousImageTag,
        name: containerName,
        Tty: cfg.Tty ?? true,
        Env: Array.isArray(cfg.Env) ? [...cfg.Env] : [],
        Labels: {
            ...(cfg.Labels || {}),
            'minipaas.managed': 'true',
            'minipaas.service': containerName
        },
        ExposedPorts: cfg.ExposedPorts ? { ...cfg.ExposedPorts } : undefined,
        HostConfig: {
            PortBindings: hostCfg.PortBindings ? { ...hostCfg.PortBindings } : undefined,
            Binds: Array.isArray(hostCfg.Binds) ? [...hostCfg.Binds] : undefined,
            NetworkMode: hostCfg.NetworkMode || undefined,
            RestartPolicy: { Name: 'unless-stopped' },
            Memory: hostCfg.Memory || undefined,
            MemorySwap: hostCfg.MemorySwap || undefined,
            NanoCpus: hostCfg.NanoCpus || undefined,
            PidsLimit: hostCfg.PidsLimit || undefined,
            CapDrop: Array.isArray(hostCfg.CapDrop) ? [...hostCfg.CapDrop] : undefined,
            CapAdd: Array.isArray(hostCfg.CapAdd) ? [...hostCfg.CapAdd] : undefined,
            SecurityOpt: Array.isArray(hostCfg.SecurityOpt) ? [...hostCfg.SecurityOpt] : undefined,
            LogConfig: hostCfg.LogConfig?.Type
                ? {
                    Type: hostCfg.LogConfig.Type,
                    Config: hostCfg.LogConfig.Config ? { ...hostCfg.LogConfig.Config } : {}
                }
                : buildLogConfig()
        }
    };
}

async function rollbackToPreviousContainer(containerName, previousSnapshot, imageRepo, callbacks = {}) {
    const onStep = callbacks.onStep || (() => {});
    const onRaw = callbacks.onRaw || (() => {});
    const managedDbContainer = callbacks.managedDbContainer || null;

    onStep('ROLLBACK', 'New container failed startup; rolling back to previous working version...');
    onRaw(`[ROLLBACK] Removing failed container "${containerName}"...`);

    const failed = docker.getContainer(containerName);
    await failed.stop({ t: 5 }).catch(() => {});
    await failed.remove({ force: true }).catch(() => {});

    const netMode = previousSnapshot?.HostConfig?.NetworkMode;
    if (netMode && (netMode.startsWith('hs-s-') || netMode.startsWith('hs-u-'))) {
        await ensureIsolatedNetwork(netMode, onRaw, { enableIcc: Boolean(managedDbContainer) });
        if (managedDbContainer) {
            await connectContainerToNetwork(netMode, managedDbContainer, onRaw);
        }
    }

    onRaw(`[ROLLBACK] Recreating "${containerName}" from ${previousSnapshot.Image}...`);
    const restored = await docker.createContainer(previousSnapshot);
    await restored.start();

    // Restore :latest pointer back to the working :previous image
    try {
        await docker.getImage(previousSnapshot.Image).tag({ repo: imageRepo, tag: 'latest' });
    } catch (_) {}

    onStep('ROLLBACK', `Automatic rollback complete. Previous version restored (ID: ${restored.id.slice(0, 12)}).`);
    onRaw(`[ROLLBACK] Container "${containerName}" is back online.`);

    return { containerId: restored.id, rolledBack: true };
}

async function buildAndRunContainer(buildDir, config, hostPort, callbacks = {}) {
    const onStep = callbacks.onStep || (() => {});
    const onRaw = callbacks.onRaw || (() => {});
    const allowReplaceUnmanaged = Boolean(callbacks.allowReplaceUnmanaged);
    const generateDockerfileFn = callbacks.generateDockerfileFn || generateDockerfile;
    const runDockerBuildFn = callbacks.runDockerBuildFn || runDockerBuild;
    const verifyStability = Boolean(callbacks.verifyStability);

    const { general, networking, environment, database } = config;
    const containerName = normalizeServiceName(general.name);
    const imagePrefix = (process.env.IMAGE_PREFIX || 'minipaas').trim() || 'minipaas';
    const imageRepo = `${imagePrefix}/${containerName}`;
    const imageTag = `${imageRepo}:latest`;
    const previousImageTag = `${imageRepo}:previous`;

    // 1. Inspect existing container & tag its working image as :previous BEFORE building
    let existingContainer = null;
    let previousSnapshot = null;

    try {
        const candidate = docker.getContainer(containerName);
        const info = await candidate.inspect();
        const isManaged = info?.Config?.Labels?.['minipaas.managed'] === 'true';
        if (!isManaged && !allowReplaceUnmanaged) {
            throw new Error(`Container name "${containerName}" conflicts with an unmanaged host container.`);
        }
        existingContainer = candidate;

        if (isManaged && info?.State?.Running) {
            const sourceImage = info.Image || imageTag;
            const tagged = await tagImageAsPrevious(sourceImage, imageRepo, onRaw);
            if (tagged) {
                previousSnapshot = captureContainerSnapshot(info, containerName, previousImageTag);
            }
        }
    } catch (err) {
        if (err.statusCode !== 404) {
            throw err;
        }
    }

    const dockerfilePath = generateDockerfileFn(buildDir, config, onStep);

    onStep('BUILD', 'Building container image...');
    await runDockerBuildFn(imageTag, buildDir, onRaw, general.computePlan, dockerfilePath);
    onStep('BUILD', 'Container image built successfully.');

    onStep('DEPLOY', `Starting container on internal port ${networking.internalPort}...`);

    // 2. Stop & remove existing container before starting the new one
    if (existingContainer) {
        await existingContainer.stop().catch(() => {});
        await existingContainer.remove({ force: true }).catch(() => {});
    }

    // Keep PORT last so user env cannot break port mapping
    const mergedEnv = {
        ...(environment || {}),
        PORT: String(networking.internalPort)
    };
    const envArray = Object.entries(mergedEnv).map(([k, v]) => `${k}=${v}`);
    const internalPortStr = `${networking.internalPort}/tcp`;

    const managedDbContainer = resolveManagedDbContainerName(database);
    let dockerNetwork = null;

    if (managedDbContainer) {
        // Isolate each DB-backed service on its own per-service network and attach only its DB container
        const serviceIsolatedName = buildIsolatedNetworkName({
            serviceName: containerName,
            userId: config.userId,
            forcePerService: true
        });
        dockerNetwork = await ensureIsolatedNetwork(serviceIsolatedName, onRaw, { enableIcc: true });
        await connectContainerToNetwork(dockerNetwork, managedDbContainer, onRaw);
    } else {
        const isolatedName = buildIsolatedNetworkName({
            serviceName: containerName,
            userId: config.userId
        });
        dockerNetwork = isolatedName
            ? await ensureIsolatedNetwork(isolatedName, onRaw, { enableIcc: false })
            : await resolveDockerNetwork(onRaw);
    }

    const hostConfig = buildContainerHostConfig({
        config,
        hostPort,
        dockerNetwork
    });

    if (hostConfig.Binds && hostConfig.Binds.length > 0) {
        onStep('DEPLOY', `Mounted persistent storage (${hostConfig.Binds.length} volume${hostConfig.Binds.length > 1 ? 's' : ''}).`);
    }

    let container;
    try {
        container = await docker.createContainer({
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

        // 3. Verify startup stability and automatically roll back if the new container crashes
        if (verifyStability) {
            const stability = await waitForContainerStability(containerName, {
                stabilityMs: callbacks.stabilityMs,
                pollIntervalMs: callbacks.pollIntervalMs
            });

            if (!stability.stable) {
                const crashReason = `Container exited during startup stability check (status: ${stability.state.status}, exitCode: ${stability.state.exitCode}).`;
                throw new Error(crashReason);
            }
        }
    } catch (deployErr) {
        if (previousSnapshot) {
            await rollbackToPreviousContainer(containerName, previousSnapshot, imageRepo, {
                onStep,
                onRaw,
                managedDbContainer
            });
            const rollbackErr = new Error(
                `Deployment failed (${deployErr.message}). Automatic rollback restored the previous working version.`
            );
            rollbackErr.rolledBack = true;
            rollbackErr.deploymentStatus = 'FAILED';
            rollbackErr.cause = deployErr;
            throw rollbackErr;
        }
        throw deployErr;
    }

    if (PRUNE_ON_DEPLOY) {
        pruneDockerArtifacts({ onRaw, includeOrphanNetworks: false }).catch(() => {});
    }

    return { containerId: container.id, dockerfilePath, rolledBack: false };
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

async function setContainerRestartPolicy(serviceName, policyName = 'unless-stopped') {
    const container = docker.getContainer(normalizeServiceName(serviceName));
    await container.update({
        RestartPolicy: { Name: policyName }
    });
    return { updated: true, policy: policyName };
}

async function waitForContainerStability(serviceName, options = {}) {
    const stabilityMs =
        Number.isFinite(Number(options.stabilityMs)) && Number(options.stabilityMs) >= 0
            ? Number(options.stabilityMs)
            : STARTUP_STABILITY_MS;
    const pollIntervalMs = Math.max(50, Number(options.pollIntervalMs) || 500);
    const inspectFn = options.inspectFn || inspectContainerState;
    const stopFn = options.stopFn || stopContainer;
    const promoteRestartPolicy = options.promoteRestartPolicy !== false;
    const targetRestartPolicy = options.restartPolicy || 'unless-stopped';
    const setRestartPolicyFn =
        options.setRestartPolicyFn || (!options.inspectFn ? setContainerRestartPolicy : null);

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
            if (promoteRestartPolicy && typeof setRestartPolicyFn === 'function') {
                await setRestartPolicyFn(serviceName, targetRestartPolicy);
            }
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

async function renameServiceImage(oldServiceName, newServiceName) {
    const oldName = normalizeServiceName(oldServiceName);
    const newName = normalizeServiceName(newServiceName);
    if (!oldName || !newName || oldName === newName) return false;

    const imagePrefix = (process.env.IMAGE_PREFIX || 'minipaas').trim() || 'minipaas';
    const oldRepo = `${imagePrefix}/${oldName}`;
    const newRepo = `${imagePrefix}/${newName}`;
    const oldTag = `${oldRepo}:latest`;

    const image = docker.getImage(oldTag);
    try {
        await image.inspect();
    } catch (err) {
        if (err.statusCode === 404) return false;
        throw err;
    }

    await image.tag({ repo: newRepo, tag: 'latest' });
    await image.remove({ force: false }).catch(() => {});
    return true;
}

async function removeContainer(serviceName, options = {}) {
    const onRaw = typeof options.onRaw === 'function' ? options.onRaw : () => {};
    const containerName = normalizeServiceName(serviceName);
    const container = docker.getContainer(containerName);

    const candidateNetworks = new Set();

    // Inspect attached networks before removing the container
    try {
        const info = await container.inspect();
        const attachedNets = Object.keys(info?.NetworkSettings?.Networks || {});
        for (const netName of attachedNets) {
            candidateNetworks.add(netName);
        }
    } catch (_) {
        // Container may already be absent; fall back to deterministic isolated network names
    }

    const expectedIsolatedNet = buildIsolatedNetworkName({
        serviceName: containerName,
        userId: options.userId
    });
    if (expectedIsolatedNet) {
        candidateNetworks.add(expectedIsolatedNet);
    }

    const perServiceNet = buildIsolatedNetworkName({
        serviceName: containerName,
        userId: options.userId,
        forcePerService: true
    });
    if (perServiceNet) {
        candidateNetworks.add(perServiceNet);
    }

    await container.stop().catch(() => {});
    await container.remove({ force: true }).catch(() => {});
    await removeServiceImage(serviceName);

    // Delete only isolated managed networks that have no remaining non-DB containers
    for (const netName of candidateNetworks) {
        await removeIsolatedNetwork(netName, onRaw).catch(() => {});
    }
}

module.exports = {
    CONTAINER_HEALTH_MAX_ATTEMPTS,
    CONTAINER_MAX_RESTARTS,
    STARTUP_STABILITY_MS,
    DEFAULT_LOG_CONFIG,
    DEFAULT_CAP_ADD,
    DEFAULT_SECURITY_OPT,
    FORBIDDEN_HOST_PATHS,
    FORBIDDEN_CONTAINER_PATHS,
    buildLogConfig,
    getAllowedMountRoots,
    validateHostMountPath,
    validateContainerMountPath,
    buildPersistentBinds,
    buildContainerHostConfig,
    captureContainerSnapshot,
    tagImageAsPrevious,
    rollbackToPreviousContainer,
    buildAndRunContainer,
    inspectContainerState,
    setContainerRestartPolicy,
    waitForContainerStability,
    stopContainer,
    restartContainer,
    renameContainer,
    renameServiceImage,
    removeContainer
};