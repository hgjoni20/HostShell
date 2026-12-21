const test = require('node:test');
const assert = require('node:assert/strict');

const {
    generateDraftCredentials,
    buildManagedDbEnvVars
} = require('../src/services/dbProvisionService');

test('[BUG #208] Provisioned MySQL DATABASE_URL appends allowPublicKeyRetrieval=true', async (t) => {
    await t.test('generateDraftCredentials appends ?allowPublicKeyRetrieval=true for mysql only', () => {
        const my = generateDraftCredentials('mysql', 'my-test-app');
        assert.ok(my.connectionUrl.startsWith('mysql://'));
        assert.ok(my.connectionUrl.endsWith('?allowPublicKeyRetrieval=true'));

        const parsed = new URL(my.connectionUrl);
        assert.equal(parsed.protocol, 'mysql:');
        assert.equal(parsed.username, my.dbUser);
        assert.equal(parsed.password, my.dbPass);
        assert.equal(parsed.pathname, `/${my.dbName}`);
        assert.equal(parsed.searchParams.get('allowPublicKeyRetrieval'), 'true');

        const pg = generateDraftCredentials('postgres', 'pg-test-app');
        assert.ok(pg.connectionUrl.startsWith('postgresql://'));
        assert.equal(pg.connectionUrl.includes('allowPublicKeyRetrieval'), false);

        const sq = generateDraftCredentials('sqlite', 'sq-test-app');
        assert.equal(sq.connectionUrl.includes('allowPublicKeyRetrieval'), false);
    });

    await t.test('buildManagedDbEnvVars preserves query param and extracts host/port cleanly', () => {
        const my = generateDraftCredentials('mysql', 'shop-api');
        const env = buildManagedDbEnvVars({
            engine: 'mysql',
            db_name: my.dbName,
            db_user: my.dbUser,
            db_pass: my.dbPass,
            connection_url: my.connectionUrl
        });

        assert.equal(env.DATABASE_URL, my.connectionUrl);
        assert.ok(env.DATABASE_URL.endsWith('?allowPublicKeyRetrieval=true'));
        assert.equal(env.DB_HOST, 'hostshell-mysql');
        assert.equal(env.DB_PORT, '3306');
        assert.equal(env.MYSQL_HOST, 'hostshell-mysql');
        assert.equal(env.MYSQL_PORT, '3306');
        assert.equal(env.DB_NAME, my.dbName);
        assert.equal(env.MYSQL_DATABASE, my.dbName);
    });
});
