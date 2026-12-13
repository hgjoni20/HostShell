const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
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
    importSqliteSqlSafely,
    runDockerImportStream
} = require('./seedImport');

const execFileAsync = promisify(execFile);

function escapePgPassField(value) {
    return String(value ?? '')
        .replace(/[\r\n]/g, '')
        .replace(/\\/g, '\\\\')
        .replace(/:/g, '\\:');
}

function escapeMysqlCnfValue(value) {
    return String(value ?? '')
        .replace(/[\r\n]/g, '')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"');
}

async function runWithPgPass(container, secret, fn) {
    const passFile = `/tmp/.pgpass_${crypto.randomBytes(12).toString('hex')}`;
    const line = `*:*:*:*:${escapePgPassField(secret)}\n`;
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
    const escapedUser = escapeMysqlCnfValue(user);
    const escapedSecret = escapeMysqlCnfValue(secret);
    const content = `[client]\nuser="${escapedUser}"\npassword="${escapedSecret}"\n`;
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
        let provisionedFilePath = null;

        if (seedPath) {
            const seedExt = resolveSeedExtension(seedPath);
            if (seedExt === '.sql') {
                await importSqliteSqlSafely(hostFilePath, seedPath);
            } else {
                await fs.promises.copyFile(seedPath, hostFilePath);
            }
            await fs.promises.rm(seedPath, { force: true }).catch(() => {});
            provisionedFilePath = hostFilePath;
        }

        applySqliteOwnershipAndModes(hostDir, provisionedFilePath);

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
            try {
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
            } catch (importErr) {
                await dropProvisionedDatabase({
                    engine: 'postgres',
                    dbName: draft.db_name,
                    dbUser: draft.db_user
                }).catch(() => {});
                throw importErr;
            }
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
            try {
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
            } catch (importErr) {
                await dropProvisionedDatabase({
                    engine: 'mysql',
                    dbName: draft.db_name,
                    dbUser: draft.db_user
                }).catch(() => {});
                throw importErr;
            }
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
    escapePgPassField,
    escapeMysqlCnfValue,
    runWithPgPass,
    runWithMysqlDefaultsFile,
    provisionDatabaseFromDraft,
    dropProvisionedDatabase
};