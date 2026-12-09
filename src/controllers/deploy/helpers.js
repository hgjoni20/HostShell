const fs = require('fs');
const path = require('path');
const { db } = require('../../services/dbService');
const {
    IDENTIFIER_REGEX,
    SQLITE_CONTAINER_DIR
} = require('../../services/dbProvisionService');

const SERVICE_SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
const PROJECT_DRAFT_ID_REGEX = /^pdr_[a-f0-9]{24}$/;
const MASKED_SECRET_VALUE = '••••••••';

function sanitizeHealthCheckPath(raw) {
    const val = String(raw || '/').trim();
    if (!val || !val.startsWith('/') || val.length > 200 || /[\s\r\n\0]/.test(val)) {
        return '/';
    }
    return val;
}

async function renameDirIfExists(oldDir, newDir) {
    if (!oldDir || !newDir || oldDir === newDir) return;
    if (fs.existsSync(oldDir) && !fs.existsSync(newDir)) {
        await fs.promises.rename(oldDir, newDir);
    }
}

function resolveProvisionedDbIdentity(project, userId) {
    const engine = project?.db_engine;
    if (engine !== 'postgres' && engine !== 'mysql') {
        return null;
    }

    let dbName = null;
    let dbUser = null;

    if (project.db_storage_path && IDENTIFIER_REGEX.test(project.db_storage_path)) {
        dbName = project.db_storage_path;
    }

    let cfgObj = null;
    try {
        cfgObj = JSON.parse(project.config_json || '{}');
        if (!dbName && cfgObj?.database?.dbName && IDENTIFIER_REGEX.test(cfgObj.database.dbName)) {
            dbName = cfgObj.database.dbName;
        }
        if (!dbUser && cfgObj?.database?.dbUser && IDENTIFIER_REGEX.test(cfgObj.database.dbUser)) {
            dbUser = cfgObj.database.dbUser;
        }
    } catch (_) {}

    if (!dbName || !dbUser) {
        try {
            const draftRow = db.prepare(`
                SELECT db_name, db_user
                FROM db_drafts
                WHERE service_name = ? AND user_id = ? AND engine = ?
                ORDER BY created_at DESC
                LIMIT 1
            `).get(project.name, userId, engine);

            if (draftRow?.db_name && !dbName) dbName = draftRow.db_name;
            if (draftRow?.db_user && !dbUser) dbUser = draftRow.db_user;
        } catch (_) {}
    }

    if (dbName && dbUser) {
        return { dbName, dbUser };
    }

    // Fallback: parse connection URL or DB_NAME/DB_USER from project env_json / config_json
    const envObjects = [];
    try {
        const envObj = JSON.parse(project.env_json || '{}');
        if (envObj && typeof envObj === 'object') envObjects.push(envObj);
    } catch (_) {}
    if (cfgObj?.environment && typeof cfgObj.environment === 'object') {
        envObjects.push(cfgObj.environment);
    }

    const expectedProtocols = engine === 'postgres'
        ? new Set(['postgresql:', 'postgres:'])
        : new Set(['mysql:']);

    for (const envObj of envObjects) {
        if (!dbName) {
            const directName = envObj.DB_NAME || envObj.PGDATABASE || envObj.MYSQL_DATABASE;
            if (directName && IDENTIFIER_REGEX.test(String(directName).trim())) {
                dbName = String(directName).trim();
            }
        }
        if (!dbUser) {
            const directUser = envObj.DB_USER || envObj.PGUSER || envObj.MYSQL_USER;
            if (directUser && IDENTIFIER_REGEX.test(String(directUser).trim())) {
                dbUser = String(directUser).trim();
            }
        }

        for (const rawVal of Object.values(envObj)) {
            if (typeof rawVal !== 'string') continue;
            try {
                const parsed = new URL(rawVal.trim());
                if (!expectedProtocols.has(parsed.protocol)) continue;
                const parsedName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
                const parsedUser = parsed.username ? decodeURIComponent(parsed.username) : null;
                if (!dbName && parsedName && IDENTIFIER_REGEX.test(parsedName)) {
                    dbName = parsedName;
                }
                if (!dbUser && parsedUser && IDENTIFIER_REGEX.test(parsedUser)) {
                    dbUser = parsedUser;
                }
            } catch (_) {}
        }
    }

    return dbName ? { dbName, dbUser } : null;
}

function buildRestoredDatabaseConfig(project, userId) {
    if (!project?.db_engine) return null;

    if (project.db_engine === 'sqlite' && project.db_storage_path) {
        return {
            engine: 'sqlite',
            dbName: path.basename(project.db_storage_path, path.extname(project.db_storage_path)),
            dbUser: null,
            mountHostDir: path.dirname(project.db_storage_path),
            mountContainerDir: SQLITE_CONTAINER_DIR,
            containerFilePath: `${SQLITE_CONTAINER_DIR}/${path.basename(project.db_storage_path)}`,
            importedSeedName: null
        };
    }

    if (project.db_engine === 'postgres' || project.db_engine === 'mysql') {
        const identity = resolveProvisionedDbIdentity(project, userId);
        return {
            engine: project.db_engine,
            dbName: identity?.dbName || null,
            dbUser: identity?.dbUser || null,
            mountHostDir: null,
            mountContainerDir: null,
            containerFilePath: null,
            importedSeedName: null
        };
    }

    return null;
}

module.exports = {
    SERVICE_SLUG_REGEX,
    PROJECT_DRAFT_ID_REGEX,
    MASKED_SECRET_VALUE,
    sanitizeHealthCheckPath,
    renameDirIfExists,
    resolveProvisionedDbIdentity,
    buildRestoredDatabaseConfig
};