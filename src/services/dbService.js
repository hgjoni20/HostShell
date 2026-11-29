const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA_DIR = path.resolve(__dirname, '../../data');
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

const db = new Database(path.join(DATA_DIR, 'minipaas.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE NOT NULL,
        hash TEXT NOT NULL,
        email_verified INTEGER NOT NULL DEFAULT 0,
        otp_code_hash TEXT,
        otp_expires_at TEXT,
        otp_attempts INTEGER NOT NULL DEFAULT 0,
        otp_last_sent_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL DEFAULT 1,
        name TEXT UNIQUE NOT NULL,
        repo_url TEXT NOT NULL,
        branch TEXT DEFAULT 'main',
        dockerfile_path TEXT NOT NULL DEFAULT '',
        env_json TEXT DEFAULT '{}',
        container_port INTEGER,
        host_port INTEGER UNIQUE,
        url TEXT NOT NULL,
        compute_plan TEXT DEFAULT 'standard',
        maintenance_mode INTEGER DEFAULT 0,
        container_id TEXT,
        status TEXT DEFAULT 'building',
        config_json TEXT NOT NULL,
        build_logs TEXT DEFAULT '',
        last_error TEXT,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_projects_name ON projects(name);
    CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);
    CREATE INDEX IF NOT EXISTS idx_projects_host_port ON projects(host_port);
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
`);

// Safe migration to allow host_port (and container_port) to be NULL for static sites
const hostPortCol = db.prepare('PRAGMA table_info(projects)').all().find((c) => c.name === 'host_port');
if (hostPortCol && hostPortCol.notnull === 1) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
        BEGIN TRANSACTION;

        CREATE TABLE projects_new (
            id TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL DEFAULT 1,
            name TEXT UNIQUE NOT NULL,
            repo_url TEXT NOT NULL,
            branch TEXT DEFAULT 'main',
            dockerfile_path TEXT NOT NULL DEFAULT '',
            env_json TEXT DEFAULT '{}',
            container_port INTEGER,
            host_port INTEGER UNIQUE,
            url TEXT NOT NULL,
            compute_plan TEXT DEFAULT 'standard',
            maintenance_mode INTEGER DEFAULT 0,
            container_id TEXT,
            status TEXT DEFAULT 'building',
            config_json TEXT NOT NULL,
            build_logs TEXT DEFAULT '',
            last_error TEXT,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        INSERT INTO projects_new (
            id, user_id, name, repo_url, branch, dockerfile_path,
            env_json, container_port, host_port, url, compute_plan,
            maintenance_mode, container_id, status, config_json,
            build_logs, last_error, updated_at
        )
        SELECT
            id, user_id, name, repo_url, branch, dockerfile_path,
            env_json, container_port, host_port, url, compute_plan,
            maintenance_mode, container_id, status, config_json,
            build_logs, last_error, updated_at
        FROM projects;

        DROP TABLE projects;
        ALTER TABLE projects_new RENAME TO projects;

        CREATE INDEX IF NOT EXISTS idx_projects_name ON projects(name);
        CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);
        CREATE INDEX IF NOT EXISTS idx_projects_host_port ON projects(host_port);

        COMMIT;
    `);
    db.pragma('foreign_keys = ON');
}

const projectCols = db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name);
if (!projectCols.includes('build_logs')) {
    db.exec("ALTER TABLE projects ADD COLUMN build_logs TEXT DEFAULT ''");
}
if (!projectCols.includes('last_error')) {
    db.exec('ALTER TABLE projects ADD COLUMN last_error TEXT');
}

// Safe migration for existing users table
const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!userCols.includes('email_verified')) {
    db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1');
}
if (!userCols.includes('otp_code_hash')) {
    db.exec('ALTER TABLE users ADD COLUMN otp_code_hash TEXT');
}
if (!userCols.includes('otp_expires_at')) {
    db.exec('ALTER TABLE users ADD COLUMN otp_expires_at TEXT');
}
if (!userCols.includes('otp_attempts')) {
    db.exec('ALTER TABLE users ADD COLUMN otp_attempts INTEGER NOT NULL DEFAULT 0');
}
if (!userCols.includes('otp_last_sent_at')) {
    db.exec('ALTER TABLE users ADD COLUMN otp_last_sent_at TEXT');
}

// Keep locked legacy row only to satisfy existing FKs
db.prepare(`
    INSERT OR IGNORE INTO users (id, email, hash, email_verified)
    VALUES (1, 'admin@minipaas.local', '!LOCKED_LEGACY_ACCOUNT', 1)
`).run();

// --- Users & OTP ---
function createUnverifiedUser(email, passwordHash, otpCodeHash, otpExpiresAtIso, sentAtIso) {
    const stmt = db.prepare(`
        INSERT INTO users (
            email, hash, email_verified,
            otp_code_hash, otp_expires_at, otp_attempts, otp_last_sent_at
        ) VALUES (?, ?, 0, ?, ?, 0, ?)
    `);
    const info = stmt.run(email, passwordHash, otpCodeHash, otpExpiresAtIso, sentAtIso);
    return {
        id: info.lastInsertRowid,
        email,
        email_verified: 0
    };
}

function getUserByEmail(email) {
    return db.prepare(`
        SELECT id, email, hash, email_verified,
               otp_code_hash, otp_expires_at, otp_attempts, otp_last_sent_at,
               created_at
        FROM users
        WHERE email = ?
    `).get(email);
}

function getUserById(id) {
    return db.prepare('SELECT id, email, email_verified, created_at FROM users WHERE id = ?').get(id);
}

function setUserOtp(userId, otpCodeHash, otpExpiresAtIso, sentAtIso) {
    db.prepare(`
        UPDATE users
        SET otp_code_hash = ?,
            otp_expires_at = ?,
            otp_attempts = 0,
            otp_last_sent_at = ?
        WHERE id = ?
    `).run(otpCodeHash, otpExpiresAtIso, sentAtIso, userId);
}

function incrementUserOtpAttempts(userId) {
    db.prepare(`
        UPDATE users
        SET otp_attempts = otp_attempts + 1
        WHERE id = ?
    `).run(userId);
}

function markUserEmailVerified(userId) {
    db.prepare(`
        UPDATE users
        SET email_verified = 1,
            otp_code_hash = NULL,
            otp_expires_at = NULL,
            otp_attempts = 0
        WHERE id = ?
    `).run(userId);
}

// --- Sessions ---
function insertSession(tokenHash, userId, expiresAtIso) {
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
        .run(tokenHash, userId, expiresAtIso);
}

function findActiveSession(tokenHash) {
    return db.prepare(`
        SELECT s.token_hash, s.expires_at, u.id AS user_id, u.email, u.email_verified
        FROM sessions s
        INNER JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ? AND u.email_verified = 1
    `).get(tokenHash, new Date().toISOString());
}

function deleteSessionByHash(tokenHash) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

function purgeExpiredSessions() {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString());
}

// --- Projects ---
const upsertStmt = db.prepare(`
    INSERT INTO projects (
        id, user_id, name, repo_url, branch, dockerfile_path,
        env_json, container_port, host_port, url, compute_plan,
        maintenance_mode, container_id, status, config_json,
        build_logs, last_error, updated_at
    ) VALUES (
        @id, @user_id, @name, @repo_url, @branch, @dockerfile_path,
        @env_json, @container_port, @host_port, @url, @compute_plan,
        @maintenance_mode, @container_id, @status, @config_json,
        @build_logs, @last_error, @updated_at
    )
    ON CONFLICT(name) DO UPDATE SET
        repo_url = excluded.repo_url,
        branch = excluded.branch,
        dockerfile_path = excluded.dockerfile_path,
        env_json = excluded.env_json,
        container_port = excluded.container_port,
        host_port = excluded.host_port,
        url = excluded.url,
        compute_plan = excluded.compute_plan,
        maintenance_mode = excluded.maintenance_mode,
        container_id = excluded.container_id,
        status = excluded.status,
        config_json = excluded.config_json,
        build_logs = excluded.build_logs,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
`);

const prepareDeploymentAtomic = db.transaction((serviceName, userId, buildRecordFn, options = {}) => {
    const isStatic = Boolean(options?.isStatic);
    const existing = db.prepare('SELECT host_port, user_id FROM projects WHERE name = ?').get(serviceName);
    let hostPort = null;

    if (existing) {
        if (existing.user_id !== userId) {
            const err = new Error(`Project identifier "${serviceName}" is already in use.`);
            err.statusCode = 409;
            throw err;
        }
        hostPort = isStatic ? null : existing.host_port;
    } else if (!isStatic) {
        const usedPorts = new Set(
            db.prepare('SELECT host_port FROM projects WHERE host_port IS NOT NULL').all().map((r) => r.host_port)
        );
        hostPort = 10000;
        while (usedPorts.has(hostPort)) {
            hostPort++;
        }
    }

    const dbRecord = buildRecordFn(hostPort);
    upsertStmt.run(dbRecord);

    return { hostPort, dbRecord, existed: Boolean(existing) };
});

function appendBuildLog(name, line) {
    const timestamp = new Date().toISOString().split('T')[1].slice(0, 8);
    const entry = `[${timestamp}] ${line}\n`;
    db.prepare(`
        UPDATE projects
        SET build_logs = COALESCE(build_logs, '') || ?, updated_at = ?
        WHERE name = ?
    `).run(entry, new Date().toISOString(), name);
}

function updateProjectDeployResult(name, { status, containerId = null, dockerfilePath = null, lastError = null }) {
    db.prepare(`
        UPDATE projects
        SET status = ?,
            container_id = COALESCE(?, container_id),
            dockerfile_path = COALESCE(?, dockerfile_path),
            last_error = ?,
            updated_at = ?
        WHERE name = ?
    `).run(status, containerId, dockerfilePath, lastError, new Date().toISOString(), name);
}

function maskConfigSecrets(config) {
    if (!config || typeof config !== 'object') return {};
    const cloned = { ...config };
    if (cloned.environment && typeof cloned.environment === 'object') {
        const masked = {};
        for (const key of Object.keys(cloned.environment)) {
            masked[key] = '••••••••';
        }
        cloned.environment = masked;
    }
    return cloned;
}

function mapProjectRow(row) {
    let parsedConfig = {};
    try {
        parsedConfig = maskConfigSecrets(JSON.parse(row.config_json));
    } catch (_) {}

    const maintenanceMode = Boolean(row.maintenance_mode);

    return {
        id: row.id,
        userId: row.user_id,
        containerId: row.container_id,
        updatedAt: row.updated_at,
        status: row.status,
        url: row.url,
        previewUrl: `/preview/${row.name}/`,
        hostPort: row.host_port,
        dockerfilePath: row.dockerfile_path,
        lastError: row.last_error,
        maintenanceMode,
        ...parsedConfig,
        operations: {
            ...(parsedConfig.operations || {}),
            maintenanceMode
        }
    };
}

function getAllProjects() {
    return db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all().map(mapProjectRow);
}

function getProjectsByUser(userId) {
    return db.prepare('SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC')
        .all(userId)
        .map(mapProjectRow);
}

function getProjectByName(name) {
    return db.prepare('SELECT * FROM projects WHERE name = ?').get(name);
}

function getProjectByNameForUser(name, userId) {
    return db.prepare('SELECT * FROM projects WHERE name = ? AND user_id = ?').get(name, userId);
}

function updateProjectStatus(name, status, containerId = null) {
    if (containerId) {
        db.prepare('UPDATE projects SET status = ?, container_id = ?, updated_at = ? WHERE name = ?')
            .run(status, containerId, new Date().toISOString(), name);
    } else {
        db.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE name = ?')
            .run(status, new Date().toISOString(), name);
    }
}

function updateProjectMaintenance(name, userId, enabled, configJson) {
    return db.prepare(`
        UPDATE projects
        SET maintenance_mode = ?,
            config_json = ?,
            updated_at = ?
        WHERE name = ? AND user_id = ?
    `).run(enabled ? 1 : 0, configJson, new Date().toISOString(), name, userId);
}

function deleteProjectByNameForUser(name, userId) {
    db.prepare('DELETE FROM projects WHERE name = ? AND user_id = ?').run(name, userId);
}

// --- Maintenance / Backups ---
function vacuumInto(targetPath) {
    db.prepare('VACUUM INTO ?').run(targetPath);
}

module.exports = {
    db,
    createUnverifiedUser,
    getUserByEmail,
    getUserById,
    setUserOtp,
    incrementUserOtpAttempts,
    markUserEmailVerified,
    insertSession,
    findActiveSession,
    deleteSessionByHash,
    purgeExpiredSessions,
    prepareDeploymentAtomic,
    appendBuildLog,
    updateProjectDeployResult,
    getAllProjects,
    getProjectsByUser,
    getProjectByName,
    getProjectByNameForUser,
    updateProjectStatus,
    updateProjectMaintenance,
    deleteProjectByNameForUser,
    vacuumInto
};