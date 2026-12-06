process.env.BASE_DOMAIN = 'hostshell.example.com';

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
    deleteProjectByNameForUser
} = require('../src/services/dbService');
const { createSession, SESSION_COOKIE_NAME } = require('../src/services/authService');

function buildTestApp() {
    const app = express();
    app.use(express.json());
    app.use('/api', deployRoutes);
    app.use(errorHandler);
    return app;
}

test('[SECURITY #70] customDomain validation & uniqueness enforcement', async (t) => {
    const app = buildTestApp();
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const suffix = Date.now().toString(36);
    const userA = createUnverifiedUser(`dom-a-${suffix}@example.com`, 'hash', 'otp', new Date(Date.now() + 60000).toISOString(), new Date().toISOString());
    markUserEmailVerified(userA.id);

    const userB = createUnverifiedUser(`dom-b-${suffix}@example.com`, 'hash', 'otp', new Date(Date.now() + 60000).toISOString(), new Date().toISOString());
    markUserEmailVerified(userB.id);
    const cookieB = `${SESSION_COOKIE_NAME}=${createSession(userB.id).rawToken}`;

    const projA = `proj-dom-a-${suffix}`;
    const projB = `proj-dom-b-${suffix}`;
    const takenDomain = `app-${suffix}.customclient.com`;

    prepareDeploymentAtomic(projA, userA.id, () => ({
        id: `srv-${projA}`,
        user_id: userA.id,
        name: projA,
        repo_url: 'https://github.com/octocat/Hello-World.git',
        branch: 'main',
        dockerfile_path: '',
        env_json: '{}',
        container_port: 3000,
        host_port: 19871,
        url: `https://${takenDomain}`,
        compute_plan: 'standard',
        maintenance_mode: 0,
        container_id: null,
        status: 'live',
        config_json: JSON.stringify({
            general: { name: projA, computePlan: 'standard' },
            networking: { internalPort: 3000, customDomain: takenDomain }
        }),
        build_logs: '',
        last_error: null,
        updated_at: new Date().toISOString()
    }));

    prepareDeploymentAtomic(projB, userB.id, () => ({
        id: `srv-${projB}`,
        user_id: userB.id,
        name: projB,
        repo_url: 'https://github.com/octocat/Hello-World.git',
        branch: 'main',
        dockerfile_path: '',
        env_json: '{}',
        container_port: 3000,
        host_port: 19872,
        url: `https://${projB}.hostshell.example.com`,
        compute_plan: 'standard',
        maintenance_mode: 0,
        container_id: null,
        status: 'live',
        config_json: JSON.stringify({
            general: { name: projB, computePlan: 'standard' },
            networking: { internalPort: 3000, customDomain: '' }
        }),
        build_logs: '',
        last_error: null,
        updated_at: new Date().toISOString()
    }));

    t.after(() => {
        deleteProjectByNameForUser(projA, userA.id);
        deleteProjectByNameForUser(projB, userB.id);
        db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(userA.id, userB.id);
        server.close();
    });

    await t.test('Rejects panel BASE_DOMAIN and reserved platform subdomains with 400', async () => {
        for (const forbidden of ['hostshell.example.com', 'panel.hostshell.example.com', 'api.hostshell.example.com']) {
            const res = await fetch(`${baseUrl}/api/services/deploy`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Cookie: cookieB },
                body: JSON.stringify({
                    general: { name: `new-${suffix}`, computePlan: 'standard' },
                    build: { repoUrl: 'https://github.com/octocat/Hello-World.git', branch: 'main' },
                    deploy: { startCommand: 'npm start' },
                    networking: { internalPort: 3000, customDomain: forbidden }
                })
            });
            assert.equal(res.status, 400, `Expected 400 for reserved domain "${forbidden}", got ${res.status}`);
        }
    });

    await t.test('Rejects customDomain already claimed by another project on POST /api/services/deploy with 409', async () => {
        const res = await fetch(`${baseUrl}/api/services/deploy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookieB },
            body: JSON.stringify({
                general: { name: `new-claim-${suffix}`, computePlan: 'standard' },
                build: { repoUrl: 'https://github.com/octocat/Hello-World.git', branch: 'main' },
                deploy: { startCommand: 'npm start' },
                networking: { internalPort: 3000, customDomain: takenDomain }
            })
        });
        assert.equal(res.status, 409);
    });

    await t.test('Rejects customDomain already claimed by another project on PATCH /api/services/:name with 409', async () => {
        const res = await fetch(`${baseUrl}/api/services/${projB}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: cookieB },
            body: JSON.stringify({
                networking: { customDomain: takenDomain }
            })
        });
        assert.equal(res.status, 409);
    });
});