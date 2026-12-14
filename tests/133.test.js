const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { db } = require('../src/services/db/connection');
const {
    MAX_BUILD_LOG_BYTES,
    appendBuildLog,
    getProjectByName,
    deleteProjectByNameForUser
} = require('../src/services/db/projectRepo');
const {
    MAX_IMPORT_JOBS,
    importJobs,
    enqueueDbImportJob,
    getImportJobStatus
} = require('../src/services/dbProvision/seedImport');

test.beforeEach(() => {
    db.prepare(`
        INSERT OR IGNORE INTO users (id, email, username, full_name, surname, hash, email_verified)
        VALUES (1, 'test-admin@hostshell.local', 'testadmin', 'Test', 'Admin', '!TEST_HASH', 1)
    `).run();
});

test('appendBuildLog truncates projects.build_logs to MAX_BUILD_LOG_BYTES (32 KB)', () => {
    const serviceName = `logcap-${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();

    db.prepare(`
        INSERT INTO projects (
            id, user_id, name, repo_url, branch, dockerfile_path,
            env_json, container_port, host_port, url, compute_plan,
            maintenance_mode, container_id, status, config_json,
            build_logs, last_error, updated_at
        ) VALUES (?, 1, ?, 'https://github.com/example/app.git', 'main', '', '{}', NULL, NULL, '/preview/x/', 'static', 0, NULL, 'building', '{}', '', NULL, ?)
    `).run(crypto.randomUUID(), serviceName, now);

    try {
        const chunk = 'A'.repeat(2048);
        for (let i = 0; i < 25; i++) {
            appendBuildLog(serviceName, `line-${i} ${chunk}`);
        }
        appendBuildLog(serviceName, 'FINAL_MARKER_LINE');

        const row = getProjectByName(serviceName);
        const byteLen = Buffer.byteLength(row.build_logs, 'utf8');

        assert.ok(
            byteLen <= MAX_BUILD_LOG_BYTES,
            `Expected build_logs <= ${MAX_BUILD_LOG_BYTES} bytes, got ${byteLen}`
        );
        assert.ok(
            row.build_logs.includes('FINAL_MARKER_LINE'),
            'Most recent log line must be preserved after truncation'
        );
        assert.ok(
            !row.build_logs.includes('line-0 '),
            'Oldest log lines should be evicted'
        );
    } finally {
        deleteProjectByNameForUser(serviceName, 1);
    }
});

test('enqueueDbImportJob evicts finished entries once importJobs exceeds MAX_IMPORT_JOBS', async () => {
    importJobs.clear();
    const firstIds = [];

    for (let i = 0; i < MAX_IMPORT_JOBS + 15; i++) {
        const { jobId, promise } = enqueueDbImportJob({ label: `job-${i}` }, async () => 'ok');
        if (i < 15) firstIds.push(jobId);
        await promise;
    }

    assert.equal(
        importJobs.size,
        MAX_IMPORT_JOBS,
        `importJobs size should be capped at ${MAX_IMPORT_JOBS}, got ${importJobs.size}`
    );

    for (const oldId of firstIds) {
        assert.equal(getImportJobStatus(oldId), null, `Old finished job ${oldId} should have been evicted`);
    }
});