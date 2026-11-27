const fs = require('fs');
const { docker, inspectContainerState, checkDockerHealth } = require('./dockerService');
const { resolveSafeStaticDir } = require('./caddyService');
const { getAllProjects, updateProjectStatus } = require('./dbService');

let isChecking = false;

async function verifyAllContainers() {
    if (isChecking) return [];
    isChecking = true;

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

            if (proj.operations?.maintenanceMode) {
                newStatus = 'maintenance';
            } else if (!state.exists) {
                newStatus = proj.status === 'failed' ? 'failed' : 'missing';
            } else if (state.running) {
                newStatus = 'live';
            } else if (proj.status !== 'failed') {
                try {
                    await docker.getContainer(name).start();
                    newStatus = 'live';
                } catch (_) {
                    newStatus = 'stopped';
                }
            }

            if (newStatus !== proj.status) {
                updateProjectStatus(name, newStatus, state.containerId);
            }

            report.push({
                name,
                status: newStatus,
                hostPort: proj.hostPort,
                internalPort: proj.networking?.internalPort,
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