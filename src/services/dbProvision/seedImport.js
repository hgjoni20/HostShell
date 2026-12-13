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

const OVERLAP_TAIL_BYTES = 128;

const parsedMaxImportJobs = Number(process.env.MAX_IMPORT_JOBS);
const MAX_IMPORT_JOBS =
    Number.isFinite(parsedMaxImportJobs) && parsedMaxImportJobs >= 1
        ? Math.floor(parsedMaxImportJobs)
        : 100;

// FIFO queue with concurrency = 1 so large imports never saturate CPU/disk I/O together
let importQueueChain = Promise.resolve();
const importJobs = new Map();

function evictFinishedImportJobs() {
    if (importJobs.size <= MAX_IMPORT_JOBS) return;
    for (const [id, job] of importJobs.entries()) {
        if (importJobs.size <= MAX_IMPORT_JOBS) break;
        if (job.state === 'completed' || job.state === 'failed') {
            importJobs.delete(id);
        }
    }
}

function getImportJobStatus(jobId) {
    return importJobs.get(jobId) || null;
}

function enqueueDbImportJob({ label, draftId = null }, taskFn) {
    const jobId = `imp_${crypto.randomBytes(8).toString('hex')}`;
    const record = {
        jobId,
        draftId,
        label: label || 'Database import',
        state: 'queued',
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
        error: null
    };
    importJobs.set(jobId, record);
    evictFinishedImportJobs();

    const runPromise = importQueueChain.then(async () => {
        record.state = 'running';
        record.startedAt = new Date().toISOString();
        try {
            const res = await taskFn();
            record.state = 'completed';
            record.finishedAt = new Date().toISOString();
            return res;
        } catch (err) {
            record.state = 'failed';
            record.finishedAt = new Date().toISOString();
            record.error = err?.message || 'Import failed';
            throw err;
        } finally {
            evictFinishedImportJobs();
        }
    });

    // Keep queue moving even if a job fails
    importQueueChain = runPromise.catch(() => {});
    return { jobId, promise: runPromise };
}

function assertSafeSqliteSqlChunk(textChunk) {
    if (typeof textChunk !== 'string' || !textChunk) return;

    const stripped = textChunk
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

function validateSqliteSeedSql(sqlScript) {
    if (typeof sqlScript !== 'string') {
        throw createHttpError('Invalid SQLite seed script.', 400);
    }
    assertSafeSqliteSqlChunk(sqlScript);
}

function sanitizeOriginalSeedFilename(rawName) {
    const base = path.basename(String(rawName || 'database-seed')).replace(/[\r\n\0]/g, '');
    const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    return cleaned || 'database-seed';
}

function validateHeaderBytes(engine, ext, headBuf) {
    if (engine === 'sqlite' && ext !== '.sql') {
        const header = headBuf.subarray(0, 16).toString('ascii');
        if (headBuf.length < 16 || header !== 'SQLite format 3\0') {
            throw createHttpError('Invalid SQLite file: missing "SQLite format 3" header.', 400);
        }
    } else if (engine === 'postgres' && (ext === '.dump' || ext === '.backup')) {
        const magic = headBuf.subarray(0, 5).toString('ascii');
        if (headBuf.length < 5 || magic !== 'PGDMP') {
            throw createHttpError('Invalid PostgreSQL custom dump file (expected PGDMP format or .sql/.sql.gz).', 400);
        }
    } else if (ext === '.sql.gz') {
        if (headBuf.length < 2 || headBuf[0] !== 0x1f || headBuf[1] !== 0x8b) {
            throw createHttpError('Invalid .sql.gz file: missing GZIP header.', 400);
        }
    }
}

async function verifyStagedSeedIntegrity(stagingPath, engine, ext, totalBytes) {
    if (engine === 'sqlite' && ext !== '.sql') {
        if (totalBytes < 100) {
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
        return;
    }

    if (ext === '.sql' && engine === 'sqlite') {
        await new Promise((resolve, reject) => {
            let tail = '';
            let settled = false;
            const stream = fs.createReadStream(stagingPath, { encoding: 'utf8', highWaterMark: 64 * 1024 });

            const done = (err) => {
                if (settled) return;
                settled = true;
                stream.removeAllListeners();
                stream.destroy();
                if (err) reject(err);
                else resolve();
            };

            stream.on('data', (chunk) => {
                try {
                    const combined = tail + chunk;
                    assertSafeSqliteSqlChunk(combined);
                    tail = combined.slice(-OVERLAP_TAIL_BYTES);
                } catch (err) {
                    done(err);
                }
            });

            stream.on('error', (err) => done(createHttpError(`Failed to validate SQLite seed file: ${err.message}`, 400)));
            stream.on('end', () => done(null));
        });
    }
}

async function stageDatabaseSeedFile({ draftId, engine, originalName, inputStream, buffer }) {
    if (!DRAFT_ID_REGEX.test(String(draftId || ''))) {
        throw createHttpError('Invalid database draft identifier.', 400);
    }

    const allowedExts = ALLOWED_SEED_EXTS[engine];
    if (!allowedExts) {
        throw createHttpError('Unsupported database engine for file import.', 400);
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
    const maxMb = Math.round(MAX_DB_SEED_BYTES / (1024 * 1024));

    let sizeBytes = 0;
    let headBuf = Buffer.alloc(0);
    let sqlOverlap = '';

    try {
        if (inputStream && typeof inputStream.on === 'function') {
            await new Promise((resolve, reject) => {
                const out = fs.createWriteStream(stagingPath, { mode: 0o600, highWaterMark: 64 * 1024 });
                let settled = false;

                const abortWith = (err) => {
                    if (settled) return;
                    settled = true;
                    inputStream.removeAllListeners('data');
                    inputStream.removeAllListeners('end');
                    inputStream.removeAllListeners('error');
                    inputStream.removeAllListeners('aborted');
                    if (typeof inputStream.destroy === 'function') inputStream.destroy();
                    out.destroy();
                    reject(err);
                };

                out.on('error', (err) => abortWith(err));
                out.on('finish', () => {
                    if (settled) return;
                    settled = true;
                    resolve();
                });

                inputStream.on('error', (err) => abortWith(err));
                inputStream.on('aborted', () => abortWith(createHttpError('Upload stream was aborted.', 400)));

                inputStream.on('data', (rawChunk) => {
                    if (settled) return;
                    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
                    sizeBytes += chunk.length;

                    if (sizeBytes > MAX_DB_SEED_BYTES) {
                        return abortWith(createHttpError(`Database file exceeds the ${maxMb} MB maximum limit.`, 413));
                    }

                    if (headBuf.length < 16) {
                        headBuf = Buffer.concat([headBuf, chunk]).subarray(0, 16);
                        try {
                            validateHeaderBytes(engine, ext, headBuf);
                        } catch (err) {
                            return abortWith(err);
                        }
                    }

                    if (ext === '.sql') {
                        if (chunk.includes(0x00)) {
                            return abortWith(createHttpError('Invalid .sql file: binary null bytes detected.', 400));
                        }
                        if (engine === 'sqlite') {
                            try {
                                const combined = sqlOverlap + chunk.toString('utf8');
                                assertSafeSqliteSqlChunk(combined);
                                sqlOverlap = combined.slice(-OVERLAP_TAIL_BYTES);
                            } catch (err) {
                                return abortWith(err);
                            }
                        }
                    }

                    if (!out.write(chunk)) {
                        inputStream.pause();
                        out.once('drain', () => {
                            if (!settled) inputStream.resume();
                        });
                    }
                });

                inputStream.on('end', () => {
                    if (settled) return;
                    if (sizeBytes === 0) {
                        return abortWith(createHttpError('Uploaded database file is empty.', 400));
                    }
                    out.end();
                });
            });
        } else {
            if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
                throw createHttpError('Uploaded database file is empty.', 400);
            }
            if (buffer.length > MAX_DB_SEED_BYTES) {
                throw createHttpError(`Database file exceeds the ${maxMb} MB maximum limit.`, 413);
            }
            sizeBytes = buffer.length;
            validateHeaderBytes(engine, ext, buffer.subarray(0, 16));
            if (ext === '.sql') {
                if (buffer.includes(0x00)) {
                    throw createHttpError('Invalid .sql file: binary null bytes detected.', 400);
                }
                if (engine === 'sqlite') {
                    validateSqliteSeedSql(buffer.toString('utf8'));
                }
            }
            await fs.promises.writeFile(stagingPath, buffer, { mode: 0o600 });
        }

        await verifyStagedSeedIntegrity(stagingPath, engine, ext, sizeBytes);
    } catch (err) {
        await fs.promises.rm(stagingPath, { force: true }).catch(() => {});
        throw err;
    }

    return {
        stagingPath,
        originalName: safeOriginalName,
        sizeBytes
    };
}

function importSqliteSqlSafely(hostFilePath, seedFilePath, timeoutMs = SQLITE_IMPORT_TIMEOUT_MS) {
    return enqueueDbImportJob({ label: `SQLite SQL (${path.basename(seedFilePath)})` }, () => new Promise((resolve, reject) => {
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
    })).promise;
}

function runDockerImportStream(dockerArgs, seedFilePath, label, timeoutMs = DB_IMPORT_TIMEOUT_MS) {
    return enqueueDbImportJob({ label: `${label} (${path.basename(seedFilePath)})` }, () => new Promise((resolve, reject) => {
        const child = spawn('docker', dockerArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
        const stream = fs.createReadStream(seedFilePath, { highWaterMark: 64 * 1024 });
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
    })).promise;
}

module.exports = {
    MAX_IMPORT_JOBS,
    importJobs,
    validateSqliteSeedSql,
    stageDatabaseSeedFile,
    importSqliteSqlSafely,
    runDockerImportStream,
    enqueueDbImportJob,
    getImportJobStatus
};