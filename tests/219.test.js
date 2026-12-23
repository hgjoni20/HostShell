const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-219-'));
const tempSqliteRoot = path.join(tempBase, 'service-dbs');
const tempOutsideDir = path.join(tempBase, 'outside-secret');
const tempDbFile = path.join(tempBase, 'hostshell-test.db');

fs.mkdirSync(tempSqliteRoot, { recursive: true });
fs.mkdirSync(tempOutsideDir, { recursive: true });

process.env.SQLITE_DATA_DIR = tempSqliteRoot;
process.env.DB_PATH = tempDbFile;
process.env.DB_FILE = tempDbFile;
process.env.SQLITE_DB_PATH = tempDbFile;
process.env.SKIP_DEFAULT_USER_SEED = 'true';

const {
    validateServicePayload,
    validateServicePatchPayload
} = require('../src/middlewares/validate/serviceValidators');

const {
    createOrDeployService,
    buildSanitizedDeployConfig
} = require('../src/controllers/deploy/deployExecutionController');

const {
    buildPersistentBinds,
    buildContainerHostConfig
} = require('../src/services/docker/container');

function runMiddleware(middleware, body) {
    return new Promise((resolve) => {
        const req = { body };
        let statusCode = 200;
        let jsonBody = null;
        let nextCalled = false;

        const res = {
            status(code) {
                statusCode = code;
                return this;
            },
            json(payload) {
                jsonBody = payload;
                resolve({ nextCalled, statusCode, jsonBody, req });
                return this;
            }
        };

        middleware(req, res, () => {
            nextCalled = true;
            resolve({ nextCalled, statusCode, jsonBody, req });
        });
    });
}

function makeValidPayload(overrides = {}) {
    return {
        general: { name: 'demo-app', computePlan: 'micro' },
        build: {
            repoUrl: 'https://github.com/hgjoni20/HostShell.git',
            branch: 'main'
        },
        deploy: {
            startCommand: 'node server.js',
            healthCheckPath: '/'
        },
        networking: {
            internalPort: 3000,
            customDomain: ''
        },
        environment: {
            NODE_ENV: 'production'
        },
        ...overrides
    };
}

describe('Issue #219 — Reject client-supplied bind mounts & confine container mounts', () => {
    const user1AppDir = path.join(tempSqliteRoot, 'user-1', 'demo-app');
    const user1UploadsDir = path.join(tempSqliteRoot, 'user-1', 'demo-app', 'uploads');
    const user2AppDir = path.join(tempSqliteRoot, 'user-2', 'victim-app');
    const symlinkEscapePath = path.join(tempSqliteRoot, 'user-1', 'escape-link');
    const danglingDockerSockLink = path.join(tempSqliteRoot, 'user-1', 'docker-sock-link');
    const regularFilePath = path.join(tempSqliteRoot, 'user-1', 'not-a-dir.txt');

    before(() => {
        fs.mkdirSync(user1UploadsDir, { recursive: true });
        fs.mkdirSync(user2AppDir, { recursive: true });
        fs.writeFileSync(regularFilePath, 'secret');
        fs.symlinkSync(tempOutsideDir, symlinkEscapePath);
        fs.symlinkSync('/var/run/docker.sock', danglingDockerSockLink);
    });

    after(() => {
        fs.rmSync(tempBase, { recursive: true, force: true });
    });

    describe('1. Validator layer (serviceValidators.js)', () => {
        it('rejects client-supplied persistentStorage, mounts, volumes, binds, and HostConfig', async () => {
            const payloads = [
                makeValidPayload({
                    persistentStorage: {
                        baseMount: { hostDir: '/var/run', containerDir: '/host-run' }
                    }
                }),
                makeValidPayload({
                    mounts: [{ hostDir: '/var/run/docker.sock', containerDir: '/app/docker.sock' }]
                }),
                makeValidPayload({
                    volumes: ['/etc/hostshell:/app/secrets:rw']
                }),
                makeValidPayload({
                    binds: ['/:/host:rw']
                }),
                makeValidPayload({
                    HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] }
                }),
                makeValidPayload({
                    deploy: {
                        startCommand: 'node server.js',
                        healthCheckPath: '/',
                        extraBinds: [{ hostDir: '/etc', containerDir: '/app/etc' }]
                    }
                })
            ];

            for (const payload of payloads) {
                const result = await runMiddleware(validateServicePayload, payload);
                assert.equal(result.nextCalled, false);
                assert.equal(result.statusCode, 400);
                assert.equal(result.jsonBody.success, false);
            }
        });

        it('rejects client-supplied database mount/engine fields', async () => {
            const payload = makeValidPayload({
                database: {
                    engine: 'sqlite',
                    mountHostDir: '/var/run',
                    mountContainerDir: '/var/run'
                }
            });

            const result = await runMiddleware(validateServicePayload, payload);
            assert.equal(result.nextCalled, false);
            assert.equal(result.statusCode, 400);
        });

        it('strips unknown fields (like spoofed userId) and preserves legitimate env keys', async () => {
            const payload = makeValidPayload({
                userId: 999,
                environment: {
                    NODE_ENV: 'production',
                    VOLUME: '50',
                    BIND_ADDRESS: '0.0.0.0'
                }
            });

            const result = await runMiddleware(validateServicePayload, payload);
            assert.equal(result.nextCalled, true);
            assert.equal(result.req.body.userId, undefined);
            assert.equal(result.req.body.database, undefined);
            assert.equal(result.req.body.persistentStorage, undefined);
            assert.equal(result.req.body.environment.VOLUME, '50');
        });

        it('rejects mount/storage/database fields in PATCH payloads', async () => {
            const patchPayloads = [
                { persistentStorage: { baseMount: { hostDir: '/etc', containerDir: '/data' } } },
                { mounts: ['/var/run/docker.sock:/var/run/docker.sock'] },
                { database: { engine: 'sqlite', mountHostDir: '/etc', mountContainerDir: '/data' } },
                { deploy: { startCommand: 'node index.js', hostPath: '/etc' } }
            ];

            for (const patch of patchPayloads) {
                const result = await runMiddleware(validateServicePatchPayload, patch);
                assert.equal(result.nextCalled, false);
                assert.equal(result.statusCode, 400);
            }
        });
    });

    describe('2. Controller layer (deployExecutionController.js)', () => {
        it('buildSanitizedDeployConfig strips untrusted database/persistentStorage and locks userId', () => {
            const sanitized = buildSanitizedDeployConfig(
                makeValidPayload({
                    userId: 999,
                    database: {
                        engine: 'sqlite',
                        mountHostDir: '/var/run',
                        mountContainerDir: '/var/run'
                    },
                    persistentStorage: {
                        baseMount: { hostDir: '/etc/hostshell', containerDir: '/secrets' },
                        extraBinds: [{ hostDir: '/var/run/docker.sock', containerDir: '/app/docker.sock' }]
                    },
                    mounts: ['/:/host']
                }),
                {
                    userId: 42,
                    serviceName: 'demo-app',
                    computePlan: 'micro',
                    isStatic: false
                }
            );

            assert.equal(sanitized.userId, 42);
            assert.equal(sanitized.database, undefined);
            assert.equal(sanitized.persistentStorage, undefined);
            assert.equal(sanitized.mounts, undefined);
        });

        it('createOrDeployService refuses untrusted mounts/database even if validator middleware is bypassed', async () => {
            let statusCode = 200;
            let body = null;
            const req = {
                user: { id: 1 },
                body: makeValidPayload({
                    database: {
                        engine: 'sqlite',
                        mountHostDir: '/var/run',
                        mountContainerDir: '/var/run'
                    }
                })
            };
            const res = {
                status(code) {
                    statusCode = code;
                    return this;
                },
                json(payload) {
                    body = payload;
                    return this;
                }
            };

            await createOrDeployService(req, res, (err) => {
                throw err;
            });

            assert.equal(statusCode, 400);
            assert.equal(body.success, false);
        });
    });

    describe('3. Docker container mount guard (container.js)', () => {
        it('allows valid owner-scoped SQLite and extraBinds mounts under approved storage root', () => {
            const binds = buildPersistentBinds({
                userId: 1,
                database: {
                    engine: 'sqlite',
                    mountHostDir: user1AppDir,
                    mountContainerDir: '/data'
                },
                persistentStorage: {
                    extraBinds: [
                        { hostDir: user1UploadsDir, containerDir: '/app/uploads' }
                    ]
                }
            });

            const expectedAppDir = fs.realpathSync(user1AppDir);
            const expectedUploadsDir = fs.realpathSync(user1UploadsDir);
            assert.deepEqual(binds, [
                `${expectedAppDir}:/data:rw`,
                `${expectedUploadsDir}:/app/uploads:rw`
            ]);
        });

        it('refuses mounting /var/run/docker.sock and sensitive host directories', () => {
            const dangerousHostPaths = [
                '/var/run/docker.sock',
                '/run/docker.sock',
                '/var/run',
                '/etc',
                '/etc/hostshell',
                '/opt/hostshell',
                '/var/lib/hostshell/data',
                '/proc',
                '/sys',
                '/root',
                '/'
            ];

            for (const hostDir of dangerousHostPaths) {
                assert.throws(() => {
                    buildContainerHostConfig({
                        config: {
                            userId: 1,
                            general: { computePlan: 'micro' },
                            networking: { internalPort: 3000 },
                            database: {
                                engine: 'sqlite',
                                mountHostDir: hostDir,
                                mountContainerDir: '/data'
                            }
                        },
                        hostPort: 10001
                    });
                }, /Refused/);
            }
        });

        it('refuses mounting the storage root itself, path traversal, and non-directory files', () => {
            // Mounting the root exposes all tenants' databases
            assert.throws(() => {
                buildPersistentBinds({
                    userId: 1,
                    database: {
                        engine: 'sqlite',
                        mountHostDir: tempSqliteRoot,
                        mountContainerDir: '/data'
                    }
                });
            }, /Refused/);

            // Path traversal escaping SQLITE_DATA_DIR
            assert.throws(() => {
                buildPersistentBinds({
                    userId: 1,
                    database: {
                        engine: 'sqlite',
                        mountHostDir: path.join(user1AppDir, '..', '..', '..', 'outside-secret'),
                        mountContainerDir: '/data'
                    }
                });
            }, /Refused/);

            // Regular file instead of directory
            assert.throws(() => {
                buildPersistentBinds({
                    userId: 1,
                    database: {
                        engine: 'sqlite',
                        mountHostDir: regularFilePath,
                        mountContainerDir: '/data'
                    }
                });
            }, /Refused/);
        });

        it('refuses symlink escapes and skips dangling symlinks targeting sensitive paths', () => {
            assert.throws(() => {
                buildPersistentBinds({
                    userId: 1,
                    database: {
                        engine: 'sqlite',
                        mountHostDir: symlinkEscapePath,
                        mountContainerDir: '/data'
                    }
                });
            }, /Refused/);

            const binds = buildPersistentBinds({
                userId: 1,
                persistentStorage: {
                    extraBinds: [
                        { hostDir: danglingDockerSockLink, containerDir: '/app/sock' }
                    ]
                }
            });
            assert.deepEqual(binds, []);
        });

        it('refuses cross-tenant mount references belonging to another user', () => {
            assert.throws(() => {
                buildPersistentBinds({
                    userId: 1,
                    database: {
                        engine: 'sqlite',
                        mountHostDir: user2AppDir,
                        mountContainerDir: '/data'
                    }
                });
            }, /cross-tenant/i);
        });

        it('refuses unsafe container target paths and bind option injection via colons', () => {
            const badContainerPaths = ['/', '/app', '/etc', '/app/../etc', '/data:ro', 'relative/path'];

            for (const containerDir of badContainerPaths) {
                assert.throws(() => {
                    buildPersistentBinds({
                        userId: 1,
                        database: {
                            engine: 'sqlite',
                            mountHostDir: user1AppDir,
                            mountContainerDir: containerDir
                        }
                    });
                }, /Refused/);
            }
        });
    });
});