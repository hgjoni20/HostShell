process.env.CADDY_IN_DOCKER = 'false';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { proxyToService } = require('../src/services/proxyService');
const {
    prepareDeploymentAtomic,
    deleteProjectByNameForUser,
    updateProjectMaintenance
} = require('../src/services/dbService');
const { stageDatabaseSeedFile } = require('../src/services/dbProvisionService');

test('[SECURITY #2 & #11] Proxy /preview/:name strips auth headers and enforces 503 Maintenance', async (t) => {
    let receivedHeaders = {};
    const upstream = http.createServer((req, res) => {
        receivedHeaders = req.headers;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamPort = upstream.address().port;

    const app = express();
    app.use('/preview/:name', proxyToService);
    const panelServer = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const panelPort = panelServer.address().port;

    const projName = `proxy-sec-${Date.now().toString(36)}`;
    prepareDeploymentAtomic(projName, 1, () => ({
        id: `srv-${projName}`,
        user_id: 1,
        name: projName,
        repo_url: 'https://github.com/octocat/Hello-World.git',
        branch: 'main',
        dockerfile_path: '',
        env_json: '{}',
        container_port: upstreamPort,
        host_port: upstreamPort,
        url: `/preview/${projName}/`,
        compute_plan: 'standard',
        maintenance_mode: 0,
        container_id: null,
        status: 'live',
        config_json: JSON.stringify({ general: { name: projName, computePlan: 'standard' } }),
        build_logs: '',
        last_error: null,
        updated_at: new Date().toISOString()
    }));

    t.after(() => {
        deleteProjectByNameForUser(projName, 1);
        upstream.close();
        panelServer.close();
    });

    await t.test('Must NOT forward Cookie or Authorization headers to upstream container', async () => {
        const res = await fetch(`http://127.0.0.1:${panelPort}/preview/${projName}/`, {
            headers: {
                Cookie: 'minipaas_sid=super_secret_session_token',
                Authorization: 'Bearer secret_jwt'
            }
        });
        assert.equal(res.status, 200);
        assert.equal(receivedHeaders.cookie, undefined, 'Session cookie leaked to upstream container');
        assert.equal(receivedHeaders.authorization, undefined, 'Authorization header leaked to upstream container');
    });

    await t.test('Must return HTTP 503 when project is in Maintenance Mode', async () => {
        updateProjectMaintenance(projName, 1, true, JSON.stringify({
            general: { name: projName, computePlan: 'standard' },
            operations: { maintenanceMode: true }
        }));

        const res = await fetch(`http://127.0.0.1:${panelPort}/preview/${projName}/`);
        assert.equal(res.status, 503);
    });
});

test('[SECURITY #3] SQLite seed import rejects .sql files containing ATTACH DATABASE', async () => {
    const evilSql = Buffer.from(
        "ATTACH DATABASE '/tmp/pwned.db' AS pwn; CREATE TABLE pwn.x(a TEXT);",
        'utf8'
    );
    await assert.rejects(
        () => stageDatabaseSeedFile({
            draftId: 'dbd_0123456789abcdef01234567',
            engine: 'sqlite',
            originalName: 'evil.sql',
            buffer: evilSql
        }),
        /ATTACH|forbidden|not allowed|unsafe/i
    );
});

test('[SECURITY #5 & #10] gitService.js blocks redirects and avoids leaking full process.env', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../src/services/gitService.js'), 'utf8');
    assert.match(src, /protocol\.allow=never/, 'Missing protocol.allow=never in gitService.js');
    assert.match(src, /http\.followRedirects=false/, 'Missing http.followRedirects=false in gitService.js');
    assert.doesNotMatch(src, /\.\.\.process\.env/, 'gitService.js must not spread full process.env');
});