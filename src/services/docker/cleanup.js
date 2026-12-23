const { execFile } = require('child_process');
const { promisify } = require('util');
const { normalizeServiceName } = require('../caddyService');
const { cleanupOrphanIsolatedNetworks } = require('./client');
const { buildDockerCliEnv } = require('./builder');

const execFileAsync = promisify(execFile);

const PRUNE_ON_DEPLOY = process.env.DOCKER_PRUNE_ON_DEPLOY !== 'false';
const CACHE_MAX_AGE_HOURS = Math.max(1, Number(process.env.DOCKER_BUILD_CACHE_MAX_AGE_HOURS || 24));
const CACHE_KEEP_STORAGE = (process.env.DOCKER_BUILD_CACHE_KEEP_STORAGE || '2GB').trim();
const PRUNE_INTERVAL_HOURS = Math.max(1, Number(process.env.DOCKER_PRUNE_INTERVAL_HOURS || 12));
const PRUNE_TIMEOUT_MS = Number(process.env.DOCKER_PRUNE_TIMEOUT_MS || 60 * 1000);

let isPruneRunning = false;
let cleanupTimer = null;

function formatSummaryLine(stdout) {
    const lines = String(stdout || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    return lines[lines.length - 1] || 'done';
}

async function pruneDockerArtifacts(options = {}) {
    if (isPruneRunning) {
        return { skipped: true, reason: 'already_running' };
    }

    const onRaw = typeof options.onRaw === 'function' ? options.onRaw : () => {};
    const maxAgeHours = Math.max(1, Number(options.maxAgeHours || CACHE_MAX_AGE_HOURS));
    const keepStorage = String(options.keepStorage || CACHE_KEEP_STORAGE).trim();
    const dockerEnv = buildDockerCliEnv();

    isPruneRunning = true;
    const result = {
        skipped: false,
        images: null,
        buildCache: null,
        orphanNetworks: 0
    };

    try {
        // 1. Remove untagged (<none>:<none>) dangling images only
        try {
            const { stdout } = await execFileAsync(
                'docker',
                ['image', 'prune', '--force'],
                { timeout: PRUNE_TIMEOUT_MS, env: dockerEnv }
            );
            result.images = formatSummaryLine(stdout);
            onRaw(`[CLEANUP] Dangling images: ${result.images}`);
        } catch (err) {
            onRaw(`[CLEANUP] Image prune skipped: ${err.stderr?.trim() || err.message}`);
        }

        // 2. Prune build cache older than retention window while keeping recent cache budget
        const cacheArgs = [
            'builder', 'prune', '--force',
            '--filter', `until=${maxAgeHours}h`
        ];
        if (keepStorage) {
            cacheArgs.push('--keep-storage', keepStorage);
        }

        try {
            const { stdout } = await execFileAsync('docker', cacheArgs, {
                timeout: PRUNE_TIMEOUT_MS,
                env: dockerEnv
            });
            result.buildCache = formatSummaryLine(stdout);
            onRaw(`[CLEANUP] Build cache: ${result.buildCache}`);
        } catch (err) {
            // Fallback for older Docker daemons that do not support --keep-storage
            if (keepStorage) {
                try {
                    const { stdout } = await execFileAsync(
                        'docker',
                        ['builder', 'prune', '--force', '--filter', `until=${maxAgeHours}h`],
                        { timeout: PRUNE_TIMEOUT_MS, env: dockerEnv }
                    );
                    result.buildCache = formatSummaryLine(stdout);
                    onRaw(`[CLEANUP] Build cache: ${result.buildCache}`);
                } catch (fallbackErr) {
                    onRaw(`[CLEANUP] Build cache prune skipped: ${fallbackErr.stderr?.trim() || fallbackErr.message}`);
                }
            } else {
                onRaw(`[CLEANUP] Build cache prune skipped: ${err.stderr?.trim() || err.message}`);
            }
        }

        // 3. Remove unused managed isolated networks (minipaas.isolated=true)
        if (options.includeOrphanNetworks !== false) {
            try {
                const removed = await cleanupOrphanIsolatedNetworks(onRaw);
                result.orphanNetworks = removed;
                if (removed > 0) {
                    onRaw(`[CLEANUP] Orphan isolated networks removed: ${removed}`);
                }
            } catch (err) {
                onRaw(`[CLEANUP] Orphan network cleanup skipped: ${err.message}`);
            }
        }

        return result;
    } finally {
        isPruneRunning = false;
    }
}

async function removeServiceImage(serviceName) {
    const cleanName = normalizeServiceName(serviceName);
    if (!cleanName) return;
    const prefix = (process.env.IMAGE_PREFIX || 'minipaas').trim() || 'minipaas';
    const imageTag = `${prefix}/${cleanName}:latest`;

    await execFileAsync('docker', ['rmi', '--force', imageTag], {
        timeout: 20000,
        env: buildDockerCliEnv()
    }).catch(() => {});
}

function startDockerCleanupScheduler() {
    if (cleanupTimer) return;
    const intervalMs = PRUNE_INTERVAL_HOURS * 60 * 60 * 1000;

    cleanupTimer = setInterval(() => {
        pruneDockerArtifacts({
            onRaw: (line) => console.log(line)
        }).catch(() => {});
    }, intervalMs);

    if (typeof cleanupTimer.unref === 'function') {
        cleanupTimer.unref();
    }

    console.log(
        `[DOCKER] Cleanup scheduler active (every ${PRUNE_INTERVAL_HOURS}h, cache TTL ${CACHE_MAX_AGE_HOURS}h, keep ${CACHE_KEEP_STORAGE})`
    );
}

module.exports = {
    PRUNE_ON_DEPLOY,
    pruneDockerArtifacts,
    removeServiceImage,
    startDockerCleanupScheduler
};