const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const Database = require('better-sqlite3');

const execFileAsync = promisify(execFile);

const IDENTIFIER_REGEX = /^[a-z][a-z0-9_]{1,62}$/;
const SERVICE_SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
const DRAFT_ID_REGEX = /^dbd_[a-f0-9]{24}$/;

const DEFAULT_CONTAINER_UID = 1000;
const DEFAULT_CONTAINER_GID = 1000;

const SQLITE_DATA_DIR = path.resolve(
    process.env.SQLITE_DATA_DIR || path.resolve(__dirname, '../../data/service-dbs')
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

const FORBIDDEN_SQLITE_PATTERNS = [
    /\bATTACH\b/i,
    /\bDETACH\b/i,
    /\bPRAGMA\b/i,
    /\bVACUUM\s+INTO\b/i,
    /\bload_extension\s*\(/i
];

const IGNORED_SCAN_DIRS = new Set([
    'node_modules',
    '.git',
    'dist',
    'build',
    'coverage',
    '.next',
    '.nuxt',
    'vendor',
    '__pycache__'
]);

const CODE_FILE_EXTS = new Set([
    '.js', '.cjs', '.mjs', '.ts', '.jsx', '.tsx',
    '.py', '.json', '.html', '.css', '.ejs', '.pug', '.hbs', '.sh'
]);

const SOURCE_SCAN_EXTS = new Set(['.js', '.cjs', '.mjs', '.ts', '.py']);
const SQLITE_FILE_EXTS = new Set(['.db', '.sqlite', '.sqlite3']);
const MAX_SCAN_FILE_BYTES = 256 * 1024;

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

function sanitizeDbSlug(serviceName, maxLen = 16) {
    if (!serviceName || typeof serviceName !== 'string') return '';
    return serviceName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, maxLen)
        .replace(/_+$/g, '');
}

function resolveContainerOwnerIds() {
    const rawUid = process.env.SQLITE_UID;
    const rawGid = process.env.SQLITE_GID;
    const uid = rawUid !== undefined && String(rawUid).trim() !== ''
        ? Number(rawUid)
        : DEFAULT_CONTAINER_UID;
    const gid = rawGid !== undefined && String(rawGid).trim() !== ''
        ? Number(rawGid)
        : DEFAULT_CONTAINER_GID;

    return {
        uid: Number.isInteger(uid) && uid >= 0 ? uid : DEFAULT_CONTAINER_UID,
        gid: Number.isInteger(gid) && gid >= 0 ? gid : DEFAULT_CONTAINER_GID
    };
}

function applySqliteOwnershipAndModes(hostDir, hostFilePath) {
    if (!hostDir || !fs.existsSync(hostDir)) {
        return;
    }

    fs.chmodSync(hostDir, 0o750);

    const candidateFiles = [];
    if (hostFilePath) {
        candidateFiles.push(
            hostFilePath,
            `${hostFilePath}-wal`,
            `${hostFilePath}-shm`,
            `${hostFilePath}-journal`
        );
    }

    for (const filePath of candidateFiles) {
        if (fs.existsSync(filePath)) {
            fs.chmodSync(filePath, 0o660);
        }
    }

    const { uid, gid } = resolveContainerOwnerIds();
    try {
        fs.chownSync(hostDir, uid, gid);
        for (const filePath of candidateFiles) {
            if (fs.existsSync(filePath)) {
                fs.chownSync(filePath, uid, gid);
            }
        }
    } catch (err) {
        const currentUid = typeof process.getuid === 'function' ? process.getuid() : -1;
        if (currentUid !== uid) {
            throw new Error(
                `Unable to assign SQLite storage ownership (${uid}:${gid}) on "${hostDir}": ${err.message}. Run HostShell with CAP_CHOWN/root or match SQLITE_UID=${currentUid}.`
            );
        }
    }
}

function validateSqliteSeedSql(sqlScript) {
    if (typeof sqlScript !== 'string') {
        throw createHttpError('Invalid SQLite seed script.', 400);
    }

    // Strip SQL comments and single-quoted string literals before scanning for forbidden keywords
    const stripped = sqlScript
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/--[^\r\n]*/g, ' ')
        .replace(/'(?:''|[^'])*'/g, "''");

    for (const pattern of FORBIDDEN_SQLITE_PATTERNS) {
        if (pattern.test(stripped)) {
            throw createHttpError(
                'Unsafe SQLite statement detected in seed file (ATTACH, DETACH, PRAGMA, VACUUM INTO, and load_extension are not allowed).',
                400
            );
        }
    }
}

function importSqliteSqlSafely(hostFilePath, seedFilePath, timeoutMs = SQLITE_IMPORT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        const child = spawn('sqlite3', ['-safe', '-bail', hostFilePath], {
            stdio: ['pipe', 'pipe', 'pipe']
        });
        const stream = fs.createReadStream(seedFilePath);

        let stderr = '';
        let timedOut = false;

        const cleanupStream = () => {
            stream.removeAllListeners();
            stream.destroy();
        };

        const timer = setTimeout(() => {
            timedOut = true;
            cleanupStream();
            child.kill('SIGKILL');
        }, timeoutMs);

        child.stderr.on('data', (chunk) => {
            if (stderr.length < 4096) {
                stderr += chunk.toString('utf8');
            }
        });

        child.on('error', (err) => {
            clearTimeout(timer);
            cleanupStream();
            if (err.code === 'ENOENT') {
                return reject(new Error('sqlite3 CLI is required on the host for safe .sql imports.'));
            }
            reject(new Error(`Failed to start SQLite safe import: ${err.message}`));
        });

        stream.on('error', (err) => {
            clearTimeout(timer);
            cleanupStream();
            child.kill('SIGKILL');
            reject(new Error(`Failed to read staged SQLite seed file: ${err.message}`));
        });

        child.stdin.on('error', () => {
            // Process may exit early on SQL error; handled on close
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            cleanupStream();
            if (timedOut) {
                return reject(new Error(`SQLite seed import timed out after ${timeoutMs}ms.`));
            }
            if (code !== 0) {
                const detail = stderr.trim() || `exit code ${code}`;
                return reject(new Error(`SQLite seed import failed: ${detail}`));
            }
            resolve();
        });

        stream.pipe(child.stdin);
    });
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

function resolveSafeSqliteServiceDir(serviceName) {
    if (!SERVICE_SLUG_REGEX.test(String(serviceName || ''))) {
        throw new Error(`Invalid service name for SQLite storage: "${serviceName}".`);
    }

    const targetDir = path.resolve(SQLITE_DATA_DIR, serviceName);
    const relative = path.relative(SQLITE_DATA_DIR, targetDir);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error('Unsafe SQLite directory path detected.');
    }

    return targetDir;
}

function ensureServicePersistentStorageDir(serviceName, baseDir = SQLITE_DATA_DIR) {
    if (!SERVICE_SLUG_REGEX.test(String(serviceName || ''))) {
        throw new Error(`Invalid service name for persistent storage: "${serviceName}".`);
    }

    const resolvedBase = path.resolve(baseDir);
    if (!fs.existsSync(resolvedBase)) {
        fs.mkdirSync(resolvedBase, { recursive: true, mode: 0o700 });
        fs.chmodSync(resolvedBase, 0o700);
    }

    const hostDir = path.resolve(resolvedBase, serviceName);
    const rel = path.relative(resolvedBase, hostDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error('Unsafe persistent storage directory path detected.');
    }

    fs.mkdirSync(hostDir, { recursive: true, mode: 0o750 });
    applySqliteOwnershipAndModes(hostDir, null);

    return {
        hostDir,
        containerDir: SQLITE_CONTAINER_DIR
    };
}

function normalizeHardcodedAppRelativePath(rawCandidate, buildDir, sourceFileDir) {
    if (!rawCandidate || typeof rawCandidate !== 'string') return null;
    const trimmed = rawCandidate.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed === ':memory:') return null;
    if (/^(https?|postgresql|postgres|mysql|file):\/\//i.test(trimmed)) return null;

    const ext = path.extname(trimmed).toLowerCase();
    if (!SQLITE_FILE_EXTS.has(ext)) return null;

    // Already targeting the persistent /data volume
    if (trimmed === SQLITE_CONTAINER_DIR || trimmed.startsWith(`${SQLITE_CONTAINER_DIR}/`)) {
        return null;
    }

    const absBuildDir = path.resolve(buildDir);
    let resolvedTarget;

    if (trimmed.startsWith('/app/')) {
        resolvedTarget = path.resolve(absBuildDir, trimmed.slice('/app/'.length));
    } else if (path.isAbsolute(trimmed)) {
        // Reject absolute paths outside /app and /data (preserves SQLITE_CANTOPEN sandbox)
        return null;
    } else {
        const baseForRelative = sourceFileDir || absBuildDir;
        resolvedTarget = path.resolve(baseForRelative, trimmed);
    }

    const rel = path.relative(absBuildDir, resolvedTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return null;
    }

    return rel.split(path.sep).join('/');
}

function detectHardcodedSqlitePaths(buildDir) {
    const absBuildDir = path.resolve(buildDir);
    if (!fs.existsSync(absBuildDir)) return [];

    const found = new Set();

    function walk(currentDir, depth) {
        if (depth > 6) return;
        let entries;
        try {
            entries = fs.readdirSync(currentDir, { withFileTypes: true });
        } catch (_) {
            return;
        }

        for (const entry of entries) {
            if (IGNORED_SCAN_DIRS.has(entry.name)) continue;
            const fullPath = path.join(currentDir, entry.name);

            if (entry.isDirectory()) {
                walk(fullPath, depth + 1);
                continue;
            }

            if (!entry.isFile()) continue;

            const ext = path.extname(entry.name).toLowerCase();
            if (SQLITE_FILE_EXTS.has(ext)) {
                const rel = path.relative(absBuildDir, fullPath).split(path.sep).join('/');
                if (rel && !rel.startsWith('..')) {
                    found.add(rel);
                }
                continue;
            }

            if (!SOURCE_SCAN_EXTS.has(ext)) continue;

            let stat;
            try {
                stat = fs.statSync(fullPath);
            } catch (_) {
                continue;
            }
            if (stat.size > MAX_SCAN_FILE_BYTES) continue;

            let content;
            try {
                content = fs.readFileSync(fullPath, 'utf8');
            } catch (_) {
                continue;
            }

            // Strip JS/C-style comments before scanning
            const stripped = content
                .replace(/\/\*[\s\S]*?\*\//g, ' ')
                .replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1 ');

            // 1. Detect path.join(__dirname, ...) / path.resolve(__dirname, ...)
            const pathCallRegex = /path\.(?:join|resolve)\s*\(\s*__dirname\s*,([^)]+)\)/g;
            const masked = stripped.replace(pathCallRegex, (match, argsStr) => {
                const segments = [];
                const litRegex = /['"`]([^'"`\r\n${}]+)['"`]/g;
                let lit;
                while ((lit = litRegex.exec(argsStr)) !== null) {
                    segments.push(lit[1]);
                }
                if (segments.length > 0) {
                    const combined = segments.join('/');
                    const normalized = normalizeHardcodedAppRelativePath(
                        combined,
                        absBuildDir,
                        path.dirname(fullPath)
                    );
                    if (normalized) found.add(normalized);
                }
                return ' ';
            });

            // 2. Detect standalone string literals ending in .db / .sqlite / .sqlite3
            const literalRegex = /['"`]([^'"`\r\n${}*?<>|]+\.(?:db|sqlite|sqlite3))['"`]/gi;
            let litMatch;
            while ((litMatch = literalRegex.exec(masked)) !== null) {
                const candidate = litMatch[1];
                const normalized = normalizeHardcodedAppRelativePath(
                    candidate,
                    absBuildDir,
                    absBuildDir
                );
                if (normalized) found.add(normalized);
            }
        }
    }

    walk(absBuildDir, 0);
    return Array.from(found).sort();
}

function isPureDataDirectory(absDir) {
    if (!fs.existsSync(absDir)) {
        return true;
    }

    let entries;
    try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (_) {
        return false;
    }

    for (const entry of entries) {
        if (entry.isDirectory()) {
            if (!isPureDataDirectory(path.join(absDir, entry.name))) {
                return false;
            }
            continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (CODE_FILE_EXTS.has(ext)) {
            return false;
        }
    }

    return true;
}

function prepareHardcodedSqlitePersistence(serviceName, buildDir, options = {}) {
    const baseDir = options.baseDir || SQLITE_DATA_DIR;
    const baseMount = ensureServicePersistentStorageDir(serviceName, baseDir);
    const absBuildDir = path.resolve(buildDir);

    const detected = detectHardcodedSqlitePaths(absBuildDir);
    const explicit = Array.isArray(options.explicitPaths)
        ? options.explicitPaths
              .map((p) => normalizeHardcodedAppRelativePath(p, absBuildDir, absBuildDir))
              .filter(Boolean)
        : [];

    const allRelPaths = Array.from(new Set([...detected, ...explicit])).sort();
    const extraBindsMap = new Map();
    const symlinks = [];

    for (const relFilePath of allRelPaths) {
        const relDir = path.posix.dirname(relFilePath);
        const fileName = path.posix.basename(relFilePath);
        const buildFilePath = path.join(absBuildDir, ...relFilePath.split('/'));

        const canMountDirDirectly =
            relDir !== '.' &&
            !relDir.startsWith('..') &&
            isPureDataDirectory(path.join(absBuildDir, ...relDir.split('/')));

        if (canMountDirDirectly) {
            const hostMountDir = path.join(baseMount.hostDir, 'mounts', ...relDir.split('/'));
            fs.mkdirSync(hostMountDir, { recursive: true, mode: 0o750 });

            const hostFilePath = path.join(hostMountDir, fileName);
            if (fs.existsSync(buildFilePath) && !fs.lstatSync(buildFilePath).isSymbolicLink()) {
                if (!fs.existsSync(hostFilePath)) {
                    fs.copyFileSync(buildFilePath, hostFilePath);
                }
                fs.rmSync(buildFilePath, { force: true });
            }

            applySqliteOwnershipAndModes(hostMountDir, fs.existsSync(hostFilePath) ? hostFilePath : null);

            const containerDir = `/app/${relDir}`;
            if (!extraBindsMap.has(containerDir)) {
                extraBindsMap.set(containerDir, {
                    hostDir: hostMountDir,
                    containerDir,
                    mode: 'bind',
                    relativeFilePath: relFilePath
                });
            }
        } else {
            const safeSub = relDir === '.' ? 'root' : relDir.replace(/[^a-zA-Z0-9._/-]/g, '_');
            const hostAutoDir = path.join(baseMount.hostDir, 'auto', ...safeSub.split('/'));
            fs.mkdirSync(hostAutoDir, { recursive: true, mode: 0o750 });

            const hostTargetFile = path.join(hostAutoDir, fileName);
            const containerTargetFile = `${SQLITE_CONTAINER_DIR}/auto/${safeSub}/${fileName}`;

            if (fs.existsSync(buildFilePath)) {
                const stat = fs.lstatSync(buildFilePath);
                if (!stat.isSymbolicLink() && !fs.existsSync(hostTargetFile)) {
                    fs.copyFileSync(buildFilePath, hostTargetFile);
                }
                fs.rmSync(buildFilePath, { force: true });
            }

            applySqliteOwnershipAndModes(
                hostAutoDir,
                fs.existsSync(hostTargetFile) ? hostTargetFile : null
            );

            fs.mkdirSync(path.dirname(buildFilePath), { recursive: true });
            fs.symlinkSync(containerTargetFile, buildFilePath);

            symlinks.push({
                hostFilePath: hostTargetFile,
                containerLinkPath: `/app/${relFilePath}`,
                containerTargetPath: containerTargetFile,
                mode: 'symlink',
                relativeFilePath: relFilePath
            });
        }
    }

    return {
        baseMount,
        extraBinds: Array.from(extraBindsMap.values()),
        symlinks,
        detectedPaths: allRelPaths
    };
}

function sanitizeOriginalSeedFilename(rawName) {
    const base = path.basename(String(rawName || 'database-seed')).replace(/[\r\n\0]/g, '');
    const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    return cleaned || 'database-seed';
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
    const connectionUrl = `mysql://${encodeURIComponent(dbUser)}:${encodeURIComponent(dbPass)}@${host}:${port}/${dbName}`;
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

async function stageDatabaseSeedFile({ draftId, engine, originalName, buffer }) {
    if (!DRAFT_ID_REGEX.test(String(draftId || ''))) {
        throw createHttpError('Invalid database draft identifier.', 400);
    }

    const allowedExts = ALLOWED_SEED_EXTS[engine];
    if (!allowedExts) {
        throw createHttpError('Unsupported database engine for file import.', 400);
    }

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw createHttpError('Uploaded database file is empty.', 400);
    }

    if (buffer.length > MAX_DB_SEED_BYTES) {
        const maxMb = Math.round(MAX_DB_SEED_BYTES / (1024 * 1024));
        throw createHttpError(`Database file exceeds the ${maxMb} MB maximum limit.`, 413);
    }

    const safeOriginalName = sanitizeOriginalSeedFilename(originalName);
    const ext = resolveSeedExtension(safeOriginalName);

    if (!ext || !allowedExts.has(ext)) {
        const list = Array.from(allowedExts).join(', ');
        throw createHttpError(`Invalid file type for ${engine.toUpperCase()}. Allowed extensions: ${list}.`, 400);
    }

    ensureStorageDirs();
    const token = crypto.randomBytes(8).toString('hex');
    const stagingPath = path.join(DB_SEED_STAGING_DIR, `${draftId}_${token}${ext}`);

    await fs.promises.writeFile(stagingPath, buffer, { mode: 0o600 });

    try {
        if (engine === 'sqlite' && ext !== '.sql') {
            const header = buffer.subarray(0, 16).toString('ascii');
            if (buffer.length < 100 || header !== 'SQLite format 3\0') {
                throw createHttpError('Invalid SQLite file: missing "SQLite format 3" header.', 400);
            }

            let checkDb;
            try {
                checkDb = new Database(stagingPath, { readonly: true });
                const rows = checkDb.pragma('integrity_check');
                const isOk = Array.isArray(rows) && rows.length === 1 && rows[0]?.integrity_check === 'ok';
                if (!isOk) {
                    throw createHttpError('Uploaded SQLite database failed integrity check.', 400);
                }
            } catch (err) {
                if (err.statusCode) throw err;
                throw createHttpError(`Corrupt or unreadable SQLite file: ${err.message}`, 400);
            } finally {
                if (checkDb) checkDb.close();
            }
        } else if (engine === 'postgres' && (ext === '.dump' || ext === '.backup')) {
            const magic = buffer.subarray(0, 5).toString('ascii');
            if (magic !== 'PGDMP') {
                throw createHttpError('Invalid PostgreSQL custom dump file (expected PGDMP format or .sql/.sql.gz).', 400);
            }
        } else if (ext === '.sql.gz') {
            if (buffer.length < 2 || buffer[0] !== 0x1f || buffer[1] !== 0x8b) {
                throw createHttpError('Invalid .sql.gz file: missing GZIP header.', 400);
            }
        } else if (ext === '.sql') {
            if (buffer.includes(0x00)) {
                throw createHttpError('Invalid .sql file: binary null bytes detected.', 400);
            }
            if (engine === 'sqlite') {
                validateSqliteSeedSql(buffer.toString('utf8'));
            }
        }
    } catch (err) {
        await fs.promises.rm(stagingPath, { force: true }).catch(() => {});
        throw err;
    }

    return {
        stagingPath,
        originalName: safeOriginalName,
        sizeBytes: buffer.length
    };
}

function runDockerImportStream(dockerArgs, seedFilePath, label, timeoutMs = DB_IMPORT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        const child = spawn('docker', dockerArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
        const stream = fs.createReadStream(seedFilePath);
        const isGzipped = String(seedFilePath).toLowerCase().endsWith('.sql.gz');
        const gunzip = isGzipped ? zlib.createGunzip() : null;

        let stderr = '';
        let timedOut = false;
        let settled = false;

        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanupStreams();
            if (err) reject(err);
            else resolve();
        };

        const cleanupStreams = () => {
            stream.removeAllListeners();
            stream.destroy();
            if (gunzip) {
                gunzip.removeAllListeners();
                gunzip.destroy();
            }
        };

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
            finish(new Error(`${label} seed import timed out after ${timeoutMs}ms.`));
        }, timeoutMs);

        child.stderr.on('data', (chunk) => {
            if (stderr.length < 4096) {
                stderr += chunk.toString('utf8');
            }
        });

        child.on('error', (err) => {
            finish(new Error(`Failed to start ${label} import: ${err.message}`));
        });

        stream.on('error', (err) => {
            child.kill('SIGKILL');
            finish(new Error(`Failed to read staged seed file: ${err.message}`));
        });

        if (gunzip) {
            gunzip.on('error', (err) => {
                child.kill('SIGKILL');
                finish(new Error(`Failed to decompress .sql.gz seed file: ${err.message}`));
            });
        }

        child.stdin.on('error', () => {
            // Process may exit early on SQL syntax error; handled on close
        });

        child.on('close', (code) => {
            if (timedOut) return;
            if (code !== 0) {
                const detail = stderr.trim() || `exit code ${code}`;
                return finish(new Error(`${label} seed import failed: ${detail}`));
            }
            finish(null);
        });

        if (gunzip) {
            stream.pipe(gunzip).pipe(child.stdin);
        } else {
            stream.pipe(child.stdin);
        }
    });
}

async function runWithPgPass(container, secret, fn) {
    const passFile = `/tmp/.pgpass_${crypto.randomBytes(12).toString('hex')}`;
    const line = `*:*:*:*:${String(secret ?? '').replace(/[:\r\n]/g, '')}\n`;
    const encodedLine = Buffer.from(line, 'utf8').toString('base64');

    await execFileAsync('docker', [
        'exec',
        container,
        'sh',
        '-c',
        `printf '%s' "${encodedLine}" | base64 -d > "${passFile}" && chmod 0600 "${passFile}"`
    ]);

    try {
        return await fn(passFile);
    } finally {
        await execFileAsync('docker', [
            'exec',
            container,
            'rm',
            '-f',
            passFile
        ]).catch(() => {});
    }
}

async function runWithMysqlDefaultsFile(container, user, secret, fn) {
    const cnfFile = `/tmp/.my_${crypto.randomBytes(12).toString('hex')}.cnf`;
    const escapedSecret = String(secret ?? '').replace(/["\\\r\n]/g, '');
    const content = `[client]\nuser="${user}"\npassword="${escapedSecret}"\n`;
    const encoded = Buffer.from(content, 'utf8').toString('base64');

    await execFileAsync('docker', [
        'exec',
        container,
        'sh',
        '-c',
        `printf '%s' "${encoded}" | base64 -d > "${cnfFile}" && chmod 0600 "${cnfFile}"`
    ]);

    try {
        return await fn(cnfFile);
    } finally {
        await execFileAsync('docker', [
            'exec',
            container,
            'rm',
            '-f',
            cnfFile
        ]).catch(() => {});
    }
}

async function provisionDatabaseFromDraft(draft, serviceName) {
    assertSafeIdentifier(draft.db_name, 'database name');

    const seedPath = draft.seed_file_path && fs.existsSync(draft.seed_file_path)
        ? draft.seed_file_path
        : null;
    const seedOriginalName = seedPath ? (draft.seed_original_name || path.basename(seedPath)) : null;

    if (draft.engine === 'sqlite') {
        ensureStorageDirs();

        const hostDir = resolveSafeSqliteServiceDir(serviceName);
        fs.mkdirSync(hostDir, { recursive: true, mode: 0o750 });

        const hostFilePath = path.join(hostDir, `${draft.db_name}.sqlite`);
        const containerFilePath = `${SQLITE_CONTAINER_DIR}/${draft.db_name}.sqlite`;

        if (seedPath) {
            const seedExt = resolveSeedExtension(seedPath);
            if (seedExt === '.sql') {
                const sqlScript = await fs.promises.readFile(seedPath, 'utf8');
                validateSqliteSeedSql(sqlScript);
                await importSqliteSqlSafely(hostFilePath, seedPath);
            } else {
                await fs.promises.copyFile(seedPath, hostFilePath);
            }
            await fs.promises.rm(seedPath, { force: true }).catch(() => {});
        } else {
            const tmpDb = new Database(hostFilePath);
            try {
                tmpDb.exec('CREATE TABLE IF NOT EXISTS _hostshell_meta (initialized_at TEXT NOT NULL);');
                tmpDb.prepare('INSERT INTO _hostshell_meta (initialized_at) VALUES (?)').run(new Date().toISOString());
            } finally {
                tmpDb.close();
            }
        }

        applySqliteOwnershipAndModes(hostDir, hostFilePath);

        return {
            engine: 'sqlite',
            dbName: draft.db_name,
            dbUser: null,
            connectionUrl: draft.connection_url,
            hostDir,
            hostFilePath,
            containerDir: SQLITE_CONTAINER_DIR,
            containerFilePath,
            importedSeedName: seedOriginalName
        };
    }

    assertSafeIdentifier(draft.db_user, 'database user');
    const safePass = escapeSqlLiteral(draft.db_pass);

    if (draft.engine === 'postgres') {
        const { container, adminUser, adminPassword } = getPostgresAdminConfig();

        const createRoleSql = `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${draft.db_user}') THEN CREATE USER "${draft.db_user}" WITH PASSWORD '${safePass}'; END IF; END $$;`;
        const createDbSql = `CREATE DATABASE "${draft.db_name}" OWNER "${draft.db_user}";`;
        const isolateDbSql = `REVOKE ALL ON DATABASE "${draft.db_name}" FROM PUBLIC; GRANT ALL ON DATABASE "${draft.db_name}" TO "${draft.db_user}";`;

        await runWithPgPass(container, adminPassword, async (adminPassFile) => {
            await execFileAsync('docker', [
                'exec',
                '-e',
                `PGPASSFILE=${adminPassFile}`,
                container,
                'psql',
                '-w',
                '-U',
                adminUser,
                '-v',
                'ON_ERROR_STOP=1',
                '-c',
                createRoleSql
            ]);

            await execFileAsync('docker', [
                'exec',
                '-e',
                `PGPASSFILE=${adminPassFile}`,
                container,
                'psql',
                '-w',
                '-U',
                adminUser,
                '-v',
                'ON_ERROR_STOP=1',
                '-c',
                createDbSql
            ]);

            await execFileAsync('docker', [
                'exec',
                '-e',
                `PGPASSFILE=${adminPassFile}`,
                container,
                'psql',
                '-w',
                '-U',
                adminUser,
                '-v',
                'ON_ERROR_STOP=1',
                '-c',
                isolateDbSql
            ]);
        });

        if (seedPath) {
            const seedExt = resolveSeedExtension(seedPath);
            await runWithPgPass(container, draft.db_pass, async (userPassFile) => {
                if (seedExt === '.dump' || seedExt === '.backup') {
                    await runDockerImportStream(
                        [
                            'exec',
                            '-i',
                            '-e',
                            `PGPASSFILE=${userPassFile}`,
                            container,
                            'pg_restore',
                            '-w',
                            '-U',
                            draft.db_user,
                            '-d',
                            draft.db_name,
                            '--no-owner',
                            '--no-privileges'
                        ],
                        seedPath,
                        'PostgreSQL'
                    );
                } else {
                    await runDockerImportStream(
                        [
                            'exec',
                            '-i',
                            '-e',
                            `PGPASSFILE=${userPassFile}`,
                            container,
                            'psql',
                            '-w',
                            '-U',
                            draft.db_user,
                            '-d',
                            draft.db_name,
                            '-v',
                            'ON_ERROR_STOP=1'
                        ],
                        seedPath,
                        'PostgreSQL'
                    );
                }
            });
            await fs.promises.rm(seedPath, { force: true }).catch(() => {});
        }

        return {
            engine: 'postgres',
            dbName: draft.db_name,
            dbUser: draft.db_user,
            connectionUrl: draft.connection_url,
            hostDir: null,
            hostFilePath: null,
            containerDir: null,
            containerFilePath: null,
            importedSeedName: seedOriginalName
        };
    }

    if (draft.engine === 'mysql') {
        const { container, adminUser, adminPassword } = getMysqlAdminConfig();
        const sql = [
            `CREATE USER IF NOT EXISTS '${draft.db_user}'@'%' IDENTIFIED BY '${safePass}';`,
            `CREATE DATABASE IF NOT EXISTS \`${draft.db_name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`,
            `GRANT ALL PRIVILEGES ON \`${draft.db_name}\`.* TO '${draft.db_user}'@'%';`,
            'FLUSH PRIVILEGES;'
        ].join(' ');

        await runWithMysqlDefaultsFile(container, adminUser, adminPassword, async (rootCnf) => {
            await execFileAsync('docker', [
                'exec',
                container,
                'mysql',
                `--defaults-extra-file=${rootCnf}`,
                '-e',
                sql
            ]);
        });

        if (seedPath) {
            await runWithMysqlDefaultsFile(container, draft.db_user, draft.db_pass, async (userCnf) => {
                await runDockerImportStream(
                    [
                        'exec',
                        '-i',
                        container,
                        'mysql',
                        `--defaults-extra-file=${userCnf}`,
                        draft.db_name
                    ],
                    seedPath,
                    'MySQL'
                );
            });
            await fs.promises.rm(seedPath, { force: true }).catch(() => {});
        }

        return {
            engine: 'mysql',
            dbName: draft.db_name,
            dbUser: draft.db_user,
            connectionUrl: draft.connection_url,
            hostDir: null,
            hostFilePath: null,
            containerDir: null,
            containerFilePath: null,
            importedSeedName: seedOriginalName
        };
    }

    throw new Error(`Unsupported database engine: "${draft.engine}".`);
}

async function removeSqliteServiceDir(serviceName) {
    try {
        const hostDir = resolveSafeSqliteServiceDir(serviceName);
        await fs.promises.rm(hostDir, { recursive: true, force: true });
    } catch (_) {
        // Ignore if service had no valid SQLite directory
    }
}

async function dropProvisionedDatabase({ engine, dbName, dbUser }) {
    if (!engine || !dbName || !IDENTIFIER_REGEX.test(dbName)) {
        return;
    }
    const safeUser = dbUser && IDENTIFIER_REGEX.test(dbUser) ? dbUser : null;

    if (engine === 'postgres') {
        const { container, adminUser, adminPassword } = getPostgresAdminConfig();

        await runWithPgPass(container, adminPassword, async (adminPassFile) => {
            await execFileAsync('docker', [
                'exec', '-e', `PGPASSFILE=${adminPassFile}`, container,
                'psql', '-w', '-U', adminUser, '-v', 'ON_ERROR_STOP=1',
                '-c', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`
            ]).catch(async () => {
                await execFileAsync('docker', [
                    'exec', '-e', `PGPASSFILE=${adminPassFile}`, container,
                    'psql', '-w', '-U', adminUser, '-c', `DROP DATABASE IF EXISTS "${dbName}";`
                ]).catch(() => {});
            });

            if (safeUser) {
                await execFileAsync('docker', [
                    'exec', '-e', `PGPASSFILE=${adminPassFile}`, container,
                    'psql', '-w', '-U', adminUser, '-c', `DROP USER IF EXISTS "${safeUser}";`
                ]).catch(() => {});
            }
        }).catch(() => {});
    } else if (engine === 'mysql') {
        const { container, adminUser, adminPassword } = getMysqlAdminConfig();
        const statements = [`DROP DATABASE IF EXISTS \`${dbName}\`;`];
        if (safeUser) {
            statements.push(`DROP USER IF EXISTS '${safeUser}'@'%';`);
        }
        statements.push('FLUSH PRIVILEGES;');

        await runWithMysqlDefaultsFile(container, adminUser, adminPassword, async (rootCnf) => {
            await execFileAsync('docker', [
                'exec',
                container,
                'mysql',
                `--defaults-extra-file=${rootCnf}`,
                '-e',
                statements.join(' ')
            ]).catch(() => {});
        }).catch(() => {});
    }
}

module.exports = {
    IDENTIFIER_REGEX,
    SQLITE_DATA_DIR,
    SQLITE_CONTAINER_DIR,
    DB_SEED_STAGING_DIR,
    MAX_DB_SEED_BYTES,
    DRAFT_ID_REGEX,
    getPostgresAdminConfig,
    getMysqlAdminConfig,
    resolveContainerOwnerIds,
    applySqliteOwnershipAndModes,
    validateSqliteSeedSql,
    resolveSafeSqliteServiceDir,
    ensureServicePersistentStorageDir,
    detectHardcodedSqlitePaths,
    prepareHardcodedSqlitePersistence,
    generateDraftCredentials,
    buildManagedDbEnvVars,
    stageDatabaseSeedFile,
    runWithPgPass,
    runWithMysqlDefaultsFile,
    provisionDatabaseFromDraft,
    removeSqliteServiceDir,
    dropProvisionedDatabase
};