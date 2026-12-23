const {
    SERVICE_NAME_REGEX,
    BRANCH_REGEX,
    ENV_KEY_REGEX,
    DB_DRAFT_ID_REGEX,
    PROJECT_DRAFT_ID_REGEX,
    ALLOWED_PLANS,
    CONTROL_CHARS_REGEX,
    validateSafeRelativePath,
    validateHealthCheckPath,
    validateRepoUrl,
    validateCustomDomain
} = require('./networkValidators');

const FORBIDDEN_MOUNT_KEYS = new Set([
    'mounts',
    'mount',
    'volumes',
    'volume',
    'binds',
    'bind',
    'persistentstorage',
    'hostconfig',
    'extrabinds',
    'basemount',
    'mounthostdir',
    'mountcontainerdir',
    'hostdir',
    'hostpath',
    'containerdir',
    'containerfilepath',
    'docker',
    'dockersock'
]);

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findForbiddenMountField(value, prefix = '', depth = 0) {
    if (depth > 8 || value === null || value === undefined || typeof value !== 'object') {
        return null;
    }

    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
            const found = findForbiddenMountField(value[i], `${prefix}[${i}]`, depth + 1);
            if (found) return found;
        }
        return null;
    }

    for (const [key, nested] of Object.entries(value)) {
        const currentPath = prefix ? `${prefix}.${key}` : key;
        if (FORBIDDEN_MOUNT_KEYS.has(key.toLowerCase())) {
            return currentPath;
        }
        // Do not inspect user app environment variable keys (e.g., VOLUME=50 is valid)
        if (prefix === '' && key === 'environment') {
            continue;
        }
        const found = findForbiddenMountField(nested, currentPath, depth + 1);
        if (found) return found;
    }

    return null;
}

function validateEnvironmentObject(environment) {
    if (!isPlainObject(environment)) {
        return 'Environment variables must be a key-value object.';
    }
    const entries = Object.entries(environment);
    if (entries.length > 100) {
        return 'Maximum of 100 environment variables allowed.';
    }
    for (const [k, v] of entries) {
        if (!ENV_KEY_REGEX.test(k)) {
            return `Invalid environment variable name: "${k}".`;
        }
        const valStr = String(v ?? '');
        if (valStr.length > 4096 || valStr.includes('\0')) {
            return `Invalid value for environment variable "${k}".`;
        }
    }
    return null;
}

function isValidBranchName(branch) {
    return (
        BRANCH_REGEX.test(branch) &&
        !branch.startsWith('-') &&
        !branch.startsWith('/') &&
        !branch.endsWith('/') &&
        !branch.endsWith('.lock') &&
        !branch.includes('..') &&
        !branch.includes('//')
    );
}

function validateServiceNameParam(req, res, next) {
    const name = req.params?.name;
    if (typeof name !== 'string' || !SERVICE_NAME_REGEX.test(name)) {
        return res.status(400).json({
            success: false,
            error: 'Invalid service name. Use lowercase letters, numbers, and hyphens only.'
        });
    }
    next();
}

function validateServicePayload(req, res, next) {
    if (!isPlainObject(req.body)) {
        return res.status(400).json({ success: false, error: 'Request payload must be a JSON object.' });
    }

    const forbiddenField = findForbiddenMountField(req.body);
    if (forbiddenField) {
        return res.status(400).json({
            success: false,
            error: `Client-supplied mount or storage configuration ("${forbiddenField}") is not allowed.`
        });
    }

    // Reject client-supplied database mount/engine config; allow legacy { database: { draftId } } only
    let legacyDatabaseDraftId = null;
    if (req.body.database !== undefined && req.body.database !== null) {
        if (!isPlainObject(req.body.database)) {
            return res.status(400).json({
                success: false,
                error: 'Client-supplied database configuration is not allowed.'
            });
        }
        const dbKeys = Object.keys(req.body.database);
        const disallowedKeys = dbKeys.filter((k) => k !== 'draftId');
        if (disallowedKeys.length > 0) {
            return res.status(400).json({
                success: false,
                error: 'Client-supplied database mount or engine configuration is not allowed.'
            });
        }
        if (req.body.database.draftId !== undefined && req.body.database.draftId !== null) {
            legacyDatabaseDraftId = req.body.database.draftId;
        }
    }

    const { general, build, deploy, networking, environment, operations, databaseDraftId, projectDraftId } = req.body;

    if (!isPlainObject(general) || !isPlainObject(build) || !isPlainObject(deploy) || !isPlainObject(networking)) {
        return res.status(400).json({ success: false, error: 'Incomplete service configuration payload.' });
    }

    if (typeof general.name !== 'string' || !SERVICE_NAME_REGEX.test(general.name)) {
        return res.status(400).json({
            success: false,
            error: 'Service name must be 1–50 characters using lowercase letters (a-z), digits (0-9), and hyphens (-).'
        });
    }

    const computePlan = general.computePlan === undefined ? 'micro' : String(general.computePlan).trim();
    if (!ALLOWED_PLANS.has(computePlan)) {
        return res.status(400).json({
            success: false,
            error: 'Invalid compute plan. Allowed values: micro, standard, pro, static.'
        });
    }
    const isStatic = computePlan === 'static';

    const rawDbDraftId = databaseDraftId !== undefined && databaseDraftId !== null && String(databaseDraftId).trim() !== ''
        ? databaseDraftId
        : legacyDatabaseDraftId;

    let normalizedDatabaseDraftId = null;
    if (rawDbDraftId !== undefined && rawDbDraftId !== null && String(rawDbDraftId).trim() !== '') {
        if (isStatic) {
            return res.status(400).json({
                success: false,
                error: 'Static websites cannot provision a backend database.'
            });
        }
        const trimmedDraftId = String(rawDbDraftId).trim();
        if (!DB_DRAFT_ID_REGEX.test(trimmedDraftId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid database draft identifier.'
            });
        }
        normalizedDatabaseDraftId = trimmedDraftId;
    }

    let normalizedProjectDraftId = null;
    if (projectDraftId !== undefined && projectDraftId !== null && String(projectDraftId).trim() !== '') {
        const trimmedProjectDraftId = String(projectDraftId).trim();
        if (!PROJECT_DRAFT_ID_REGEX.test(trimmedProjectDraftId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid project draft identifier.'
            });
        }
        normalizedProjectDraftId = trimmedProjectDraftId;
    }

    const repoError = validateRepoUrl(build.repoUrl);
    if (repoError) {
        return res.status(400).json({ success: false, error: repoError });
    }

    let normalizedBranch = 'main';
    if (build.branch !== undefined && build.branch !== '') {
        const branch = String(build.branch).trim();
        if (!isValidBranchName(branch)) {
            return res.status(400).json({ success: false, error: 'Invalid Git branch name.' });
        }
        normalizedBranch = branch;
    }

    let normalizedRootDirectory = '';
    if (build.rootDirectory !== undefined && build.rootDirectory !== '') {
        const rootDirError = validateSafeRelativePath(build.rootDirectory, 'Root directory');
        if (rootDirError) {
            return res.status(400).json({ success: false, error: rootDirError });
        }
        normalizedRootDirectory = String(build.rootDirectory).trim();
    }

    let normalizedPublishDirectory = isStatic ? '.' : '';
    const rawPublishDir = build.publishDirectory ?? deploy.publishDirectory;
    if (rawPublishDir !== undefined && String(rawPublishDir).trim() !== '') {
        const publishError = validateSafeRelativePath(rawPublishDir, 'Publish directory');
        if (publishError) {
            return res.status(400).json({ success: false, error: publishError });
        }
        normalizedPublishDirectory = String(rawPublishDir).trim();
    }

    const commandFields = [
        ['build.buildCommand', build.buildCommand, false],
        ['deploy.preDeployCommand', deploy.preDeployCommand, false],
        ['deploy.startCommand', deploy.startCommand, false]
    ];

    for (const [label, value, required] of commandFields) {
        if (value === undefined || value === null || String(value).trim() === '') {
            if (required) {
                return res.status(400).json({ success: false, error: `${label} is required.` });
            }
            continue;
        }
        const str = String(value).trim();
        if (str.length > 500 || CONTROL_CHARS_REGEX.test(str)) {
            return res.status(400).json({
                success: false,
                error: `${label} must be a single-line command up to 500 characters.`
            });
        }
    }

    const normalizedBuildCommand =
        build.buildCommand !== undefined && build.buildCommand !== null
            ? String(build.buildCommand).trim()
            : '';
    const normalizedPreDeployCommand =
        deploy.preDeployCommand !== undefined && deploy.preDeployCommand !== null
            ? String(deploy.preDeployCommand).trim()
            : '';
    const normalizedStartCommand =
        deploy.startCommand !== undefined && deploy.startCommand !== null
            ? String(deploy.startCommand).trim()
            : '';

    let normalizedHealthCheckPath = '/';
    if (!isStatic) {
        const hc = validateHealthCheckPath(deploy.healthCheckPath);
        if (hc.error) {
            return res.status(400).json({ success: false, error: hc.error });
        }
        normalizedHealthCheckPath = hc.path;
    }

    const rawPort = networking.internalPort;
    const port = (rawPort === undefined || rawPort === null || rawPort === '') && isStatic ? 80 : Number(rawPort);
    if (!Number.isInteger(port) || port < 80 || port > 65535) {
        return res.status(400).json({
            success: false,
            error: 'Internal port must be an integer between 80 and 65535.'
        });
    }

    let normalizedCustomDomain = '';
    if (networking.customDomain !== undefined && String(networking.customDomain).trim() !== '') {
        const { domain, error } = validateCustomDomain(networking.customDomain);
        if (error) {
            return res.status(400).json({ success: false, error });
        }
        normalizedCustomDomain = domain;
    }

    let normalizedEnvironment;
    if (environment !== undefined) {
        const envErr = validateEnvironmentObject(environment);
        if (envErr) {
            return res.status(400).json({ success: false, error: envErr });
        }
        normalizedEnvironment = { ...environment };
    }

    let normalizedOperations;
    if (operations !== undefined) {
        if (!isPlainObject(operations)) {
            return res.status(400).json({ success: false, error: 'Invalid operations configuration.' });
        }
        normalizedOperations = {
            maintenanceMode: Boolean(operations.maintenanceMode)
        };
    }

    // Reconstruct req.body strictly from allowlisted fields (strips untrusted mount/database/userId keys)
    req.body = {
        general: {
            name: general.name,
            computePlan,
            ...(typeof general.runtime === 'string' && general.runtime.trim()
                ? { runtime: general.runtime.trim() }
                : {})
        },
        build: {
            repoUrl: String(build.repoUrl).trim(),
            branch: normalizedBranch,
            rootDirectory: normalizedRootDirectory,
            publishDirectory: normalizedPublishDirectory,
            buildCommand: normalizedBuildCommand
        },
        deploy: {
            preDeployCommand: normalizedPreDeployCommand,
            startCommand: normalizedStartCommand,
            publishDirectory: normalizedPublishDirectory,
            healthCheckPath: normalizedHealthCheckPath
        },
        networking: {
            internalPort: port,
            customDomain: normalizedCustomDomain
        },
        ...(normalizedEnvironment !== undefined ? { environment: normalizedEnvironment } : {}),
        ...(normalizedOperations !== undefined ? { operations: normalizedOperations } : {}),
        databaseDraftId: normalizedDatabaseDraftId,
        projectDraftId: normalizedProjectDraftId
    };

    next();
}

function validateServicePatchPayload(req, res, next) {
    if (!isPlainObject(req.body)) {
        return res.status(400).json({ success: false, error: 'Request payload must be a JSON object.' });
    }

    const forbiddenField = findForbiddenMountField(req.body);
    if (forbiddenField) {
        return res.status(400).json({
            success: false,
            error: `Client-supplied mount or storage configuration ("${forbiddenField}") is not allowed.`
        });
    }

    if (req.body.database !== undefined) {
        return res.status(400).json({
            success: false,
            error: 'Client-supplied database configuration cannot be updated directly.'
        });
    }

    const { build, deploy, networking, environment } = req.body;

    if (
        build === undefined &&
        deploy === undefined &&
        networking === undefined &&
        environment === undefined
    ) {
        return res.status(400).json({
            success: false,
            error: 'Provide at least one section to update: build, deploy, networking, or environment.'
        });
    }

    const sanitizedPatch = {};

    if (build !== undefined) {
        if (!isPlainObject(build)) {
            return res.status(400).json({ success: false, error: 'Invalid build configuration.' });
        }
        const sanitizedBuild = {};

        if (build.repoUrl !== undefined) {
            const repoError = validateRepoUrl(build.repoUrl);
            if (repoError) {
                return res.status(400).json({ success: false, error: repoError });
            }
            sanitizedBuild.repoUrl = build.repoUrl.trim();
        }

        if (build.branch !== undefined) {
            const branch = String(build.branch).trim() || 'main';
            if (!isValidBranchName(branch)) {
                return res.status(400).json({ success: false, error: 'Invalid Git branch name.' });
            }
            sanitizedBuild.branch = branch;
        }

        if (build.rootDirectory !== undefined) {
            const rootDir = String(build.rootDirectory).trim();
            if (rootDir !== '') {
                const rootDirError = validateSafeRelativePath(rootDir, 'Root directory');
                if (rootDirError) {
                    return res.status(400).json({ success: false, error: rootDirError });
                }
            }
            sanitizedBuild.rootDirectory = rootDir;
        }

        if (build.publishDirectory !== undefined) {
            const publishDir = String(build.publishDirectory).trim();
            if (publishDir !== '') {
                const publishError = validateSafeRelativePath(publishDir, 'Publish directory');
                if (publishError) {
                    return res.status(400).json({ success: false, error: publishError });
                }
            }
            sanitizedBuild.publishDirectory = publishDir || '.';
        }

        if (build.buildCommand !== undefined) {
            const cmd = String(build.buildCommand ?? '').trim();
            if (cmd.length > 500 || CONTROL_CHARS_REGEX.test(cmd)) {
                return res.status(400).json({
                    success: false,
                    error: 'build.buildCommand must be a single-line command up to 500 characters.'
                });
            }
            sanitizedBuild.buildCommand = cmd;
        }

        sanitizedPatch.build = sanitizedBuild;
    }

    if (deploy !== undefined) {
        if (!isPlainObject(deploy)) {
            return res.status(400).json({ success: false, error: 'Invalid deploy configuration.' });
        }
        const sanitizedDeploy = {};

        for (const field of ['preDeployCommand', 'startCommand']) {
            if (deploy[field] !== undefined) {
                const cmd = String(deploy[field] ?? '').trim();
                if (cmd.length > 500 || CONTROL_CHARS_REGEX.test(cmd)) {
                    return res.status(400).json({
                        success: false,
                        error: `deploy.${field} must be a single-line command up to 500 characters.`
                    });
                }
                sanitizedDeploy[field] = cmd;
            }
        }

        if (deploy.healthCheckPath !== undefined) {
            const hc = validateHealthCheckPath(deploy.healthCheckPath);
            if (hc.error) {
                return res.status(400).json({ success: false, error: hc.error });
            }
            sanitizedDeploy.healthCheckPath = hc.path;
        }

        sanitizedPatch.deploy = sanitizedDeploy;
    }

    if (networking !== undefined) {
        if (!isPlainObject(networking)) {
            return res.status(400).json({ success: false, error: 'Invalid networking configuration.' });
        }
        const sanitizedNetworking = {};

        if (networking.internalPort !== undefined && networking.internalPort !== '') {
            const port = Number(networking.internalPort);
            if (!Number.isInteger(port) || port < 80 || port > 65535) {
                return res.status(400).json({
                    success: false,
                    error: 'Internal port must be an integer between 80 and 65535.'
                });
            }
            sanitizedNetworking.internalPort = port;
        }

        if (networking.customDomain !== undefined) {
            const { domain, error } = validateCustomDomain(networking.customDomain);
            if (error) {
                return res.status(400).json({ success: false, error });
            }
            sanitizedNetworking.customDomain = domain;
        }

        sanitizedPatch.networking = sanitizedNetworking;
    }

    if (environment !== undefined) {
        const envErr = validateEnvironmentObject(environment);
        if (envErr) {
            return res.status(400).json({ success: false, error: envErr });
        }
        sanitizedPatch.environment = { ...environment };
    }

    req.body = sanitizedPatch;
    next();
}

module.exports = {
    validateServicePayload,
    validateServicePatchPayload,
    validateServiceNameParam,
    findForbiddenMountField
};