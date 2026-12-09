const SERVICE_NAME_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
const BRANCH_REGEX = /^[a-zA-Z0-9._/-]{1,100}$/;
const RELATIVE_DIR_REGEX = /^[a-zA-Z0-9._/-]{1,200}$/;
const CUSTOM_DOMAIN_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const DB_DRAFT_ID_REGEX = /^dbd_[a-f0-9]{24}$/;
const PROJECT_DRAFT_ID_REGEX = /^pdr_[a-f0-9]{24}$/;
const ALLOWED_PLANS = new Set(['micro', 'standard', 'pro', 'static']);
const CONTROL_CHARS_REGEX = /[\r\n\0]/;

function isPrivateIpv4(ip) {
    const match = String(ip || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!match) return false;

    const octets = match.slice(1).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return true;

    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC 6598)
    if (a === 169 && b === 254) return true; // Link-local / Cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
    if (a === 192 && b === 168) return true; // RFC 1918
    if (a >= 224) return true; // Multicast & reserved

    return false;
}

function isPrivateOrLocalHostname(hostname) {
    const host = String(hostname || '')
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/%.*$/, ''); // Strip IPv6 zone index

    if (!host) return true;

    if (
        host === 'localhost' ||
        host === '0.0.0.0' ||
        host === '::' ||
        host === '::1' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal')
    ) {
        return true;
    }

    // Block single-label hostnames (e.g. Docker internal service names like "hostshell-postgres")
    if (!host.includes('.') && !host.includes(':')) {
        return true;
    }

    // Block private IPv4 ranges
    if (isPrivateIpv4(host)) {
        return true;
    }

    // Block private, link-local, loopback, and IPv4-mapped IPv6 addresses
    if (host.includes(':')) {
        // IPv4-mapped IPv6 in dotted-quad form (e.g., ::ffff:172.16.0.1 or 0:0:0:0:0:ffff:169.254.169.254)
        const mappedDotted = host.match(/^(?:::(?:ffff:)?|(?:0{1,4}:){5}ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/i);
        if (mappedDotted) {
            return isPrivateIpv4(mappedDotted[1]);
        }

        // IPv4-mapped IPv6 in hex form (e.g., ::ffff:7f00:1, ::ffff:ac10:0001, ::ffff:a9fe:a9fe)
        const mappedHex = host.match(/^(?:::(?:ffff:)?|(?:0{1,4}:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
        if (mappedHex) {
            const hi = parseInt(mappedHex[1], 16);
            const lo = parseInt(mappedHex[2], 16);
            const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
            return isPrivateIpv4(ipv4);
        }

        // Loopback / unspecified expanded forms (0:0:0:0:0:0:0:0, 0:0:0:0:0:0:0:1)
        if (/^(?:0{1,4}:){7}0{0,3}[01]$/.test(host)) {
            return true;
        }

        // Unique Local (fc00::/7), Link-Local (fe80::/10), Multicast (ff00::/8)
        if (/^(fc|fd|fe[89ab]|ff)/i.test(host)) {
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

function validateHealthCheckPath(rawPath) {
    if (rawPath === undefined || rawPath === null || String(rawPath).trim() === '') {
        return { path: '/', error: null };
    }
    const cleaned = String(rawPath).trim();
    if (!cleaned.startsWith('/') || cleaned.length > 200 || /[\s\r\n\0]/.test(cleaned)) {
        return {
            path: cleaned,
            error: 'deploy.healthCheckPath must start with "/" and contain no spaces or control characters (max 200 chars).'
        };
    }
    return { path: cleaned, error: null };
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

function validateCustomDomain(rawDomain) {
    const domain = String(rawDomain ?? '').trim().toLowerCase();
    if (!domain) return { domain: '', error: null };

    if (!CUSTOM_DOMAIN_REGEX.test(domain) || isPrivateOrLocalHostname(domain)) {
        return {
            domain,
            error: 'Custom domain must be a valid public hostname (e.g., app.example.com) without protocol or path.'
        };
    }

    const baseDomain = String(process.env.BASE_DOMAIN || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    if (baseDomain && (domain === baseDomain || domain.endsWith(`.${baseDomain}`))) {
        return {
            domain,
            error: `Custom domain cannot use the reserved platform domain "${baseDomain}" or its subdomains.`
        };
    }

    return { domain, error: null };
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

    next();
}

module.exports = {
    validateServicePayload,
    validateServicePatchPayload,
    validateServiceNameParam,
    validateHealthCheckPath,
    isPrivateOrLocalHostname,
    validateRepoUrl,
    validateCustomDomain,
    SERVICE_NAME_REGEX,
    CUSTOM_DOMAIN_REGEX,
    PROJECT_DRAFT_ID_REGEX
};