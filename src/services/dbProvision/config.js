const fs = require('fs');
const path = require('path');

const IDENTIFIER_REGEX = /^[a-z][a-z0-9_]{1,62}$/;
const SERVICE_SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
const DRAFT_ID_REGEX = /^dbd_[a-f0-9]{24}$/;

const DEFAULT_CONTAINER_UID = 1000;
const DEFAULT_CONTAINER_GID = 1000;

const SQLITE_DATA_DIR = path.resolve(
    process.env.SQLITE_DATA_DIR || path.resolve(__dirname, '../../../data/service-dbs')
);
const SQLITE_CONTAINER_DIR = (process.env.SQLITE_CONTAINER_DIR || '/data').replace(/\/+$/, '') || '/data';
const DB_SEED_STAGING_DIR = path.join(SQLITE_DATA_DIR, '_staging');
const MAX_DB_SEED_BYTES = Number(process.env.MAX_DB_SEED_BYTES || 50 * 1024 * 1024); // 50 MB
const SQLITE_IMPORT_TIMEOUT_MS = Number(process.env.SQLITE_IMPORT_TIMEOUT_MS || 15000); // 15s
const DB_IMPORT_TIMEOUT_MS = Number(process.env.DB_IMPORT_TIMEOUT_MS || 90000); // 90s

const ALLOWED_SEED_EXTS = {
    sqlite: new Set(['.db', '.sqlite', '.sqlite3', '.sql']),
    postgres: new Set(['.sql', '.sql.gz', '.dump', '.backup']),
    mysql: new Set(['.sql', '.sql.gz'])
};

function createHttpError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

function assertSafeIdentifier(val, label) {
    if (!IDENTIFIER_REGEX.test(val)) {
        throw new Error(`Unsafe ${label} identifier generated: "${val}".`);
    }
}

function escapeSqlLiteral(val) {
    return String(val).replace(/'/g, "''");
}

function resolveSeedExtension(fileName) {
    const lower = String(fileName || '').toLowerCase();
    if (lower.endsWith('.sql.gz')) {
        return '.sql.gz';
    }
    return path.extname(lower);
}

function getPostgresAdminConfig() {
    const parsedPort = Number(process.env.PG_PORT || process.env.POSTGRES_PORT || 5432);
    return {
        container: process.env.PG_CONTAINER || process.env.POSTGRES_CONTAINER || 'hostshell-postgres',
        host: process.env.PG_HOST || process.env.POSTGRES_HOST || 'hostshell-postgres',
        port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 5432,
        adminUser: process.env.PG_SUPERUSER || process.env.POSTGRES_ADMIN_USER || 'postgres',
        adminPassword: process.env.PG_SUPERUSER_PASSWORD || process.env.POSTGRES_ADMIN_PASSWORD || ''
    };
}

function getMysqlAdminConfig() {
    const parsedPort = Number(process.env.MYSQL_PORT || 3306);
    return {
        container: process.env.MYSQL_CONTAINER || 'hostshell-mysql',
        host: process.env.MYSQL_HOST || 'hostshell-mysql',
        port: Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3306,
        adminUser: process.env.MYSQL_ADMIN_USER || 'root',
        adminPassword: process.env.MYSQL_ROOT_PASSWORD || process.env.MYSQL_ADMIN_PASSWORD || ''
    };
}

function ensureStorageDirs() {
    if (!fs.existsSync(SQLITE_DATA_DIR)) {
        fs.mkdirSync(SQLITE_DATA_DIR, { recursive: true, mode: 0o700 });
        fs.chmodSync(SQLITE_DATA_DIR, 0o700);
    }
    if (!fs.existsSync(DB_SEED_STAGING_DIR)) {
        fs.mkdirSync(DB_SEED_STAGING_DIR, { recursive: true, mode: 0o700 });
        fs.chmodSync(DB_SEED_STAGING_DIR, 0o700);
    }
}

module.exports = {
    IDENTIFIER_REGEX,
    SERVICE_SLUG_REGEX,
    DRAFT_ID_REGEX,
    DEFAULT_CONTAINER_UID,
    DEFAULT_CONTAINER_GID,
    SQLITE_DATA_DIR,
    SQLITE_CONTAINER_DIR,
    DB_SEED_STAGING_DIR,
    MAX_DB_SEED_BYTES,
    SQLITE_IMPORT_TIMEOUT_MS,
    DB_IMPORT_TIMEOUT_MS,
    ALLOWED_SEED_EXTS,
    createHttpError,
    assertSafeIdentifier,
    escapeSqlLiteral,
    resolveSeedExtension,
    getPostgresAdminConfig,
    getMysqlAdminConfig,
    ensureStorageDirs
};