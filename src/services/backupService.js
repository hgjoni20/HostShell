const fs = require('fs');
const path = require('path');
const { vacuumInto } = require('./dbService');

const BACKUP_PREFIX = 'hostshell-';
const BACKUP_EXT = '.sqlite';
const BACKUP_REGEX = /^hostshell-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.sqlite$/;

// Default jashtë kodit burimor (një nivel mbi junior-host-provider/)
const DEFAULT_BACKUP_DIR = path.resolve(__dirname, '../../../hostshell-backups');
const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || DEFAULT_BACKUP_DIR);

const parsedRetention = parseInt(process.env.BACKUP_RETENTION_DAYS || '7', 10);
const RETENTION_COUNT =
    Number.isFinite(parsedRetention) && parsedRetention >= 1
        ? parsedRetention
        : 7;

const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 orë

let isRunning = false;
let schedulerTimer = null;

function ensureBackupDir() {
    if (!fs.existsSync(BACKUP_DIR)) {
        fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
    }
    fs.chmodSync(BACKUP_DIR, 0o700);
}

function listBackupsDesc() {
    if (!fs.existsSync(BACKUP_DIR)) return [];
    return fs.readdirSync(BACKUP_DIR)
        .filter((file) => BACKUP_REGEX.test(file))
        .sort()
        .reverse(); // më i riu i pari (ISO timestamp)
}

function cleanupStaleTemps() {
    if (!fs.existsSync(BACKUP_DIR)) return;
    for (const file of fs.readdirSync(BACKUP_DIR)) {
        if (file.startsWith(BACKUP_PREFIX) && file.endsWith('.tmp')) {
            try {
                fs.unlinkSync(path.join(BACKUP_DIR, file));
            } catch (_) {}
        }
    }
}

function pruneOldBackups() {
    if (!Number.isFinite(RETENTION_COUNT) || RETENTION_COUNT < 1) {
        return;
    }

    const backups = listBackupsDesc();
    const toDelete = backups.slice(RETENTION_COUNT);

    for (const file of toDelete) {
        const fullPath = path.join(BACKUP_DIR, file);
        try {
            fs.unlinkSync(fullPath);
            console.log(`[BACKUP] Pruned old snapshot: ${file}`);
        } catch (err) {
            console.error(`[BACKUP] Failed to prune ${file}:`, err.message);
        }
    }
}

function runBackup() {
    if (isRunning) {
        console.warn('[BACKUP] Previous backup still in progress, skipping.');
        return null;
    }

    isRunning = true;
    let tmpPath = null;

    try {
        ensureBackupDir();
        cleanupStaleTemps();

        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const finalName = `${BACKUP_PREFIX}${stamp}${BACKUP_EXT}`;
        const finalPath = path.join(BACKUP_DIR, finalName);
        tmpPath = `${finalPath}.tmp`;

        // VACUUM INTO krijon snapshot atomik & konsistent edhe kur WAL është aktiv
        vacuumInto(tmpPath);

        const snapStat = fs.statSync(tmpPath);
        if (!snapStat.isFile() || snapStat.size === 0) {
            throw new Error('Generated SQLite snapshot is empty.');
        }

        // Vendos leje strikte 0600 përpara se fajlli të bëhet zyrtar
        fs.chmodSync(tmpPath, 0o600);
        fs.renameSync(tmpPath, finalPath);
        tmpPath = null;

        console.log(`[BACKUP] Snapshot created: ${finalPath}`);
        pruneOldBackups();

        return finalPath;
    } catch (err) {
        console.error('[BACKUP] Snapshot failed:', err.message);
        if (tmpPath && fs.existsSync(tmpPath)) {
            try {
                fs.unlinkSync(tmpPath);
            } catch (_) {}
        }
        return null;
    } finally {
        isRunning = false;
    }
}

function shouldRunInitialBackup(intervalMs) {
    const backups = listBackupsDesc();
    if (backups.length === 0) return true;

    try {
        const latestPath = path.join(BACKUP_DIR, backups[0]);
        const stats = fs.statSync(latestPath);
        return (Date.now() - stats.mtimeMs) >= intervalMs;
    } catch (_) {
        return true;
    }
}

function startBackupScheduler(intervalMs = DEFAULT_INTERVAL_MS) {
    if (schedulerTimer) return schedulerTimer;

    const parsedInterval = Number(intervalMs);
    const safeIntervalMs =
        Number.isFinite(parsedInterval) && parsedInterval > 0
            ? parsedInterval
            : DEFAULT_INTERVAL_MS;

    try {
        ensureBackupDir();
        if (shouldRunInitialBackup(safeIntervalMs)) {
            runBackup();
        } else {
            console.log('[BACKUP] Recent snapshot already exists, skipping startup backup.');
        }
    } catch (err) {
        console.error('[BACKUP] Initialization error:', err.message);
    }

    schedulerTimer = setInterval(() => {
        runBackup();
    }, safeIntervalMs);

    if (typeof schedulerTimer.unref === 'function') {
        schedulerTimer.unref();
    }

    console.log(`[BACKUP] Scheduler active (dir=${BACKUP_DIR}, retain=${RETENTION_COUNT}, interval=${Math.round(safeIntervalMs / 3600000)}h)`);
    return schedulerTimer;
}

function stopBackupScheduler() {
    if (schedulerTimer !== null) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
    }
}

module.exports = {
    runBackup,
    startBackupScheduler,
    stopBackupScheduler,
    BACKUP_DIR
};