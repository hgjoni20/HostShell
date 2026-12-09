const {
    checkDockerHealth,
    inspectContainerState,
    getContainerLogs
} = require('../../services/dockerService');
const {
    getProjectsByUser,
    getProjectByName,
    getProjectByNameForUser
} = require('../../services/dbService');
const { verifyAllContainers } = require('../../services/healthService');
const { SERVICE_SLUG_REGEX } = require('./helpers');

async function systemStatus(req, res) {
    const docker = await checkDockerHealth();
    const baseDomain = String(process.env.BASE_DOMAIN || process.env.CADDY_BASE_DOMAIN || '').trim();
    res.json({
        success: true,
        docker: { ok: docker.ok },
        baseDomain
    });
}

async function listServices(req, res, next) {
    try {
        res.json({ success: true, services: getProjectsByUser(req.user.id) });
    } catch (err) {
        next(err);
    }
}

async function checkServiceNameAvailability(req, res, next) {
    try {
        const candidate = String(req.query?.name || '').trim().toLowerCase();
        if (!SERVICE_SLUG_REGEX.test(candidate)) {
            return res.json({
                success: true,
                available: false,
                reason: 'Use 2–50 lowercase letters, digits, or hyphens.'
            });
        }

        const existing = getProjectByName(candidate);
        res.json({
            success: true,
            available: !existing,
            reason: existing ? `Project name "${candidate}" is already taken.` : null
        });
    } catch (err) {
        next(err);
    }
}

async function fetchBuildLogs(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }
        res.json({
            success: true,
            status: project.status,
            lastError: project.last_error,
            logs: project.build_logs || ''
        });
    } catch (err) {
        next(err);
    }
}

async function fetchLogs(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }

        if (project.compute_plan === 'static') {
            return res.status(400).json({
                success: false,
                error: `Static service "${name}" does not have a runtime container.`
            });
        }

        const state = await inspectContainerState(name);
        if (!state.exists) {
            return res.json({
                success: true,
                running: false,
                containerStatus: 'missing',
                logs: '',
                message: `No container exists yet for "${name}".`,
                fetchedAt: new Date().toISOString()
            });
        }

        const logs = await getContainerLogs(name, req.query.tail || 200);
        res.json({
            success: true,
            running: state.running,
            containerStatus: state.status,
            exitCode: state.exitCode,
            logs,
            fetchedAt: new Date().toISOString()
        });
    } catch (err) {
        console.error(`[CONTAINER_LOGS:${name}]`, err.message);
        res.status(500).json({
            success: false,
            error: `Failed to read container logs for "${name}".`
        });
    }
}

async function checkContainersEndpoint(req, res, next) {
    try {
        const report = await verifyAllContainers();
        const ownedNames = new Set(getProjectsByUser(req.user.id).map((p) => p.general?.name));
        res.json({
            success: true,
            report: report.filter((item) => ownedNames.has(item.name))
        });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    systemStatus,
    listServices,
    checkServiceNameAvailability,
    fetchBuildLogs,
    fetchLogs,
    checkContainersEndpoint
};