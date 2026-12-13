#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

// ============================================================================
// Configuration (override via env vars before running)
// ============================================================================
const CONFIG = {
    baseUrl: (process.env.SMOKE_BASE_URL || 'http://127.0.0.1:4000').replace(/\/+$/, ''),
    caddyUrl: (process.env.SMOKE_CADDY_URL || 'http://127.0.0.1:80').replace(/\/+$/, ''),
    baseDomain: (process.env.BASE_DOMAIN || process.env.SMOKE_BASE_DOMAIN || 'localhost').trim(),

    // Auth: use ADMIN_API_KEY / SMOKE_API_KEY OR email + password
    apiKey: process.env.SMOKE_API_KEY || process.env.ADMIN_API_KEY || '',
    email: process.env.SMOKE_EMAIL || '',
    password: process.env.SMOKE_PASSWORD || '',

    // Test repositories (must be reachable by HostShell git clone)
    nodeRepoUrl: process.env.SMOKE_NODE_REPO || '',
    nodeBranch: process.env.SMOKE_NODE_BRANCH || 'main',
    nodePort: Number(process.env.SMOKE_NODE_PORT || 3000),
    staticRepoUrl: process.env.SMOKE_STATIC_REPO || '',
    staticBranch: process.env.SMOKE_STATIC_BRANCH || 'main',

    // Host paths & Docker naming
    imagePrefix: (process.env.IMAGE_PREFIX || 'minipaas').trim() || 'minipaas',
    caddyConfDir: process.env.CADDY_CONF_DIR || '/etc/caddy/conf.d',
    staticDir: process.env.STATIC_DIR || '/var/lib/hostshell/static',

    // Timeouts
    deployTimeoutMs: Number(process.env.SMOKE_DEPLOY_TIMEOUT_MS || 180_000),
    pollIntervalMs: Number(process.env.SMOKE_POLL_INTERVAL_MS || 3_000),
    httpTimeoutMs: Number(process.env.SMOKE_HTTP_TIMEOUT_MS || 10_000)
};

// Adjust these paths if your Express router uses different URLs
const ENDPOINTS = {
    login: '/api/auth/login',
    deploy: '/api/deploy',
    service: (name) => `/api/services/${encodeURIComponent(name)}`,
    redeploy: (name) => `/api/services/${encodeURIComponent(name)}/redeploy`
};

const runId = crypto.randomBytes(3).toString('hex');
const NODE_SERVICE = `smoke-node-${runId}`;
const STATIC_SERVICE = `smoke-static-${runId}`;

// ============================================================================
// Helpers
// ============================================================================
function log(step, msg) {
    const ts = new Date().toISOString().split('T')[1].slice(0, 8);
    console.log(`[${ts}] [${step}] ${msg}`);
}

function fail(step, reason) {
    const err = new Error(`[${step}] ${reason}`);
    err.step = step;
    throw err;
}

async function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function execCmd(cmd, args) {
    try {
        const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 15_000 });
        return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
    } catch (err) {
        return {
            ok: false,
            stdout: (err.stdout || '').trim(),
            stderr: (err.stderr || err.message || '').trim()
        };
    }
}

class ApiClient {
    constructor(baseUrl) {
        this.baseUrl = baseUrl;
        this.token = null;
        this.cookies = [];
        this.apiKey = CONFIG.apiKey;
    }

    async request(method, endpoint, body = null) {
        const headers = { Accept: 'application/json' };
        if (body !== null) headers['Content-Type'] = 'application/json';
        if (this.token) headers.Authorization = `Bearer ${this.token}`;
        if (this.apiKey) headers['x-api-key'] = this.apiKey;
        if (this.cookies.length > 0) headers.Cookie = this.cookies.join('; ');

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), CONFIG.httpTimeoutMs);

        try {
            const res = await fetch(`${this.baseUrl}${endpoint}`, {
                method,
                headers,
                body: body !== null ? JSON.stringify(body) : undefined,
                signal: controller.signal
            });

            // Capture Set-Cookie headers if session cookies are used
            if (typeof res.headers.getSetCookie === 'function') {
                const setCookies = res.headers.getSetCookie();
                for (const raw of setCookies) {
                    const pair = raw.split(';')[0];
                    if (pair) this.cookies.push(pair);
                }
            }

            const text = await res.text();
            let json = null;
            try {
                json = text ? JSON.parse(text) : null;
            } catch (_) {
                json = { raw: text };
            }

            return { status: res.status, ok: res.ok, data: json, text };
        } finally {
            clearTimeout(timer);
        }
    }
}

// ============================================================================
// Lifecycle Steps
// ============================================================================
async function stepPreflight() {
    log('PREFLIGHT', 'Checking required config and Docker daemon...');

    if (!CONFIG.nodeRepoUrl || !CONFIG.staticRepoUrl) {
        fail(
            'PREFLIGHT',
            'Missing SMOKE_NODE_REPO or SMOKE_STATIC_REPO env vars. Provide Git repo URLs for a Node.js app and a static site.'
        );
    }

    if (!CONFIG.apiKey && (!CONFIG.email || !CONFIG.password)) {
        fail(
            'PREFLIGHT',
            'Missing credentials. Set SMOKE_API_KEY/ADMIN_API_KEY or SMOKE_EMAIL + SMOKE_PASSWORD.'
        );
    }

    const dockerCheck = await execCmd('docker', ['info', '--format', '{{.ServerVersion}}']);
    if (!dockerCheck.ok) {
        fail('PREFLIGHT', `Docker daemon unreachable: ${dockerCheck.stderr}`);
    }
    log('PREFLIGHT', `Docker Engine v${dockerCheck.stdout} is reachable.`);
}

async function stepAuth(api) {
    if (CONFIG.email && CONFIG.password) {
        log('AUTH', `Authenticating as ${CONFIG.email}...`);
        const res = await api.request('POST', ENDPOINTS.login, {
            email: CONFIG.email,
            password: CONFIG.password
        });

        if (!res.ok) {
            fail('AUTH', `Login failed (HTTP ${res.status}): ${res.text}`);
        }

        const token = res.data?.token || res.data?.accessToken || res.data?.data?.token;
        if (token) {
            api.token = token;
        }
        log('AUTH', 'Authenticated via login endpoint.');
        return;
    }

    log('AUTH', 'Using API key authentication.');
}

async function waitForServiceLive(api, serviceName, stepLabel) {
    const deadline = Date.now() + CONFIG.deployTimeoutMs;

    while (Date.now() < deadline) {
        const res = await api.request('GET', ENDPOINTS.service(serviceName));
        if (res.ok && res.data) {
            const svc = res.data.service || res.data.data || res.data;
            const status = String(svc.status || svc.state || '').toUpperCase();

            if (status === 'LIVE' || status === 'RUNNING' || status === 'ACTIVE') {
                log(stepLabel, `Service "${serviceName}" is LIVE.`);
                return svc;
            }
            if (status === 'FAILED' || status === 'ERROR' || status === 'CRASHED') {
                fail(stepLabel, `Service "${serviceName}" entered failure state: ${status}`);
            }
        }
        await sleep(CONFIG.pollIntervalMs);
    }

    fail(stepLabel, `Timed out waiting for "${serviceName}" to become LIVE after ${CONFIG.deployTimeoutMs}ms.`);
}

async function stepDeployNodeService(api) {
    log('DEPLOY-NODE', `Deploying Node.js service "${NODE_SERVICE}"...`);

    const payload = {
        general: {
            name: NODE_SERVICE,
            type: 'web',
            runtime: 'node',
            computePlan: 'micro'
        },
        source: {
            repoUrl: CONFIG.nodeRepoUrl,
            branch: CONFIG.nodeBranch
        },
        networking: {
            internalPort: CONFIG.nodePort
        },
        database: {
            engine: 'none'
        },
        environment: {
            NODE_ENV: 'production',
            SMOKE_TEST: 'true'
        }
    };

    const res = await api.request('POST', ENDPOINTS.deploy, payload);
    if (!res.ok) {
        fail('DEPLOY-NODE', `Deploy request failed (HTTP ${res.status}): ${res.text}`);
    }

    return waitForServiceLive(api, NODE_SERVICE, 'DEPLOY-NODE');
}

async function stepDeployStaticSite(api) {
    log('DEPLOY-STATIC', `Deploying static site "${STATIC_SERVICE}"...`);

    const payload = {
        general: {
            name: STATIC_SERVICE,
            type: 'static',
            runtime: 'static',
            computePlan: 'micro'
        },
        source: {
            repoUrl: CONFIG.staticRepoUrl,
            branch: CONFIG.staticBranch
        },
        database: {
            engine: 'none'
        }
    };

    const res = await api.request('POST', ENDPOINTS.deploy, payload);
    if (!res.ok) {
        fail('DEPLOY-STATIC', `Static deploy request failed (HTTP ${res.status}): ${res.text}`);
    }

    return waitForServiceLive(api, STATIC_SERVICE, 'DEPLOY-STATIC');
}

async function verifyHttp200ViaCaddy(serviceName, svcInfo, stepLabel) {
    const domain =
        svcInfo?.domain ||
        svcInfo?.url?.replace(/^https?:\/\//, '').split('/')[0] ||
        `${serviceName}.${CONFIG.baseDomain}`;

    log(stepLabel, `Verifying HTTP 200 via Caddy (${CONFIG.caddyUrl} with Host: ${domain})...`);

    const maxAttempts = 5;
    let lastError = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), CONFIG.httpTimeoutMs);
        try {
            const res = await fetch(`${CONFIG.caddyUrl}/`, {
                method: 'GET',
                headers: { Host: domain },
                redirect: 'follow',
                signal: controller.signal
            });

            if (res.status === 200) {
                log(stepLabel, `HTTP 200 OK confirmed for "${serviceName}" (${domain}).`);
                return;
            }
            lastError = `Expected HTTP 200, got HTTP ${res.status}`;
        } catch (err) {
            lastError = err.message;
        } finally {
            clearTimeout(timer);
        }
        await sleep(1500);
    }

    fail(stepLabel, `Caddy routing check failed for "${serviceName}" (${domain}): ${lastError}`);
}

async function stepRedeployNodeService(api) {
    log('REDEPLOY', `Triggering redeploy for "${NODE_SERVICE}"...`);

    const res = await api.request('POST', ENDPOINTS.redeploy(NODE_SERVICE), {});
    if (!res.ok) {
        fail('REDEPLOY', `Redeploy request failed (HTTP ${res.status}): ${res.text}`);
    }

    const svc = await waitForServiceLive(api, NODE_SERVICE, 'REDEPLOY');
    await verifyHttp200ViaCaddy(NODE_SERVICE, svc, 'REDEPLOY');
}

async function stepDeleteService(api, serviceName) {
    log('DELETE', `Deleting service "${serviceName}"...`);
    const res = await api.request('DELETE', ENDPOINTS.service(serviceName));
    if (!res.ok && res.status !== 404) {
        fail('DELETE', `Failed to delete "${serviceName}" (HTTP ${res.status}): ${res.text}`);
    }
    log('DELETE', `Service "${serviceName}" deleted via API.`);
}

// ============================================================================
// Teardown Assertions
// ============================================================================
async function assertCleanTeardown() {
    log('TEARDOWN', 'Verifying clean teardown of containers, images, networks, and Caddy configs...');
    const failures = [];

    // 1. Node.js container must be removed
    const containerCheck = await execCmd('docker', ['inspect', NODE_SERVICE]);
    if (containerCheck.ok) {
        failures.push(`Container "${NODE_SERVICE}" still exists in Docker.`);
    }

    // 2. Node.js image must be removed
    const imageTag = `${CONFIG.imagePrefix}/${NODE_SERVICE}:latest`;
    const imageCheck = await execCmd('docker', ['image', 'inspect', imageTag]);
    if (imageCheck.ok) {
        failures.push(`Docker image "${imageTag}" still exists.`);
    }

    // 3. Isolated Docker network (hs-s-<service>) must be removed
    const isolatedNet = `hs-s-${NODE_SERVICE}`;
    const netCheck = await execCmd('docker', ['network', 'inspect', isolatedNet]);
    if (netCheck.ok) {
        failures.push(`Isolated Docker network "${isolatedNet}" was not removed.`);
    }

    // 4. Caddy config files must be cleaned up for both services
    for (const svcName of [NODE_SERVICE, STATIC_SERVICE]) {
        const confPath = path.join(CONFIG.caddyConfDir, `${svcName}.conf`);
        if (fs.existsSync(confPath)) {
            failures.push(`Caddy config file still exists: ${confPath}`);
        }
    }

    // 5. Static site directory must be cleaned up
    const staticSiteDir = path.join(CONFIG.staticDir, STATIC_SERVICE);
    if (fs.existsSync(staticSiteDir)) {
        failures.push(`Static site directory still exists: ${staticSiteDir}`);
    }

    if (failures.length > 0) {
        fail('TEARDOWN', `Incomplete teardown:\n  - ${failures.join('\n  - ')}`);
    }

    log('TEARDOWN', 'All teardown assertions passed (containers, images, networks, Caddy configs, static files).');
}

// ============================================================================
// Main Runner
// ============================================================================
async function main() {
    const api = new ApiClient(CONFIG.baseUrl);
    const createdServices = [];
    let mainError = null;

    try {
        await stepPreflight();
        await stepAuth(api);

        // Deploy backend + static site
        const nodeSvc = await stepDeployNodeService(api);
        createdServices.push(NODE_SERVICE);

        const staticSvc = await stepDeployStaticSite(api);
        createdServices.push(STATIC_SERVICE);

        // Verify HTTP 200 via Caddy for both
        await verifyHttp200ViaCaddy(NODE_SERVICE, nodeSvc, 'VERIFY-NODE');
        await verifyHttp200ViaCaddy(STATIC_SERVICE, staticSvc, 'VERIFY-STATIC');

        // Trigger redeploy on Node.js service and re-verify
        await stepRedeployNodeService(api);

        // Delete both services
        await stepDeleteService(api, NODE_SERVICE);
        createdServices.splice(createdServices.indexOf(NODE_SERVICE), 1);

        await stepDeleteService(api, STATIC_SERVICE);
        createdServices.splice(createdServices.indexOf(STATIC_SERVICE), 1);

        // Small grace delay for async cleanup hooks
        await sleep(1500);

        // Assert zero leftover resources
        await assertCleanTeardown();

        log('PASS', 'Full HostShell smoke test completed successfully.');
        process.exit(0);
    } catch (err) {
        mainError = err;
        console.error(`\n❌ SMOKE TEST FAILED: ${err.message}`);
    } finally {
        // Best-effort cleanup if the test aborted mid-way
        for (const svcName of [...createdServices]) {
            log('CLEANUP', `Attempting best-effort delete of leftover service "${svcName}"...`);
            await api.request('DELETE', ENDPOINTS.service(svcName)).catch(() => {});
        }
        if (mainError) {
            process.exit(1);
        }
    }
}

main();