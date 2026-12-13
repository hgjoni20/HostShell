const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { hashPassword, verifyPassword } = require('../src/services/authService');

test('hashPassword and verifyPassword work asynchronously and match existing scryptSync format', async () => {
    const hashPromise = hashPassword('SuperSecretPass123!');
    assert.equal(typeof hashPromise.then, 'function', 'hashPassword must return a Promise');

    const stored = await hashPromise;
    assert.match(stored, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);

    const verifyPromise = verifyPassword('SuperSecretPass123!', stored);
    assert.equal(typeof verifyPromise.then, 'function', 'verifyPassword must return a Promise');

    assert.equal(await verifyPromise, true);
    assert.equal(await verifyPassword('WrongPassword!', stored), false);
    assert.equal(await verifyPassword('SuperSecretPass123!', 'scrypt$abcd$'), false);
    assert.equal(await verifyPassword('SuperSecretPass123!', 'bcrypt$invalid$hash'), false);

    // Legacy hash generated synchronously via crypto.scryptSync must still verify cleanly
    const legacySalt = crypto.randomBytes(16).toString('hex');
    const legacyDerived = crypto.scryptSync('LegacyUserPass!99', legacySalt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
    const legacyHash = `scrypt$${legacySalt}$${legacyDerived}`;

    assert.equal(await verifyPassword('LegacyUserPass!99', legacyHash), true);
    assert.equal(await verifyPassword('WrongLegacyPass', legacyHash), false);
});

test('concurrent password verifications do not block event loop timers', async () => {
    const stored = await hashPassword('ConcurrentTestPass!42');

    let timerTicks = 0;
    const interval = setInterval(() => {
        timerTicks++;
    }, 5);

    try {
        const batch = Array.from({ length: 12 }, (_, idx) =>
            verifyPassword(idx % 2 === 0 ? 'ConcurrentTestPass!42' : 'InvalidPass', stored)
        );
        const results = await Promise.all(batch);

        assert.equal(results.filter(Boolean).length, 6);
        assert.ok(timerTicks >= 1, `Expected event loop timer ticks during hashing, got ${timerTicks}`);
    } finally {
        clearInterval(interval);
    }
});