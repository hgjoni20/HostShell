'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-179-'));
const TEST_DB_PATH = path.join(TMP_DIR, 'hostshell-179.db');
const TEST_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

process.env.NODE_ENV = 'test';
process.env.DB_PATH = TEST_DB_PATH;
process.env.DB_FILE = TEST_DB_PATH;
process.env.SQLITE_DB_PATH = TEST_DB_PATH;
process.env.SKIP_DEFAULT_USER_SEED = 'true';
process.env.ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;

const cryptoService = require('../src/services/cryptoService');
const { db } = require('../src/services/db/connection');
const projectRepo = require('../src/services/db/projectRepo');
const draftRepo = require('../src/services/db/draftRepo');

test.after(() => {
    try { db.close(); } catch (_) {}
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

test('cryptoService round-trip encryption uses enc:v1 prefix and random IVs', () => {
    const secret = JSON.stringify({ API_KEY: 'super-secret-123', DB_PASS: 'p@ss:word!' });

    const ct1 = cryptoService.encryptSecretPayload(secret);
    const ct2 = cryptoService.encryptSecretPayload(secret);

    assert.ok(ct1.startsWith('enc:v1:'), 'Ciphertext must start with enc:v1:');
    assert.notEqual(ct1, ct2, 'Random IVs must produce distinct ciphertexts');
    assert.ok(!ct1.includes('super-secret-123'), 'Raw secret must not appear in ciphertext');

    assert.equal(cryptoService.decryptSecretPayload(ct1), secret);
    assert.equal(cryptoService.decryptSecretPayload(ct2), secret);
});

test('cryptoService detects tampered auth tag, ciphertext, and wrong key', () => {
    const encrypted = cryptoService.encryptSecretPayload('top-secret-value');
    const parts = encrypted.split(':');
    assert.equal(parts.length, 5);

    // Flip first nibble of auth tag
    const badTag = (parts[3][0] === '0' ? '1' : '0') + parts[3].slice(1);
    const tamperedTag = [parts[0], parts[1], parts[2], badTag, parts[4]].join(':');
    assert.throws(
        () => cryptoService.decryptSecretPayload(tamperedTag),
        /authentication tag verification failed/i
    );

    // Flip first nibble of ciphertext
    const badCipher = (parts[4][0] === '0' ? '1' : '0') + parts[4].slice(1);
    const tamperedCipher = [parts[0], parts[1], parts[2], parts[3], badCipher].join(':');
    assert.throws(
        () => cryptoService.decryptSecretPayload(tamperedCipher),
        /authentication tag verification failed/i
    );

    // Wrong ENCRYPTION_KEY
    const prevKey = process.env.ENCRYPTION_KEY;
    try {
        process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
        assert.throws(
            () => cryptoService.decryptSecretPayload(encrypted),
            /authentication tag verification failed/i
        );
    } finally {
        process.env.ENCRYPTION_KEY = prevKey;
    }
});

test('cryptoService preserves legacy plaintext rows and enforces ENCRYPTION_KEY in production', () => {
    const legacyJson = '{"LEGACY_KEY":"plain-value"}';
    assert.equal(cryptoService.decryptSecretPayload(legacyJson), legacyJson);
    assert.deepEqual(cryptoService.decryptJsonPayload(legacyJson), { LEGACY_KEY: 'plain-value' });

    const prevNodeEnv = process.env.NODE_ENV;
    const prevKey = process.env.ENCRYPTION_KEY;
    try {
        process.env.NODE_ENV = 'production';
        delete process.env.ENCRYPTION_KEY;
        assert.throws(
            () => cryptoService.encryptSecretPayload('secret'),
            /ENCRYPTION_KEY is required in production/i
        );

        process.env.ENCRYPTION_KEY = 'not-a-valid-hex-key';
        assert.throws(
            () => cryptoService.encryptSecretPayload('secret'),
            /Invalid ENCRYPTION_KEY format/i
        );
    } finally {
        process.env.NODE_ENV = prevNodeEnv;
        process.env.ENCRYPTION_KEY = prevKey;
    }
});

test('projectRepo encrypts env_json at rest and transparently upgrades legacy plaintext rows', () => {
    const userInfo = db.prepare(`
        INSERT INTO users (email, username, full_name, surname, hash, email_verified)
        VALUES ('enc-test@example.com', 'enctest', 'Enc', 'Test', 'scrypt$00$00', 1)
    `).run();
    const userId = Number(userInfo.lastInsertRowid);

    const envObj = { STRIPE_SECRET: 'sk_live_999', JWT_KEY: 'jwt-secret-abc' };
    const now = new Date().toISOString();

    projectRepo.prepareDeploymentAtomic('enc-app', userId, (hostPort) => ({
        id: 'proj-enc-1',
        user_id: userId,
        name: 'enc-app',
        repo_url: 'https://github.com/example/enc-app.git',
        branch: 'main',
        dockerfile_path: 'Dockerfile',
        env_json: JSON.stringify(envObj),
        container_port: 3000,
        host_port: hostPort,
        url: 'http://enc-app.local',
        compute_plan: 'standard',
        maintenance_mode: 0,
        container_id: null,
        status: 'building',
        config_json: JSON.stringify({ name: 'enc-app' }),
        build_logs: '',
        last_error: null,
        updated_at: now
    }));

    // Verify raw SQLite column is encrypted
    const rawRow = db.prepare('SELECT env_json FROM projects WHERE name = ?').get('enc-app');
    assert.ok(rawRow.env_json.startsWith('enc:v1:'), 'projects.env_json must be encrypted at rest');
    assert.ok(!rawRow.env_json.includes('sk_live_999'), 'Raw secret must not be stored in SQLite');

    // Verify repository read returns exact plaintext JSON
    const readRow = projectRepo.getProjectByNameForUser('enc-app', userId);
    assert.deepEqual(JSON.parse(readRow.env_json), envObj);

    // Simulate legacy plaintext row in SQLite
    db.prepare('UPDATE projects SET env_json = ? WHERE name = ?')
        .run(JSON.stringify({ OLD_SECRET: 'legacy-123' }), 'enc-app');

    const legacyRead = projectRepo.getProjectByName('enc-app');
    assert.deepEqual(JSON.parse(legacyRead.env_json), { OLD_SECRET: 'legacy-123' });

    // Upgrade to encrypted on next write
    projectRepo.updateProjectSettings('enc-app', userId, {
        repoUrl: 'https://github.com/example/enc-app.git',
        branch: 'main',
        envJson: JSON.stringify({ OLD_SECRET: 'legacy-123', NEW_SECRET: 'fresh-456' }),
        containerPort: 3000,
        url: 'http://enc-app.local',
        configJson: JSON.stringify({ name: 'enc-app' })
    });

    const upgradedRaw = db.prepare('SELECT env_json FROM projects WHERE name = ?').get('enc-app');
    assert.ok(upgradedRaw.env_json.startsWith('enc:v1:'), 'Legacy row must be encrypted on next write');
    assert.ok(!upgradedRaw.env_json.includes('fresh-456'));

    const upgradedRead = projectRepo.getProjectByNameForUser('enc-app', userId);
    assert.deepEqual(JSON.parse(upgradedRead.env_json), {
        OLD_SECRET: 'legacy-123',
        NEW_SECRET: 'fresh-456'
    });
});

test('draftRepo encrypts db_pass and connection_url at rest and decrypts on read', () => {
    const user = db.prepare("SELECT id FROM users WHERE email = 'enc-test@example.com'").get();
    const userId = user.id;
    const expiresAtIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const rawPass = 'pg_s3cr3t_pass!';
    const rawUrl = `postgresql://app_user:${rawPass}@hostshell-postgres:5432/app_db`;

    const created = draftRepo.createDbDraft({
        id: 'draft-enc-1',
        userId,
        engine: 'postgres',
        dbName: 'app_db',
        dbUser: 'app_user',
        dbPass: rawPass,
        connectionUrl: rawUrl,
        expiresAtIso
    });

    assert.equal(created.connectionUrl, rawUrl);

    // Verify raw SQLite columns are encrypted
    const rawRow = db.prepare('SELECT db_pass, connection_url FROM db_drafts WHERE id = ?').get('draft-enc-1');
    assert.ok(rawRow.db_pass.startsWith('enc:v1:'), 'db_drafts.db_pass must be encrypted at rest');
    assert.ok(rawRow.connection_url.startsWith('enc:v1:'), 'db_drafts.connection_url must be encrypted at rest');
    assert.ok(!rawRow.db_pass.includes(rawPass));
    assert.ok(!rawRow.connection_url.includes(rawPass));

    // Verify repository read returns decrypted values
    const loaded = draftRepo.getValidDbDraftForUser('draft-enc-1', userId);
    assert.equal(loaded.db_pass, rawPass);
    assert.equal(loaded.connection_url, rawUrl);

    // Legacy plaintext db_drafts row compatibility
    db.prepare(`
        INSERT INTO db_drafts (
            id, user_id, engine, db_name, db_user, db_pass, connection_url, consumed, expires_at
        ) VALUES (?, ?, 'mysql', 'legacy_db', 'legacy_user', 'legacy_pass', 'mysql://legacy_user:legacy_pass@hostshell-mysql:3306/legacy_db', 0, ?)
    `).run('draft-legacy-1', userId, expiresAtIso);

    const legacyLoaded = draftRepo.getValidDbDraftForUser('draft-legacy-1', userId);
    assert.equal(legacyLoaded.db_pass, 'legacy_pass');
    assert.equal(legacyLoaded.connection_url, 'mysql://legacy_user:legacy_pass@hostshell-mysql:3306/legacy_db');
});

test('install.sh, scripts/update.sh, and .env.example configure ENCRYPTION_KEY safely', () => {
    const envExample = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    assert.match(envExample, /^ENCRYPTION_KEY=/m, '.env.example must document ENCRYPTION_KEY');

    const installPath = fs.existsSync(path.join(ROOT, 'install.sh'))
        ? path.join(ROOT, 'install.sh')
        : path.join(ROOT, 'scripts', 'install.sh');
    const updatePath = path.join(ROOT, 'scripts', 'update.sh');

    execFileSync('bash', ['-n', installPath], { stdio: 'pipe' });
    execFileSync('bash', ['-n', updatePath], { stdio: 'pipe' });

    const installSrc = fs.readFileSync(installPath, 'utf8');
    const updateSrc = fs.readFileSync(updatePath, 'utf8');

    assert.match(installSrc, /ENCRYPTION_KEY/, 'install.sh must generate/preserve ENCRYPTION_KEY');
    assert.match(updateSrc, /ENCRYPTION_KEY/, 'scripts/update.sh must generate/preserve ENCRYPTION_KEY');
});