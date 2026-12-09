const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const Database = require('better-sqlite3');
const {
    IDENTIFIER_REGEX,
    SQLITE_CONTAINER_DIR,
    assertSafeIdentifier,
    escapeSqlLiteral,
    resolveSeedExtension,
    getPostgresAdminConfig,
    getMysqlAdminConfig,
    ensureStorageDirs
} = require('./config');
const {
    resolveSafeSqliteServiceDir,
    applySqliteOwnershipAndModes
} = require('./sqlitePersistence');
const {
    validateSqliteSeedSql,
    importSqliteSqlSafely,
    runDockerImportStream
} = require('./seedImport');

const execFileAsync = promisify(execFile);

async function runWithPgPass(container, secret, fn) {
    const passFile = `/tmp/.pgpass_${crypto.randomBytes(12).toString('hex')}`;
    const line = `*:*:*:*:${String(secret ?? '').replace(/[:\r\n]/g, '')}\n`;
    const encodedLine = Buffer.from(line, 'utf8').toString('base64');

    await execFileAsync('docker', [
        'exec',
        container,
        'sh',
        '-c',
        `printf '%s' "${encodedLine}" | base64 -d > "${passFile}" && chmod 0600 "${passFile}"`
    ]);

    try {
        return await fn(passFile);
    } finally {
        await execFileAsync('docker', [
            'exec',
            container,
            'rm',
            '-f',
            passFile
        ]).catch(() => {});
    }
}

async function runWithMysqlDefaultsFile(container, user, secret, fn) {
    const cnfFile = `/tmp/.my_${crypto.randomBytes(12).toString('hex')}.cnf`;
    const escapedSecret = String(secret ?? '').replace(/["\\\r\n]/g, '');
    const content = `[client]\nuser="${user}"\npassword="${escapedSecret}"\n`;
    const encoded = Buffer.from(content, 'utf8').toString('base64');

    await execFileAsync('docker', [
        'exec',
        container,
        'sh',
        '-c',
        `printf '%s' "${encoded}" | base64 -d > "${cnfFile}" && chmod 0600 "${cnfFile}"`
    ]);

    try {
        return await fn(cnfFile);
    } finally {
        await execFileAsync('docker', [
            'exec',
            container,
            'rm',
            '-f',
            cnfFile
        ]).catch(() => {});
    }
}

async function provisionDatabaseFromDraft(draft, serviceName) {
    assertSafeIdentifier(draft.db_name, 'database name');

    const seedPath = draft.seed_file_path && fs.existsSync(draft.seed_file_path)
        ? draft.seed_file_path
        : null;
    const seedOriginalName = seedPath ? (draft.seed_original_name || path.basename(seedPath)) : null;

    if (draft.engine === 'sqlite') {
        ensureStorageDirs();

        const hostDir = resolveSafeSqliteServiceDir(serviceName);
        fs.mkdirSync(hostDir, { recursive: true, mode: 0o750 });

        const hostFilePath = path.join(hostDir, `${draft.db_name}.sqlite`);
        const containerFilePath = `${SQLITE_CONTAINER_DIR}/${draft.db_name}.sqlite`;

        if (seedPath) {
            const seedExt = resolveSeedExtension(seedPath);
            if (seedExt === '.sql') {
                const sqlScript = await fs.promises.readFile(seedPath, 'utf8');
                validateSqliteSeedSql(sqlScript);
                await importSqliteSqlSafely(hostFilePath, seedPath);
            } else {
                await fs.promises.copyFile(seedPath, hostFilePath);
            }
            await fs.promises.rm(seedPath, { force: true }).catch(() => {});
        } else {
            const tmpDb = new Database(hostFilePath);
            try {
                tmpDb.exec('CREATE TABLE IF NOT EXISTS _hostshell_meta (initialized_at TEXT NOT NULL);');
                tmpDb.prepare('INSERT INTO _hostshell_meta (initialized_at) VALUES (?)').run(new Date().toISOString());
            } finally {
                tmpDb.close();
            }
        }

        applySqliteOwnershipAndModes(hostDir, hostFilePath);

        return {
            engine: 'sqlite',
            dbName: draft.db_name,
            dbUser: null,
            connectionUrl: draft.connection_url,
            hostDir,
            hostFilePath,
            containerDir: SQLITE_CONTAINER_DIR,
            containerFilePath,
            importedSeedName: seedOriginalName
        };
    }

    assertSafeIdentifier(draft.db_user, 'database user');
    const safePass = escapeSqlLiteral(draft.db_pass);

    if (draft.engine === 'postgres') {
        const { container, adminUser, adminPassword } = getPostgresAdminConfig();

        const createRoleSql = `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${draft.db_user}') THEN CREATE USER "${draft.db_user}" WITH PASSWORD '${safePass}'; END IF; END $$;`;
        const createDbSql = `CREATE DATABASE "${draft.db_name}" OWNER "${draft.db_user}";`;
        const isolateDbSql = `REVOKE ALL ON DATABASE "${draft.db_name}" FROM PUBLIC; GRANT ALL ON DATABASE "${draft.db_name}" TO "${draft.db_user}";`;

        await runWithPgPass(container, adminPassword, async (adminPassFile) => {
            await execFileAsync('docker', [
                'exec',
                '-e',
                `PGPASSFILE=${adminPassFile}`,
                container,
                'psql',
                '-w',
                '-U',
                adminUser,
                '-v',
                'ON_ERROR_STOP=1',
                '-c',
                createRoleSql
            ]);

            await execFileAsync('docker', [
                'exec',
                '-e',
                `PGPASSFILE=${adminPassFile}`,
                container,
                'psql',
                '-w',
                '-U',
                adminUser,
                '-v',
                'ON_ERROR_STOP=1',
                '-c',
                createDbSql
            ]);

            await execFileAsync('docker', [
                'exec',
                '-e',
                `PGPASSFILE=${adminPassFile}`,
                container,
                'psql',
                '-w',
                '-U',
                adminUser,
                '-v',
                'ON_ERROR_STOP=1',
                '-c',
                isolateDbSql
            ]);
        });

        if (seedPath) {
            const seedExt = resolveSeedExtension(seedPath);
            await runWithPgPass(container, draft.db_pass, async (userPassFile) => {
                if (seedExt === '.dump' || seedExt === '.backup') {
                    await runDockerImportStream(
                        [
                            'exec',
                            '-i',
                            '-e',
                            `PGPASSFILE=${userPassFile}`,
                            container,
                            'pg_restore',
                            '-w',
                            '-U',
                            draft.db_user,
                            '-d',
                            draft.db_name,
                            '--no-owner',
                            '--no-privileges'
                        ],
                        seedPath,
                        'PostgreSQL'
                    );
                } else {
                    await runDockerImportStream(
                        [
                            'exec',
                            '-i',
                            '-e',
                            `PGPASSFILE=${userPassFile}`,
                            container,
                            'psql',
                            '-w',
                            '-U',
                            draft.db_user,
                            '-d',
                            draft.db_name,
                            '-v',
                            'ON_ERROR_STOP=1'
                        ],
                        seedPath,
                        'PostgreSQL'
                    );
                }
            });
            await fs.promises.rm(seedPath, { force: true }).catch(() => {});
        }

        return {
            engine: 'postgres',
            dbName: draft.db_name,
            dbUser: draft.db_user,
            connectionUrl: draft.connection_url,
            hostDir: null,
            hostFilePath: null,
            containerDir: null,
            containerFilePath: null,
            importedSeedName: seedOriginalName
        };
    }

    if (draft.engine === 'mysql') {
        const { container, adminUser, adminPassword } = getMysqlAdminConfig();
        const sql = [
            `CREATE USER IF NOT EXISTS '${draft.db_user}'@'%' IDENTIFIED BY '${safePass}';`,
            `CREATE DATABASE IF NOT EXISTS \`${draft.db_name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`,
            `GRANT ALL PRIVILEGES ON \`${draft.db_name}\`.* TO '${draft.db_user}'@'%';`,
            'FLUSH PRIVILEGES;'
        ].join(' ');

        await runWithMysqlDefaultsFile(container, adminUser, adminPassword, async (rootCnf) => {
            await execFileAsync('docker', [
                'exec',
                container,
                'mysql',
                `--defaults-extra-file=${rootCnf}`,
                '-e',
                sql
            ]);
        });

        if (seedPath) {
            await runWithMysqlDefaultsFile(container, draft.db_user, draft.db_pass, async (userCnf) => {
                await runDockerImportStream(
                    [
                        'exec',
                        '-i',
                        container,
                        'mysql',
                        `--defaults-extra-file=${userCnf}`,
                        draft.db_name
                    ],
                    seedPath,
                    'MySQL'
                );
            });
            await fs.promises.rm(seedPath, { force: true }).catch(() => {});
        }

        return {
            engine: 'mysql',
            dbName: draft.db_name,
            dbUser: draft.db_user,
            connectionUrl: draft.connection_url,
            hostDir: null,
            hostFilePath: null,
            containerDir: null,
            containerFilePath: null,
            importedSeedName: seedOriginalName
        };
    }

    throw new Error(`Unsupported database engine: "${draft.engine}".`);
}

async function dropProvisionedDatabase({ engine, dbName, dbUser }) {
    if (!engine || !dbName || !IDENTIFIER_REGEX.test(dbName)) {
        return;
    }
    const safeUser = dbUser && IDENTIFIER_REGEX.test(dbUser) ? dbUser : null;

    if (engine === 'postgres') {
        const { container, adminUser, adminPassword } = getPostgresAdminConfig();

        await runWithPgPass(container, adminPassword, async (adminPassFile) => {
            await execFileAsync('docker', [
                'exec', '-e', `PGPASSFILE=${adminPassFile}`, container,
                'psql', '-w', '-U', adminUser, '-v', 'ON_ERROR_STOP=1',
                '-c', `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`
            ]).catch(async () => {
                await execFileAsync('docker', [
                    'exec', '-e', `PGPASSFILE=${adminPassFile}`, container,
                    'psql', '-w', '-U', adminUser, '-c', `DROP DATABASE IF EXISTS "${dbName}";`
                ]).catch(() => {});
            });

            if (safeUser) {
                await execFileAsync('docker', [
                    'exec', '-e', `PGPASSFILE=${adminPassFile}`, container,
                    'psql', '-w', '-U', adminUser, '-c', `DROP USER IF EXISTS "${safeUser}";`
                ]).catch(() => {});
            }
        }).catch(() => {});
    } else if (engine === 'mysql') {
        const { container, adminUser, adminPassword } = getMysqlAdminConfig();
        const statements = [`DROP DATABASE IF EXISTS \`${dbName}\`;`];
        if (safeUser) {
            statements.push(`DROP USER IF EXISTS '${safeUser}'@'%';`);
        }
        statements.push('FLUSH PRIVILEGES;');

        await runWithMysqlDefaultsFile(container, adminUser, adminPassword, async (rootCnf) => {
            await execFileAsync('docker', [
                'exec',
                container,
                'mysql',
                `--defaults-extra-file=${rootCnf}`,
                '-e',
                statements.join(' ')
            ]).catch(() => {});
        }).catch(() => {});
    }
}

module.exports = {
    runWithPgPass,
    runWithMysqlDefaultsFile,
    provisionDatabaseFromDraft,
    dropProvisionedDatabase
};