'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const UPDATE_SCRIPT = path.join(ROOT, 'scripts', 'update.sh');
const INSTALL_SCRIPT = fs.existsSync(path.join(ROOT, 'install.sh'))
  ? path.join(ROOT, 'install.sh')
  : path.join(ROOT, 'scripts', 'install.sh');

test('scripts/update.sh exists and passes bash syntax validation', () => {
  assert.ok(fs.existsSync(UPDATE_SCRIPT), 'Missing scripts/update.sh');
  execFileSync('bash', ['-n', UPDATE_SCRIPT], { stdio: 'pipe' });
});

test('scripts/update.sh implements root check, backup, .env sync, npm ci, permissions, and rollback', () => {
  const src = fs.readFileSync(UPDATE_SCRIPT, 'utf8');

  // 1. Root privilege check
  assert.match(src, /EUID|id\s+-u/, 'Must verify root privileges');

  // 2. Pre-update SQLite backup (literal or composed via VAR_LIB_DIR)
  const hasLiteralBackupDir = /\/var\/lib\/hostshell\/backups/.test(src);
  const hasDerivedBackupDir =
    /VAR_LIB_DIR=.*\/var\/lib\/hostshell/.test(src) &&
    /BACKUP_DIR=.*\$\{?VAR_LIB_DIR\}?\/backups/.test(src);
  assert.ok(
    hasLiteralBackupDir || hasDerivedBackupDir,
    'Must store backups in /var/lib/hostshell/backups'
  );
  assert.match(src, /pre-update-/, 'Backup filename must use pre-update- prefix');

  // 3. State snapshot for rollback
  assert.match(src, /PREV_REF/, 'Must record PREV_REF for rollback');

  // 4. Release tag fetch (supports git fetch --tags and git -C <dir> fetch --tags)
  assert.match(src, /git(?:\s+-C\s+\S+)?\s+fetch\s+--tags/, 'Must fetch Git tags before checkout');

  // 5. Non-destructive .env key synchronization (literal or composed via CONFIG_DIR)
  const hasLiteralEnvFile = /\/etc\/hostshell\/\.env/.test(src);
  const hasDerivedEnvFile =
    /CONFIG_DIR=.*\/etc\/hostshell/.test(src) &&
    /ENV_FILE=.*\$\{?CONFIG_DIR\}?\/\.env/.test(src);
  assert.ok(
    hasLiteralEnvFile || hasDerivedEnvFile,
    'Must sync new keys into /etc/hostshell/.env'
  );
  assert.match(src, /\.env\.example/, 'Must read new keys from .env.example');

  // 6. Production dependencies and strict data permissions
  assert.match(src, /npm\s+ci\s+--omit=dev/, 'Must run npm ci --omit=dev');
  assert.match(src, /0700|700/, 'Must enforce 0700 directory permissions');
  assert.match(src, /0600|600/, 'Must enforce 0600 file permissions');

  // 7. Service restart and automatic rollback
  assert.match(src, /systemctl\s+restart\s+(?:hostshell\.service|"?\$SERVICE_NAME"?)/, 'Must restart hostshell.service');
  assert.match(src, /rollback/i, 'Must include rollback handling on healthcheck failure');
});

test('scripts/update.sh excludes test files during runtime sync (#173)', () => {
  const src = fs.readFileSync(UPDATE_SCRIPT, 'utf8');
  for (const pattern of ['tests', 'scripts/smoke-test.js']) {
    assert.ok(src.includes(pattern), `update.sh must exclude '${pattern}'`);
  }
});

test('install.sh wires the update subcommand into /usr/local/bin/hostshell', () => {
  assert.ok(fs.existsSync(INSTALL_SCRIPT), 'Missing install.sh');
  const src = fs.readFileSync(INSTALL_SCRIPT, 'utf8');
  assert.match(src, /\/usr\/local\/bin\/hostshell/, 'install.sh must configure /usr/local/bin/hostshell');
  assert.match(src, /update\.sh/, 'hostshell CLI wrapper must invoke scripts/update.sh');
});