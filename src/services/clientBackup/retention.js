const fs = require('fs');
const path = require('path');
const { formatDateKey, parseDateKeyUtcMs } = require('./config');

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

module.exports = {
    pruneOldProjectBackups,
    pruneExpiredOrphanBackupDirs
};