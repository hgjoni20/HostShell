const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const provisionerPath = require.resolve('../src/services/dbProvision/provisioner');
const seedImportPath = require.resolve('../src/services/dbProvision/seedImport');

function loadProvisionerWithMocks({ onExecFile, importError }) {
    const origExecFile = childProcess.execFile;
    const savedProvisioner = require.cache[provisionerPath];
    const savedSeedImport = require.cache[seedImportPath];

    childProcess.execFile = (cmd, args, cb) => {
        onExecFile(cmd, args);
        cb(null, { stdout: '', stderr: '' });
    };

    require.cache[seedImportPath] = {
        id: seedImportPath,
        filename: seedImportPath,
        loaded: true,
        exports: {
            importSqliteSqlSafely: async () => {},
            runDockerImportStream: async () => {
                throw importError;
            }
        }
    };
    delete require.cache[provisionerPath];

    const mod = require(provisionerPath);

    const restore = () => {
        childProcess.execFile = origExecFile;
        if (savedProvisioner) require.cache[provisionerPath] = savedProvisioner;
        else delete require.cache[provisionerPath];

        if (savedSeedImport) require.cache[seedImportPath] = savedSeedImport;
        else delete require.cache[seedImportPath];
    };

    return { mod, restore };
}

test('provisionDatabaseFromDraft rolls back orphan PostgreSQL database and user on seed import failure', async () => {
    const tmpSeed = path.join(os.tmpdir(), `hs-pg-seed-${Date.now()}.sql`);
    fs.writeFileSync(tmpSeed, 'INVALID SQL;');

    const dockerCalls = [];
    const { mod, restore } = loadProvisionerWithMocks({
        onExecFile: (_cmd, args) => dockerCalls.push(args.join(' ')),
        importError: new Error('PostgreSQL seed syntax error')
    });

    try {
        await assert.rejects(
            () => mod.provisionDatabaseFromDraft({
                engine: 'postgres',
                db_name: 'pg_orphan_db',
                db_user: 'pg_orphan_user',
                db_pass: 'secret123',
                connection_url: 'postgres://pg_orphan_user:secret123@hostshell-postgres:5432/pg_orphan_db',
                seed_file_path: tmpSeed,
                seed_original_name: 'bad.sql'
            }, 'demo-pg'),
            /PostgreSQL seed syntax error/
        );

        assert.ok(
            dockerCalls.some((c) => c.includes('DROP DATABASE IF EXISTS "pg_orphan_db"')),
            'Must drop the newly created PostgreSQL database on seed failure'
        );
        assert.ok(
            dockerCalls.some((c) => c.includes('DROP USER IF EXISTS "pg_orphan_user"')),
            'Must drop the newly created PostgreSQL user on seed failure'
        );
    } finally {
        restore();
        fs.rmSync(tmpSeed, { force: true });
    }
});

test('provisionDatabaseFromDraft rolls back orphan MySQL database and user on seed import failure', async () => {
    const tmpSeed = path.join(os.tmpdir(), `hs-mysql-seed-${Date.now()}.sql`);
    fs.writeFileSync(tmpSeed, 'INVALID SQL;');

    const dockerCalls = [];
    const { mod, restore } = loadProvisionerWithMocks({
        onExecFile: (_cmd, args) => dockerCalls.push(args.join(' ')),
        importError: new Error('MySQL seed syntax error')
    });

    try {
        await assert.rejects(
            () => mod.provisionDatabaseFromDraft({
                engine: 'mysql',
                db_name: 'my_orphan_db',
                db_user: 'my_orphan_user',
                db_pass: 'secret123',
                connection_url: 'mysql://my_orphan_user:secret123@hostshell-mysql:3306/my_orphan_db',
                seed_file_path: tmpSeed,
                seed_original_name: 'bad.sql'
            }, 'demo-mysql'),
            /MySQL seed syntax error/
        );

        assert.ok(
            dockerCalls.some((c) => c.includes('DROP DATABASE IF EXISTS `my_orphan_db`')),
            'Must drop the newly created MySQL database on seed failure'
        );
        assert.ok(
            dockerCalls.some((c) => c.includes("DROP USER IF EXISTS 'my_orphan_user'@'%'")),
            'Must drop the newly created MySQL user on seed failure'
        );
    } finally {
        restore();
        fs.rmSync(tmpSeed, { force: true });
    }
});