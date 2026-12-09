const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const dbProvision = require('../src/services/dbProvisionService');

const seedImportModPath = require.resolve('../src/services/dbProvision/seedImport');
const provisionerModPath = require.resolve('../src/services/dbProvision/provisioner');

test('[SECURITY #73] SQLite permissions, import timeout & credential file passing', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-test73-'));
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

    await t.test('applySqliteOwnershipAndModes tightens directory to 0o750 and database/WAL files to 0o660', () => {
        const dbDir = path.join(tmpRoot, 'tight-perms');
        const dbFile = path.join(dbDir, 'app.sqlite');
        const walFile = `${dbFile}-wal`;
        const shmFile = `${dbFile}-shm`;

        fs.mkdirSync(dbDir, { recursive: true });
        fs.writeFileSync(dbFile, 'db');
        fs.writeFileSync(walFile, 'wal');
        fs.writeFileSync(shmFile, 'shm');

        // Start with insecure world-writable modes to prove the function actually tightens them
        fs.chmodSync(dbDir, 0o777);
        fs.chmodSync(dbFile, 0o666);
        fs.chmodSync(walFile, 0o666);
        fs.chmodSync(shmFile, 0o666);

        dbProvision.applySqliteOwnershipAndModes(dbDir, dbFile);

        assert.equal(fs.statSync(dbDir).mode & 0o777, 0o750);
        assert.equal(fs.statSync(dbFile).mode & 0o777, 0o660);
        assert.equal(fs.statSync(walFile).mode & 0o777, 0o660);
        assert.equal(fs.statSync(shmFile).mode & 0o777, 0o660);
    });

    await t.test('validateSqliteSeedSql blocks dangerous SQLite statements while allowing safe SQL and literals', () => {
        const safeSql = `
            -- ATTACH DATABASE comment should be ignored
            CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
            INSERT INTO notes (body) VALUES ('PRAGMA and ATTACH inside string literal are fine');
        `;
        assert.doesNotThrow(() => dbProvision.validateSqliteSeedSql(safeSql));

        const dangerousScripts = [
            "ATTACH DATABASE '/etc/passwd' AS pwn;",
            'PRAGMA writable_schema = ON;',
            "VACUUM INTO '/tmp/leak.db';",
            "SELECT load_extension('/tmp/evil.so');"
        ];

        for (const sql of dangerousScripts) {
            assert.throws(
                () => dbProvision.validateSqliteSeedSql(sql),
                (err) => err.statusCode === 400
            );
        }
    });

    await t.test('runDockerImportStream kills hung import process with SIGKILL on timeout', async () => {
        const origSpawn = cp.spawn;
        const origCached = require.cache[seedImportModPath];
        let killedSignal = null;

        cp.spawn = () => {
            const fakeChild = new EventEmitter();
            fakeChild.stdin = new PassThrough();
            fakeChild.stderr = new PassThrough();
            fakeChild.kill = (sig) => {
                killedSignal = sig;
            };
            return fakeChild;
        };

        try {
            delete require.cache[seedImportModPath];
            const { runDockerImportStream } = require(seedImportModPath);

            const dummySql = path.join(tmpRoot, 'seed.sql');
            fs.writeFileSync(dummySql, 'SELECT 1;\n');

            await assert.rejects(
                () => runDockerImportStream(['exec', '-i', 'hostshell-postgres', 'psql'], dummySql, 'PostgreSQL', 60),
                /timed out after 60ms/i
            );
            assert.equal(killedSignal, 'SIGKILL');
        } finally {
            cp.spawn = origSpawn;
            if (origCached) require.cache[seedImportModPath] = origCached;
            else delete require.cache[seedImportModPath];
        }
    });

    await t.test('runWithPgPass & runWithMysqlDefaultsFile use 0600 temp files, never expose CLI env passwords, and clean up on failure', async () => {
        const origExecFile = cp.execFile;
        const origCached = require.cache[provisionerModPath];
        const recordedCalls = [];

        cp.execFile = (cmd, args, optsOrCb, maybeCb) => {
            const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
            recordedCalls.push({ cmd, args: [...args] });
            cb(null, { stdout: '', stderr: '' });
        };

        try {
            delete require.cache[provisionerModPath];
            const { runWithPgPass, runWithMysqlDefaultsFile } = require(provisionerModPath);

            // 1. PostgreSQL: must create 0600 .pgpass file and delete it even when callback throws
            let capturedPgFile = null;
            await assert.rejects(
                () => runWithPgPass('hostshell-postgres', 'TopSecretPgPass!99', async (passFile) => {
                    capturedPgFile = passFile;
                    throw new Error('simulated psql failure');
                }),
                /simulated psql failure/
            );

            assert.match(capturedPgFile, /^\/tmp\/\.pgpass_[a-f0-9]+$/);
            const pgSetup = recordedCalls[0].args.join(' ');
            assert.match(pgSetup, /chmod 0600/);
            assert.equal(pgSetup.includes('PGPASSWORD='), false);
            assert.equal(pgSetup.includes('TopSecretPgPass!99'), false);
            assert.deepEqual(recordedCalls[1].args, ['exec', 'hostshell-postgres', 'rm', '-f', capturedPgFile]);

            // 2. MySQL: must create 0600 .cnf file and delete it after completion
            recordedCalls.length = 0;
            let capturedCnfFile = null;
            const mysqlResult = await runWithMysqlDefaultsFile('hostshell-mysql', 'root', 'TopSecretMysqlPass!88', async (cnfFile) => {
                capturedCnfFile = cnfFile;
                return 'ok';
            });

            assert.equal(mysqlResult, 'ok');
            assert.match(capturedCnfFile, /^\/tmp\/\.my_[a-f0-9]+\.cnf$/);
            const mySetup = recordedCalls[0].args.join(' ');
            assert.match(mySetup, /chmod 0600/);
            assert.equal(mySetup.includes('MYSQL_PWD='), false);
            assert.equal(mySetup.includes('TopSecretMysqlPass!88'), false);
            assert.deepEqual(recordedCalls[1].args, ['exec', 'hostshell-mysql', 'rm', '-f', capturedCnfFile]);
        } finally {
            cp.execFile = origExecFile;
            if (origCached) require.cache[provisionerModPath] = origCached;
            else delete require.cache[provisionerModPath];
        }
    });
});