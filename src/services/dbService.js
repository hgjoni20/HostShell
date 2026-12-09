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
        db_engine TEXT,
        db_storage_path TEXT,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS db_drafts (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        engine TEXT NOT NULL CHECK(engine IN ('postgres', 'mysql', 'sqlite')),
        db_name TEXT NOT NULL,
        db_user TEXT NOT NULL DEFAULT '',
        db_pass TEXT NOT NULL DEFAULT '',
        connection_url TEXT NOT NULL,
        seed_file_path TEXT,
        seed_original_name TEXT,
        service_name TEXT,
        consumed INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS project_drafts (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        service_name TEXT NOT NULL DEFAULT 'untitled-draft',
        current_step INTEGER NOT NULL DEFAULT 1,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_projects_name ON projects(name);
    CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);
    CREATE INDEX IF NOT EXISTS idx_projects_host_port ON projects(host_port);
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_db_drafts_user_id ON db_drafts(user_id);
    CREATE INDEX IF NOT EXISTS idx_db_drafts_expires_at ON db_drafts(expires_at);
    CREATE INDEX IF NOT EXISTS idx_project_drafts_user_id ON project_drafts(user_id);
    CREATE INDEX IF NOT EXISTS idx_project_drafts_updated_at ON project_drafts(updated_at);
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
            branch DEFAULT 'main',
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
if (!projectCols.includes('db_engine')) {
    db.exec('ALTER TABLE projects ADD COLUMN db_engine TEXT');
}
if (!projectCols.includes('db_storage_path')) {
    db.exec('ALTER TABLE projects ADD COLUMN db_storage_path TEXT');
}

const draftCols = db.prepare('PRAGMA table_info(db_drafts)').all().map((c) => c.name);
if (!draftCols.includes('seed_file_path')) {
    db.exec('ALTER TABLE db_drafts ADD COLUMN seed_file_path TEXT');
}
if (!draftCols.includes('seed_original_name')) {
    db.exec('ALTER TABLE db_drafts ADD COLUMN seed_original_name TEXT');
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

// --- Database Drafts ---
function purgeExpiredDbDrafts() {
    const nowIso = new Date().toISOString();
    const staleRows = db.prepare(`
        SELECT seed_file_path
        FROM db_drafts
        WHERE (consumed = 0 AND expires_at <= ?)
           OR (consumed = 1 AND created_at <= datetime('now', '-24 hours'))
    `).all(nowIso);

    for (const row of staleRows) {
        if (row.seed_file_path) {
            try {
                fs.rmSync(row.seed_file_path, { force: true });
            } catch (_) {}
        }
    }

    db.prepare(`
        DELETE FROM db_drafts
        WHERE (consumed = 0 AND expires_at <= ?)
           OR (consumed = 1 AND created_at <= datetime('now', '-24 hours'))
    `).run(nowIso);
}

function createDbDraft({ id, userId, engine, dbName, dbUser, dbPass, connectionUrl, expiresAtIso }) {
    purgeExpiredDbDrafts();
    db.prepare(`
        INSERT INTO db_drafts (
            id, user_id, engine, db_name, db_user, db_pass, connection_url, consumed, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(id, userId, engine, dbName, dbUser || '', dbPass || '', connectionUrl, expiresAtIso);

    return {
        id,
        engine,
        connectionUrl,
        expiresAt: expiresAtIso
    };
}

function getValidDbDraftForUser(draftId, userId) {
    purgeExpiredDbDrafts();
    const nowIso = new Date().toISOString();
    return db.prepare(`
        SELECT *
        FROM db_drafts
        WHERE id = ? AND user_id = ? AND consumed = 0 AND expires_at > ?
    `).get(draftId, userId, nowIso);
}

function attachSeedToDbDraft(draftId, userId, seedFilePath, seedOriginalName) {
    const existing = getValidDbDraftForUser(draftId, userId);
    if (!existing) {
        return false;
    }

    if (existing.seed_file_path && existing.seed_file_path !== seedFilePath) {
        try {
            fs.rmSync(existing.seed_file_path, { force: true });
        } catch (_) {}
    }

    const nowIso = new Date().toISOString();
    const info = db.prepare(`
        UPDATE db_drafts
        SET seed_file_path = ?,
            seed_original_name = ?
        WHERE id = ? AND user_id = ? AND consumed = 0 AND expires_at > ?
    `).run(seedFilePath, seedOriginalName, draftId, userId, nowIso);

    return info.changes > 0;
}

function consumeDbDraft(draftId, userId, serviceName = null) {
    const nowIso = new Date().toISOString();
    const info = db.prepare(`
        UPDATE db_drafts
        SET consumed = 1,
            seed_file_path = NULL,
            service_name = COALESCE(?, service_name)
        WHERE id = ? AND user_id = ? AND consumed = 0 AND expires_at > ?
    `).run(serviceName, draftId, userId, nowIso);
    return info.changes > 0;
}

// --- Project Wizard Drafts ---
function mapProjectDraftRow(row) {
    let payload = {};
    try {
        payload = JSON.parse(row.payload_json || '{}');
    } catch (_) {
        payload = {};
    }

    return {
        id: row.id,
        serviceName: row.service_name,
        currentStep: row.current_step,
        payload,
        updatedAt: row.updated_at,
        createdAt: row.created_at
    };
}

function listProjectDraftsByUser(userId) {
    return db.prepare(`
        SELECT id, user_id, service_name, current_step, payload_json, updated_at, created_at
        FROM project_drafts
        WHERE user_id = ?
        ORDER BY updated_at DESC
    `).all(userId).map(mapProjectDraftRow);
}

function countProjectDraftsByUser(userId) {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM project_drafts WHERE user_id = ?').get(userId);
    return Number(row?.cnt || 0);
}

function getProjectDraftByIdForUser(draftId, userId) {
    const row = db.prepare(`
        SELECT id, user_id, service_name, current_step, payload_json, updated_at, created_at
        FROM project_drafts
        WHERE id = ? AND user_id = ?
    `).get(draftId, userId);
    return row ? mapProjectDraftRow(row) : null;
}

function upsertProjectDraft({ id, userId, serviceName, currentStep, payloadObj }) {
    const now = new Date().toISOString();
    const payloadJson = JSON.stringify(payloadObj || {});
    const existing = db.prepare('SELECT id FROM project_drafts WHERE id = ? AND user_id = ?').get(id, userId);

    if (existing) {
        db.prepare(`
            UPDATE project_drafts
            SET service_name = ?,
                current_step = ?,
                payload_json = ?,
                updated_at = ?
            WHERE id = ? AND user_id = ?
        `).run(serviceName, currentStep, payloadJson, now, id, userId);
    } else {
        db.prepare(`
            INSERT INTO project_drafts (
                id, user_id, service_name, current_step, payload_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)
        `).run(id, userId, serviceName, currentStep, payloadJson, now);
    }

    return getProjectDraftByIdForUser(id, userId);
}

function deleteProjectDraftForUser(draftId, userId) {
    const info = db.prepare('DELETE FROM project_drafts WHERE id = ? AND user_id = ?').run(draftId, userId);
    return info.changes > 0;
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

function updateProjectDatabaseInfo(name, dbEngine, dbStoragePath = null) {
    db.prepare(`
        UPDATE projects
        SET db_engine = ?,
            db_storage_path = COALESCE(?, db_storage_path),
            updated_at = ?
        WHERE name = ?
    `).run(dbEngine, dbStoragePath, new Date().toISOString(), name);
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
        dbEngine: row.db_engine || null,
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

function findProjectByCustomDomain(customDomain, excludeServiceName = null) {
    const target = String(customDomain || '').trim().toLowerCase();
    if (!target) return null;

    const rows = db.prepare('SELECT id, name, user_id, config_json FROM projects').all();
    for (const row of rows) {
        if (excludeServiceName && row.name === excludeServiceName) continue;
        try {
            const cfg = JSON.parse(row.config_json || '{}');
            const existingDomain = String(cfg.networking?.customDomain || '').trim().toLowerCase();
            if (existingDomain && existingDomain === target) {
                return row;
            }
        } catch (_) {}
    }
    return null;
}

function updateProjectStatus(name, status, containerId = null, lastError = undefined) {
    const now = new Date().toISOString();
    if (lastError !== undefined) {
        db.prepare(`
            UPDATE projects
            SET status = ?,
                container_id = COALESCE(?, container_id),
                last_error = ?,
                updated_at = ?
            WHERE name = ?
        `).run(status, containerId, lastError, now, name);
    } else if (containerId) {
        db.prepare('UPDATE projects SET status = ?, container_id = ?, updated_at = ? WHERE name = ?')
            .run(status, containerId, now, name);
    } else {
        db.prepare('UPDATE projects SET status = ?, updated_at = ? WHERE name = ?')
            .run(status, now, name);
    }
}

function updateProjectSettings(name, userId, { repoUrl, branch, envJson, containerPort, url, configJson }) {
    const now = new Date().toISOString();
    const info = db.prepare(`
        UPDATE projects
        SET repo_url = ?,
            branch = ?,
            env_json = ?,
            container_port = ?,
            url = ?,
            config_json = ?,
            updated_at = ?
        WHERE name = ? AND user_id = ?
    `).run(repoUrl, branch, envJson, containerPort, url, configJson, now, name, userId);

    return { changes: info.changes, updatedAt: now };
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

const renameProjectAtomic = db.transaction((oldName, newName, userId, { url, configJson, dbStoragePath }) => {
    const existing = db.prepare('SELECT id FROM projects WHERE name = ? AND user_id = ?').get(oldName, userId);
    if (!existing) {
        const err = new Error(`Service "${oldName}" not found.`);
        err.statusCode = 404;
        throw err;
    }

    const conflict = db.prepare('SELECT id FROM projects WHERE name = ?').get(newName);
    if (conflict) {
        const err = new Error(`Project identifier "${newName}" is already in use.`);
        err.statusCode = 409;
        throw err;
    }

    const now = new Date().toISOString();
    db.prepare(`
        UPDATE projects
        SET name = ?,
            url = ?,
            config_json = ?,
            db_storage_path = COALESCE(?, db_storage_path),
            updated_at = ?
        WHERE name = ? AND user_id = ?
    `).run(newName, url, configJson, dbStoragePath, now, oldName, userId);

    db.prepare(`
        UPDATE db_drafts
        SET service_name = ?
        WHERE service_name = ? AND user_id = ?
    `).run(newName, oldName, userId);

    return { updatedAt: now };
});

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
    purgeExpiredDbDrafts,
    createDbDraft,
    getValidDbDraftForUser,
    attachSeedToDbDraft,
    consumeDbDraft,
    listProjectDraftsByUser,
    countProjectDraftsByUser,
    getProjectDraftByIdForUser,
    upsertProjectDraft,
    deleteProjectDraftForUser,
    prepareDeploymentAtomic,
    appendBuildLog,
    updateProjectDeployResult,
    updateProjectDatabaseInfo,
    getAllProjects,
    getProjectsByUser,
    getProjectByName,
    getProjectByNameForUser,
    findProjectByCustomDomain,
    updateProjectStatus,
    updateProjectSettings,
    updateProjectMaintenance,
    renameProjectAtomic,
    deleteProjectByNameForUser,
    vacuumInto
};