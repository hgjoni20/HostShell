const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const provisionPath = path.resolve(__dirname, '../src/services/dbProvisionService.js');

test('[SECURITY #73] SQLite permissions, import timeout & credential file passing', async (t) => {
    const src = fs.readFileSync(provisionPath, 'utf8');

    await t.test('Tightens SQLite directory and file permissions to 0o750 / 0o660 and chowns for container user', () => {
        assert.doesNotMatch(src, /0o777/, 'World-writable 0o777 directory permission must not be used');
        assert.doesNotMatch(src, /0o666/, 'World-writable 0o666 file permission must not be used');
        assert.match(src, /0o750/, 'Expected directory mode 0o750 for SQLite folder');
        assert.match(src, /0o660/, 'Expected file mode 0o660 for SQLite file');
        assert.match(src, /chownSync/, 'Expected chownSync to align SQLite ownership with container UID/GID');
    });

    await t.test('Enforces timeout with SIGKILL and stream cleanup in runDockerImportStream', () => {
        assert.match(src, /runDockerImportStream/, 'Expected runDockerImportStream helper');
        assert.match(src, /SIGKILL/, 'Expected SIGKILL on import timeout');
        assert.match(src, /clearTimeout/, 'Expected timer cleanup after completion or error');
        assert.match(src, /destroy\s*\(/, 'Expected stream cleanup/destruction on timeout or failure');
    });

    await t.test('Avoids exposing PGPASSWORD / MYSQL_PWD in CLI env args and uses .pgpass / --defaults-extra-file (0600)', () => {
        assert.doesNotMatch(src, /PGPASSWORD=/, 'Do not pass PGPASSWORD via CLI args');
        assert.doesNotMatch(src, /MYSQL_PWD=/, 'Do not pass MYSQL_PWD via CLI args');
        assert.match(src, /\.pgpass/, 'Expected .pgpass usage for Postgres');
        assert.match(src, /--defaults-extra-file/, 'Expected --defaults-extra-file usage for MySQL');
        assert.match(src, /0600|0o600/, 'Expected restricted 0600 mode for credential file inside container');
    });
});