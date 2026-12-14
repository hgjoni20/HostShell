const test = require('node:test');
const assert = require('node:assert/strict');
const { db } = require('../src/services/db/connection');
const {
    prepareDeploymentAtomic,
    getProjectsByUser,
    getProjectByName,
    renameProjectAtomic,
    deleteProjectByNameForUser
} = require('../src/services/dbService');

test.beforeEach(() => {
    db.prepare(`
        INSERT OR IGNORE INTO users (id, email, username, full_name, surname, hash, email_verified)
        VALUES (1, 'test-admin@hostshell.local', 'testadmin', 'Test', 'Admin', '!TEST_HASH', 1)
    `).run();
});

test('DB Lifecycle: unique port allocation, secret masking, and atomic rename', () => {
    const p1 = `test-proj-a-${Date.now().toString(36)}`;
    const p2 = `test-proj-b-${Date.now().toString(36)}`;
    const p2Renamed = `${p2}-new`;

    try {
        const res1 = prepareDeploymentAtomic(p1, 1, (port) => ({
            id: `id-${p1}`,
            user_id: 1,
            name: p1,
            repo_url: 'https://github.com/user/a.git',
            branch: 'main',
            dockerfile_path: '',
            env_json: JSON.stringify({ API_SECRET: 'top-secret-value' }),
            container_port: 3000,
            host_port: port,
            url: `http://${p1}.localhost`,
            compute_plan: 'standard',
            maintenance_mode: 0,
            container_id: null,
            status: 'live',
            config_json: JSON.stringify({
                general: { name: p1, computePlan: 'standard' },
                environment: { API_SECRET: 'top-secret-value' }
            }),
            build_logs: '',
            last_error: null,
            updated_at: new Date().toISOString()
        }));

        const res2 = prepareDeploymentAtomic(p2, 1, (port) => ({
            id: `id-${p2}`,
            user_id: 1,
            name: p2,
            repo_url: 'https://github.com/user/b.git',
            branch: 'main',
            dockerfile_path: '',
            env_json: '{}',
            container_port: 3000,
            host_port: port,
            url: `http://${p2}.localhost`,
            compute_plan: 'standard',
            maintenance_mode: 0,
            container_id: null,
            status: 'live',
            config_json: JSON.stringify({ general: { name: p2, computePlan: 'standard' } }),
            build_logs: '',
            last_error: null,
            updated_at: new Date().toISOString()
        }));

        assert.notEqual(res1.hostPort, res2.hostPort);

        const listed = getProjectsByUser(1).find((x) => x.general?.name === p1);
        assert.equal(listed.environment.API_SECRET, '••••••••');

        renameProjectAtomic(p2, p2Renamed, 1, {
            url: `http://${p2Renamed}.localhost`,
            configJson: JSON.stringify({ general: { name: p2Renamed, computePlan: 'standard' } }),
            dbStoragePath: null
        });

        assert.equal(getProjectByName(p2), undefined);
        assert.equal(getProjectByName(p2Renamed)?.host_port, res2.hostPort);
    } finally {
        deleteProjectByNameForUser(p1, 1);
        deleteProjectByNameForUser(p2, 1);
        deleteProjectByNameForUser(p2Renamed, 1);
    }
});