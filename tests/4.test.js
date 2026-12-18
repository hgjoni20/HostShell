const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const CONNECTION_PATH = path.resolve(__dirname, '../src/services/db/connection.js');

function loadConnectionInSubprocess(envOverrides = {}) {
    const env = { ...process.env };
    delete env.DB_PATH;
    delete env.DB_FILE;
    delete env.SQLITE_DB_PATH;
    delete env.DB_OWNER_UID;
    delete env.DB_OWNER_GID;

    for (const [key, value] of Object.entries(envOverrides)) {
        if (value === undefined) {
            delete env[key];
        } else {
            env[key] = String(value);
        }
    }

    const script = `
        const fs = require('fs');
        const conn = require(${JSON.stringify(CONNECTION_PATH)});
        const journalMode = conn.db.pragma('journal_mode', { simple: true });
        const foreignKeys = conn.db.pragma('foreign_keys', { simple: true });
        const dirMode = process.platform === 'win32' ? null : (fs.statSync(conn.DATA_DIR).mode & 0o777);
        const dbMode = process.platform === 'win32' ? null : (fs.statSync(conn.DB_PATH).mode & 0o777);
        const tables = conn.db
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .all()
            .map((r) => r.name);
        console.log(JSON.stringify({
            DATA_DIR: conn.DATA_DIR,
            DB_PATH: conn.DB_PATH,
            journalMode,
            foreignKeys,
            dirMode,
            dbMode,
            tables
        }));
    `;

    const stdout = execFileSync(process.execPath, ['-e', script], {
        env,
        encoding: 'utf8'
    });
    return JSON.parse(stdout.trim());
}

test('connection.js falls back to ./data/hostshell.db when DB env vars are unset', () => {
    const expectedDb = path.resolve(__dirname, '../data/hostshell.db');
    const result = loadConnectionInSubprocess();

    assert.equal(result.DB_PATH, expectedDb);
    assert.equal(result.DATA_DIR, path.dirname(expectedDb));
    assert.equal(result.journalMode.toLowerCase(), 'wal');
    assert.equal(result.foreignKeys, 1);
    assert.ok(result.tables.includes('users'));
    assert.ok(result.tables.includes('projects'));
    assert.ok(result.tables.includes('sessions'));
});

test('connection.js honors DB_PATH, creates parent dir, enables WAL, and enforces 0700/0600 permissions', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-fhs-db-'));
    const customDb = path.join(tmpRoot, 'var', 'lib', 'hostshell', 'data', 'hostshell.db');

    try {
        const result = loadConnectionInSubprocess({
            DB_PATH: customDb,
            DB_OWNER_UID: process.getuid ? process.getuid() : undefined,
            DB_OWNER_GID: process.getgid ? process.getgid() : undefined
        });

        assert.equal(result.DB_PATH, path.resolve(customDb));
        assert.equal(result.DATA_DIR, path.dirname(path.resolve(customDb)));
        assert.equal(result.journalMode.toLowerCase(), 'wal');
        assert.equal(result.foreignKeys, 1);
        assert.equal(fs.existsSync(customDb), true);

        if (process.platform !== 'win32') {
            assert.equal(result.dirMode, 0o700);
            assert.equal(result.dbMode, 0o600);
        }
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('connection.js respects DB_PATH > DB_FILE > SQLITE_DB_PATH precedence', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-fhs-prio-'));
    const db1 = path.join(tmpRoot, 'one.db');
    const db2 = path.join(tmpRoot, 'two.db');
    const db3 = path.join(tmpRoot, 'three.db');

    try {
        assert.equal(
            loadConnectionInSubprocess({ DB_PATH: db1, DB_FILE: db2, SQLITE_DB_PATH: db3 }).DB_PATH,
            path.resolve(db1)
        );
        assert.equal(
            loadConnectionInSubprocess({ DB_FILE: db2, SQLITE_DB_PATH: db3 }).DB_PATH,
            path.resolve(db2)
        );
        assert.equal(
            loadConnectionInSubprocess({ SQLITE_DB_PATH: db3 }).DB_PATH,
            path.resolve(db3)
        );
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});