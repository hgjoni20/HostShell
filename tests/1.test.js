const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dbProvision = require('../src/services/dbProvisionService');
const containerMod = require('../src/services/docker/container');
const {
    renameDirIfExists,
    buildRestoredDatabaseConfig
} = require('../src/controllers/deploy/helpers');

test('[PERSISTENCE #100] Zero-copy SQLite persistence for hardcoded & unprovisioned container apps', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-test100-'));
    const fakeServiceDbsDir = path.join(tmpRoot, 'service-dbs');
    const prevUid = process.env.SQLITE_UID;
    const prevGid = process.env.SQLITE_GID;

    if (typeof process.getuid === 'function') {
        process.env.SQLITE_UID = String(process.getuid());
        process.env.SQLITE_GID = String(process.getgid());
    }

    t.after(() => {
        if (prevUid === undefined) delete process.env.SQLITE_UID;
        else process.env.SQLITE_UID = prevUid;
        if (prevGid === undefined) delete process.env.SQLITE_GID;
        else process.env.SQLITE_GID = prevGid;
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    await t.test('detectHardcodedSqlitePaths finds hardcoded DB paths and blocks out-of-bounds traversal', () => {
        const buildDir = path.join(tmpRoot, 'scan-app');
        fs.mkdirSync(path.join(buildDir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(buildDir, 'node_modules/some-lib'), { recursive: true });

        fs.writeFileSync(
            path.join(buildDir, 'server.js'),
            `
            const path = require('path');
            const sqlite3 = require('sqlite3');
            // comment: './ignored-comment.db'
            const db1 = new sqlite3.Database('./data/app.db');
            const db2 = new sqlite3.Database(path.join(__dirname, 'tasks.sqlite'));
            const bad1 = new sqlite3.Database('../escape.db');
            const bad2 = new sqlite3.Database('/etc/evil.sqlite');
            const pgUrl = 'postgresql://user:pass@host:5432/mydb.db';
            `
        );
        fs.writeFileSync(
            path.join(buildDir, 'src/store.js'),
            `
            const path = require('path');
            const dbPath = path.resolve(__dirname, 'local.sqlite3');
            `
        );
        fs.writeFileSync(
            path.join(buildDir, 'node_modules/some-lib/index.js'),
            `const ignored = './should-not-scan.db';`
        );

        const detected = dbProvision.detectHardcodedSqlitePaths(buildDir);
        assert.deepEqual(detected, ['data/app.db', 'src/local.sqlite3', 'tasks.sqlite']);
    });

    await t.test('pure data subdirectory gets direct :rw bind mount and survives full redeploy without overwriting data', () => {
        const serviceName = 'hardcoded-dir-app';
        const buildDir = path.join(tmpRoot, 'build-dir-app');
        fs.mkdirSync(buildDir, { recursive: true });
        fs.writeFileSync(path.join(buildDir, 'index.js'), `const db = './data/app.db';`);

        const first = dbProvision.prepareHardcodedSqlitePersistence(serviceName, buildDir, {
            baseDir: fakeServiceDbsDir
        });

        assert.equal(first.baseMount.containerDir, '/data');
        assert.equal(first.extraBinds.length, 1);
        assert.equal(first.extraBinds[0].containerDir, '/app/data');
        assert.equal(first.symlinks.length, 0);

        const prodDbFile = path.join(first.extraBinds[0].hostDir, 'app.db');
        fs.writeFileSync(prodDbFile, 'PRODUCTION-DATA-1GB-SIMULATED');

        fs.rmSync(buildDir, { recursive: true, force: true });
        fs.mkdirSync(path.join(buildDir, 'data'), { recursive: true });
        fs.writeFileSync(path.join(buildDir, 'index.js'), `const db = './data/app.db';`);
        fs.writeFileSync(path.join(buildDir, 'data/app.db'), 'STALE-REPO-FILE');

        const second = dbProvision.prepareHardcodedSqlitePersistence(serviceName, buildDir, {
            baseDir: fakeServiceDbsDir
        });

        assert.equal(second.extraBinds.length, 1);
        assert.equal(fs.readFileSync(prodDbFile, 'utf8'), 'PRODUCTION-DATA-1GB-SIMULATED');
        assert.equal(fs.existsSync(path.join(buildDir, 'data/app.db')), false);
    });

    await t.test('root /app and code-containing folder use symlinks into /data without shadowing source code', () => {
        const serviceName = 'hardcoded-root-app';
        const buildDir = path.join(tmpRoot, 'build-root-app');
        fs.mkdirSync(path.join(buildDir, 'db'), { recursive: true });

        fs.writeFileSync(path.join(buildDir, 'server.js'), `const d = './tasks.db';`);
        fs.writeFileSync(path.join(buildDir, 'db/init.js'), `const d = path.join(__dirname, 'users.sqlite');`);

        const first = dbProvision.prepareHardcodedSqlitePersistence(serviceName, buildDir, {
            baseDir: fakeServiceDbsDir
        });

        assert.equal(first.extraBinds.length, 0, 'Must never bind-mount /app or code-containing /app/db');
        assert.equal(first.symlinks.length, 2);

        const rootLink = fs.readlinkSync(path.join(buildDir, 'tasks.db'));
        const subLink = fs.readlinkSync(path.join(buildDir, 'db/users.sqlite'));
        assert.equal(rootLink, '/data/auto/root/tasks.db');
        assert.equal(subLink, '/data/auto/db/users.sqlite');

        const hostTasksFile = first.symlinks.find((s) => s.relativeFilePath === 'tasks.db').hostFilePath;
        fs.writeFileSync(hostTasksFile, 'SURVIVES-REDEPLOY');

        fs.rmSync(buildDir, { recursive: true, force: true });
        fs.mkdirSync(path.join(buildDir, 'db'), { recursive: true });
        fs.writeFileSync(path.join(buildDir, 'server.js'), `const d = './tasks.db';`);
        fs.writeFileSync(path.join(buildDir, 'db/init.js'), `const d = path.join(__dirname, 'users.sqlite');`);

        dbProvision.prepareHardcodedSqlitePersistence(serviceName, buildDir, {
            baseDir: fakeServiceDbsDir
        });

        assert.equal(fs.readFileSync(hostTasksFile, 'utf8'), 'SURVIVES-REDEPLOY');
        assert.equal(fs.existsSync(path.join(buildDir, 'db/init.js')), true);
        assert.equal(fs.readlinkSync(path.join(buildDir, 'tasks.db')), '/data/auto/root/tasks.db');
    });

    await t.test('container.js buildPersistentBinds mounts /data even without config.database and rejects unsafe mounts', () => {
        const binds = containerMod.buildPersistentBinds({
            database: null,
            persistentStorage: {
                baseMount: { hostDir: '/var/lib/hostshell/service-dbs/my-app', containerDir: '/data' },
                extraBinds: [
                    { hostDir: '/var/lib/hostshell/service-dbs/my-app/mounts/data', containerDir: '/app/data' },
                    { hostDir: '/tmp/evil1', containerDir: '/app' },
                    { hostDir: '/tmp/evil2', containerDir: '/' },
                    { hostDir: '/tmp/evil3', containerDir: '/app/../etc' }
                ]
            }
        });

        assert.deepEqual(binds, [
            '/var/lib/hostshell/service-dbs/my-app:/data:rw',
            '/var/lib/hostshell/service-dbs/my-app/mounts/data:/app/data:rw'
        ]);
    });

    await t.test('renameDirIfExists moves persistent directory safely and buildRestoredDatabaseConfig restores SQLite mount', async () => {
        const oldDir = path.join(tmpRoot, 'old-service-db');
        const newDir = path.join(tmpRoot, 'new-service-db');
        fs.mkdirSync(oldDir, { recursive: true });
        fs.writeFileSync(path.join(oldDir, 'hs_sq_app_abc123.sqlite'), 'SQLITE-PAYLOAD');

        await renameDirIfExists(oldDir, newDir);

        assert.equal(fs.existsSync(oldDir), false);
        assert.equal(fs.readFileSync(path.join(newDir, 'hs_sq_app_abc123.sqlite'), 'utf8'), 'SQLITE-PAYLOAD');

        // Must not overwrite an already existing destination directory
        const conflictOld = path.join(tmpRoot, 'conflict-old');
        fs.mkdirSync(conflictOld, { recursive: true });
        fs.writeFileSync(path.join(conflictOld, 'other.sqlite'), 'SHOULD-NOT-OVERWRITE');
        await renameDirIfExists(conflictOld, newDir);
        assert.equal(fs.existsSync(conflictOld), true);
        assert.equal(fs.existsSync(path.join(newDir, 'other.sqlite')), false);

        const restored = buildRestoredDatabaseConfig(
            {
                name: 'new-service-db',
                db_engine: 'sqlite',
                db_storage_path: path.join(newDir, 'hs_sq_app_abc123.sqlite')
            },
            1
        );

        assert.deepEqual(restored, {
            engine: 'sqlite',
            dbName: 'hs_sq_app_abc123',
            dbUser: null,
            mountHostDir: newDir,
            mountContainerDir: '/data',
            containerFilePath: '/data/hs_sq_app_abc123.sqlite',
            importedSeedName: null
        });
    });
});