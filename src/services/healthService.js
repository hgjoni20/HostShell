const fs = require('fs');
const { docker, inspectContainerState, checkDockerHealth } = require('./dockerService');
const { getAllProjects, updateProjectStatus } = require('./dbService');

async function verifyAllContainers() {
    const dockerStatus = await checkDockerHealth();
    if (!dockerStatus.ok) return [];

    const projects = getAllProjects();
    const report = [];

    for (const proj of projects) {
        const name = proj.general.name;

        // Mos ndërhy tek projektet që po ndërtohen aktualisht
        if (proj.status === 'building') {
            report.push({ name, status: 'building', hostPort: proj.hostPort });
            continue;
        }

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
            internalPort: proj.networking.internalPort,
            dockerfileVerified: dockerfileExists
        });
    }

    return report;
}

function startContainerMonitor(intervalMs = 30000) {
    setInterval(() => {
        verifyAllContainers().catch(err =>
            console.error('[CheckContainer] Gabim gjatë kontrollit:', err.message)
        );
    }, intervalMs);
}

module.exports = { verifyAllContainers, startContainerMonitor };