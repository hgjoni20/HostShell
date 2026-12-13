const fs = require('fs');
const http = require('http');
const {
    waitForContainerStability,
    stopContainer,
    restartContainer,
    getContainerLogs,
    CONTAINER_HEALTH_MAX_ATTEMPTS
} = require('../dockerService');
const { normalizeServiceName } = require('../caddyService');

const IS_IN_DOCKER = fs.existsSync('/.dockerenv');
const HTTP_HEALTH_TIMEOUT_MS = Number(process.env.HTTP_HEALTH_TIMEOUT_MS || 3000);
const HTTP_HEALTH_SUB_RETRIES = 3;

function extractAppLogLines(rawLogs, maxLines = 15) {
    if (!rawLogs || typeof rawLogs !== 'string') return [];
    const cleaned = rawLogs.replace(/\x1b\[[0-9;]*m/g, '');
    const lines = cleaned
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => line.trim().length > 0);
    return lines.slice(-maxLines);
}

function probeHttpEndpoint(hostname, port, targetPath, timeoutMs = HTTP_HEALTH_TIMEOUT_MS) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (result) => {
            if (settled) return;
            settled = true;
            resolve(result);
        };

        const req = http.request(
            {
                hostname,
                port,
                path: targetPath,
                method: 'GET',
                timeout: timeoutMs,
                headers: {
                    'User-Agent': 'HostShell-HealthCheck/1.0',
                    Connection: 'close'
                }
            },
            (res) => {
                res.resume();
                done({ reachable: true, statusCode: res.statusCode || 0 });
            }
        );

        req.on('timeout', () => {
            req.destroy();
            done({ reachable: false, error: 'timeout' });
        });

        req.on('error', (err) => {
            done({ reachable: false, error: err.code || err.message });
        });

        req.end();
    });
}

async function verifyHttpHealthCheck(serviceName, config, hostPort) {
    const rawPath = String(config.deploy?.healthCheckPath || '/').trim();
    const healthPath = rawPath.startsWith('/') ? rawPath : '/';
    const isCustomPath = healthPath !== '/';
    const safeName = normalizeServiceName(serviceName);
    const internalPort = Number(config.networking?.internalPort || 3000);

    const targets = [];
    if (Number.isFinite(Number(hostPort)) && Number(hostPort) > 0) {
        targets.push({ hostname: '127.0.0.1', port: Number(hostPort) });
    }
    if (safeName && Number.isFinite(internalPort) && internalPort > 0) {
        targets.push({ hostname: safeName, port: internalPort });
    }

    let lastError = 'unreachable';

    for (let retry = 0; retry < HTTP_HEALTH_SUB_RETRIES; retry++) {
        for (const target of targets) {
            const res = await probeHttpEndpoint(target.hostname, target.port, healthPath);
            if (res.reachable) {
                const statusCode = res.statusCode;
                const healthy = isCustomPath
                    ? statusCode >= 200 && statusCode < 400
                    : statusCode >= 100 && statusCode < 500;

                return {
                    ok: healthy,
                    reached: true,
                    statusCode,
                    path: healthPath,
                    error: healthy ? null : `HTTP ${statusCode}`
                };
            }
            lastError = res.error || 'unreachable';
        }

        if (retry < HTTP_HEALTH_SUB_RETRIES - 1) {
            await new Promise((r) => setTimeout(r, 1000));
        }
    }

    // When HostShell itself runs inside a container on a different bridge network than an isolated app container
    if (IS_IN_DOCKER) {
        return {
            ok: true,
            reached: false,
            skipped: true,
            statusCode: null,
            path: healthPath,
            error: lastError
        };
    }

    return {
        ok: false,
        reached: false,
        statusCode: null,
        path: healthPath,
        error: lastError
    };
}

async function runStartupHealthCheck(serviceName, config, hostPort, logger, deps = {}) {
    const waitStabilityFn = deps.waitForContainerStability || waitForContainerStability;
    const stopFn = deps.stopContainer || stopContainer;
    const restartFn = deps.restartContainer || restartContainer;
    const getLogsFn = deps.getContainerLogs || getContainerLogs;
    const verifyHttpFn = deps.verifyHttpHealthCheck || verifyHttpHealthCheck;

    const healthCheckPath = config.deploy?.healthCheckPath || '/';
    const maxHealthAttempts = Math.max(
        1,
        Number(deps.maxHealthAttempts ?? CONTAINER_HEALTH_MAX_ATTEMPTS ?? 5)
    );
    let healthPassed = false;
    let lastStabilityState = null;
    let lastProbeFailure = null;
    let needsRestart = false;

    for (let attempt = 1; attempt <= maxHealthAttempts; attempt++) {
        logger.step('HEALTH', `Running startup health check (${attempt}/${maxHealthAttempts}) on ${healthCheckPath}...`);

        if (attempt > 1 && needsRestart) {
            await restartFn(serviceName);
        }

        const stability = await waitStabilityFn(serviceName);
        lastStabilityState = stability.state || {};

        if (stability.stable) {
            needsRestart = false;
            const probe = await verifyHttpFn(serviceName, config, hostPort);
            if (probe.ok) {
                healthPassed = true;
                const probeNote = probe.skipped
                    ? 'process stable (HTTP probe skipped across isolated bridge)'
                    : `HTTP ${probe.statusCode} on ${probe.path}`;
                logger.step('HEALTH', `Startup health check passed on attempt ${attempt}/${maxHealthAttempts} (${probeNote}).`);
                break;
            }
            lastProbeFailure = probe.reached
                ? `HTTP ${probe.statusCode} on ${probe.path}`
                : `${probe.path} unreachable (${probe.error})`;
        } else {
            needsRestart = true;
            lastProbeFailure = `container crashed (exitCode=${lastStabilityState.exitCode ?? 'unknown'})`;
        }

        let attemptLogs = '';
        try {
            attemptLogs = await getLogsFn(serviceName, 25);
        } catch (_) {}

        if (attemptLogs && attemptLogs.trim()) {
            logger.internal(`--- App output (attempt ${attempt}/${maxHealthAttempts}) ---\n${attemptLogs.trim()}`);
        }

        if (attempt < maxHealthAttempts) {
            const retryAction = needsRestart
                ? 'Restarting container...'
                : 'Container is still running; waiting to re-probe...';
            logger.step(
                'HEALTH',
                `Attempt ${attempt}/${maxHealthAttempts} failed (${lastProbeFailure}). ${retryAction}`
            );
        }
    }

    if (!healthPassed) {
        await stopFn(serviceName).catch(() => {});

        let finalCrashLogs = '';
        try {
            finalCrashLogs = await getLogsFn(serviceName, 50);
        } catch (_) {}

        const st = lastStabilityState || {};
        const reasonDetail = lastProbeFailure || `status=${st.status || 'exited'}, exitCode=${st.exitCode ?? 'unknown'}`;
        const summary = `Container failed startup health check after ${maxHealthAttempts}/${maxHealthAttempts} attempts (${reasonDetail}${st.oomKilled ? ', OOMKilled=true' : ''}). Deployment aborted.`;

        const snippetLines = extractAppLogLines(finalCrashLogs, 15);
        if (snippetLines.length > 0) {
            logger.step('HEALTH', 'Last application logs before aborting deployment:');
            for (const line of snippetLines) {
                logger.step('APP', line);
            }
        }

        const err = new Error(summary);
        err.rawOutput = finalCrashLogs && finalCrashLogs.trim()
            ? `${summary}\n\n--- Application Logs ---\n${finalCrashLogs.trim()}`
            : summary;
        throw err;
    }
}

module.exports = {
    extractAppLogLines,
    probeHttpEndpoint,
    verifyHttpHealthCheck,
    runStartupHealthCheck
};