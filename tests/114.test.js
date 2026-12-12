const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

// Përshtat path-et sipas strukturës së projektit tënd (p.sh. ../services/docker/...)
const {
    docker,
    buildIsolatedNetworkName,
    ensureIsolatedNetwork,
    removeIsolatedNetwork,
    cleanupOrphanIsolatedNetworks,
    checkDockerHealth
} = require('../src/services/docker/client');
const { removeContainer } = require('../src/services/docker/container');
const { pruneDockerArtifacts } = require('../src/services/docker/cleanup');

function randomSlug(prefix) {
    return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

async function networkExists(name) {
    const list = await docker.listNetworks({ filters: { name: [name] } });
    return Array.isArray(list) && list.some((n) => n.Name === name);
}

test('Docker isolated network cleanup (real Docker Engine integration)', async (t) => {
    const health = await checkDockerHealth();
    if (!health.ok) {
        t.skip(`Docker daemon is not available: ${health.error}`);
        return;
    }

    await t.test('removeIsolatedNetwork deletes an unused hs-s-* managed network', async () => {
        const serviceName = randomSlug('test-net');
        const netName = buildIsolatedNetworkName({ serviceName });

        await ensureIsolatedNetwork(netName);
        assert.equal(await networkExists(netName), true, 'Network should exist after creation');

        const removed = await removeIsolatedNetwork(netName);
        assert.equal(removed, true, 'removeIsolatedNetwork should return true');
        assert.equal(await networkExists(netName), false, 'Network should be removed from Docker');
    });

    await t.test('removeIsolatedNetwork refuses to delete unmanaged networks', async () => {
        const unmanagedName = randomSlug('unmanaged-net');
        const created = await docker.createNetwork({
            Name: unmanagedName,
            Driver: 'bridge'
        });

        try {
            const removed = await removeIsolatedNetwork(unmanagedName);
            assert.equal(removed, false, 'Must NOT delete networks without minipaas.isolated=true');
            assert.equal(await networkExists(unmanagedName), true, 'Unmanaged network must still exist');
        } finally {
            await created.remove().catch(() => {});
        }
    });

    await t.test('removeContainer deletes the service isolated hs-s-* network', async () => {
        const serviceName = randomSlug('test-svc');
        const netName = buildIsolatedNetworkName({ serviceName });

        await ensureIsolatedNetwork(netName);
        assert.equal(await networkExists(netName), true);

        await removeContainer(serviceName);
        assert.equal(
            await networkExists(netName),
            false,
            'removeContainer must remove the service hs-s-* network'
        );
    });

    await t.test('cleanupOrphanIsolatedNetworks & pruneDockerArtifacts clean orphan hs-s-* networks', async () => {
        const orphan1 = buildIsolatedNetworkName({ serviceName: randomSlug('orphan-a') });
        const orphan2 = buildIsolatedNetworkName({ serviceName: randomSlug('orphan-b') });

        await ensureIsolatedNetwork(orphan1);
        await ensureIsolatedNetwork(orphan2);

        assert.equal(await networkExists(orphan1), true);
        assert.equal(await networkExists(orphan2), true);

        const removedDirect = await cleanupOrphanIsolatedNetworks();
        assert.ok(removedDirect >= 2, `Expected at least 2 orphan networks removed, got ${removedDirect}`);
        assert.equal(await networkExists(orphan1), false);
        assert.equal(await networkExists(orphan2), false);

        // Verify pruneDockerArtifacts also invokes orphan network cleanup
        const orphan3 = buildIsolatedNetworkName({ serviceName: randomSlug('orphan-c') });
        await ensureIsolatedNetwork(orphan3);
        const pruneRes = await pruneDockerArtifacts();
        assert.equal(pruneRes.skipped, false);
        assert.ok(pruneRes.orphanNetworks >= 1);
        assert.equal(await networkExists(orphan3), false);
    });
});