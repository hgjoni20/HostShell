const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { db } = require('../src/services/db/connection');
const {
    prepareDeploymentAtomic,
    getProjectByName,
    deleteProjectByNameForUser
} = require('../src/services/db/projectRepo');

test.beforeEach(() => {
    db.prepare(`
        INSERT OR IGNORE INTO users (id, email, username, full_name, surname, hash, email_verified)
        VALUES (1, 'test-admin@hostshell.local', 'testadmin', 'Test', 'Admin', '!TEST_HASH', 1)
    `).run();
});

function buildRecord(serviceName, userId, plan, hostPort) {
    return {
        id: crypto.randomUUID(),
        user_id: userId,
        name: serviceName,
        repo_url: 'https://github.com/example/demo.git',
        branch: 'main',
        dockerfile_path: '',
        env_json: '{}',
        container_port: 3000,
        host_port: hostPort,
        url: `http://${serviceName}.localhost`,
        compute_plan: plan,
        maintenance_mode: 0,
        container_id: null,
        status: 'DEPLOYING',
        config_json: JSON.stringify({ general: { name: serviceName, computePlan: plan } }),
        build_logs: '',
        last_error: null,
        updated_at: new Date().toISOString()
    };
}

test('prepareDeploymentAtomic allocates a free hostPort when upgrading from static to dynamic', () => {
    const serviceName = `port-upgrade-${crypto.randomBytes(4).toString('hex')}`;
    const userId = 1;

    try {
        // 1. Initial deploy as static -> hostPort must be null
        const staticRes = prepareDeploymentAtomic(
            serviceName,
            userId,
            (port) => buildRecord(serviceName, userId, 'static', port),
            { isStatic: true }
        );
        assert.equal(staticRes.hostPort, null);
        assert.equal(getProjectByName(serviceName).host_port, null);

        // 2. Redeploy as dynamic (micro) -> must allocate a free port >= 10000
        const dynamicRes = prepareDeploymentAtomic(
            serviceName,
            userId,
            (port) => buildRecord(serviceName, userId, 'micro', port),
            { isStatic: false }
        );
        assert.equal(dynamicRes.existed, true);
        assert.equal(typeof dynamicRes.hostPort, 'number');
        assert.ok(dynamicRes.hostPort >= 10000);
        assert.equal(getProjectByName(serviceName).host_port, dynamicRes.hostPort);

        // 3. Redeploy again as dynamic (standard) -> must preserve allocated port
        const dynamicAgain = prepareDeploymentAtomic(
            serviceName,
            userId,
            (port) => buildRecord(serviceName, userId, 'standard', port),
            { isStatic: false }
        );
        assert.equal(dynamicAgain.hostPort, dynamicRes.hostPort);

        // 4. Downgrade back to static -> hostPort becomes null again
        const backToStatic = prepareDeploymentAtomic(
            serviceName,
            userId,
            (port) => buildRecord(serviceName, userId, 'static', port),
            { isStatic: true }
        );
        assert.equal(backToStatic.hostPort, null);
        assert.equal(getProjectByName(serviceName).host_port, null);
    } finally {
        deleteProjectByNameForUser(serviceName, userId);
    }
});