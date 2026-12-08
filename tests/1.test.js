const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dbProvisionPath = path.resolve(__dirname, '../src/services/dbProvisionService.js');
const containerPath = path.resolve(__dirname, '../src/services/docker/container.js');
const deployPipelinePath = path.resolve(__dirname, '../src/services/deployPipelineService.js');
const deployControllerPath = path.resolve(__dirname, '../src/controllers/deployController.js');

const dbProvision = require(dbProvisionPath);
const containerMod = require(containerPath);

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

        // Deploy #1
        const first = dbProvision.prepareHardcodedSqlitePersistence(serviceName, buildDir, {
            baseDir: fakeServiceDbsDir
        });

        assert.equal(first.baseMount.containerDir, '/data');
        assert.equal(first.extraBinds.length, 1);
        assert.equal(first.extraBinds[0].containerDir, '/app/data');
        assert.equal(first.symlinks.length, 0);

        // Simulate app writing production data inside mounted host dir
        const prodDbFile = path.join(first.extraBinds[0].hostDir, 'app.db');
        fs.writeFileSync(prodDbFile, 'PRODUCTION-DATA-1GB-SIMULATED');

        // Simulate Manual Redeploy: wipe builds/<project> completely and re-clone repo (even with a stale seed file)
        fs.rmSync(buildDir, { recursive: true, force: true });
        fs.mkdirSync(path.join(buildDir, 'data'), { recursive: true });
        fs.writeFileSync(path.join(buildDir, 'index.js'), `const db = './data/app.db';`);
        fs.writeFileSync(path.join(buildDir, 'data/app.db'), 'STALE-REPO-FILE');

        // Deploy #2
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

        // db/ contains source code (init.js) AND hardcoded DB path -> must NOT bind-mount over /app/db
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

        // Simulate app writing data to persistent host path behind /data
        const hostTasksFile = first.symlinks.find((s) => s.relativeFilePath === 'tasks.db').hostFilePath;
        fs.writeFileSync(hostTasksFile, 'SURVIVES-REDEPLOY');

        // Wipe buildDir completely (redeploy) and re-run persistence prep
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

    await t.test('deployPipelineService.js prepares persistence before BUILD and deployController.js renames persistent dir', () => {
        const pipelineSrc = fs.readFileSync(deployPipelinePath, 'utf8');
        const deployStart = pipelineSrc.indexOf('async function runDeployPipeline');
        const deploySrc = pipelineSrc.slice(deployStart);

        const cloneIdx = deploySrc.indexOf("currentStage = 'CLONE'");
        const storageIdx = deploySrc.indexOf('prepareHardcodedSqlitePersistence');
        const buildIdx = deploySrc.indexOf("currentStage = 'BUILD'");

        assert.ok(
            cloneIdx !== -1 && storageIdx !== -1 && buildIdx !== -1 && cloneIdx < storageIdx && storageIdx < buildIdx,
            'prepareHardcodedSqlitePersistence must run after CLONE and before BUILD'
        );

        const controllerSrc = fs.readFileSync(deployControllerPath, 'utf8');
        const renameStart = controllerSrc.indexOf('async function renameService');
        const renameSrc = controllerSrc.slice(renameStart, renameStart + 2500);
        assert.match(renameSrc, /renameDirIfExists\s*\(\s*oldSqliteDir\s*,\s*newSqliteDir\s*\)/);
    });
});