const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');

function resolveScriptPath(name) {
    const rootCandidate = path.join(ROOT, name);
    if (fs.existsSync(rootCandidate)) return rootCandidate;
    const scriptsCandidate = path.join(ROOT, 'scripts', name);
    if (fs.existsSync(scriptsCandidate)) return scriptsCandidate;
    throw new Error(`Could not locate ${name} in repo root or scripts/`);
}

test('install.sh and uninstall.sh pass bash syntax check (bash -n)', () => {
    const installPath = resolveScriptPath('install.sh');
    const uninstallPath = resolveScriptPath('uninstall.sh');

    assert.doesNotThrow(() => {
        execFileSync('bash', ['-n', installPath], { encoding: 'utf8' });
    });
    assert.doesNotThrow(() => {
        execFileSync('bash', ['-n', uninstallPath], { encoding: 'utf8' });
    });
});

test('install.sh implements FHS paths, rsync excludes, safe DB migration, hardened systemd unit, and CLI wrapper', () => {
    const installContent = fs.readFileSync(resolveScriptPath('install.sh'), 'utf8');

    // FHS paths
    assert.match(installContent, /INSTALL_DIR="\/opt\/hostshell"/);
    assert.match(installContent, /CONFIG_DIR="\/etc\/hostshell"/);
    assert.match(installContent, /ENV_FILE="\$\{CONFIG_DIR\}\/\.env"/);
    assert.match(installContent, /CLI_BIN="\/usr\/local\/bin\/hostshell"/);
    assert.match(installContent, /VAR_LIB_DIR="\/var\/lib\/hostshell"/);
    assert.match(installContent, /DATA_DIR="\$\{VAR_LIB_DIR\}\/data"/);
    assert.match(installContent, /DB_FILE="\$\{DATA_DIR\}\/hostshell\.db"/);

    // Safe rsync exclusions
    for (const excl of ['.git/', '.env', 'data/', 'builds/', 'node_modules/']) {
        assert.ok(
            installContent.includes(`--exclude='${excl}'`),
            `Missing rsync exclude: ${excl}`
        );
    }

    // Safe SQLite migration & integrity check
    assert.ok(installContent.includes('sqlite3 "$LEGACY_DB" ".backup \'${DB_FILE}\'"'));
    assert.ok(installContent.includes('PRAGMA integrity_check;'));

    // WAL enabled during personal seeding
    assert.ok(installContent.includes("db.pragma('journal_mode = WAL');"));

    // systemd unit points to /opt/hostshell, /etc/hostshell/.env, and hardened non-root service (#190)
    assert.ok(installContent.includes('WorkingDirectory=${INSTALL_DIR}'));
    assert.ok(installContent.includes('EnvironmentFile=${ENV_FILE}'));
    assert.ok(installContent.includes('ExecStart=${SERVICE_NODE_BIN} ${INSTALL_DIR}/server.js'));
    assert.ok(installContent.includes('User=${SERVICE_USER}'));
    assert.ok(installContent.includes('Group=${SERVICE_GROUP}'));
    assert.ok(installContent.includes('NoNewPrivileges=true'));
    assert.ok(installContent.includes('ProtectSystem=strict'));
    assert.ok(installContent.includes('ProtectHome=true'));
    assert.ok(installContent.includes('set_env_var "HOST" "127.0.0.1"'));

    // CLI wrapper handles root and scripts/ layouts
    assert.ok(installContent.includes('find_script()'));
    assert.ok(installContent.includes('update.sh'));
    assert.ok(installContent.includes('uninstall.sh'));
});

test('uninstall.sh removes FHS runtime safely and requires explicit confirmation for data wipe', () => {
    const uninstallContent = fs.readFileSync(resolveScriptPath('uninstall.sh'), 'utf8');

    // Must not kill itself when executed from /opt/hostshell
    assert.ok(
        uninstallContent.includes('pkill -9 -f "node ${INSTALL_DIR}/server.js"'),
        'Expected scoped pkill pattern to avoid self-termination'
    );
    assert.equal(
        uninstallContent.includes('pkill -9 -f "${APP_DIR}"'),
        false,
        'Legacy broad pkill pattern should be removed'
    );

    // Removes runtime, config, and CLI wrapper
    assert.ok(uninstallContent.includes('rm -rf "$INSTALL_DIR"'));
    assert.ok(uninstallContent.includes('rm -rf "$CONFIG_DIR"'));
    assert.ok(uninstallContent.includes('rm -f "$CLI_BIN"'));

    // Optional wipe of /var/lib/hostshell requires exact confirmation phrase
    assert.ok(uninstallContent.includes("Type 'DELETE HOSTSHELL' to confirm permanent data deletion:"));
    assert.ok(uninstallContent.includes('rm -rf "$VAR_LIB_DIR"'));
});