const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const envDbPath =
    process.env.DB_PATH ||
    process.env.DB_FILE ||
    process.env.SQLITE_DB_PATH ||
    '';

const DEFAULT_DATA_DIR = path.resolve(__dirname, '../../../data');
const DB_PATH = envDbPath
    ? path.resolve(envDbPath)
    : path.join(DEFAULT_DATA_DIR, 'hostshell.db');
const DATA_DIR = path.dirname(DB_PATH);

function resolveCodeOwnerIds() {
    if (process.platform === 'win32') return null;

    const envUid = Number(process.env.DB_OWNER_UID);
    const envGid = Number(process.env.DB_OWNER_GID);
    if (
        process.env.DB_OWNER_UID !== undefined &&
        process.env.DB_OWNER_GID !== undefined &&
        Number.isInteger(envUid) && envUid >= 0 &&
        Number.isInteger(envGid) && envGid >= 0
    ) {
        return { uid: envUid, gid: envGid };
    }

    try {
        const appRoot = path.resolve(__dirname, '../../../');
        const appStat = fs.statSync(appRoot);
        if (appStat.uid === 0 && fs.existsSync(DATA_DIR)) {
            const dataStat = fs.statSync(DATA_DIR);
            if (typeof dataStat.uid === 'number' && typeof dataStat.gid === 'number') {
                return { uid: dataStat.uid, gid: dataStat.gid };
            }
        }
        if (typeof appStat.uid === 'number' && typeof appStat.gid === 'number') {
            return { uid: appStat.uid, gid: appStat.gid };
        }
    } catch (_) {}
    return null;
}

function enforceDbPermissions() {
    if (process.platform === 'win32') return;
    const ownerIds = resolveCodeOwnerIds();
    try {
        if (fs.existsSync(DATA_DIR)) {
            if (ownerIds) {
                try {
                    fs.chownSync(DATA_DIR, ownerIds.uid, ownerIds.gid);
                } catch (_) {}
            }
            fs.chmodSync(DATA_DIR, 0o700);
        }
        for (const filePath of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
            if (fs.existsSync(filePath)) {
                if (ownerIds) {
                    try {
                        fs.chownSync(filePath, ownerIds.uid, ownerIds.gid);
                    } catch (_) {}
                }
                fs.chmodSync(filePath, 0o600);
            }
        }
    } catch (_) {}
}

if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
enforceDbPermissions();

db.exec(`
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE NOT NULL,
        username TEXT UNIQUE,
        full_name TEXT NOT NULL DEFAULT '',
        surname TEXT NOT NULL DEFAULT '',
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

const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!userCols.includes('username')) {
    db.exec('ALTER TABLE users ADD COLUMN username TEXT');
}
if (!userCols.includes('full_name')) {
    db.exec("ALTER TABLE users ADD COLUMN full_name TEXT NOT NULL DEFAULT ''");
}
if (!userCols.includes('surname')) {
    db.exec("ALTER TABLE users ADD COLUMN surname TEXT NOT NULL DEFAULT ''");
}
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

db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_unique ON users(LOWER(username)) WHERE username IS NOT NULL');

// User seeding is handled by install.sh (personal mode) or user registration (multiuser mode).
enforceDbPermissions();

function vacuumInto(targetPath) {
    db.prepare('VACUUM INTO ?').run(targetPath);
}

module.exports = {
    db,
    DATA_DIR,
    DB_PATH,
    enforceDbPermissions,
    vacuumInto
};