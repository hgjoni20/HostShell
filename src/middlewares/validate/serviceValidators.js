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

function validateEnvironmentObject(environment) {
    if (typeof environment !== 'object' || environment === null || Array.isArray(environment)) {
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
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ success: false, error: 'Request payload must be a JSON object.' });
    }

    const { general, build, deploy, networking, environment, operations, databaseDraftId, projectDraftId } = req.body;

    if (!general || !build || !deploy || !networking) {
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
    general.computePlan = computePlan;
    const isStatic = computePlan === 'static';

    if (databaseDraftId !== undefined && databaseDraftId !== null && String(databaseDraftId).trim() !== '') {
        if (isStatic) {
            return res.status(400).json({
                success: false,
                error: 'Static websites cannot provision a backend database.'
            });
        }
        const trimmedDraftId = String(databaseDraftId).trim();
        if (!DB_DRAFT_ID_REGEX.test(trimmedDraftId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid database draft identifier.'
            });
        }
        req.body.databaseDraftId = trimmedDraftId;
    } else {
        req.body.databaseDraftId = null;
    }

    if (projectDraftId !== undefined && projectDraftId !== null && String(projectDraftId).trim() !== '') {
        const trimmedProjectDraftId = String(projectDraftId).trim();
        if (!PROJECT_DRAFT_ID_REGEX.test(trimmedProjectDraftId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid project draft identifier.'
            });
        }
        req.body.projectDraftId = trimmedProjectDraftId;
    } else {
        req.body.projectDraftId = null;
    }

    const repoError = validateRepoUrl(build.repoUrl);
    if (repoError) {
        return res.status(400).json({ success: false, error: repoError });
    }

    if (build.branch !== undefined && build.branch !== '') {
        const branch = String(build.branch).trim();
        if (!isValidBranchName(branch)) {
            return res.status(400).json({ success: false, error: 'Invalid Git branch name.' });
        }
        build.branch = branch;
    }

    if (build.rootDirectory !== undefined && build.rootDirectory !== '') {
        const rootDirError = validateSafeRelativePath(build.rootDirectory, 'Root directory');
        if (rootDirError) {
            return res.status(400).json({ success: false, error: rootDirError });
        }
        build.rootDirectory = String(build.rootDirectory).trim();
    }

    const rawPublishDir = build.publishDirectory ?? deploy.publishDirectory;
    if (rawPublishDir !== undefined && String(rawPublishDir).trim() !== '') {
        const publishError = validateSafeRelativePath(rawPublishDir, 'Publish directory');
        if (publishError) {
            return res.status(400).json({ success: false, error: publishError });
        }
        const normalizedPublish = String(rawPublishDir).trim();
        build.publishDirectory = normalizedPublish;
        deploy.publishDirectory = normalizedPublish;
    } else if (isStatic) {
        build.publishDirectory = '.';
        deploy.publishDirectory = '.';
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

    deploy.startCommand =
        deploy.startCommand !== undefined && deploy.startCommand !== null
            ? String(deploy.startCommand).trim()
            : '';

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

    if (isStatic) {
        deploy.healthCheckPath = '/';
    } else {
        const hc = validateHealthCheckPath(deploy.healthCheckPath);
        if (hc.error) {
            return res.status(400).json({ success: false, error: hc.error });
        }
        deploy.healthCheckPath = hc.path;
    }

    const rawPort = networking.internalPort;
    const port = (rawPort === undefined || rawPort === null || rawPort === '') && isStatic ? 80 : Number(rawPort);
    if (!Number.isInteger(port) || port < 80 || port > 65535) {
        return res.status(400).json({
            success: false,
            error: 'Internal port must be an integer between 80 and 65535.'
        });
    }
    networking.internalPort = port;

    if (networking.customDomain !== undefined && String(networking.customDomain).trim() !== '') {
        const { domain, error } = validateCustomDomain(networking.customDomain);
        if (error) {
            return res.status(400).json({ success: false, error });
        }
        networking.customDomain = domain;
    } else {
        networking.customDomain = '';
    }

    if (environment !== undefined) {
        const envErr = validateEnvironmentObject(environment);
        if (envErr) {
            return res.status(400).json({ success: false, error: envErr });
        }
    }

    if (operations !== undefined && (typeof operations !== 'object' || operations === null || Array.isArray(operations))) {
        return res.status(400).json({ success: false, error: 'Invalid operations configuration.' });
    }

    next();
}

function validateServicePatchPayload(req, res, next) {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ success: false, error: 'Request payload must be a JSON object.' });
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

    if (build !== undefined) {
        if (typeof build !== 'object' || build === null || Array.isArray(build)) {
            return res.status(400).json({ success: false, error: 'Invalid build configuration.' });
        }

        if (build.repoUrl !== undefined) {
            const repoError = validateRepoUrl(build.repoUrl);
            if (repoError) {
                return res.status(400).json({ success: false, error: repoError });
            }
            build.repoUrl = build.repoUrl.trim();
        }

        if (build.branch !== undefined) {
            const branch = String(build.branch).trim() || 'main';
            if (!isValidBranchName(branch)) {
                return res.status(400).json({ success: false, error: 'Invalid Git branch name.' });
            }
            build.branch = branch;
        }

        if (build.rootDirectory !== undefined) {
            const rootDir = String(build.rootDirectory).trim();
            if (rootDir !== '') {
                const rootDirError = validateSafeRelativePath(rootDir, 'Root directory');
                if (rootDirError) {
                    return res.status(400).json({ success: false, error: rootDirError });
                }
            }
            build.rootDirectory = rootDir;
        }

        if (build.publishDirectory !== undefined) {
            const publishDir = String(build.publishDirectory).trim();
            if (publishDir !== '') {
                const publishError = validateSafeRelativePath(publishDir, 'Publish directory');
                if (publishError) {
                    return res.status(400).json({ success: false, error: publishError });
                }
            }
            build.publishDirectory = publishDir || '.';
        }

        if (build.buildCommand !== undefined) {
            const cmd = String(build.buildCommand ?? '').trim();
            if (cmd.length > 500 || CONTROL_CHARS_REGEX.test(cmd)) {
                return res.status(400).json({
                    success: false,
                    error: 'build.buildCommand must be a single-line command up to 500 characters.'
                });
            }
            build.buildCommand = cmd;
        }
    }

    if (deploy !== undefined) {
        if (typeof deploy !== 'object' || deploy === null || Array.isArray(deploy)) {
            return res.status(400).json({ success: false, error: 'Invalid deploy configuration.' });
        }

        for (const field of ['preDeployCommand', 'startCommand']) {
            if (deploy[field] !== undefined) {
                const cmd = String(deploy[field] ?? '').trim();
                if (cmd.length > 500 || CONTROL_CHARS_REGEX.test(cmd)) {
                    return res.status(400).json({
                        success: false,
                        error: `deploy.${field} must be a single-line command up to 500 characters.`
                    });
                }
                deploy[field] = cmd;
            }
        }

        if (deploy.healthCheckPath !== undefined) {
            const hc = validateHealthCheckPath(deploy.healthCheckPath);
            if (hc.error) {
                return res.status(400).json({ success: false, error: hc.error });
            }
            deploy.healthCheckPath = hc.path;
        }
    }

    if (networking !== undefined) {
        if (typeof networking !== 'object' || networking === null || Array.isArray(networking)) {
            return res.status(400).json({ success: false, error: 'Invalid networking configuration.' });
        }

        if (networking.internalPort !== undefined && networking.internalPort !== '') {
            const port = Number(networking.internalPort);
            if (!Number.isInteger(port) || port < 80 || port > 65535) {
                return res.status(400).json({
                    success: false,
                    error: 'Internal port must be an integer between 80 and 65535.'
                });
            }
            networking.internalPort = port;
        }

        if (networking.customDomain !== undefined) {
            const { domain, error } = validateCustomDomain(networking.customDomain);
            if (error) {
                return res.status(400).json({ success: false, error });
            }
            networking.customDomain = domain;
        }
    }

    if (environment !== undefined) {
        const envErr = validateEnvironmentObject(environment);
        if (envErr) {
            return res.status(400).json({ success: false, error: envErr });
        }
    }

    next();
}

module.exports = {
    validateServicePayload,
    validateServicePatchPayload,
    validateServiceNameParam
};