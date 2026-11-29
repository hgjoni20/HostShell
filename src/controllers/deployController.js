const fs = require('fs');
const { resolveSafeBuildDir } = require('../services/gitService');
const {
    checkDockerHealth,
    inspectContainerState,
    restartContainer,
    removeContainer,
    getContainerLogs
} = require('../services/dockerService');
const {
    applyCaddyRoute,
    removeCaddyRoute,
    resolveSafeStaticDir
} = require('../services/caddyService');
const {
    prepareDeploymentAtomic,
    getProjectsByUser,
    getProjectByNameForUser,
    updateProjectStatus,
    updateProjectMaintenance,
    deleteProjectByNameForUser
} = require('../services/dbService');
const { verifyAllContainers } = require('../services/healthService');
const { clearStaticPreviewCache } = require('../services/staticService');
const {
    activeDeploys,
    buildPrimaryServiceUrl,
    runDeployPipeline
} = require('../services/deployPipelineService');
const { proxyToService } = require('../services/proxyService');

async function systemStatus(req, res) {
    const docker = await checkDockerHealth();
    res.json({
        success: true,
        docker: { ok: docker.ok }
    });
}

async function listServices(req, res, next) {
    try {
        res.json({ success: true, services: getProjectsByUser(req.user.id) });
    } catch (err) {
        next(err);
    }
}

async function createOrDeployService(req, res, next) {
    const config = req.body;
    const serviceName = config.general.name;
    const userId = req.user.id;
    const computePlan = config.general.computePlan || 'standard';

    if (activeDeploys.has(serviceName)) {
        return res.status(409).json({
            success: false,
            error: `A deployment is already in progress for "${serviceName}".`
        });
    }

    activeDeploys.add(serviceName);

    try {
        const url = buildPrimaryServiceUrl(serviceName, config.networking, computePlan);
        const now = new Date().toISOString();

        const { hostPort, dbRecord, existed } = prepareDeploymentAtomic(
            serviceName,
            userId,
            (allocatedPort) => ({
                id: `srv-${Date.now().toString(36)}`,
                user_id: userId,
                name: serviceName,
                repo_url: config.build.repoUrl,
                branch: config.build.branch || 'main',
                dockerfile_path: '',
                env_json: JSON.stringify(config.environment || {}),
                container_port: Number(config.networking.internalPort || 80),
                host_port: allocatedPort,
                url,
                compute_plan: computePlan,
                maintenance_mode: config.operations?.maintenanceMode ? 1 : 0,
                container_id: null,
                status: 'building',
                config_json: JSON.stringify(config),
                build_logs: '',
                last_error: null,
                updated_at: now
            }),
            { isStatic: computePlan === 'static' }
        );

        setImmediate(() => runDeployPipeline(serviceName, config, hostPort, existed));

        res.status(202).json({
            success: true,
            message: `Deployment started for "${serviceName}".`,
            service: {
                id: dbRecord.id,
                status: 'building',
                url,
                previewUrl: `/preview/${serviceName}/`,
                updatedAt: now
            }
        });
    } catch (err) {
        activeDeploys.delete(serviceName);
        next(err);
    }
}

async function restartService(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }
        if (project.compute_plan === 'static') {
            return res.status(400).json({ success: false, error: `Static service "${name}" does not use a runtime container.` });
        }
        await restartContainer(name);
        updateProjectStatus(name, 'live');
        res.json({ success: true, message: `Service "${name}" restarted.` });
    } catch (err) {
        next(err);
    }
}

async function setMaintenanceMode(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }

        if (activeDeploys.has(name)) {
            return res.status(409).json({
                success: false,
                error: `Cannot toggle maintenance mode for "${name}" while a deployment is in progress.`
            });
        }

        if (typeof req.body?.maintenanceMode !== 'boolean') {
            return res.status(400).json({
                success: false,
                error: 'Field "maintenanceMode" must be a boolean.'
            });
        }

        const enabled = req.body.maintenanceMode;

        let config;
        try {
            config = JSON.parse(project.config_json || '{}');
        } catch (_) {
            config = {};
        }

        config.general = {
            ...(config.general || {}),
            name: project.name,
            computePlan: project.compute_plan || config.general?.computePlan || 'standard'
        };
        config.networking = {
            ...(config.networking || {}),
            internalPort: project.container_port || config.networking?.internalPort || 3000
        };
        config.operations = {
            ...(config.operations || {}),
            maintenanceMode: enabled
        };

        const caddyResult = await applyCaddyRoute(config, project.host_port);
        updateProjectMaintenance(name, req.user.id, enabled, JSON.stringify(config));

        res.json({
            success: true,
            maintenanceMode: enabled,
            caddyApplied: Boolean(caddyResult?.applied),
            message: `Maintenance mode ${enabled ? 'enabled' : 'disabled'} for "${name}".`
        });
    } catch (err) {
        next(err);
    }
}

async function deleteService(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }

        if (activeDeploys.has(name)) {
            return res.status(409).json({
                success: false,
                error: `Cannot delete "${name}" while a deployment is in progress.`
            });
        }

        if (project.compute_plan !== 'static') {
            await removeContainer(name);
        }

        await removeCaddyRoute(name);
        deleteProjectByNameForUser(name, req.user.id);
        clearStaticPreviewCache(name);

        const buildDir = resolveSafeBuildDir(name);
        await fs.promises.rm(buildDir, { recursive: true, force: true });

        const staticDir = resolveSafeStaticDir(name);
        await fs.promises.rm(staticDir, { recursive: true, force: true });

        res.json({ success: true, message: `Service "${name}" deleted successfully.` });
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
    createOrDeployService,
    restartService,
    setMaintenanceMode,
    deleteService,
    fetchBuildLogs,
    fetchLogs,
    checkContainersEndpoint,
    proxyToService
};