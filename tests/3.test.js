const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Readable } = require('stream');
const express = require('express');

const {
    stageDatabaseSeedFile,
    enqueueDbImportJob,
    getImportJobStatus
} = require('../src/services/dbProvision/seedImport');

const VALID_DRAFT_ID = 'dbd_0123456789abcdef01234567';

test('[DB IMPORT] stageDatabaseSeedFile streaming validation & cleanup', async (t) => {
    await t.test('streams valid PostgreSQL .dump (PGDMP) and .sql.gz to disk', async () => {
        const dumpStream = Readable.from([Buffer.from('PGDMP'), Buffer.from('mock-dump-payload')]);
        const dumpRes = await stageDatabaseSeedFile({
            draftId: VALID_DRAFT_ID,
            engine: 'postgres',
            originalName: 'backup.dump',
            inputStream: dumpStream
        });

        try {
            assert.equal(dumpRes.originalName, 'backup.dump');
            assert.equal(dumpRes.sizeBytes, 5 + 'mock-dump-payload'.length);
            assert.equal(fs.existsSync(dumpRes.stagingPath), true);
        } finally {
            await fs.promises.rm(dumpRes.stagingPath, { force: true });
        }

        const gzPayload = zlib.gzipSync(Buffer.from('CREATE TABLE t (id INT);\n'));
        const gzStream = Readable.from([gzPayload.subarray(0, 4), gzPayload.subarray(4)]);
        const gzRes = await stageDatabaseSeedFile({
            draftId: VALID_DRAFT_ID,
            engine: 'mysql',
            originalName: 'seed.sql.gz',
            inputStream: gzStream
        });

        try {
            assert.equal(gzRes.originalName, 'seed.sql.gz');
            assert.equal(gzRes.sizeBytes, gzPayload.length);
            assert.equal(fs.existsSync(gzRes.stagingPath), true);
        } finally {
            await fs.promises.rm(gzRes.stagingPath, { force: true });
        }
    });

    await t.test('rejects invalid headers and empty streams', async () => {
        await assert.rejects(
            () => stageDatabaseSeedFile({
                draftId: VALID_DRAFT_ID,
                engine: 'postgres',
                originalName: 'fake.dump',
                inputStream: Readable.from([Buffer.from('NOTPGDMP_DATA')])
            }),
            (err) => err.statusCode === 400 && /PGDMP/i.test(err.message)
        );

        await assert.rejects(
            () => stageDatabaseSeedFile({
                draftId: VALID_DRAFT_ID,
                engine: 'mysql',
                originalName: 'empty.sql',
                inputStream: Readable.from([])
            }),
            (err) => err.statusCode === 400 && /empty/i.test(err.message)
        );
    });

    await t.test('blocks forbidden SQLite statements even when split across stream chunks', async () => {
        const splitStream = Readable.from([
            Buffer.from('CREATE TABLE items (id INT);\nPRA'),
            Buffer.from('GMA writable_schema = ON;\n')
        ]);

        await assert.rejects(
            () => stageDatabaseSeedFile({
                draftId: VALID_DRAFT_ID,
                engine: 'sqlite',
                originalName: 'evil.sql',
                inputStream: splitStream
            }),
            (err) => err.statusCode === 400 && /Unsafe SQLite statement/i.test(err.message)
        );
    });
});

test('[DB IMPORT QUEUE] enqueueDbImportJob enforces concurrency=1 and recovers after errors', async () => {
    const timeline = [];

    const job1 = enqueueDbImportJob({ label: 'job-1' }, async () => {
        timeline.push('start-1');
        await new Promise((r) => setTimeout(r, 40));
        timeline.push('end-1');
        return 'ok-1';
    });

    const job2 = enqueueDbImportJob({ label: 'job-2' }, async () => {
        timeline.push('start-2');
        throw new Error('simulated import error');
    });

    const job3 = enqueueDbImportJob({ label: 'job-3' }, async () => {
        timeline.push('start-3');
        return 'ok-3';
    });

    const res1 = await job1.promise;
    assert.equal(res1, 'ok-1');
    await assert.rejects(() => job2.promise, /simulated import error/);
    const res3 = await job3.promise;
    assert.equal(res3, 'ok-3');

    assert.deepEqual(timeline, ['start-1', 'end-1', 'start-2', 'start-3']);
    assert.equal(getImportJobStatus(job1.jobId)?.state, 'completed');
    assert.equal(getImportJobStatus(job2.jobId)?.state, 'failed');
    assert.equal(getImportJobStatus(job3.jobId)?.state, 'completed');
});

test('[DB EXPORT] downloadSqliteBackup serves owned SQLite file and blocks invalid/unowned access', async (t) => {
    const tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'hostshell-backup-test-'));
    const sqliteDir = path.join(tmpRoot, 'my-sqlite-app');
    const outsideFile = path.join(tmpRoot, 'secret.sqlite');
    await fs.promises.mkdir(sqliteDir, { recursive: true });

    const validDbPath = path.join(sqliteDir, 'app_data.sqlite');
    const dbBytes = Buffer.from('SQLite format 3\0' + 'A'.repeat(100));
    await fs.promises.writeFile(validDbPath, dbBytes);
    await fs.promises.writeFile(outsideFile, Buffer.from('OUTSIDE_SECRET'));

    const symlinkDir = path.join(tmpRoot, 'symlink-app');
    await fs.promises.mkdir(symlinkDir, { recursive: true });
    const symlinkDbPath = path.join(symlinkDir, 'escape.sqlite');
    await fs.promises.symlink(outsideFile, symlinkDbPath);

    const dbServicePath = require.resolve('../src/services/dbService');
    const dbProvisionPath = require.resolve('../src/services/dbProvisionService');
    const manageControllerPath = require.resolve('../src/controllers/deploy/serviceManageController');

    const origDbService = require.cache[dbServicePath];
    const origDbProvision = require.cache[dbProvisionPath];
    const origManageController = require.cache[manageControllerPath];

    const fakeProjects = {
        'my-sqlite-app': { name: 'my-sqlite-app', user_id: 1, db_engine: 'sqlite', db_storage_path: validDbPath },
        'pg-app': { name: 'pg-app', user_id: 1, db_engine: 'postgres', db_storage_path: 'pg_db_1' },
        'symlink-app': { name: 'symlink-app', user_id: 1, db_engine: 'sqlite', db_storage_path: symlinkDbPath }
    };

    require.cache[dbServicePath] = {
        id: dbServicePath,
        filename: dbServicePath,
        loaded: true,
        exports: {
            ...require(dbServicePath),
            getProjectByNameForUser: (name, userId) => {
                const p = fakeProjects[name];
                return p && p.user_id === userId ? p : null;
            }
        }
    };

    require.cache[dbProvisionPath] = {
        id: dbProvisionPath,
        filename: dbProvisionPath,
        loaded: true,
        exports: {
            ...require(dbProvisionPath),
            resolveSafeSqliteServiceDir: (serviceName) => path.join(tmpRoot, serviceName)
        }
    };

    delete require.cache[manageControllerPath];
    const { downloadSqliteBackup } = require(manageControllerPath);

    const app = express();
    app.use((req, _res, next) => {
        req.user = { id: Number(req.headers['x-test-user'] || 1) };
        next();
    });
    app.get('/api/services/:name/database/backup', downloadSqliteBackup);

    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    t.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        if (origDbService) require.cache[dbServicePath] = origDbService;
        else delete require.cache[dbServicePath];
        if (origDbProvision) require.cache[dbProvisionPath] = origDbProvision;
        else delete require.cache[dbProvisionPath];
        if (origManageController) require.cache[manageControllerPath] = origManageController;
        else delete require.cache[manageControllerPath];
        await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    });

    // 1. Owned SQLite project downloads cleanly
    const okRes = await fetch(`${baseUrl}/api/services/my-sqlite-app/database/backup`);
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get('content-disposition') || '', /filename="app_data\.sqlite"/);
    const downloaded = Buffer.from(await okRes.arrayBuffer());
    assert.deepEqual(downloaded, dbBytes);

    // 2. Non-SQLite project returns 404
    const pgRes = await fetch(`${baseUrl}/api/services/pg-app/database/backup`);
    assert.equal(pgRes.status, 404);

    // 3. Another user cannot download
    const unownedRes = await fetch(`${baseUrl}/api/services/my-sqlite-app/database/backup`, {
        headers: { 'x-test-user': '999' }
    });
    assert.equal(unownedRes.status, 404);

    // 4. Symlink escaping project dir is blocked
    const escapeRes = await fetch(`${baseUrl}/api/services/symlink-app/database/backup`);
    assert.equal(escapeRes.status, 404);
});