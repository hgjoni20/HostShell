const fs = require('fs');
const path = require('path');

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

const parsedDumpTimeout = Number(process.env.CLIENT_SQL_DUMP_TIMEOUT_MS);
const SQL_DUMP_TIMEOUT_MS =
    Number.isFinite(parsedDumpTimeout) && parsedDumpTimeout >= 5000
        ? Math.floor(parsedDumpTimeout)
        : 120000; // 2 min per database

const SQLITE_EXTS = new Set(['.db', '.sqlite', '.sqlite3']);
const SERVICE_SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
const DATE_FOLDER_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const SQLITE_MAGIC_HEADER = 'SQLite format 3\0';
const SYSTEM_DB_NAMES = new Set([
    'postgres',
    'template0',
    'template1',
    'mysql',
    'information_schema',
    'performance_schema',
    'sys'
]);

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

module.exports = {
    SERVICES_BACKUP_DIR,
    CLIENT_BACKUP_RETENTION_DAYS,
    MIN_FREE_DISK_PCT,
    CLIENT_BACKUP_HOUR,
    SQL_DUMP_TIMEOUT_MS,
    SQLITE_EXTS,
    SERVICE_SLUG_REGEX,
    DATE_FOLDER_REGEX,
    SQLITE_MAGIC_HEADER,
    SYSTEM_DB_NAMES,
    formatDateKey,
    parseDateKeyUtcMs,
    getFreeDiskPercent
};