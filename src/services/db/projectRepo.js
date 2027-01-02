const { db } = require('./connection');
const {
    isEncryptedPayload,
    encryptSecretPayload,
    decryptSecretPayload
} = require('../cryptoService');

const parsedMaxBuildLogBytes = Number(process.env.MAX_BUILD_LOG_BYTES);
const MAX_BUILD_LOG_BYTES =
    Number.isFinite(parsedMaxBuildLogBytes) && parsedMaxBuildLogBytes >= 1024
        ? Math.floor(parsedMaxBuildLogBytes)
        : 32 * 1024;

function encryptEnvJsonForStorage(envJson) {
    if (envJson === null || envJson === undefined || envJson === '') {
        return encryptSecretPayload('{}');
    }
    if (typeof envJson === 'string') {
        if (isEncryptedPayload(envJson)) return envJson;
        return encryptSecretPayload(envJson);
    }
    return encryptSecretPayload(JSON.stringify(envJson));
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

function sanitizeConfigJsonForStorage(configJson) {
    if (typeof configJson !== 'string' || !configJson.trim()) {
        return configJson;
    }
    try {
        const parsed = JSON.parse(configJson);
        if (parsed && typeof parsed === 'object' && parsed.environment && typeof parsed.environment === 'object') {
            return JSON.stringify(maskConfigSecrets(parsed));
        }
    } catch (_) {}
    return configJson;
}

function decryptProjectRow(row) {
    if (!row) return row;
    if (typeof row.env_json === 'string' && row.env_json.length > 0) {
        return {
            ...row,
            env_json: decryptSecretPayload(row.env_json)
        };
    }
    return row;
}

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

function allocateFreeHostPort() {
    const usedPorts = new Set(
        db.prepare('SELECT host_port FROM projects WHERE host_port IS NOT NULL').all().map((r) => r.host_port)
    );
    let hostPort = 10000;
    while (usedPorts.has(hostPort)) {
        hostPort++;
    }
    return hostPort;
}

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
        if (!isStatic) {
            hostPort = existing.host_port || allocateFreeHostPort();
        }
    } else if (!isStatic) {
        hostPort = allocateFreeHostPort();
    }

    const dbRecord = buildRecordFn(hostPort);
    const recordToPersist = {
        ...dbRecord,
        env_json: encryptEnvJsonForStorage(dbRecord.env_json),
        config_json: sanitizeConfigJsonForStorage(dbRecord.config_json)
    };
    upsertStmt.run(recordToPersist);

    return { hostPort, dbRecord, existed: Boolean(existing) };
});

function appendBuildLog(name, line) {
    const timestamp = new Date().toISOString().split('T')[1].slice(0, 8);
    const entry = `[${timestamp}] ${line}\n`;
    const now = new Date().toISOString();

    const row = db.prepare('SELECT build_logs FROM projects WHERE name = ?').get(name);
    if (!row) return;

    let nextLogs = (row.build_logs || '') + entry;
    if (Buffer.byteLength(nextLogs, 'utf8') > MAX_BUILD_LOG_BYTES) {
        const buf = Buffer.from(nextLogs, 'utf8');
        nextLogs = buf.subarray(buf.length - MAX_BUILD_LOG_BYTES).toString('utf8');
        const firstNewline = nextLogs.indexOf('\n');
        if (firstNewline !== -1 && firstNewline < nextLogs.length - 1) {
            nextLogs = nextLogs.slice(firstNewline + 1);
        }
    }

    db.prepare(`
        UPDATE projects
        SET build_logs = ?, updated_at = ?
        WHERE name = ?
    `).run(nextLogs, now, name);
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
    return decryptProjectRow(db.prepare('SELECT * FROM projects WHERE name = ?').get(name));
}

function getProjectByNameForUser(name, userId) {
    return decryptProjectRow(
        db.prepare('SELECT * FROM projects WHERE name = ? AND user_id = ?').get(name, userId)
    );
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
    const encryptedEnvJson = encryptEnvJsonForStorage(envJson);
    const sanitizedConfigJson = sanitizeConfigJsonForStorage(configJson);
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
    `).run(repoUrl, branch, encryptedEnvJson, containerPort, url, sanitizedConfigJson, now, name, userId);

    return { changes: info.changes, updatedAt: now };
}

function updateProjectMaintenance(name, userId, enabled, configJson) {
    return db.prepare(`
        UPDATE projects
        SET maintenance_mode = ?,
            config_json = ?,
            updated_at = ?
        WHERE name = ? AND user_id = ?
    `).run(enabled ? 1 : 0, sanitizeConfigJsonForStorage(configJson), new Date().toISOString(), name, userId);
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
    `).run(newName, url, sanitizeConfigJsonForStorage(configJson), dbStoragePath, now, oldName, userId);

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

module.exports = {
    MAX_BUILD_LOG_BYTES,
    allocateFreeHostPort,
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
    deleteProjectByNameForUser
};