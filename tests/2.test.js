const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const Database = require('better-sqlite3');

const clientBackup = require(path.resolve(__dirname, '../src/services/clientBackupService.js'));

function createWalTestDb(filePath, rows) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const db = new Database(filePath);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT NOT NULL);');
    const stmt = db.prepare('INSERT INTO items (val) VALUES (?)');
    for (const r of rows) {
        stmt.run(r);
    }
    return db;
}

test('[BACKUP #101] Automated daily client SQLite backup service', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-test101-'));
    const sourceDir = path.join(tmpRoot, 'service-dbs');
    const backupDir = path.join(tmpRoot, 'services-backups');
    const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

    fs.mkdirSync(sourceDir, { recursive: true });

    t.after(() => {
        clientBackup.stopClientBackupScheduler();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    await t.test('backs up nested & WAL-active SQLite databases, preserves relative paths, and skips _staging', async () => {
        // 1. Project with hardcoded bind-mount subdir + open WAL writer
        const hardDbPath = path.join(sourceDir, 'hard', 'mounts', 'data', 'hardcoded.db');
        const openWalDb = createWalTestDb(hardDbPath, ['row-before-backup', 'wal-uncheckpointed-row']);

        // 2. Project with provisioned root DB + auto symlink target DB
        const envDbPath = path.join(sourceDir, 'bambo', 'hs_sq_123456.sqlite');
        const autoDbPath = path.join(sourceDir, 'bambo', 'auto', 'root', 'tasks.db');
        const db2 = createWalTestDb(envDbPath, ['menu-item-1']);
        const db3 = createWalTestDb(autoDbPath, ['task-1']);
        db2.close();
        db3.close();

        // 3. _staging directory & junk non-SQLite .db file must be ignored
        const stagingDb = createWalTestDb(path.join(sourceDir, '_staging', 'temp.sqlite'), ['skip-me']);
        stagingDb.close();
        fs.writeFileSync(path.join(sourceDir, 'hard', 'not-a-db.db'), 'plain text junk');

        const fixedDate = new Date('2026-12-08T03:00:00');
        let result;
        try {
            result = await clientBackup.runClientBackupsNow({
                sourceDir,
                backupDir,
                retentionDays: 7,
                now: fixedDate,
                logger: silentLogger,
                getFreeDiskPercentFn: () => 50
            });
        } finally {
            openWalDb.close();
        }

        assert.equal(result.skipped, false);
        assert.equal(result.projectsProcessed, 2);
        assert.equal(result.filesBackedUp, 3);
        assert.equal(result.errors.length, 0);

        // Staging must never be backed up
        assert.equal(fs.existsSync(path.join(backupDir, '_staging')), false);

        // Verify relative folder structure is preserved
        const hardGz = path.join(backupDir, 'hard', '2026-12-08', 'mounts', 'data', 'hardcoded.db.gz');
        const envGz = path.join(backupDir, 'bambo', '2026-12-08', 'hs_sq_123456.sqlite.gz');
        const autoGz = path.join(backupDir, 'bambo', '2026-12-08', 'auto', 'root', 'tasks.db.gz');

        assert.equal(fs.existsSync(hardGz), true);
        assert.equal(fs.existsSync(envGz), true);
        assert.equal(fs.existsSync(autoGz), true);

        // Decompress WAL backup and verify integrity_check + rows
        const restoredPath = path.join(tmpRoot, 'restored-hard.db');
        fs.writeFileSync(restoredPath, zlib.gunzipSync(fs.readFileSync(hardGz)));

        const checkDb = new Database(restoredPath, { readonly: true });
        try {
            const integrity = checkDb.pragma('integrity_check');
            assert.equal(integrity[0].integrity_check, 'ok');
            const rows = checkDb.prepare('SELECT val FROM items ORDER BY id').all();
            assert.deepEqual(
                rows.map((r) => r.val),
                ['row-before-backup', 'wal-uncheckpointed-row']
            );
        } finally {
            checkDb.close();
        }
    });

    await t.test('prunes backups older than 7 days while keeping days 1..7 intact', async () => {
        const hardBackupRoot = path.join(backupDir, 'hard');
        const oldDay1 = path.join(hardBackupRoot, '2026-11-28'); // 10 days old -> prune
        const oldDay2 = path.join(hardBackupRoot, '2026-12-01'); // 7 days old (8th slot) -> prune
        const keepDay = path.join(hardBackupRoot, '2026-12-02'); // within 7-day window -> keep

        fs.mkdirSync(oldDay1, { recursive: true });
        fs.mkdirSync(oldDay2, { recursive: true });
        fs.mkdirSync(keepDay, { recursive: true });

        const result = await clientBackup.runClientBackupsNow({
            sourceDir,
            backupDir,
            retentionDays: 7,
            now: new Date('2026-12-08T03:00:00'),
            logger: silentLogger,
            getFreeDiskPercentFn: () => 50
        });

        assert.equal(result.errors.length, 0);
        assert.equal(fs.existsSync(oldDay1), false);
        assert.equal(fs.existsSync(oldDay2), false);
        assert.equal(fs.existsSync(keepDay), true);
        assert.equal(fs.existsSync(path.join(hardBackupRoot, '2026-12-08')), true);
    });

    await t.test('skips backup cycle when free disk space is below threshold', async () => {
        const result = await clientBackup.runClientBackupsNow({
            sourceDir,
            backupDir,
            minFreeDiskPct: 15,
            logger: silentLogger,
            getFreeDiskPercentFn: () => 9.5
        });

        assert.equal(result.skipped, true);
        assert.equal(result.reason, 'low_disk_space');
    });
});