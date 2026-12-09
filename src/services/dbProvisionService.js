const {
    IDENTIFIER_REGEX,
    SQLITE_DATA_DIR,
    SQLITE_CONTAINER_DIR,
    DB_SEED_STAGING_DIR,
    MAX_DB_SEED_BYTES,
    DRAFT_ID_REGEX,
    getPostgresAdminConfig,
    getMysqlAdminConfig
} = require('./dbProvision/config');
const {
    generateDraftCredentials,
    buildManagedDbEnvVars
} = require('./dbProvision/credentials');
const {
    resolveContainerOwnerIds,
    applySqliteOwnershipAndModes,
    resolveSafeSqliteServiceDir,
    ensureServicePersistentStorageDir,
    detectHardcodedSqlitePaths,
    prepareHardcodedSqlitePersistence,
    removeSqliteServiceDir
} = require('./dbProvision/sqlitePersistence');
const {
    validateSqliteSeedSql,
    stageDatabaseSeedFile
} = require('./dbProvision/seedImport');
const {
    runWithPgPass,
    runWithMysqlDefaultsFile,
    provisionDatabaseFromDraft,
    dropProvisionedDatabase
} = require('./dbProvision/provisioner');

module.exports = {
    IDENTIFIER_REGEX,
    SQLITE_DATA_DIR,
    SQLITE_CONTAINER_DIR,
    DB_SEED_STAGING_DIR,
    MAX_DB_SEED_BYTES,
    DRAFT_ID_REGEX,
    getPostgresAdminConfig,
    getMysqlAdminConfig,
    resolveContainerOwnerIds,
    applySqliteOwnershipAndModes,
    validateSqliteSeedSql,
    resolveSafeSqliteServiceDir,
    ensureServicePersistentStorageDir,
    detectHardcodedSqlitePaths,
    prepareHardcodedSqlitePersistence,
    generateDraftCredentials,
    buildManagedDbEnvVars,
    stageDatabaseSeedFile,
    runWithPgPass,
    runWithMysqlDefaultsFile,
    provisionDatabaseFromDraft,
    removeSqliteServiceDir,
    dropProvisionedDatabase
};