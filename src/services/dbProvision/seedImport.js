const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');
const {
    DRAFT_ID_REGEX,
    DB_SEED_STAGING_DIR,
    MAX_DB_SEED_BYTES,
    SQLITE_IMPORT_TIMEOUT_MS,
    DB_IMPORT_TIMEOUT_MS,
    ALLOWED_SEED_EXTS,
    createHttpError,
    resolveSeedExtension,
    ensureStorageDirs
} = require('./config');

const FORBIDDEN_SQLITE_PATTERNS = [
    /\bATTACH\b/i,
    /\bDETACH\b/i,
    /\bPRAGMA\b/i,
    /\bVACUUM\s+INTO\b/i,
    /\bload_extension\s*\(/i
];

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

function sanitizeOriginalSeedFilename(rawName) {
    const base = path.basename(String(rawName || 'database-seed')).replace(/[\r\n\0]/g, '');
    const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    return cleaned || 'database-seed';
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

function runDockerImportStream(dockerArgs, seedFilePath, label, timeoutMs = DB_IMPORT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
        const child = spawn('docker', dockerArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
        const stream = fs.createReadStream(seedFilePath);
        const isGzipped = String(seedFilePath).toLowerCase().endsWith('.sql.gz');
        const gunzip = isGzipped ? zlib.createGunzip() : null;

        let stderr = '';
        let timedOut = false;
        let settled = false;

        const cleanupStreams = () => {
            stream.removeAllListeners();
            stream.destroy();
            if (gunzip) {
                gunzip.removeAllListeners();
                gunzip.destroy();
            }
        };

        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanupStreams();
            if (err) reject(err);
            else resolve();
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

module.exports = {
    validateSqliteSeedSql,
    stageDatabaseSeedFile,
    importSqliteSqlSafely,
    runDockerImportStream
};