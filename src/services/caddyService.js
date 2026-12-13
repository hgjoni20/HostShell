const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const CADDY_CONF_DIR = path.resolve(process.env.CADDY_CONF_DIR || '/etc/caddy/conf.d');
const CADDYFILE_PATH = process.env.CADDYFILE_PATH || '/etc/caddy/Caddyfile';
const CADDY_CONTAINER = process.env.CADDY_CONTAINER || 'minipaas-caddy';
const CADDY_ENABLED = process.env.ENABLE_CADDY === 'true';
const CADDY_IN_DOCKER = process.env.CADDY_IN_DOCKER !== 'false';
const STATIC_SERVE_ROOT = path.resolve(
    (process.env.STATIC_DIR && process.env.STATIC_DIR.trim()) ||
    (process.env.STATIC_SERVE_ROOT && process.env.STATIC_SERVE_ROOT.trim()) ||
    '/srv/static'
);

const IS_PROD = process.env.NODE_ENV === 'production';
const BASE_DOMAIN = process.env.BASE_DOMAIN || (IS_PROD ? 'example.com' : 'localhost');
const USE_HTTPS = process.env.CADDY_HTTPS === 'true';
const CUSTOM_DOMAIN_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const MAINTENANCE_HTML =
    "<!doctype html><html><head><meta charset='utf-8'><title>503 Maintenance</title></head>" +
    "<body><h1>503 - Service Under Maintenance</h1>" +
    "<p>This service is temporarily paused by the owner.</p></body></html>";

const UNAVAILABLE_HTML =
    "<!doctype html><html><head><meta charset='utf-8'><title>503 Service Unavailable</title></head>" +
    "<body><h1>503 - Service Temporarily Unavailable</h1>" +
    "<p>This service is restarting or deploying. Please try again in a few seconds.</p></body></html>";

function normalizeServiceName(rawName) {
    return String(rawName || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-');
}

function resolveSafeConfPath(serviceName) {
    const confPath = path.resolve(CADDY_CONF_DIR, `${serviceName}.conf`);
    if (!confPath.startsWith(CADDY_CONF_DIR + path.sep)) {
        throw new Error('Invalid Caddy configuration path.');
    }
    return confPath;
}

function resolveSafeStaticDir(serviceName) {
    const staticDir = path.resolve(STATIC_SERVE_ROOT, serviceName);
    if (!staticDir.startsWith(STATIC_SERVE_ROOT + path.sep)) {
        throw new Error('Invalid static directory path.');
    }
    return staticDir;
}

async function reloadCaddy(onRaw = () => {}) {
    try {
        if (CADDY_IN_DOCKER) {
            await execFileAsync(
                'docker',
                ['exec', CADDY_CONTAINER, 'caddy', 'reload', '--config', CADDYFILE_PATH],
                { timeout: 15000 }
            );
        } else {
            await execFileAsync(
                'caddy',
                ['reload', '--config', CADDYFILE_PATH],
                { timeout: 15000 }
            );
        }
    } catch (err) {
        const stderr = err.stderr ? String(err.stderr).trim() : err.message;
        const target = CADDY_IN_DOCKER ? CADDY_CONTAINER : 'host OS';
        onRaw(`Caddy reload error (${target}): ${stderr}`);
        const wrapped = new Error(`Caddy reload failed: ${stderr}`);
        wrapped.rawOutput = stderr;
        throw wrapped;
    }
}

function buildServiceDomains(serviceName, networking = {}) {
    const domains = [];
    const subdomainEnabled = networking?.enableSubdomain !== false;

    if (subdomainEnabled) {
        const host = `${serviceName}.${BASE_DOMAIN}`;
        if (!IS_PROD || BASE_DOMAIN === 'localhost') {
            domains.push(`http://${host}`);
        } else {
            domains.push(USE_HTTPS ? `https://${host}` : `http://${host}`);
        }
    }

    if (networking?.customDomain && String(networking.customDomain).trim()) {
        const cleanDomain = String(networking.customDomain).trim().toLowerCase();
        if (!CUSTOM_DOMAIN_REGEX.test(cleanDomain)) {
            throw new Error('Invalid custom domain format.');
        }
        domains.push(USE_HTTPS ? `https://${cleanDomain}` : `http://${cleanDomain}`);
    }

    return domains;
}

function buildMaintenanceBlock() {
    return [
        '    header Content-Type "text/html; charset=utf-8"',
        '    header Retry-After "60"',
        `    respond "${MAINTENANCE_HTML}" 503`
    ].join('\n');
}

function buildDynamicHandlerBlock(upstreamTarget) {
    return [
        `    reverse_proxy ${upstreamTarget}`,
        '',
        '    handle_errors {',
        '        @upstream_down expression `{err.status_code} in [502, 503]`',
        '        handle @upstream_down {',
        '            header Content-Type "text/html; charset=utf-8"',
        '            header Retry-After "10"',
        `            respond "${UNAVAILABLE_HTML}" 503`,
        '        }',
        '    }'
    ].join('\n');
}

function buildStaticHandlerBlock(serviceName, operations = {}, general = {}) {
    const siteRoot = resolveSafeStaticDir(serviceName);
    const spaFallback = operations.spaFallback ?? general.spaFallback ?? false;

    const lines = [
        `    root * ${siteRoot}`,
        '    @hidden path_regexp (?:^|/)\\.',
        '    respond @hidden 404'
    ];

    if (spaFallback) {
        lines.push('    try_files {path} {path}/ /index.html');
    }

    lines.push('    file_server');
    return lines.join('\n');
}

async function applyCaddyRoute(config, hostPort, onRaw = () => {}) {
    const serviceName = normalizeServiceName(config?.general?.name);
    if (!serviceName) {
        throw new Error('Missing service name for Caddy configuration.');
    }

    const isStatic = config?.general?.computePlan === 'static';

    if (!CADDY_ENABLED) {
        const info = isStatic
            ? `Caddy is disabled. Static site ${serviceName} staged at ${resolveSafeStaticDir(serviceName)}.`
            : `Caddy is disabled. Service ${serviceName} listening locally on port ${hostPort}.`;
        onRaw(info);
        return { applied: false };
    }

    const networking = config?.networking || {};
    const operations = config?.operations || {};
    const general = config?.general || {};
    const internalPort = Number(networking.internalPort || 3000);
    const isMaintenance = Boolean(operations.maintenanceMode);

    if (!isStatic && !CADDY_IN_DOCKER && !hostPort) {
        throw new Error(`Missing host port for service ${serviceName}.`);
    }

    await fs.promises.mkdir(CADDY_CONF_DIR, { recursive: true });

    const domains = buildServiceDomains(serviceName, networking);
    if (domains.length === 0) {
        return { applied: false };
    }

    const upstreamTarget = isStatic
        ? `static:${resolveSafeStaticDir(serviceName)}`
        : (CADDY_IN_DOCKER ? `${serviceName}:${internalPort}` : `127.0.0.1:${hostPort}`);

    const handlerBlock = isMaintenance
        ? buildMaintenanceBlock()
        : (isStatic
            ? buildStaticHandlerBlock(serviceName, operations, general)
            : buildDynamicHandlerBlock(upstreamTarget));

    const caddyBlock = `# Auto-generated by HostShell for ${serviceName} (upstream: ${upstreamTarget}, maintenance: ${isMaintenance ? 'on' : 'off'})
${domains.join(', ')} {
${handlerBlock}
}
`;

    const confPath = resolveSafeConfPath(serviceName);
    let previousContent = null;
    try {
        previousContent = await fs.promises.readFile(confPath, 'utf8');
    } catch (_) {}

    await fs.promises.writeFile(confPath, caddyBlock, 'utf8');

    try {
        await reloadCaddy(onRaw);
    } catch (err) {
        // Roll back to previous config so Caddy never gets stuck with a broken file
        if (previousContent !== null) {
            await fs.promises.writeFile(confPath, previousContent, 'utf8').catch(() => {});
        } else {
            await fs.promises.unlink(confPath).catch(() => {});
        }
        throw err;
    }

    onRaw(
        `Caddy updated (${confPath} -> ${isMaintenance ? '503 maintenance' : upstreamTarget}) for: ${domains.join(', ')}`
    );

    return {
        applied: true,
        maintenanceMode: isMaintenance,
        domains,
        upstreamTarget,
        confPath
    };
}

async function renameCaddyRoute(oldRawName, config, hostPort, onRaw = () => {}) {
    const oldName = normalizeServiceName(oldRawName);
    const newName = normalizeServiceName(config?.general?.name);

    if (!newName) {
        throw new Error('Missing new service name for Caddy configuration.');
    }

    if (!CADDY_ENABLED) {
        return { applied: false };
    }

    if (!oldName || oldName === newName) {
        return applyCaddyRoute(config, hostPort, onRaw);
    }

    const isStatic = config?.general?.computePlan === 'static';
    const networking = config?.networking || {};
    const operations = config?.operations || {};
    const general = config?.general || {};
    const internalPort = Number(networking.internalPort || 3000);
    const isMaintenance = Boolean(operations.maintenanceMode);

    if (!isStatic && !CADDY_IN_DOCKER && !hostPort) {
        throw new Error(`Missing host port for service ${newName}.`);
    }

    await fs.promises.mkdir(CADDY_CONF_DIR, { recursive: true });

    const oldConfPath = resolveSafeConfPath(oldName);
    const newConfPath = resolveSafeConfPath(newName);

    let oldContent = null;
    try {
        oldContent = await fs.promises.readFile(oldConfPath, 'utf8');
    } catch (_) {}

    const domains = buildServiceDomains(newName, networking);
    if (domains.length === 0) {
        if (oldContent !== null) {
            await fs.promises.unlink(oldConfPath).catch(() => {});
            await reloadCaddy(onRaw);
        }
        return { applied: false };
    }

    const upstreamTarget = isStatic
        ? `static:${resolveSafeStaticDir(newName)}`
        : (CADDY_IN_DOCKER ? `${newName}:${internalPort}` : `127.0.0.1:${hostPort}`);

    const handlerBlock = isMaintenance
        ? buildMaintenanceBlock()
        : (isStatic
            ? buildStaticHandlerBlock(newName, operations, general)
            : buildDynamicHandlerBlock(upstreamTarget));

    const caddyBlock = `# Auto-generated by HostShell for ${newName} (upstream: ${upstreamTarget}, maintenance: ${isMaintenance ? 'on' : 'off'})
${domains.join(', ')} {
${handlerBlock}
}
`;

    await fs.promises.writeFile(newConfPath, caddyBlock, 'utf8');
    if (oldContent !== null) {
        await fs.promises.unlink(oldConfPath).catch(() => {});
    }

    try {
        await reloadCaddy(onRaw);
    } catch (err) {
        await fs.promises.unlink(newConfPath).catch(() => {});
        if (oldContent !== null) {
            await fs.promises.writeFile(oldConfPath, oldContent, 'utf8').catch(() => {});
        }
        throw err;
    }

    onRaw(`Caddy route renamed (${oldConfPath} -> ${newConfPath}) for: ${domains.join(', ')}`);

    return {
        applied: true,
        maintenanceMode: isMaintenance,
        domains,
        upstreamTarget,
        confPath: newConfPath
    };
}

async function removeCaddyRoute(rawServiceName, onRaw = () => {}) {
    if (!CADDY_ENABLED) return;
    const serviceName = normalizeServiceName(rawServiceName);
    if (!serviceName) return;

    const confPath = resolveSafeConfPath(serviceName);
    try {
        await fs.promises.unlink(confPath);
        await reloadCaddy(onRaw);
        onRaw(`Removed Caddy route for ${serviceName}.`);
    } catch (err) {
        if (err.code !== 'ENOENT') {
            throw err;
        }
    }
}

module.exports = {
    applyCaddyRoute,
    renameCaddyRoute,
    removeCaddyRoute,
    normalizeServiceName,
    resolveSafeStaticDir,
    BASE_DOMAIN,
    CADDY_ENABLED,
    CADDY_IN_DOCKER,
    CADDY_CONTAINER,
    STATIC_SERVE_ROOT,
    USE_HTTPS
};