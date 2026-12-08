const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const builderPath = path.resolve(__dirname, '../src/services/docker/builder.js');
const builder = require(builderPath);

test('[SECURITY #71] Docker build resource limits, non-root Dockerfile & safe resolveNodeVersion', async (t) => {
    await t.test('runDockerBuild enforces --memory and CPU quota limits', () => {
        const src = fs.readFileSync(builderPath, 'utf8');
        assert.match(src, /--memory/, 'Missing --memory limit in docker build arguments');
        assert.match(src, /--cpu-period/, 'Missing --cpu-period limit in docker build arguments');
        assert.match(src, /--cpu-quota/, 'Missing --cpu-quota limit in docker build arguments');
    });

    await t.test('generateDockerfile uses COPY --chown=node:node and switches to USER node before CMD', () => {
        const src = fs.readFileSync(builderPath, 'utf8');

        if (typeof builder.generateDockerfile === 'function') {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-71-df-'));
            try {
                fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { start: 'node index.js' } }));
                const out = builder.generateDockerfile(tmpDir, {
                    general: { name: 'demo', computePlan: 'standard' },
                    build: { buildCommand: '' },
                    deploy: { startCommand: 'npm start' },
                    networking: { internalPort: 3000 }
                });
                const dockerfileContent = typeof out === 'string' && fs.existsSync(out)
                    ? fs.readFileSync(out, 'utf8')
                    : String(out || fs.readFileSync(path.join(tmpDir, 'Dockerfile'), 'utf8'));

                assert.match(dockerfileContent, /COPY\s+--chown=node:node\s+\.\s+\./, 'Missing COPY --chown=node:node . .');
                const userIdx = dockerfileContent.indexOf('USER node');
                const cmdIdx = dockerfileContent.indexOf('CMD');
                assert.ok(userIdx !== -1, 'Missing USER node in generated Dockerfile');
                assert.ok(cmdIdx !== -1 && userIdx < cmdIdx, 'USER node must appear before CMD');
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        } else {
            assert.match(src, /COPY\s+--chown=node:node\s+\.\s+\./, 'Missing COPY --chown=node:node . . in builder.js');
            assert.match(src, /USER\s+node/, 'Missing USER node in builder.js');
        }
    });

    await t.test('resolveNodeVersion blocks symlinks (lstatSync) and files larger than 64 KB', () => {
        const src = fs.readFileSync(builderPath, 'utf8');
        assert.match(src, /lstatSync/, 'resolveNodeVersion must use fs.lstatSync to reject symlinks');

        if (typeof builder.resolveNodeVersion === 'function') {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-71-node-'));
            const outsideFile = path.join(os.tmpdir(), `hs-71-outside-${Date.now()}.txt`);
            try {
                // 1) Symlink test: .nvmrc pointing outside the repo
                fs.writeFileSync(outsideFile, '18\n', 'utf8');
                fs.symlinkSync(outsideFile, path.join(tmpDir, '.nvmrc'));

                const fromSymlink = builder.resolveNodeVersion(tmpDir);
                assert.notEqual(String(fromSymlink), '18', 'resolveNodeVersion followed a symlinked .nvmrc');

                // 2) Oversized file test: .nvmrc > 64 KB
                fs.unlinkSync(path.join(tmpDir, '.nvmrc'));
                const hugeContent = '18\n' + ' '.repeat(70 * 1024);
                fs.writeFileSync(path.join(tmpDir, '.nvmrc'), hugeContent, 'utf8');

                const fromHuge = builder.resolveNodeVersion(tmpDir);
                assert.notEqual(String(fromHuge), '18', 'resolveNodeVersion read a file larger than 64 KB');
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
                fs.rmSync(outsideFile, { force: true });
            }
        }
    });
});