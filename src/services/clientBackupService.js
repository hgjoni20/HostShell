const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const Database = require('better-sqlite3');
const {
    SQLITE_DATA_DIR,
    applySqliteOwnershipAndModes
} = require('./dbProvisionService');

const SERVICES_BACKUP_DIR = path.resolve(
    process.env.SERVICES_BACKUP_DIR || '/var/lib/hostshell/services-backups'
);

const parsedRetention = Number(process.env.CLIENT_BACKUP_RETENTION_DAYS);
const CLIENT_BACKUP_RETENTION_DAYS =
    Number.isFinite(parsedRetention) && parsedRetention >= 1
        ? Math.floor(parsedRetention)
        : 7;

const parsedMinFreePct = Number(process.env.CLIENT_BACKUP_MIN_FREE_DISK_PCT);
const MIN_FREE_DISK_PCT =
    Number.isFinite(parsedMinFreePct) && parsedMinFreePct >= 1 && parsedMinFreePct < 95
        ? parsedMinFreePct
        : 15;

const parsedBackupHour = Number(process.env.CLIENT_BACKUP_HOUR);
const CLIENT_BACKUP_HOUR =
    Number.isInteger(parsedBackupHour) && parsedBackupHour >= 0 && parsedBackupHour <= 23
        ? parsedBackupHour
        : 3; // 03:00

const SQLITE_EXTS = new Set(['.db', '.sqlite', '.sqlite3']);
const SERVICE_SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
const DATE_FOLDER_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const SQLITE_MAGIC_HEADER = 'SQLite format 3\0';

let isBackupRunning = false;
let schedulerTimer = null;

function formatDateKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function parseDateKeyUtcMs(dateKey) {
    if (!DATE_FOLDER_REGEX.test(dateKey)) return null;
    const [y, m, d] = dateKey.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
}

function resolveExistingParent(targetPath) {
    let current = path.resolve(targetPath);
    while (!fs.existsSync(current)) {
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
    return current;
}

function getFreeDiskPercent(targetPath) {
    if (typeof fs.statfsSync !== 'function') {
        return null;
    }
    try {
        const existingPath = resolveExistingParent(targetPath);
        const stat = fs.statfsSync(existingPath);
        if (!stat || !stat.blocks || stat.blocks <= 0) return null;
        return Number(((stat.bavail / stat.blocks) * 100).toFixed(2));
    } catch (_) {
        return null;
    }
}

function isValidSqliteFile(filePath) {
    let fd;
    try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 100) {
            return false;
        }
        const buf = Buffer.alloc(16);
        fd = fs.openSync(filePath, 'r');
        const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
        return bytesRead === 16 && buf.toString('ascii') === SQLITE_MAGIC_HEADER;
    } catch (_) {
        return false;
    } finally {
        if (fd !== undefined) {
            try {
                fs.closeSync(fd);
            } catch (_) {}
        }
    }
}

function collectSqliteFiles(projectDir) {
    const absRoot = path.resolve(projectDir);
    const results = [];

    function walk(currentDir, depth) {
        if (depth > 8) return;
        let entries;
        try {
            entries = fs.readdirSync(currentDir, { withFileTypes: true });
        } catch (_) {
            return;
        }

        for (const entry of entries) {
            if (entry.name.startsWith('.')) continue;
            const fullPath = path.join(currentDir, entry.name);

            if (entry.isSymbolicLink()) continue;

            if (entry.isDirectory()) {
                walk(fullPath, depth + 1);
                continue;
            }

            if (!entry.isFile()) continue;

            const ext = path.extname(entry.name).toLowerCase();
            if (!SQLITE_EXTS.has(ext)) continue;

            if (!isValidSqliteFile(fullPath)) continue;

            const relPath = path.relative(absRoot, fullPath).split(path.sep).join('/');
            if (relPath && !relPath.startsWith('..')) {
                results.push({ fullPath, relPath });
            }
        }
    }

    walk(absRoot, 0);
    return results.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

async function compressFileAtomic(srcPath, finalGzPath) {
    const tmpGzPath = `${finalGzPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
        await pipeline(
            fs.createReadStream(srcPath),
            zlib.createGzip({ level: 6 }),
            fs.createWriteStream(tmpGzPath, { mode: 0o600 })
        );
        await fs.promises.chmod(tmpGzPath, 0o600);
        await fs.promises.rename(tmpGzPath, finalGzPath);
    } catch (err) {
        await fs.promises.rm(tmpGzPath, { force: true }).catch(() => {});
        throw err;
    }
}

async function backupSingleSqliteFile(srcFilePath, destGzPath) {
    const destDir = path.dirname(destGzPath);
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(destDir, 0o700);

    const tmpSnapshotPath = path.join(
        destDir,
        `.snap_${crypto.randomBytes(6).toString('hex')}.sqlite`
    );

    let db = null;
    let openedReadWriteFallback = false;

    try {
        try {
            db = new Database(srcFilePath, {
                readonly: true,
                fileMustExist: true,
                timeout: 5000
            });
            await db.backup(tmpSnapshotPath);
        } catch (err) {
            if (db) {
                try { db.close(); } catch (_) {}
                db = null;
            }

            // WAL DB without an active -shm file may refuse readonly open; fallback briefly and restore ownership
            const isWalReadonlyEdge = /readonly|cantopen|unable to open/i.test(err.message || '');
            if (!isWalReadonlyEdge) {
                throw err;
            }

            openedReadWriteFallback = true;
            db = new Database(srcFilePath, {
                fileMustExist: true,
                timeout: 5000
            });
            await db.backup(tmpSnapshotPath);
        }

        if (db) {
            db.close();
            db = null;
        }

        await compressFileAtomic(tmpSnapshotPath, destGzPath);
        const finalStat = await fs.promises.stat(destGzPath);
        return { sizeBytes: finalStat.size };
    } finally {
        if (db) {
            try { db.close(); } catch (_) {}
        }
        await fs.promises.rm(tmpSnapshotPath, { force: true }).catch(() => {});

        if (openedReadWriteFallback) {
            try {
                applySqliteOwnershipAndModes(path.dirname(srcFilePath), srcFilePath);
            } catch (_) {}
        }
    }
}

function pruneOldProjectBackups(projectBackupDir, retentionDays, referenceDate = new Date()) {
    if (!fs.existsSync(projectBackupDir)) return [];

    const refKey = formatDateKey(referenceDate);
    const refMs = parseDateKeyUtcMs(refKey);
    const maxAgeMs = Math.max(1, retentionDays - 1) * 24 * 60 * 60 * 1000;
    const removed = [];

    let entries;
    try {
        entries = fs.readdirSync(projectBackupDir, { withFileTypes: true });
    } catch (_) {
        return removed;
    }

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const folderMs = parseDateKeyUtcMs(entry.name);
        if (folderMs === null) continue;

        if (refMs - folderMs > maxAgeMs) {
            const fullPath = path.join(projectBackupDir, entry.name);
            fs.rmSync(fullPath, { recursive: true, force: true });
            removed.push(entry.name);
        }
    }

    return removed;
}

function pruneExpiredOrphanBackupDirs(backupRootDir, activeProjectSet, retentionDays, referenceDate = new Date()) {
    if (!fs.existsSync(backupRootDir)) return [];
    const cleanedProjects = [];

    let entries;
    try {
        entries = fs.readdirSync(backupRootDir, { withFileTypes: true });
    } catch (_) {
        return cleanedProjects;
    }

    for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('_')) {
            continue;
        }
        if (activeProjectSet.has(entry.name)) {
            continue;
        }

        // Deleted project: keep its backups until the retention window expires, then remove empty folder
        const projBackupDir = path.join(backupRootDir, entry.name);
        pruneOldProjectBackups(projBackupDir, retentionDays, referenceDate);

        try {
            const remaining = fs.readdirSync(projBackupDir);
            if (remaining.length === 0) {
                fs.rmSync(projBackupDir, { recursive: true, force: true });
                cleanedProjects.push(entry.name);
            }
        } catch (_) {}
    }

    return cleanedProjects;
}

async function runClientBackupsNow(options = {}) {
    if (isBackupRunning) {
        return {
            skipped: true,
            reason: 'already_running',
            projectsProcessed: 0,
            filesBackedUp: 0,
            errors: []
        };
    }

    const sourceDir = path.resolve(options.sourceDir || SQLITE_DATA_DIR);
    const backupDir = path.resolve(options.backupDir || SERVICES_BACKUP_DIR);
    const retentionDays = Number.isFinite(Number(options.retentionDays)) && Number(options.retentionDays) >= 1
        ? Math.floor(Number(options.retentionDays))
        : CLIENT_BACKUP_RETENTION_DAYS;
    const minFreeDiskPct = Number.isFinite(Number(options.minFreeDiskPct))
        ? Number(options.minFreeDiskPct)
        : MIN_FREE_DISK_PCT;
    const now = options.now instanceof Date ? options.now : new Date();
    const dateKey = formatDateKey(now);
    const log = options.logger || console;
    const diskCheckFn = options.getFreeDiskPercentFn || getFreeDiskPercent;

    isBackupRunning = true;

    try {
        const freePct = diskCheckFn(backupDir);
        if (freePct !== null && freePct < minFreeDiskPct) {
            log.warn(
                `[CLIENT-BACKUP] Skipped cycle: free disk space (${freePct}%) is below threshold (${minFreeDiskPct}%).`
            );
            return {
                skipped: true,
                reason: 'low_disk_space',
                freeDiskPercent: freePct,
                projectsProcessed: 0,
                filesBackedUp: 0,
                errors: []
            };
        }

        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        fs.chmodSync(backupDir, 0o700);

        if (!fs.existsSync(sourceDir)) {
            return {
                skipped: false,
                dateKey,
                projectsProcessed: 0,
                filesBackedUp: 0,
                prunedFolders: 0,
                errors: []
            };
        }

        const dirEntries = fs.readdirSync(sourceDir, { withFileTypes: true });
        const projectNames = dirEntries
            .filter((e) => {
                if (!e.isDirectory()) return false;
                if (e.name.startsWith('_') || e.name.startsWith('.')) return false;
                return SERVICE_SLUG_REGEX.test(e.name);
            })
            .map((e) => e.name)
            .sort();

        const activeProjectSet = new Set(projectNames);
        let projectsProcessed = 0;
        let filesBackedUp = 0;
        let prunedFolders = 0;
        const errors = [];

        // Sequential loop: keeps disk I/O and CPU steady even with large DBs
        for (const projectName of projectNames) {
            const projectSourceDir = path.join(sourceDir, projectName);
            const sqliteFiles = collectSqliteFiles(projectSourceDir);

            if (sqliteFiles.length === 0) {
                continue;
            }

            projectsProcessed++;
            const projectBackupDir = path.join(backupDir, projectName);
            const dayBackupDir = path.join(projectBackupDir, dateKey);
            let projectHadError = false;

            for (const file of sqliteFiles) {
                const destGzPath = path.join(dayBackupDir, ...file.relPath.split('/')) + '.gz';
                try {
                    await backupSingleSqliteFile(file.fullPath, destGzPath);
                    filesBackedUp++;
                } catch (err) {
                    projectHadError = true;
                    errors.push({
                        project: projectName,
                        file: file.relPath,
                        error: err.message
                    });
                    log.error(
                        `[CLIENT-BACKUP] Failed for "${projectName}/${file.relPath}": ${err.message}`
                    );
                }
            }

            // Only prune old backups for this project if today's backup completed cleanly
            if (!projectHadError) {
                const removed = pruneOldProjectBackups(projectBackupDir, retentionDays, now);
                prunedFolders += removed.length;
            }
        }

        pruneExpiredOrphanBackupDirs(backupDir, activeProjectSet, retentionDays, now);

        log.log(
            `[CLIENT-BACKUP] Completed (${dateKey}): projects=${projectsProcessed}, files=${filesBackedUp}, pruned=${prunedFolders}, errors=${errors.length}`
        );

        return {
            skipped: false,
            dateKey,
            projectsProcessed,
            filesBackedUp,
            prunedFolders,
            errors
        };
    } finally {
        isBackupRunning = false;
    }
}

function msUntilNextRun(targetHour = CLIENT_BACKUP_HOUR, now = new Date()) {
    const next = new Date(now);
    next.setHours(targetHour, 0, 0, 0);
    if (next.getTime() <= now.getTime()) {
        next.setDate(next.getDate() + 1);
    }
    return Math.max(1000, next.getTime() - now.getTime());
}

function startClientBackupScheduler(options = {}) {
    if (process.env.CLIENT_BACKUP_ENABLED === 'false') {
        return null;
    }

    stopClientBackupScheduler();

    const targetHour = Number.isInteger(Number(options.hour))
        ? Number(options.hour)
        : CLIENT_BACKUP_HOUR;
    const log = options.logger || console;

    const scheduleNext = () => {
        const delayMs = msUntilNextRun(targetHour);
        const nextDate = new Date(Date.now() + delayMs);
        log.log(
            `[CLIENT-BACKUP] Next daily client SQLite backup scheduled at ${nextDate.toISOString()} (retention: ${CLIENT_BACKUP_RETENTION_DAYS} days).`
        );

        schedulerTimer = setTimeout(async () => {
            try {
                await runClientBackupsNow(options);
            } catch (err) {
                log.error(`[CLIENT-BACKUP] Unhandled cycle error: ${err.message}`);
            } finally {
                if (schedulerTimer !== null) {
                    scheduleNext();
                }
            }
        }, delayMs);

        if (typeof schedulerTimer.unref === 'function') {
            schedulerTimer.unref();
        }
    };

    scheduleNext();
    return schedulerTimer;
}

function stopClientBackupScheduler() {
    if (schedulerTimer !== null) {
        clearTimeout(schedulerTimer);
        schedulerTimer = null;
    }
}

module.exports = {
    SERVICES_BACKUP_DIR,
    CLIENT_BACKUP_RETENTION_DAYS,
    MIN_FREE_DISK_PCT,
    CLIENT_BACKUP_HOUR,
    formatDateKey,
    getFreeDiskPercent,
    collectSqliteFiles,
    backupSingleSqliteFile,
    pruneOldProjectBackups,
    runClientBackupsNow,
    startClientBackupScheduler,
    stopClientBackupScheduler
};