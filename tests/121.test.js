const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');

const dbService = require('../src/services/dbService');
const caddyServicePath = require.resolve('../src/services/caddyService');
const proxyServicePath = require.resolve('../src/services/proxyService');

function listen(server) {
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve(server.address().port);
        });
    });
}

function close(server) {
    return new Promise((resolve) => server.close(() => resolve()));
}

test('Preview proxy strips Set-Cookie, inbound auth headers, and enforces sandbox CSP', async () => {
    let receivedUpstreamHeaders = null;

    const upstreamServer = http.createServer((req, res) => {
        receivedUpstreamHeaders = { ...req.headers };
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Set-Cookie': 'evil_session=12345; Path=/; HttpOnly',
            'Content-Security-Policy': "default-src * 'unsafe-inline' 'unsafe-eval'"
        });
        res.end('<h1>Upstream App</h1>');
    });

    const upstreamPort = await listen(upstreamServer);

    const prevCaddyInDocker = process.env.CADDY_IN_DOCKER;
    process.env.CADDY_IN_DOCKER = 'false';

    const originalGetProjectByName = dbService.getProjectByName;
    dbService.getProjectByName = (name) => {
        if (name === 'demo-app') {
            return {
                name: 'demo-app',
                status: 'LIVE',
                compute_plan: 'micro',
                maintenance_mode: 0,
                host_port: upstreamPort,
                container_port: upstreamPort
            };
        }
        return originalGetProjectByName(name);
    };

    delete require.cache[caddyServicePath];
    delete require.cache[proxyServicePath];
    const { proxyToService, PREVIEW_SANDBOX_CSP } = require('../src/services/proxyService');

    const app = express();
    app.use('/preview/:name', proxyToService);
    const proxyServer = http.createServer(app);
    const proxyPort = await listen(proxyServer);

    try {
        const res = await fetch(`http://127.0.0.1:${proxyPort}/preview/demo-app/`, {
            headers: {
                Cookie: 'minipaas_sid=super-secret-session',
                Authorization: 'Bearer top-secret-token'
            }
        });

        const body = await res.text();
        assert.equal(res.status, 200, `Expected 200 but got ${res.status}: ${body}`);

        assert.equal(receivedUpstreamHeaders.cookie, undefined, 'Inbound Cookie must be stripped');
        assert.equal(receivedUpstreamHeaders.authorization, undefined, 'Inbound Authorization must be stripped');

        assert.equal(res.headers.get('set-cookie'), null, 'Upstream Set-Cookie must be stripped');

        const csp = res.headers.get('content-security-policy');
        assert.equal(csp, PREVIEW_SANDBOX_CSP);
        assert.equal(csp.includes('allow-same-origin'), false, 'CSP must NOT include allow-same-origin');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    } finally {
        if (prevCaddyInDocker === undefined) {
            delete process.env.CADDY_IN_DOCKER;
        } else {
            process.env.CADDY_IN_DOCKER = prevCaddyInDocker;
        }
        dbService.getProjectByName = originalGetProjectByName;
        delete require.cache[caddyServicePath];
        delete require.cache[proxyServicePath];
        await close(proxyServer);
        await close(upstreamServer);
    }
});