const test = require('node:test');
const assert = require('node:assert/strict');

const { sanitizeSecrets } = require('../src/services/buildLogger');
const authServicePath = require.resolve('../src/services/authService');

function loadFreshAuthService(secretValue) {
    if (secretValue === undefined) {
        delete process.env.OTP_SECRET;
    } else {
        process.env.OTP_SECRET = secretValue;
    }
    delete require.cache[authServicePath];
    return require(authServicePath);
}

test('[SECURITY #80] sanitizeSecrets masks DB/Redis/Mongo URIs & hashOtpCode uses keyed HMAC-SHA256', async (t) => {
    await t.test('sanitizeSecrets masks credentials in http(s), postgres(ql), mysql, redis, and mongodb(+srv) URLs', () => {
        const samples = [
            'https://user:supersecret@github.com/org/repo.git',
            'postgresql://u_abc:pass123@hostshell-postgres:5432/hs_pg_123',
            'postgres://admin:secret@db.internal:5432/app',
            'mysql://u_my:mysecret@hostshell-mysql:3306/hs_my_123',
            'redis://default:redispw@redis.local:6379/0',
            'mongodb://root:mongopw@mongo.local:27017/mydb',
            'mongodb+srv://user:atlaspw@cluster0.example.net/mydb'
        ];

        for (const sample of samples) {
            const sanitized = sanitizeSecrets(sample);
            assert.doesNotMatch(
                sanitized,
                /supersecret|pass123|secret|mysecret|redispw|mongopw|atlaspw/,
                `Expected credentials to be masked in: ${sample} -> ${sanitized}`
            );
        }
    });

    await t.test('hashOtpCode keys digest with process.env.OTP_SECRET, binds to email, and uses random fallback when unset', (sub) => {
        const prevSecret = process.env.OTP_SECRET;
        const origCached = require.cache[authServicePath];

        sub.after(() => {
            if (prevSecret === undefined) delete process.env.OTP_SECRET;
            else process.env.OTP_SECRET = prevSecret;
            if (origCached) require.cache[authServicePath] = origCached;
            else delete require.cache[authServicePath];
        });

        // 1. Deterministic keyed SHA-256 under secret A
        const authA = loadFreshAuthService('hostshell-test-otp-secret-A');
        const hashA1 = authA.hashOtpCode('test@example.com', '123456');
        const hashA2 = authA.hashOtpCode('test@example.com', '123456');

        assert.match(hashA1, /^[a-f0-9]{64}$/, 'Expected 64-char hex SHA-256 digest');
        assert.equal(hashA1, hashA2, 'Same secret + email + code must produce deterministic digest');
        assert.equal(authA.verifyOtpCode('test@example.com', '123456', hashA1), true);
        assert.equal(authA.verifyOtpCode('test@example.com', '654321', hashA1), false);
        assert.equal(authA.verifyOtpCode('other@example.com', '123456', hashA1), false);

        // 2. Different OTP_SECRET must produce a different digest and fail verification against hashA1
        const authB = loadFreshAuthService('hostshell-test-otp-secret-B');
        const hashB = authB.hashOtpCode('test@example.com', '123456');

        assert.notEqual(hashB, hashA1, 'Changing OTP_SECRET must change the HMAC output');
        assert.equal(authB.verifyOtpCode('test@example.com', '123456', hashA1), false);
        assert.equal(authB.verifyOtpCode('test@example.com', '123456', hashB), true);

        // 3. Unset OTP_SECRET must fall back to a fresh random secret per load
        const authFallback1 = loadFreshAuthService(undefined);
        const hashFb1 = authFallback1.hashOtpCode('test@example.com', '123456');
        assert.match(hashFb1, /^[a-f0-9]{64}$/);
        assert.notEqual(hashFb1, hashA1);
        assert.notEqual(hashFb1, hashB);
        assert.equal(authFallback1.verifyOtpCode('test@example.com', '123456', hashFb1), true);

        const authFallback2 = loadFreshAuthService(undefined);
        const hashFb2 = authFallback2.hashOtpCode('test@example.com', '123456');
        assert.notEqual(hashFb2, hashFb1, 'Unset OTP_SECRET fallback must be random, not a static constant');
    });
});