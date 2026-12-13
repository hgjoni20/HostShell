const test = require('node:test');
const assert = require('node:assert/strict');
const {
    hashPassword,
    verifyPassword,
    generateSixDigitCode,
    hashOtpCode,
    verifyOtpCode,
    parseCookies
} = require('../src/services/authService');

test('scrypt password hashing verifies valid passwords and rejects invalid ones', async () => {
    const hash = await hashPassword('SuperSecret123!');
    assert.ok(hash.startsWith('scrypt$'));
    assert.equal(await verifyPassword('SuperSecret123!', hash), true);
    assert.equal(await verifyPassword('WrongPassword!', hash), false);
    assert.equal(await verifyPassword('SuperSecret123!', 'invalid-hash-format'), false);
});

test('OTP generates 6-digit codes and verifies with timing-safe comparison', () => {
    const code = generateSixDigitCode();
    assert.match(code, /^\d{6}$/);

    const email = 'dev@example.com';
    const otpHash = hashOtpCode(email, code);
    assert.equal(verifyOtpCode(email, code, otpHash), true);
    assert.equal(verifyOtpCode(email, '000000', otpHash), false);
    assert.equal(verifyOtpCode('other@example.com', code, otpHash), false);
});

test('parseCookies decodes valid cookies and handles empty input', () => {
    const parsed = parseCookies('minipaas_sid=abc%20123; theme=dark; empty=');
    assert.equal(parsed.minipaas_sid, 'abc 123');
    assert.equal(parsed.theme, 'dark');
    assert.equal(parsed.empty, '');
    assert.deepEqual(parseCookies(''), {});
});