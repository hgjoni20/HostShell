const crypto = require('crypto');
const {
    SQLITE_CONTAINER_DIR,
    createHttpError,
    assertSafeIdentifier,
    getPostgresAdminConfig,
    getMysqlAdminConfig
} = require('./config');

function sanitizeDbSlug(serviceName, maxLen = 16) {
    if (!serviceName || typeof serviceName !== 'string') return '';
    return serviceName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, maxLen)
        .replace(/_+$/g, '');
}

function generateDraftCredentials(engine, serviceName = null) {
    if (engine !== 'postgres' && engine !== 'mysql' && engine !== 'sqlite') {
        throw createHttpError('Unsupported database engine. Choose "postgres", "mysql", or "sqlite".', 400);
    }

    const dbSlug = sanitizeDbSlug(serviceName, 16);
    const userSlug = sanitizeDbSlug(serviceName, 14);
    const shortSuffix = crypto.randomBytes(3).toString('hex');
    const longSuffix = crypto.randomBytes(6).toString('hex');

    if (engine === 'sqlite') {
        const dbName = dbSlug ? `hs_sq_${dbSlug}_${shortSuffix}` : `hs_sq_${longSuffix}`;
        assertSafeIdentifier(dbName, 'database name');
        const connectionUrl = `${SQLITE_CONTAINER_DIR}/${dbName}.sqlite`;
        return {
            dbName,
            dbUser: '',
            dbPass: '',
            connectionUrl
        };
    }

    const prefix = engine === 'postgres' ? 'pg' : 'my';
    const dbName = dbSlug ? `hs_${prefix}_${dbSlug}_${shortSuffix}` : `hs_${prefix}_${longSuffix}`;
    // MySQL limits usernames to 32 chars: "u_my_" (5) + slug (<=14) + "_" (1) + hex (6) = <=26 chars
    const dbUser = userSlug ? `u_${prefix}_${userSlug}_${shortSuffix}` : `u_${longSuffix}`;
    const dbPass = crypto.randomBytes(18).toString('hex');

    assertSafeIdentifier(dbName, 'database name');
    assertSafeIdentifier(dbUser, 'database user');

    if (engine === 'postgres') {
        const { host, port } = getPostgresAdminConfig();
        const connectionUrl = `postgresql://${encodeURIComponent(dbUser)}:${encodeURIComponent(dbPass)}@${host}:${port}/${dbName}`;
        return { dbName, dbUser, dbPass, connectionUrl };
    }

    const { host, port } = getMysqlAdminConfig();
    const connectionUrl = `mysql://${encodeURIComponent(dbUser)}:${encodeURIComponent(dbPass)}@${host}:${port}/${dbName}?allowPublicKeyRetrieval=true`;
    return { dbName, dbUser, dbPass, connectionUrl };
}

function buildManagedDbEnvVars(draft) {
    if (!draft || !draft.engine) return {};

    if (draft.engine === 'sqlite') {
        return draft.connection_url ? { DATABASE_URL: draft.connection_url } : {};
    }

    if (draft.engine === 'postgres') {
        const pgCfg = getPostgresAdminConfig();
        let host = pgCfg.host;
        let port = String(pgCfg.port);
        try {
            const parsed = new URL(draft.connection_url);
            if (parsed.hostname) host = parsed.hostname;
            if (parsed.port) port = parsed.port;
        } catch (_) {}

        return {
            DATABASE_URL: draft.connection_url,
            DB_HOST: host,
            DB_PORT: port,
            DB_USER: draft.db_user,
            DB_PASSWORD: draft.db_pass,
            DB_NAME: draft.db_name,
            PGHOST: host,
            PGPORT: port,
            PGUSER: draft.db_user,
            PGPASSWORD: draft.db_pass,
            PGDATABASE: draft.db_name
        };
    }

    if (draft.engine === 'mysql') {
        const myCfg = getMysqlAdminConfig();
        let host = myCfg.host;
        let port = String(myCfg.port);
        try {
            const parsed = new URL(draft.connection_url);
            if (parsed.hostname) host = parsed.hostname;
            if (parsed.port) port = parsed.port;
        } catch (_) {}

        return {
            DATABASE_URL: draft.connection_url,
            DB_HOST: host,
            DB_PORT: port,
            DB_USER: draft.db_user,
            DB_PASSWORD: draft.db_pass,
            DB_NAME: draft.db_name,
            MYSQL_HOST: host,
            MYSQL_PORT: port,
            MYSQL_USER: draft.db_user,
            MYSQL_PASSWORD: draft.db_pass,
            MYSQL_DATABASE: draft.db_name
        };
    }

    return {};
}

module.exports = {
    generateDraftCredentials,
    buildManagedDbEnvVars
};