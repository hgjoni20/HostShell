const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const deployRoutes = require('../src/routes/deployRoutes');
const { errorHandler } = require('../src/middlewares/errorHandler');
const {
    db,
    createUnverifiedUser,
    markUserEmailVerified,
    prepareDeploymentAtomic,
    getProjectByName,
    deleteProjectByNameForUser
} = require('../src/services/dbService');
const { SESSION_COOKIE_NAME, hashPassword, createSession } = require('../src/services/authService');

function createTestServer() {
    const app = express();
    app.use(express.json());
    app.use('/api', deployRoutes);
    app.use(errorHandler);
    return new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
        });
    });
}

test('Services API Integration (check-name, settings patch, rename guards)', async (t) => {
    const { server, baseUrl } = await createTestServer();
    const email = `srv-test-${Date.now()}@example.com`;
    const user = createUnverifiedUser(email, await hashPassword('SecretPass123!'), null, null, new Date().toISOString());
    markUserEmailVerified(user.id);
    const { rawToken } = createSession(user.id);
    const cookieHeader = `${SESSION_COOKIE_NAME}=${rawToken}`;

    const projName = `api-test-${Date.now().toString(36)}`;

    prepareDeploymentAtomic(projName, user.id, (port) => ({
        id: `srv-${projName}`,
        user_id: user.id,
        name: projName,
        repo_url: 'https://github.com/octocat/Hello-World.git',
        branch: 'main',
        dockerfile_path: '',
        env_json: JSON.stringify({ DB_PASS: 'real-secret-value', NODE_ENV: 'production' }),
        container_port: 3000,
        host_port: port,
        url: `http://${projName}.localhost`,
        compute_plan: 'standard',
        maintenance_mode: 0,
        container_id: null,
        status: 'live',
        config_json: JSON.stringify({
            general: { name: projName, computePlan: 'standard' },
            build: { repoUrl: 'https://github.com/octocat/Hello-World.git', branch: 'main' },
            deploy: { startCommand: 'node server.js' },
            networking: { internalPort: 3000, customDomain: '' },
            environment: { DB_PASS: 'real-secret-value', NODE_ENV: 'production' }
        }),
        build_logs: '',
        last_error: null,
        updated_at: new Date().toISOString()
    }));

    t.after(() => {
        deleteProjectByNameForUser(projName, user.id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
        db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
        server.close();
    });

    await t.test('GET /api/services/check-name returns available:false for taken names and true for free names', async () => {
        const taken = await fetch(`${baseUrl}/api/services/check-name?name=${projName}`, {
            headers: { Cookie: cookieHeader }
        });
        assert.equal(taken.status, 200);
        assert.equal((await taken.json()).available, false);

        const free = await fetch(`${baseUrl}/api/services/check-name?name=free-slug-9999`, {
            headers: { Cookie: cookieHeader }
        });
        assert.equal(free.status, 200);
        assert.equal((await free.json()).available, true);
    });

    await t.test('PATCH /api/services/:name preserves real secret when UI submits masked value', async () => {
        const res = await fetch(`${baseUrl}/api/services/${projName}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
            body: JSON.stringify({
                environment: {
                    DB_PASS: '••••••••',
                    NODE_ENV: 'staging'
                }
            })
        });
        assert.equal(res.status, 200);

        const row = getProjectByName(projName);
        const savedEnv = JSON.parse(row.env_json);
        assert.equal(savedEnv.DB_PASS, 'real-secret-value');
        assert.equal(savedEnv.NODE_ENV, 'staging');
    });

    await t.test('PATCH /api/services/:name/rename rejects identical or invalid slugs', async () => {
        const same = await fetch(`${baseUrl}/api/services/${projName}/rename`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
            body: JSON.stringify({ newName: projName })
        });
        assert.equal(same.status, 400);

        const invalid = await fetch(`${baseUrl}/api/services/${projName}/rename`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
            body: JSON.stringify({ newName: '../hacked' })
        });
        assert.equal(invalid.status, 400);
    });
});