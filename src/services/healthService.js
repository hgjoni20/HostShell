const fs = require('fs');
const {
    docker,
    inspectContainerState,
    stopContainer,
    checkDockerHealth,
    CONTAINER_MAX_RESTARTS
} = require('./dockerService');
const { resolveSafeStaticDir } = require('./caddyService');
const { getAllProjects, updateProjectStatus } = require('./dbService');

let isChecking = false;

async function verifyAllContainers() {
    if (isChecking) return [];
    isChecking = true;

    const maxRestarts = Math.max(
        1,
        Number(CONTAINER_MAX_RESTARTS || process.env.CONTAINER_MAX_RESTARTS || 5)
    );

    try {
        const dockerStatus = await checkDockerHealth();
        const projects = getAllProjects();
        const report = [];

        for (const proj of projects) {
            const name = proj.general?.name;
            if (!name) continue;

            if (proj.status === 'building') {
                report.push({ name, status: 'building', hostPort: proj.hostPort });
                continue;
            }

            const computePlan = String(proj.general?.computePlan || proj.compute_plan || '').toLowerCase();
            if (computePlan === 'static') {
                let staticDirExists = false;
                try {
                    staticDirExists = fs.existsSync(resolveSafeStaticDir(name));
                } catch (_) {
                    staticDirExists = false;
                }

                let newStatus = proj.status;
                if (proj.operations?.maintenanceMode) {
                    newStatus = 'maintenance';
                } else if (proj.status === 'failed') {
                    newStatus = 'failed';
                } else {
                    newStatus = staticDirExists ? 'static' : 'missing';
                }

                if (newStatus !== proj.status) {
                    updateProjectStatus(name, newStatus, null);
                }

                report.push({
                    name,
                    status: newStatus,
                    static: true,
                    staticDirVerified: staticDirExists
                });
                continue;
            }

            if (!dockerStatus.ok) continue;

            const state = await inspectContainerState(name);
            const dockerfileExists = Boolean(proj.dockerfilePath) && fs.existsSync(proj.dockerfilePath);

            let newStatus = proj.status;
            let nextError;

            const restartCount = Number(state.restartCount || 0);
            const exceededRestarts = restartCount >= maxRestarts;
            const crashedExit =
                !state.running &&
                !state.restarting &&
                (state.oomKilled || (state.exitCode !== null && state.exitCode !== 0));

            if (proj.operations?.maintenanceMode) {
                newStatus = 'maintenance';
            } else if (!state.exists) {
                newStatus = proj.status === 'failed' ? 'failed' : 'missing';
            } else if (state.restarting && (exceededRestarts || proj.status === 'failed')) {
                // Circuit breaker: stop runaway restart loops (including legacy unless-stopped containers)
                await stopContainer(name).catch(() => {});
                newStatus = 'failed';
                nextError = `[HEALTH] Crash loop detected (${restartCount} restarts, exitCode=${state.exitCode ?? 'unknown'}). Container stopped automatically.`;
            } else if (state.restarting) {
                // Still within Docker's bounded retry window; do not mark live or force-start
                newStatus = proj.status;
            } else if (crashedExit) {
                newStatus = 'failed';
                nextError = state.oomKilled
                    ? '[HEALTH] Container terminated by OOM killer (memory limit exceeded).'
                    : `[HEALTH] Container exited unexpectedly (exitCode=${state.exitCode}, restarts=${restartCount}).`;
            } else if (state.running) {
                newStatus = 'live';
                if (proj.status !== 'live') {
                    nextError = null;
                }
            } else if (proj.status === 'live' && state.exitCode === 0 && !state.oomKilled) {
                // Auto-recover only cleanly stopped containers (e.g. after a host reboot)
                try {
                    await docker.getContainer(name).start();
                    newStatus = 'live';
                } catch (_) {
                    newStatus = 'stopped';
                }
            }

            if (newStatus !== proj.status || nextError !== undefined) {
                updateProjectStatus(name, newStatus, state.containerId, nextError);
            }

            report.push({
                name,
                status: newStatus,
                hostPort: proj.hostPort,
                internalPort: proj.networking?.internalPort,
                restarting: Boolean(state.restarting),
                restartCount,
                exitCode: state.exitCode,
                dockerfileVerified: dockerfileExists
            });
        }

        return report;
    } finally {
        isChecking = false;
    }
}

function startContainerMonitor(intervalMs = 30000) {
    setInterval(() => {
        verifyAllContainers().catch((err) =>
            console.error('[HealthMonitor] Container check failed:', err.message)
        );
    }, intervalMs);
}

module.exports = { verifyAllContainers, startContainerMonitor };