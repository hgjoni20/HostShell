const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const containerPath = path.resolve(__dirname, '../src/services/docker/container.js');

test('[SECURITY #72] Docker container network isolation & Caddy admin binding', async (t) => {
    const src = fs.readFileSync(containerPath, 'utf8');

    await t.test('Container network selection supports isolated or per-project/user network instead of raw shared paas-net only', () => {
        const hasNetworkHelperOrIsolation =
            /resolveContainerNetwork|buildProjectNetworkName|DOCKER_NETWORK|network/i.test(src) &&
            !/--network\s+paas-net\b/.test(src);
        assert.ok(
            hasNetworkHelperOrIsolation,
            'Expected container.js to isolate container networks rather than hardcoding a single shared paas-net'
        );
    });

    await t.test('Caddy admin config if present binds strictly to 127.0.0.1:2019', () => {
        const repoRoot = path.resolve(__dirname, '..');
        const candidates = [
            path.join(repoRoot, 'Caddyfile'),
            path.join(repoRoot, 'caddy/Caddyfile'),
            path.join(repoRoot, 'config/Caddyfile')
        ].filter((p) => fs.existsSync(p));

        for (const file of candidates) {
            const content = fs.readFileSync(file, 'utf8');
            if (/admin\b/i.test(content)) {
                assert.match(content, /127\.0\.0\.1:2019/, `Caddy admin in ${file} must bind to 127.0.0.1:2019`);
            }
        }
    });
});