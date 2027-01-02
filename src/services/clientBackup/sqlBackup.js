const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const {
    IDENTIFIER_REGEX,
    getPostgresAdminConfig,
    getMysqlAdminConfig,
    runWithPgPass,
    runWithMysqlDefaultsFile
} = require('../dbProvisionService');
const { decryptJsonPayload } = require('../cryptoService');
const {
    SQL_DUMP_TIMEOUT_MS,
    SERVICE_SLUG_REGEX,
    SYSTEM_DB_NAMES
} = require('./config');

function isSafeBackupDbName(dbName) {
    return (
        typeof dbName === 'string' &&
        IDENTIFIER_REGEX.test(dbName) &&
        !SYSTEM_DB_NAMES.has(dbName.toLowerCase())
    );
}

function resolveManagedSqlDbName(projectRow, dbConn) {
    const engine = projectRow?.db_engine;
    if (engine !== 'postgres' && engine !== 'mysql') return null;

    if (isSafeBackupDbName(projectRow.db_storage_path)) {
        return projectRow.db_storage_path;
    }

    let cfgObj = null;
    try {
        cfgObj = JSON.parse(projectRow.config_json || '{}');
        if (isSafeBackupDbName(cfgObj?.database?.dbName)) {
            return cfgObj.database.dbName;
        }
    } catch (_) {}

    if (dbConn) {
        try {
            const draftRow = dbConn.prepare(`
                SELECT db_name
                FROM db_drafts
                WHERE service_name = ? AND engine = ?
                ORDER BY created_at DESC
                LIMIT 1
            `).get(projectRow.name, engine);
            if (isSafeBackupDbName(draftRow?.db_name)) {
                return draftRow.db_name;
            }
        } catch (_) {}
    }

    const envObjects = [];
    try {
        const envObj = decryptJsonPayload(projectRow.env_json, null);
        if (envObj && typeof envObj === 'object') envObjects.push(envObj);
    } catch (_) {}
    if (cfgObj?.environment && typeof cfgObj.environment === 'object') {
        envObjects.push(cfgObj.environment);
    }

    const expectedProtocols = engine === 'postgres'
        ? new Set(['postgresql:', 'postgres:'])
        : new Set(['mysql:']);

    for (const envObj of envObjects) {
        const directName = envObj.DB_NAME || envObj.PGDATABASE || envObj.MYSQL_DATABASE;
        if (isSafeBackupDbName(String(directName || '').trim())) {
            return String(directName).trim();
        }
        for (const rawVal of Object.values(envObj)) {
            if (typeof rawVal !== 'string') continue;
            try {
                const parsed = new URL(rawVal.trim());
                if (!expectedProtocols.has(parsed.protocol)) continue;
                const parsedName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
                if (isSafeBackupDbName(parsedName)) {
                    return parsedName;
                }
            } catch (_) {}
        }
    }

    return null;
}

function getManagedSqlProjectsFromDb() {
    try {
        const { db } = require('../dbService');
        const rows = db.prepare(`
            SELECT name, db_engine, db_storage_path, env_json, config_json
            FROM projects
            WHERE db_engine IN ('postgres', 'mysql')
            ORDER BY name ASC
        `).all();

        const results = [];
        for (const row of rows) {
            if (!SERVICE_SLUG_REGEX.test(String(row.name || ''))) continue;
            const dbName = resolveManagedSqlDbName(row, db);
            if (dbName) {
                results.push({
                    projectName: row.name,
                    engine: row.db_engine,
                    dbName
                });
            }
        }
        return results;
    } catch (_) {
        return [];
    }
}

async function runDockerDumpToGzipAtomic(dockerArgs, destGzPath, label, timeoutMs = SQL_DUMP_TIMEOUT_MS) {
    const destDir = path.dirname(destGzPath);
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(destDir, 0o700);

    const tmpGzPath = `${destGzPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;

    return new Promise((resolve, reject) => {
        const child = spawn('docker', dockerArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        const gzip = zlib.createGzip({ level: 6 });
        const outStream = fs.createWriteStream(tmpGzPath, { mode: 0o600 });

        let stderr = '';
        let rawBytes = 0;
        let timedOut = false;
        let settled = false;

        const fail = async (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { child.kill('SIGKILL'); } catch (_) {}
            try { outStream.destroy(); } catch (_) {}
            await fs.promises.rm(tmpGzPath, { force: true }).catch(() => {});
            reject(err);
        };

        const timer = setTimeout(() => {
            timedOut = true;
            fail(new Error(`${label} dump timed out after ${timeoutMs}ms.`));
        }, timeoutMs);

        child.stdout.on('data', (chunk) => {
            rawBytes += chunk.length;
        });

        child.stderr.on('data', (chunk) => {
            if (stderr.length < 4096) {
                stderr += chunk.toString('utf8');
            }
        });

        child.on('error', (err) => {
            fail(new Error(`Failed to start ${label} dump: ${err.message}`));
        });

        const pipePromise = pipeline(child.stdout, gzip, outStream);

        const exitPromise = new Promise((resExit) => {
            child.on('close', (code) => resExit(code));
        });

        Promise.all([pipePromise, exitPromise])
            .then(async ([, code]) => {
                if (settled) return;
                clearTimeout(timer);

                if (timedOut) {
                    return fail(new Error(`${label} dump timed out after ${timeoutMs}ms.`));
                }
                if (code !== 0) {
                    const detail = stderr.trim() || `exit code ${code}`;
                    return fail(new Error(`${label} dump failed: ${detail}`));
                }
                if (rawBytes === 0) {
                    return fail(new Error(`${label} dump produced empty output.`));
                }

                await fs.promises.chmod(tmpGzPath, 0o600);
                await fs.promises.rename(tmpGzPath, destGzPath);
                const finalStat = await fs.promises.stat(destGzPath);
                settled = true;
                resolve({ sizeBytes: finalStat.size, rawBytes });
            })
            .catch((err) => {
                fail(new Error(`${label} dump stream error: ${err.message}`));
            });
    });
}

async function backupSinglePostgresDatabase(dbName, destGzPath, timeoutMs = SQL_DUMP_TIMEOUT_MS) {
    if (!isSafeBackupDbName(dbName)) {
        throw new Error(`Unsafe or system PostgreSQL database name rejected: "${dbName}".`);
    }

    const { container, adminUser, adminPassword } = getPostgresAdminConfig();

    return runWithPgPass(container, adminPassword, (adminPassFile) =>
        runDockerDumpToGzipAtomic(
            [
                'exec',
                '-e',
                `PGPASSFILE=${adminPassFile}`,
                container,
                'pg_dump',
                '-w',
                '-U',
                adminUser,
                '--format=plain',
                '--no-owner',
                '--no-privileges',
                '--clean',
                '--if-exists',
                dbName
            ],
            destGzPath,
            `PostgreSQL(${dbName})`,
            timeoutMs
        )
    );
}

async function backupSingleMysqlDatabase(dbName, destGzPath, timeoutMs = SQL_DUMP_TIMEOUT_MS) {
    if (!isSafeBackupDbName(dbName)) {
        throw new Error(`Unsafe or system MySQL database name rejected: "${dbName}".`);
    }

    const { container, adminUser, adminPassword } = getMysqlAdminConfig();

    return runWithMysqlDefaultsFile(container, adminUser, adminPassword, (cnfFile) =>
        runDockerDumpToGzipAtomic(
            [
                'exec',
                container,
                'mysqldump',
                `--defaults-extra-file=${cnfFile}`,
                '--single-transaction',
                '--quick',
                '--routines',
                '--triggers',
                '--no-tablespaces',
                dbName
            ],
            destGzPath,
            `MySQL(${dbName})`,
            timeoutMs
        )
    );
}

module.exports = {
    isSafeBackupDbName,
    getManagedSqlProjectsFromDb,
    backupSinglePostgresDatabase,
    backupSingleMysqlDatabase
};