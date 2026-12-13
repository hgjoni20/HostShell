const fs = require('fs');
const path = require('path');
const { resolveSafeBuildDir } = require('../../services/gitService');
const {
    restartContainer,
    renameContainer,
    renameServiceImage,
    removeContainer
} = require('../../services/dockerService');
const {
    applyCaddyRoute,
    renameCaddyRoute,
    removeCaddyRoute,
    resolveSafeStaticDir
} = require('../../services/caddyService');
const {
    getProjectByName,
    getProjectByNameForUser,
    findProjectByCustomDomain,
    updateProjectStatus,
    updateProjectMaintenance,
    updateProjectSettings,
    renameProjectAtomic,
    deleteProjectByNameForUser
} = require('../../services/dbService');
const {
    SQLITE_CONTAINER_DIR,
    resolveSafeSqliteServiceDir,
    removeSqliteServiceDir,
    dropProvisionedDatabase
} = require('../../services/dbProvisionService');
const { clearStaticPreviewCache } = require('../../services/staticService');
const {
    activeDeploys,
    buildPrimaryServiceUrl
} = require('../../services/deployPipelineService');
const {
    SERVICE_SLUG_REGEX,
    MASKED_SECRET_VALUE,
    sanitizeHealthCheckPath,
    renameDirIfExists,
    resolveProvisionedDbIdentity
} = require('./helpers');

const SQLITE_BACKUP_EXT_RE = /\.(db|sqlite|sqlite3)$/i;

function resolveProjectSqliteBackupFile(serviceName, project) {
    if (!project || project.db_engine !== 'sqlite') {
        return null;
    }

    const serviceDir = resolveSafeSqliteServiceDir(serviceName);
    if (!fs.existsSync(serviceDir)) {
        return null;
    }

    const resolvedDir = fs.realpathSync(serviceDir);
    let candidatePath = null;

    if (project.db_storage_path) {
        const candidate = path.resolve(String(project.db_storage_path));
        if (fs.existsSync(candidate) && SQLITE_BACKUP_EXT_RE.test(candidate)) {
            candidatePath = candidate;
        }
    }

    if (!candidatePath) {
        const entries = fs.readdirSync(serviceDir, { withFileTypes: true });
        const match = entries.find((entry) => entry.isFile() && SQLITE_BACKUP_EXT_RE.test(entry.name));
        if (match) {
            candidatePath = path.join(serviceDir, match.name);
        }
    }

    if (!candidatePath) {
        return null;
    }

    const realFile = fs.realpathSync(candidatePath);
    if (!realFile.startsWith(resolvedDir + path.sep)) {
        return null;
    }

    return {
        realFile,
        fileName: path.basename(realFile)
    };
}

async function downloadSqliteBackup(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }

        const backupFile = resolveProjectSqliteBackupFile(name, project);
        if (!backupFile) {
            return res.status(404).json({
                success: false,
                error: `No embedded SQLite database (.db / .sqlite) found for "${name}".`
            });
        }

        const stat = await fs.promises.stat(backupFile.realFile);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Content-Disposition', `attachment; filename="${backupFile.fileName}"`);

        const stream = fs.createReadStream(backupFile.realFile);
        stream.on('error', (err) => {
            if (!res.headersSent) next(err);
            else res.destroy(err);
        });
        stream.pipe(res);
    } catch (err) {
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

async function updateServiceSettings(req, res, next) {
    const { name } = req.params;
    try {
        const project = getProjectByNameForUser(name, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${name}" not found.` });
        }

        if (activeDeploys.has(name)) {
            return res.status(409).json({
                success: false,
                error: `Cannot update settings for "${name}" while a deployment is in progress.`
            });
        }

        let existingConfig = {};
        try {
            existingConfig = JSON.parse(project.config_json || '{}');
        } catch (_) {}

        let existingEnv = {};
        try {
            existingEnv = JSON.parse(project.env_json || '{}');
        } catch (_) {}
        if (Object.keys(existingEnv).length === 0 && existingConfig.environment && typeof existingConfig.environment === 'object') {
            existingEnv = existingConfig.environment;
        }

        const computePlan = project.compute_plan || existingConfig.general?.computePlan || 'standard';
        const isStatic = computePlan === 'static';

        const { build, deploy, networking, environment } = req.body;

        const nextConfig = {
            ...existingConfig,
            general: {
                ...(existingConfig.general || {}),
                name: project.name,
                computePlan
            },
            build: {
                ...(existingConfig.build || {}),
                repoUrl: project.repo_url || existingConfig.build?.repoUrl || '',
                branch: project.branch || existingConfig.build?.branch || 'main'
            },
            deploy: {
                ...(existingConfig.deploy || {})
            },
            networking: {
                ...(existingConfig.networking || {}),
                internalPort: project.container_port || existingConfig.networking?.internalPort || (isStatic ? 80 : 3000)
            },
            operations: {
                ...(existingConfig.operations || {}),
                maintenanceMode: Boolean(project.maintenance_mode)
            },
            environment: { ...existingEnv }
        };

        if (build) {
            if (build.repoUrl !== undefined) nextConfig.build.repoUrl = build.repoUrl;
            if (build.branch !== undefined) nextConfig.build.branch = build.branch;
            if (build.rootDirectory !== undefined) nextConfig.build.rootDirectory = build.rootDirectory;
            if (build.buildCommand !== undefined) nextConfig.build.buildCommand = build.buildCommand;
            if (build.publishDirectory !== undefined) {
                nextConfig.build.publishDirectory = build.publishDirectory;
                nextConfig.deploy.publishDirectory = build.publishDirectory;
            }
        }

        if (deploy) {
            if (deploy.preDeployCommand !== undefined) {
                nextConfig.deploy.preDeployCommand = deploy.preDeployCommand;
            }
            if (deploy.healthCheckPath !== undefined && !isStatic) {
                nextConfig.deploy.healthCheckPath = sanitizeHealthCheckPath(deploy.healthCheckPath);
            }
            if (deploy.startCommand !== undefined) {
                if (!isStatic && !deploy.startCommand) {
                    return res.status(400).json({
                        success: false,
                        error: 'deploy.startCommand is required for container services.'
                    });
                }
                nextConfig.deploy.startCommand = deploy.startCommand;
            }
        }

        const prevCustomDomain = String(existingConfig.networking?.customDomain || '').trim().toLowerCase();
        if (networking) {
            if (networking.internalPort !== undefined && !isStatic) {
                nextConfig.networking.internalPort = networking.internalPort;
            }
            if (networking.customDomain !== undefined) {
                nextConfig.networking.customDomain = networking.customDomain;
            }
        }

        const nextCustomDomain = String(nextConfig.networking.customDomain || '').trim().toLowerCase();
        if (nextCustomDomain) {
            const domainOwner = findProjectByCustomDomain(nextCustomDomain, name);
            if (domainOwner) {
                return res.status(409).json({
                    success: false,
                    error: `Custom domain "${nextCustomDomain}" is already in use by another project.`
                });
            }
        }

        if (environment) {
            const mergedEnv = {};
            for (const [k, rawVal] of Object.entries(environment)) {
                const valStr = String(rawVal ?? '');
                const keepExisting =
                    (valStr === MASKED_SECRET_VALUE || valStr === '') &&
                    Object.prototype.hasOwnProperty.call(existingEnv, k);
                mergedEnv[k] = keepExisting ? existingEnv[k] : valStr;
            }
            nextConfig.environment = mergedEnv;
        }

        const nextUrl = buildPrimaryServiceUrl(name, nextConfig.networking, computePlan);
        let caddyApplied = false;

        // If customDomain changed, sync Caddy immediately without breaking the current container's live port
        if (prevCustomDomain !== nextCustomDomain) {
            const liveCaddyConfig = {
                ...nextConfig,
                networking: {
                    ...nextConfig.networking,
                    internalPort: project.container_port || (isStatic ? 80 : 3000)
                }
            };
            const caddyResult = await applyCaddyRoute(liveCaddyConfig, project.host_port);
            caddyApplied = Boolean(caddyResult?.applied);
        }

        const { updatedAt } = updateProjectSettings(name, req.user.id, {
            repoUrl: nextConfig.build.repoUrl,
            branch: nextConfig.build.branch || 'main',
            envJson: JSON.stringify(nextConfig.environment || {}),
            containerPort: isStatic ? null : Number(nextConfig.networking.internalPort || 3000),
            url: nextUrl,
            configJson: JSON.stringify(nextConfig)
        });

        res.json({
            success: true,
            redeployRequired: true,
            caddyApplied,
            updatedAt,
            message: caddyApplied
                ? `Settings saved and Caddy domains updated for "${name}". Run Manual Deploy to apply runtime changes.`
                : `Settings saved for "${name}". Run Manual Deploy to apply changes to the running service.`
        });
    } catch (err) {
        next(err);
    }
}

async function renameService(req, res, next) {
    const oldName = req.params.name;
    const newName = String(req.body?.newName || '').trim().toLowerCase();

    if (!SERVICE_SLUG_REGEX.test(newName)) {
        return res.status(400).json({
            success: false,
            error: 'Invalid project name. Use 2–50 lowercase letters, digits, and hyphens.'
        });
    }

    if (oldName === newName) {
        return res.status(400).json({
            success: false,
            error: 'New project name must be different from the current name.'
        });
    }

    if (activeDeploys.has(oldName) || activeDeploys.has(newName)) {
        return res.status(409).json({
            success: false,
            error: `Cannot rename "${oldName}" while a deployment is in progress.`
        });
    }

    activeDeploys.add(oldName);
    activeDeploys.add(newName);

    try {
        const project = getProjectByNameForUser(oldName, req.user.id);
        if (!project) {
            return res.status(404).json({ success: false, error: `Service "${oldName}" not found.` });
        }

        if (getProjectByName(newName)) {
            return res.status(409).json({
                success: false,
                error: `Project name "${newName}" is already in use.`
            });
        }

        let config = {};
        try {
            config = JSON.parse(project.config_json || '{}');
        } catch (_) {}

        const computePlan = project.compute_plan || config.general?.computePlan || 'standard';
        const isStatic = computePlan === 'static';

        config.general = {
            ...(config.general || {}),
            name: newName,
            computePlan
        };

        let nextDbStoragePath = null;
        if (!isStatic) {
            const oldSqliteDir = resolveSafeSqliteServiceDir(oldName);
            const newSqliteDir = resolveSafeSqliteServiceDir(newName);
            await renameDirIfExists(oldSqliteDir, newSqliteDir);

            if (project.db_engine === 'sqlite' && project.db_storage_path) {
                const dbFileName = path.basename(project.db_storage_path);
                nextDbStoragePath = path.join(newSqliteDir, dbFileName);
                config.database = {
                    ...(config.database || {}),
                    engine: 'sqlite',
                    mountHostDir: newSqliteDir,
                    mountContainerDir: SQLITE_CONTAINER_DIR,
                    containerFilePath: `${SQLITE_CONTAINER_DIR}/${dbFileName}`
                };
            }
        }

        const nextUrl = buildPrimaryServiceUrl(newName, config.networking || {}, computePlan);

        const { updatedAt } = renameProjectAtomic(oldName, newName, req.user.id, {
            url: nextUrl,
            configJson: JSON.stringify(config),
            dbStoragePath: nextDbStoragePath
        });

        await renameDirIfExists(resolveSafeBuildDir(oldName), resolveSafeBuildDir(newName));
        await renameDirIfExists(resolveSafeStaticDir(oldName), resolveSafeStaticDir(newName));
        clearStaticPreviewCache(oldName);
        clearStaticPreviewCache(newName);

        if (!isStatic) {
            await renameContainer(oldName, newName).catch(() => {});
            await renameServiceImage(oldName, newName).catch(() => {});
        }

        const caddyResult = await renameCaddyRoute(oldName, config, project.host_port);

        res.json({
            success: true,
            oldName,
            newName,
            url: nextUrl,
            previewUrl: `/preview/${newName}/`,
            caddyApplied: Boolean(caddyResult?.applied),
            updatedAt,
            message: !isStatic
                ? `Renamed to "${newName}". Run Manual Deploy to re-attach persistent storage.`
                : `Project renamed from "${oldName}" to "${newName}".`
        });
    } catch (err) {
        next(err);
    } finally {
        activeDeploys.delete(oldName);
        activeDeploys.delete(newName);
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

        if (project.db_engine === 'postgres' || project.db_engine === 'mysql') {
            const dbIdentity = resolveProvisionedDbIdentity(project, req.user.id);
            if (dbIdentity?.dbName) {
                await dropProvisionedDatabase({
                    engine: project.db_engine,
                    dbName: dbIdentity.dbName,
                    dbUser: dbIdentity.dbUser
                });
            }
        }

        deleteProjectByNameForUser(name, req.user.id);
        clearStaticPreviewCache(name);

        const buildDir = resolveSafeBuildDir(name);
        await fs.promises.rm(buildDir, { recursive: true, force: true });

        const staticDir = resolveSafeStaticDir(name);
        await fs.promises.rm(staticDir, { recursive: true, force: true });

        await removeSqliteServiceDir(name);

        res.json({ success: true, message: `Service "${name}" deleted successfully.` });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    downloadSqliteBackup,
    restartService,
    setMaintenanceMode,
    updateServiceSettings,
    renameService,
    renameServiceImage,
    deleteService
};