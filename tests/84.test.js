const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { DATA_DIR, DB_PATH, enforceDbPermissions } = require('../src/services/db/connection');

test('DATA_DIR has 0700 permissions and hostshell.db (+wal/shm) have 0600 permissions', () => {
    if (process.platform === 'win32') return;

    if (!process.env.DB_PATH && !process.env.DB_FILE && !process.env.SQLITE_DB_PATH) {
        assert.equal(path.basename(DB_PATH), 'hostshell.db');
    }

    enforceDbPermissions();

    const dirMode = fs.statSync(DATA_DIR).mode & 0o777;
    assert.equal(dirMode, 0o700, `Expected DATA_DIR mode 0700, got 0${dirMode.toString(8)}`);

    for (const filePath of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
        if (fs.existsSync(filePath)) {
            const fileMode = fs.statSync(filePath).mode & 0o777;
            assert.equal(fileMode, 0o600, `Expected ${filePath} mode 0600, got 0${fileMode.toString(8)}`);
        }
    }
});