const SERVICE_NAME_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
const BRANCH_REGEX = /^[a-zA-Z0-9._/-]{1,100}$/;
const RELATIVE_DIR_REGEX = /^[a-zA-Z0-9._/-]{1,200}$/;
const CUSTOM_DOMAIN_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const DB_DRAFT_ID_REGEX = /^dbd_[a-f0-9]{24}$/;
const ALLOWED_PLANS = new Set(['micro', 'standard', 'pro', 'static']);
const CONTROL_CHARS_REGEX = /[\r\n\0]/;

function isPrivateOrLocalHostname(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return true;
    if (
        host === 'localhost' ||
        host === '0.0.0.0' ||
        host === '::1' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal')
    ) {
        return true;
    }

    // Block private IPv4 ranges (RFC1918, loopback, link-local)
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
        const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 192 && b === 168) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
    }

    // Block private/link-local IPv6
    if (host.includes(':')) {
        if (/^(fc|fd|fe8|fe9|fea|feb|::ffff:127\.|::ffff:10\.|::ffff:192\.168\.)/i.test(host)) {
            return true;
        }
    }

    return false;
}

function validateSafeRelativePath(rawPath, label) {
    const cleaned = String(rawPath ?? '').trim();
    if (!cleaned) return null;
    if (
        cleaned.length > 200 ||
        CONTROL_CHARS_REGEX.test(cleaned) ||
        !RELATIVE_DIR_REGEX.test(cleaned) ||
        cleaned.startsWith('/') ||
        cleaned.startsWith('~') ||
        cleaned.includes('\\') ||
        cleaned.split('/').includes('..') ||
        cleaned.includes('..')
    ) {
        return `${label} must be a safe relative path without "..", "\\", leading "/", or control characters.`;
    }
    return null;
}

function validateRepoUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return 'Repository URL is required.';
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > 500 || CONTROL_CHARS_REGEX.test(trimmed) || trimmed.startsWith('-')) {
        return 'Repository URL format is invalid.';
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch (_) {
        return 'Repository URL must be a valid HTTPS URL.';
    }

    if (parsed.protocol !== 'https:') {
        return 'Only HTTPS Git repository URLs are allowed.';
    }

    if (isPrivateOrLocalHostname(parsed.hostname)) {
        return 'Repository host cannot point to a private or local network address.';
    }

    return null;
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

    const { general, build, deploy, networking, environment, operations, databaseDraftId } = req.body;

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

    const repoError = validateRepoUrl(build.repoUrl);
    if (repoError) {
        return res.status(400).json({ success: false, error: repoError });
    }

    if (build.branch !== undefined && build.branch !== '') {
        const branch = String(build.branch).trim();
        if (
            !BRANCH_REGEX.test(branch) ||
            branch.startsWith('-') ||
            branch.startsWith('/') ||
            branch.endsWith('/') ||
            branch.endsWith('.lock') ||
            branch.includes('..') ||
            branch.includes('//')
        ) {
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
        ['deploy.startCommand', deploy.startCommand, !isStatic]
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
        const domain = String(networking.customDomain).trim().toLowerCase();
        if (!CUSTOM_DOMAIN_REGEX.test(domain)) {
            return res.status(400).json({
                success: false,
                error: 'Custom domain must be a valid hostname (e.g., app.example.com) without protocol or path.'
            });
        }
        networking.customDomain = domain;
    } else {
        networking.customDomain = '';
    }

    if (environment !== undefined) {
        if (typeof environment !== 'object' || environment === null || Array.isArray(environment)) {
            return res.status(400).json({ success: false, error: 'Environment variables must be a key-value object.' });
        }
        const entries = Object.entries(environment);
        if (entries.length > 100) {
            return res.status(400).json({ success: false, error: 'Maximum of 100 environment variables allowed.' });
        }
        for (const [k, v] of entries) {
            if (!ENV_KEY_REGEX.test(k)) {
                return res.status(400).json({
                    success: false,
                    error: `Invalid environment variable name: "${k}".`
                });
            }
            const valStr = String(v ?? '');
            if (valStr.length > 4096 || valStr.includes('\0')) {
                return res.status(400).json({
                    success: false,
                    error: `Invalid value for environment variable "${k}".`
                });
            }
        }
    }

    if (operations !== undefined && (typeof operations !== 'object' || operations === null || Array.isArray(operations))) {
        return res.status(400).json({ success: false, error: 'Invalid operations configuration.' });
    }

    next();
}

module.exports = {
    validateServicePayload,
    validateServiceNameParam,
    SERVICE_NAME_REGEX,
    CUSTOM_DOMAIN_REGEX
};