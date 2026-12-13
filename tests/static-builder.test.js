const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveSafePublishDir } = require('../src/services/staticService');
const {
    resolveNodeVersion,
    sanitizeNodeTag,
    generateDockerfile
} = require('../src/services/docker/builder');
const { decodeDockerLogBuffer, stripAnsi } = require('../src/services/docker/logs');

test('resolveSafePublishDir accepts valid subdirectories and blocks symlink escapes', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-static-test-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-outside-'));

    try {
        const distDir = path.join(tmpRoot, 'dist');
        fs.mkdirSync(distDir);
        fs.writeFileSync(path.join(distDir, 'index.html'), '<h1>OK</h1>');

        const resolved = resolveSafePublishDir(tmpRoot, 'dist');
        assert.equal(resolved, fs.realpathSync(distDir));

        const evilLink = path.join(tmpRoot, 'evil-link');
        fs.symlinkSync(outsideDir, evilLink);

        assert.throws(() => resolveSafePublishDir(tmpRoot, 'evil-link'), /escapes|symlink/i);
        assert.throws(() => resolveSafePublishDir(tmpRoot, '../outside'), /Invalid publishDirectory/i);
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
    }
});

test('Builder sanitizes Node tags and resolves version from .nvmrc', () => {
    assert.equal(sanitizeNodeTag('v20.11.0'), '20.11.0-alpine');
    assert.equal(sanitizeNodeTag('22; rm -rf /'), '22-alpine');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-nodever-'));
    try {
        fs.writeFileSync(path.join(tmpDir, '.nvmrc'), 'v20.15.1\n');
        assert.equal(resolveNodeVersion(tmpDir, {}), '20.15.1');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Builder generates Dockerfile with configured commands and internal port', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-df-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"api"}', 'utf8');

        const dfPath = generateDockerfile(tmpDir, {
            build: { buildCommand: 'npm ci', rootDirectory: 'api' },
            deploy: { preDeployCommand: 'npx prisma migrate deploy', startCommand: 'node index.js' },
            networking: { internalPort: 4500 }
        });

        const content = fs.readFileSync(dfPath, 'utf8');
        assert.match(content, /WORKDIR \/app\/api/);
        assert.match(content, /RUN npm ci/);
        assert.match(content, /RUN npx prisma migrate deploy/);
        assert.match(content, /ENV PORT=4500/);
        assert.match(content, /CMD \["sh", "-c", "node index\.js"\]/);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Docker logs strip ANSI codes and decode multiplexed stream frames', () => {
    assert.equal(stripAnsi('\x1B[32mServer ready\x1B[0m\r\n'), 'Server ready\n');

    const payload = Buffer.from('Hello from stdout\n', 'utf8');
    const header = Buffer.alloc(8);
    header[0] = 1; // stdout
    header.writeUInt32BE(payload.length, 4);
    const frame = Buffer.concat([header, payload]);

    assert.equal(decodeDockerLogBuffer(frame, false), 'Hello from stdout\n');
});