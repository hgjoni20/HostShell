const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const Database = require('better-sqlite3');
const { applySqliteOwnershipAndModes } = require('../dbProvisionService');
const { SQLITE_EXTS, SQLITE_MAGIC_HEADER } = require('./config');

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

module.exports = {
    isValidSqliteFile,
    collectSqliteFiles,
    backupSingleSqliteFile
};