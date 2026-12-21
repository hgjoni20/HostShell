const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const containerPath = require.resolve('../src/services/docker/container');
const clientPath = require.resolve('../src/services/docker/client');
const builderPath = require.resolve('../src/services/docker/builder');
const cleanupPath = require.resolve('../src/services/docker/cleanup');
const caddyPath = require.resolve('../src/services/caddyService');

function loadContainerWithStubs(t) {
    const createdContainers = [];
    const isolatedEnsured = [];
    const connectedContainers = [];
    let resolvedSharedNetworkCount = 0;

    const mocks = new Map([
        [caddyPath, {
            normalizeServiceName: (n) => String(n || '').toLowerCase()
        }],
        [builderPath, {
            generateDockerfile: () => '/tmp/fake/Dockerfile',
            runDockerBuild: async () => {}
        }],
        [cleanupPath, {
            PRUNE_ON_DEPLOY: false,
            pruneDockerArtifacts: async () => {},
            removeServiceImage: async () => {}
        }],
        [clientPath, {
            COMPUTE_PLANS: {
                micro: { memoryBytes: 256 * 1024 * 1024, nanoCpus: 5e8, pidsLimit: 128 },
                standard: { memoryBytes: 512 * 1024 * 1024, nanoCpus: 1e9, pidsLimit: 256 },
                pro: { memoryBytes: 1024 * 1024 * 1024, nanoCpus: 2e9, pidsLimit: 512 }
            },
            buildIsolatedNetworkName: ({ serviceName }) => `hs-iso-${serviceName}`,
            ensureIsolatedNetwork: async (netName, _onRaw, options = {}) => {
                isolatedEnsured.push({ name: netName, enableIcc: Boolean(options.enableIcc) });
                return netName;
            },
            connectContainerToNetwork: async (netName, containerName) => {
                connectedContainers.push({ network: netName, container: containerName });
                return true;
            },
            removeIsolatedNetwork: async () => true,
            resolveDockerNetwork: async () => {
                resolvedSharedNetworkCount++;
                return 'paas-net';
            },
            docker: {
                getContainer: () => ({
                    inspect: async () => {
                        const err = new Error('No such container');
                        err.statusCode = 404;
                        throw err;
                    }
                }),
                createContainer: async (opts) => {
                    createdContainers.push(opts);
                    return {
                        id: '1234567890abcdef1234567890abcdef',
                        start: async () => {}
                    };
                }
            }
        }]
    ]);

    const saved = new Map();
    for (const p of [...mocks.keys(), containerPath]) {
        saved.set(p, require.cache[p]);
    }
    for (const [p, exportsObj] of mocks.entries()) {
        require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
    }
    delete require.cache[containerPath];

    t.after(() => {
        for (const [p, orig] of saved.entries()) {
            if (orig) require.cache[p] = orig;
            else delete require.cache[p];
        }
    });

    const { buildAndRunContainer } = require(containerPath);
    return {
        buildAndRunContainer,
        createdContainers,
        isolatedEnsured,
        connectedContainers,
        getSharedNetCalls: () => resolvedSharedNetworkCount
    };
}

test('[SECURITY #72] Docker container network isolation, hardened HostConfig & Caddy admin binding', async (t) => {
    await t.test('Non-DB & SQLite containers get an isolated per-service network and hardened HostConfig', async (sub) => {
        const {
            buildAndRunContainer,
            createdContainers,
            isolatedEnsured,
            connectedContainers,
            getSharedNetCalls
        } = loadContainerWithStubs(sub);

        await buildAndRunContainer(
            '/tmp/fake-app',
            {
                userId: 42,
                general: { name: 'solo-app', computePlan: 'standard' },
                networking: { internalPort: 3000 },
                environment: { NODE_ENV: 'production' },
                database: null
            },
            10042
        );

        assert.equal(createdContainers.length, 1);
        const cfg = createdContainers[0];

        assert.deepEqual(isolatedEnsured, [{ name: 'hs-iso-solo-app', enableIcc: false }]);
        assert.equal(connectedContainers.length, 0);
        assert.equal(getSharedNetCalls(), 0);
        assert.equal(cfg.HostConfig.NetworkMode, 'hs-iso-solo-app');
        assert.notEqual(cfg.HostConfig.NetworkMode, 'paas-net');
        assert.deepEqual(cfg.HostConfig.RestartPolicy, { Name: 'no' });
        assert.deepEqual(cfg.HostConfig.CapDrop, ['ALL']);
        assert.deepEqual(cfg.HostConfig.CapAdd, [
            'NET_BIND_SERVICE',
            'CHOWN',
            'SETUID',
            'SETGID',
            'DAC_OVERRIDE'
        ]);
        assert.deepEqual(cfg.HostConfig.SecurityOpt, ['no-new-privileges:true']);
        assert.equal(cfg.HostConfig.PidsLimit, 256);
        assert.deepEqual(cfg.HostConfig.PortBindings['3000/tcp'], [{ HostIp: '127.0.0.1', HostPort: '10042' }]);
    });

    await t.test('Managed Postgres/MySQL containers get a per-service isolated network linked only to their DB container', async (sub) => {
        const {
            buildAndRunContainer,
            createdContainers,
            isolatedEnsured,
            connectedContainers,
            getSharedNetCalls
        } = loadContainerWithStubs(sub);

        await buildAndRunContainer(
            '/tmp/fake-pg-app',
            {
                userId: 42,
                general: { name: 'pg-app', computePlan: 'standard' },
                networking: { internalPort: 4000 },
                environment: {},
                database: { engine: 'postgres', dbName: 'hs_pg_app_123456' }
            },
            10043
        );

        assert.equal(createdContainers.length, 1);
        assert.deepEqual(isolatedEnsured, [{ name: 'hs-iso-pg-app', enableIcc: true }]);
        assert.deepEqual(connectedContainers, [{ network: 'hs-iso-pg-app', container: 'hostshell-postgres' }]);
        assert.equal(getSharedNetCalls(), 0);
        assert.equal(createdContainers[0].HostConfig.NetworkMode, 'hs-iso-pg-app');
        assert.notEqual(createdContainers[0].HostConfig.NetworkMode, 'paas-net');
    });

    await t.test('Caddyfile admin directive if present binds strictly to 127.0.0.1:2019', () => {
        const repoRoot = path.resolve(__dirname, '..');
        const candidates = [
            path.join(repoRoot, 'Caddyfile'),
            path.join(repoRoot, 'caddy/Caddyfile'),
            path.join(repoRoot, 'config/Caddyfile')
        ].filter((p) => fs.existsSync(p));

        for (const file of candidates) {
            const content = fs.readFileSync(file, 'utf8');
            if (/^\s*admin\b/m.test(content)) {
                assert.match(content, /127\.0\.0\.1:2019/, `Caddy admin in ${file} must bind to 127.0.0.1:2019`);
            }
        }
    });
});