const test = require('node:test');
const assert = require('node:assert/strict');

const { classifyError } = require('../src/services/buildLogger');

const caddyServicePath = require.resolve('../src/services/caddyService');
const deployPipelinePath = require.resolve('../src/services/deployPipelineService');
const staticPipelinePath = require.resolve('../src/services/pipeline/staticPipeline');
const gitServicePath = require.resolve('../src/services/gitService');
const staticServicePath = require.resolve('../src/services/staticService');
const dbServicePath = require.resolve('../src/services/dbService');

test('classifyError handles STAGE errors for missing publishDirectory and permissions', () => {
    assert.match(
        classifyError('STAGE', 'ENOENT: no such file or directory, stat "/tmp/build/dist"'),
        /publish directory was not found/i
    );
    assert.match(
        classifyError('STAGE', 'EACCES: permission denied, mkdir "/srv/static/app"'),
        /Permission denied while staging static assets/i
    );
    assert.match(
        classifyError('STAGE', 'Unknown staging error'),
        /Failed to stage static assets/i
    );
});

test('buildPrimaryServiceUrl returns Caddy subdomain or customDomain for static sites when CADDY_ENABLED=true', () => {
    const prevEnabled = process.env.ENABLE_CADDY;
    const prevDomain = process.env.BASE_DOMAIN;
    const prevHttps = process.env.CADDY_HTTPS;

    const loadPipeline = (env) => {
        for (const [k, v] of Object.entries(env)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        delete require.cache[caddyServicePath];
        delete require.cache[deployPipelinePath];
        return require(deployPipelinePath);
    };

    try {
        const withCaddy = loadPipeline({
            ENABLE_CADDY: 'true',
            BASE_DOMAIN: 'example.com',
            CADDY_HTTPS: 'true'
        });
        assert.equal(
            withCaddy.buildPrimaryServiceUrl('my-spa', { enableSubdomain: true }, 'static'),
            'https://my-spa.example.com'
        );
        assert.equal(
            withCaddy.buildPrimaryServiceUrl('my-spa', { customDomain: 'docs.myapp.io' }, 'static'),
            'https://docs.myapp.io'
        );

        const withoutCaddy = loadPipeline({
            ENABLE_CADDY: 'false',
            BASE_DOMAIN: 'example.com',
            CADDY_HTTPS: 'false'
        });
        assert.equal(
            withoutCaddy.buildPrimaryServiceUrl('my-spa', { enableSubdomain: true }, 'static'),
            '/preview/my-spa/'
        );
    } finally {
        if (prevEnabled === undefined) delete process.env.ENABLE_CADDY;
        else process.env.ENABLE_CADDY = prevEnabled;
        if (prevDomain === undefined) delete process.env.BASE_DOMAIN;
        else process.env.BASE_DOMAIN = prevDomain;
        if (prevHttps === undefined) delete process.env.CADDY_HTTPS;
        else process.env.CADDY_HTTPS = prevHttps;
        delete require.cache[caddyServicePath];
        delete require.cache[deployPipelinePath];
    }
});

test('runStaticDeployPipeline executes buildCommand between CLONE and STAGE', async () => {
    const order = [];
    const saved = new Map();
    const toMock = [gitServicePath, staticServicePath, caddyServicePath, dbServicePath, staticPipelinePath];
    for (const p of toMock) saved.set(p, require.cache[p]);

    require.cache[gitServicePath] = {
        id: gitServicePath,
        filename: gitServicePath,
        loaded: true,
        exports: {
            cloneRepository: async () => {
                order.push('CLONE');
                return '/tmp/fake-static-build';
            }
        }
    };
    require.cache[staticServicePath] = {
        id: staticServicePath,
        filename: staticServicePath,
        loaded: true,
        exports: {
            resolveSafePublishDir: (dir, rel) => `${dir}/${rel}`,
            stageStaticFiles: async () => { order.push('STAGE'); },
            clearStaticPreviewCache: () => {}
        }
    };
    require.cache[caddyServicePath] = {
        id: caddyServicePath,
        filename: caddyServicePath,
        loaded: true,
        exports: {
            applyCaddyRoute: async () => { order.push('ROUTE'); },
            normalizeServiceName: (n) => n,
            resolveSafeStaticDir: (n) => `/srv/static/${n}`
        }
    };
    require.cache[dbServicePath] = {
        id: dbServicePath,
        filename: dbServicePath,
        loaded: true,
        exports: {
            updateProjectDeployResult: () => {}
        }
    };
    delete require.cache[staticPipelinePath];

    try {
        const { runStaticDeployPipeline } = require(staticPipelinePath);
        const logger = { step: () => {}, internal: () => {}, fail: () => {} };

        await runStaticDeployPipeline(
            'vite-app',
            {
                general: { name: 'vite-app', computePlan: 'static' },
                build: {
                    repoUrl: 'https://github.com/example/vite-app.git',
                    branch: 'main',
                    installCommand: 'npm ci',
                    buildCommand: 'npm run build',
                    publishDirectory: 'dist'
                },
                networking: { enableSubdomain: true }
            },
            logger,
            () => 'http://vite-app.localhost',
            {
                runStaticBuildCommand: async (dir, cmd) => {
                    assert.equal(dir, '/tmp/fake-static-build');
                    assert.equal(cmd, 'npm run build');
                    order.push('BUILD');
                }
            }
        );

        assert.deepEqual(order, ['CLONE', 'BUILD', 'STAGE', 'ROUTE']);
    } finally {
        for (const [p, orig] of saved.entries()) {
            if (orig) require.cache[p] = orig;
            else delete require.cache[p];
        }
    }
});