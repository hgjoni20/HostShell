const fs = require('fs');
const path = require('path');
const { SQLITE_DATA_DIR } = require('../dbProvisionService');
const {
    SERVICES_BACKUP_DIR,
    CLIENT_BACKUP_RETENTION_DAYS,
    MIN_FREE_DISK_PCT,
    CLIENT_BACKUP_HOUR,
    SERVICE_SLUG_REGEX,
    formatDateKey,
    getFreeDiskPercent
} = require('./config');
const { collectSqliteFiles, backupSingleSqliteFile } = require('./sqliteBackup');
const {
    getManagedSqlProjectsFromDb,
    backupSinglePostgresDatabase,
    backupSingleMysqlDatabase
} = require('./sqlBackup');
const { pruneOldProjectBackups, pruneExpiredOrphanBackupDirs } = require('./retention');

let isBackupRunning = false;
let schedulerTimer = null;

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

        const sqliteProjectNames = fs.existsSync(sourceDir)
            ? fs.readdirSync(sourceDir, { withFileTypes: true })
                .filter((e) => {
                    if (!e.isDirectory()) return false;
                    if (e.name.startsWith('_') || e.name.startsWith('.')) return false;
                    return SERVICE_SLUG_REGEX.test(e.name);
                })
                .map((e) => e.name)
                .sort()
            : [];

        const managedSqlProjects = Array.isArray(options.managedSqlProjects)
            ? options.managedSqlProjects
            : (options.includeManagedSql === false ? [] : getManagedSqlProjectsFromDb());

        const activeProjectSet = new Set([
            ...sqliteProjectNames,
            ...managedSqlProjects.map((p) => p.projectName)
        ]);

        const projectState = new Map();
        const getOrInitState = (projectName) => {
            if (!projectState.has(projectName)) {
                projectState.set(projectName, { hadError: false, backedUp: 0 });
            }
            return projectState.get(projectName);
        };

        let sqliteFilesBackedUp = 0;
        let sqlDumpsBackedUp = 0;
        let prunedFolders = 0;
        const errors = [];

        // Phase 1: SQLite databases (online snapshot + gzip)
        for (const projectName of sqliteProjectNames) {
            const projectSourceDir = path.join(sourceDir, projectName);
            const sqliteFiles = collectSqliteFiles(projectSourceDir);

            if (sqliteFiles.length === 0) {
                continue;
            }

            const state = getOrInitState(projectName);
            const dayBackupDir = path.join(backupDir, projectName, dateKey);

            for (const file of sqliteFiles) {
                const destGzPath = path.join(dayBackupDir, ...file.relPath.split('/')) + '.gz';
                try {
                    await backupSingleSqliteFile(file.fullPath, destGzPath);
                    sqliteFilesBackedUp++;
                    state.backedUp++;
                } catch (err) {
                    state.hadError = true;
                    errors.push({
                        project: projectName,
                        engine: 'sqlite',
                        file: file.relPath,
                        error: err.message
                    });
                    log.error(
                        `[CLIENT-BACKUP] SQLite backup failed for "${projectName}/${file.relPath}": ${err.message}`
                    );
                }
            }
        }

        // Phase 2: Managed PostgreSQL & MySQL databases (pg_dump / mysqldump + gzip)
        for (const target of managedSqlProjects) {
            const { projectName, engine, dbName } = target;
            const state = getOrInitState(projectName);
            const dayBackupDir = path.join(backupDir, projectName, dateKey);
            const destGzPath = path.join(dayBackupDir, `${dbName}.sql.gz`);

            try {
                if (engine === 'postgres') {
                    await backupSinglePostgresDatabase(dbName, destGzPath);
                } else if (engine === 'mysql') {
                    await backupSingleMysqlDatabase(dbName, destGzPath);
                } else {
                    continue;
                }
                sqlDumpsBackedUp++;
                state.backedUp++;
            } catch (err) {
                state.hadError = true;
                errors.push({
                    project: projectName,
                    engine,
                    file: `${dbName}.sql.gz`,
                    error: err.message
                });
                log.error(
                    `[CLIENT-BACKUP] ${engine.toUpperCase()} backup failed for "${projectName}/${dbName}": ${err.message}`
                );
            }
        }

        // Only prune old backups for a project if all of today's backups for that project completed cleanly
        for (const [projectName, state] of projectState.entries()) {
            if (!state.hadError && state.backedUp > 0) {
                const projectBackupDir = path.join(backupDir, projectName);
                const removed = pruneOldProjectBackups(projectBackupDir, retentionDays, now);
                prunedFolders += removed.length;
            }
        }

        pruneExpiredOrphanBackupDirs(backupDir, activeProjectSet, retentionDays, now);

        const projectsProcessed = projectState.size;
        const filesBackedUp = sqliteFilesBackedUp + sqlDumpsBackedUp;

        log.log(
            `[CLIENT-BACKUP] Completed (${dateKey}): projects=${projectsProcessed}, files=${filesBackedUp} (sqlite=${sqliteFilesBackedUp}, sql=${sqlDumpsBackedUp}), pruned=${prunedFolders}, errors=${errors.length}`
        );

        return {
            skipped: false,
            dateKey,
            projectsProcessed,
            filesBackedUp,
            sqliteFilesBackedUp,
            sqlDumpsBackedUp,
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
            `[CLIENT-BACKUP] Next daily client database backup scheduled at ${nextDate.toISOString()} (retention: ${CLIENT_BACKUP_RETENTION_DAYS} days).`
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
    runClientBackupsNow,
    startClientBackupScheduler,
    stopClientBackupScheduler
};