const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA_DIR = path.resolve(__dirname, '../../data');
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

const db = new Database(path.join(DATA_DIR, 'minipaas.db'));

// Aktivizojmë WAL mode për lexime/shkrime paralele të shpejta
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Krijimi i tabelave Users dhe Projects sipas skemës arkitekturore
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
        dockerfile_path TEXT NOT NULL,
        env_json TEXT DEFAULT '{}',
        container_port INTEGER NOT NULL,
        host_port INTEGER UNIQUE NOT NULL,
        url TEXT NOT NULL,
        compute_plan TEXT DEFAULT 'standard',
        maintenance_mode INTEGER DEFAULT 0,
        container_id TEXT,
        status TEXT DEFAULT 'live',
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_projects_name ON projects(name);
    CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);
    CREATE INDEX IF NOT EXISTS idx_projects_host_port ON projects(host_port);
`);

// Krijojmë një përdorues admin fillestar (ID = 1) që Foreign Key të funksionojë direkt
db.prepare(`
    INSERT OR IGNORE INTO users (id, email, hash)
    VALUES (1, 'admin@minipaas.local', '$2b$10$defaultAdminHashPlaceholder')
`).run();

// Gjen portën e parë të lirë për localhost (duke filluar nga 10000)
function allocateHostPort(serviceName) {
    const existing = db.prepare('SELECT host_port FROM projects WHERE name = ?').get(serviceName);
    if (existing) return existing.host_port;

    const usedPorts = new Set(
        db.prepare('SELECT host_port FROM projects').all().map(r => r.host_port)
    );
    let port = 10000;
    while (usedPorts.has(port)) {
        port++;
    }
    return port;
}

function upsertProject(projectData) {
    const stmt = db.prepare(`
        INSERT INTO projects (
            id, user_id, name, repo_url, branch, dockerfile_path,
            env_json, container_port, host_port, url, compute_plan,
            maintenance_mode, container_id, status, config_json, updated_at
        ) VALUES (
            @id, @user_id, @name, @repo_url, @branch, @dockerfile_path,
            @env_json, @container_port, @host_port, @url, @compute_plan,
            @maintenance_mode, @container_id, @status, @config_json, @updated_at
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
            updated_at = excluded.updated_at
    `);
    stmt.run(projectData);
}

function getAllProjects() {
    const rows = db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all();
    return rows.map(row => ({
        id: row.id,
        containerId: row.container_id,
        updatedAt: row.updated_at,
        status: row.status,
        url: row.url,
        hostPort: row.host_port,
        dockerfilePath: row.dockerfile_path,
        ...JSON.parse(row.config_json)
    }));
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
    allocateHostPort,
    upsertProject,
    getAllProjects,
    getProjectByName,
    updateProjectStatus,
    deleteProjectByName
};