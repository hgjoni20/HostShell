const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const buildLoggerPath = path.resolve(__dirname, '../src/services/buildLogger.js');
const authServicePath = path.resolve(__dirname, '../src/services/authService.js');

test('[SECURITY #80] sanitizeSecrets masks DB/Redis/Mongo URIs & hashOtpCode uses HMAC-SHA256', async (t) => {
    await t.test('sanitizeSecrets masks credentials in http(s), postgres(ql), mysql, redis, and mongodb(+srv) URLs', () => {
        const { sanitizeSecrets } = require(buildLoggerPath);
        assert.equal(typeof sanitizeSecrets, 'function', 'Expected sanitizeSecrets export from buildLogger.js');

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

    await t.test('hashOtpCode uses crypto.createHmac("sha256", OTP_SECRET) with process.env.OTP_SECRET and random fallback', () => {
        const src = fs.readFileSync(authServicePath, 'utf8');

        assert.match(src, /process\.env\.OTP_SECRET/, 'Expected OTP_SECRET to be read from process.env.OTP_SECRET');
        assert.match(src, /createHmac\s*\(\s*['"]sha256['"]/, 'Expected crypto.createHmac("sha256", ...) in hashOtpCode');

        const { hashOtpCode, verifyOtpCode } = require(authServicePath);
        const hashed = hashOtpCode('test@example.com', '123456');
        assert.equal(verifyOtpCode('test@example.com', '123456', hashed), true);
        assert.equal(verifyOtpCode('test@example.com', '654321', hashed), false);
    });
});