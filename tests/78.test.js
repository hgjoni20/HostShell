const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const serviceManagePath = require.resolve('../src/controllers/deploy/serviceManageController');
const helpersPath = require.resolve('../src/controllers/deploy/helpers');
const gitServicePath = require.resolve('../src/services/gitService');
const dockerServicePath = require.resolve('../src/services/dockerService');
const caddyServicePath = require.resolve('../src/services/caddyService');
const dbServicePath = require.resolve('../src/services/dbService');
const dbProvisionPath = require.resolve('../src/services/dbProvisionService');
const staticServicePath = require.resolve('../src/services/staticService');
const pipelineServicePath = require.resolve('../src/services/deployPipelineService');

function createMockRes() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
}

function loadDeleteServiceWithStubs(t, { projectRow, activeDeploysSet = new Set(), tmpRoot }) {
    const events = [];
    const droppedArgs = [];

    const mockMap = new Map([
        [gitServicePath, {
            resolveSafeBuildDir: (name) => path.join(tmpRoot, 'builds', name)
        }],
        [dockerServicePath, {
            restartContainer: async () => {},
            renameContainer: async () => {},
            removeContainer: async (name) => {
                events.push(`removeContainer:${name}`);
            }
        }],
        [caddyServicePath, {
            applyCaddyRoute: async () => ({ applied: true }),
            renameCaddyRoute: async () => ({ applied: true }),
            removeCaddyRoute: async (name) => {
                events.push(`removeCaddyRoute:${name}`);
            },
            resolveSafeStaticDir: (name) => path.join(tmpRoot, 'static', name)
        }],
        [dbServicePath, {
            db: { prepare: () => ({ get: () => null }) },
            getProjectByName: () => projectRow,
            getProjectByNameForUser: () => projectRow,
            findProjectByCustomDomain: () => null,
            updateProjectStatus: () => {},
            updateProjectMaintenance: () => {},
            updateProjectSettings: () => ({ updatedAt: new Date().toISOString() }),
            renameProjectAtomic: () => ({ updatedAt: new Date().toISOString() }),
            deleteProjectByNameForUser: (name, userId) => {
                events.push(`deleteProjectRow:${name}:${userId}`);
            }
        }],
        [dbProvisionPath, {
            IDENTIFIER_REGEX: /^[a-z][a-z0-9_]{1,62}$/,
            SQLITE_CONTAINER_DIR: '/data',
            resolveSafeSqliteServiceDir: (name) => path.join(tmpRoot, 'sqlite', name),
            removeSqliteServiceDir: async (name) => {
                events.push(`removeSqliteDir:${name}`);
            },
            dropProvisionedDatabase: async (opts) => {
                events.push(`dropDb:${opts.engine}:${opts.dbName}`);
                droppedArgs.push(opts);
            }
        }],
        [staticServicePath, {
            clearStaticPreviewCache: () => {}
        }],
        [pipelineServicePath, {
            activeDeploys: activeDeploysSet,
            buildPrimaryServiceUrl: (name) => `/preview/${name}/`
        }]
    ]);

    const savedCache = new Map();
    for (const modPath of [...mockMap.keys(), helpersPath, serviceManagePath]) {
        savedCache.set(modPath, require.cache[modPath]);
    }

    for (const [modPath, fakeExports] of mockMap.entries()) {
        require.cache[modPath] = {
            id: modPath,
            filename: modPath,
            loaded: true,
            exports: fakeExports
        };
    }
    delete require.cache[helpersPath];
    delete require.cache[serviceManagePath];

    t.after(() => {
        for (const [modPath, original] of savedCache.entries()) {
            if (original) require.cache[modPath] = original;
            else delete require.cache[modPath];
        }
    });

    const { deleteService } = require(serviceManagePath);
    return { deleteService, events, droppedArgs };
}

test('[SECURITY #78] deleteService drops provisioned Postgres/MySQL database before removing project row', async (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-test78-'));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    await t.test('drops PostgreSQL database and user strictly before deleting project row', async (sub) => {
        const projectRow = {
            name: 'pg-app',
            user_id: 7,
            compute_plan: 'standard',
            db_engine: 'postgres',
            db_storage_path: 'hs_pg_app_123456',
            config_json: JSON.stringify({
                database: { dbName: 'hs_pg_app_123456', dbUser: 'u_pg_app_123456' }
            }),
            env_json: '{}'
        };

        const { deleteService, events, droppedArgs } = loadDeleteServiceWithStubs(sub, { projectRow, tmpRoot });
        const res = createMockRes();
        let nextErr = null;

        await deleteService({ params: { name: 'pg-app' }, user: { id: 7 } }, res, (err) => { nextErr = err; });

        assert.equal(nextErr, null);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assert.deepEqual(droppedArgs, [{
            engine: 'postgres',
            dbName: 'hs_pg_app_123456',
            dbUser: 'u_pg_app_123456'
        }]);

        const dropIdx = events.indexOf('dropDb:postgres:hs_pg_app_123456');
        const deleteRowIdx = events.indexOf('deleteProjectRow:pg-app:7');
        assert.ok(dropIdx !== -1 && deleteRowIdx !== -1 && dropIdx < deleteRowIdx);
    });

    await t.test('drops MySQL database and user strictly before deleting project row', async (sub) => {
        const projectRow = {
            name: 'mysql-app',
            user_id: 9,
            compute_plan: 'standard',
            db_engine: 'mysql',
            db_storage_path: 'hs_my_app_abcdef',
            config_json: JSON.stringify({
                database: { dbName: 'hs_my_app_abcdef', dbUser: 'u_my_app_abcdef' }
            }),
            env_json: '{}'
        };

        const { deleteService, events, droppedArgs } = loadDeleteServiceWithStubs(sub, { projectRow, tmpRoot });
        const res = createMockRes();

        await deleteService({ params: { name: 'mysql-app' }, user: { id: 9 } }, res, (err) => { throw err; });

        assert.equal(res.statusCode, 200);
        assert.deepEqual(droppedArgs, [{
            engine: 'mysql',
            dbName: 'hs_my_app_abcdef',
            dbUser: 'u_my_app_abcdef'
        }]);

        const dropIdx = events.indexOf('dropDb:mysql:hs_my_app_abcdef');
        const deleteRowIdx = events.indexOf('deleteProjectRow:mysql-app:9');
        assert.ok(dropIdx !== -1 && deleteRowIdx !== -1 && dropIdx < deleteRowIdx);
    });

    await t.test('does not call dropProvisionedDatabase for SQLite projects and cleans up SQLite dir', async (sub) => {
        const projectRow = {
            name: 'sqlite-app',
            user_id: 5,
            compute_plan: 'standard',
            db_engine: 'sqlite',
            db_storage_path: '/data/service-dbs/sqlite-app/hs_sq_app_111111.sqlite',
            config_json: '{}',
            env_json: '{}'
        };

        const { deleteService, events, droppedArgs } = loadDeleteServiceWithStubs(sub, { projectRow, tmpRoot });
        const res = createMockRes();

        await deleteService({ params: { name: 'sqlite-app' }, user: { id: 5 } }, res, (err) => { throw err; });

        assert.equal(res.statusCode, 200);
        assert.equal(droppedArgs.length, 0);
        assert.ok(events.includes('deleteProjectRow:sqlite-app:5'));
        assert.ok(events.includes('removeSqliteDir:sqlite-app'));
    });

    await t.test('rejects deletion with 409 when a deployment is currently in progress', async (sub) => {
        const projectRow = {
            name: 'busy-app',
            user_id: 7,
            compute_plan: 'standard',
            db_engine: 'postgres',
            db_storage_path: 'hs_pg_busy_123456',
            config_json: '{}',
            env_json: '{}'
        };

        const { deleteService, events, droppedArgs } = loadDeleteServiceWithStubs(sub, {
            projectRow,
            activeDeploysSet: new Set(['busy-app']),
            tmpRoot
        });
        const res = createMockRes();

        await deleteService({ params: { name: 'busy-app' }, user: { id: 7 } }, res, (err) => { throw err; });

        assert.equal(res.statusCode, 409);
        assert.equal(droppedArgs.length, 0);
        assert.equal(events.length, 0);
    });
});