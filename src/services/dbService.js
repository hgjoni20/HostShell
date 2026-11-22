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
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL DEFAULT 1,
        name TEXT UNIQUE NOT NULL,
        repo_url TEXT NOT NULL,
        branch TEXT DEFAULT 'main',
        dockerfile_path TEXT NOT NULL DEFAULT '',
        env_json TEXT DEFAULT '{}',
        container_port INTEGER NOT NULL,
        host_port INTEGER UNIQUE NOT NULL,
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
`);

const existingCols = db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name);
if (!existingCols.includes('build_logs')) {
    db.exec("ALTER TABLE projects ADD COLUMN build_logs TEXT DEFAULT ''");
}
if (!existingCols.includes('last_error')) {
    db.exec('ALTER TABLE projects ADD COLUMN last_error TEXT');
}

// Placeholder locked user row to satisfy FK until authentication module is implemented
db.prepare(`
    INSERT OR IGNORE INTO users (id, email, hash)
    VALUES (1, 'admin@minipaas.local', '!LOCKED_UNTIL_AUTH_ENABLED')
`).run();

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

const prepareDeploymentAtomic = db.transaction((serviceName, buildRecordFn) => {
    const existing = db.prepare('SELECT host_port FROM projects WHERE name = ?').get(serviceName);
    let hostPort;

    if (existing) {
        hostPort = existing.host_port;
    } else {
        const usedPorts = new Set(
            db.prepare('SELECT host_port FROM projects').all().map((r) => r.host_port)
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

function getAllProjects() {
    const rows = db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all();
    return rows.map((row) => {
        let parsedConfig = {};
        try {
            parsedConfig = maskConfigSecrets(JSON.parse(row.config_json));
        } catch (_) {}

        return {
            id: row.id,
            containerId: row.container_id,
            updatedAt: row.updated_at,
            status: row.status,
            url: row.url,
            previewUrl: `/preview/${row.name}/`,
            hostPort: row.host_port,
            dockerfilePath: row.dockerfile_path,
            lastError: row.last_error,
            ...parsedConfig
        };
    });
}

function getProjectByName(name) {
    return db.prepare('SELECT * FROM projects WHERE name = ?').get(name);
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

function deleteProjectByName(name) {
    db.prepare('DELETE FROM projects WHERE name = ?').run(name);
}

module.exports = {
    db,
    prepareDeploymentAtomic,
    appendBuildLog,
    updateProjectDeployResult,
    getAllProjects,
    getProjectByName,
    updateProjectStatus,
    deleteProjectByName
};