const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const authServicePath = require.resolve('../src/services/authService');

function reloadAuthService(envOverrides = {}) {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevOtpSecret = process.env.OTP_SECRET;
    const warnings = [];
    const origWarn = console.warn;

    if ('NODE_ENV' in envOverrides) {
        if (envOverrides.NODE_ENV === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = envOverrides.NODE_ENV;
    }
    if ('OTP_SECRET' in envOverrides) {
        if (envOverrides.OTP_SECRET === undefined) delete process.env.OTP_SECRET;
        else process.env.OTP_SECRET = envOverrides.OTP_SECRET;
    }

    console.warn = (...args) => warnings.push(args.join(' '));
    delete require.cache[authServicePath];

    try {
        const mod = require(authServicePath);
        return { mod, warnings };
    } finally {
        console.warn = origWarn;
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;

        if (prevOtpSecret === undefined) delete process.env.OTP_SECRET;
        else process.env.OTP_SECRET = prevOtpSecret;

        delete require.cache[authServicePath];
    }
}

test('authService logs a startup warning in production when OTP_SECRET is missing', () => {
    const { warnings } = reloadAuthService({ NODE_ENV: 'production', OTP_SECRET: undefined });
    assert.ok(
        warnings.some((w) => w.includes('OTP_SECRET') && w.includes('openssl rand -hex 32')),
        'Expected a production warning mentioning OTP_SECRET and openssl rand -hex 32'
    );
});

test('authService does not warn when OTP_SECRET is set and preserves OTP hashes across restarts', () => {
    const secret = 'a'.repeat(64);
    const first = reloadAuthService({ NODE_ENV: 'production', OTP_SECRET: secret });
    assert.equal(first.warnings.length, 0);

    const storedHash = first.mod.hashOtpCode('user@example.com', '123456');

    const second = reloadAuthService({ NODE_ENV: 'production', OTP_SECRET: secret });
    assert.equal(second.warnings.length, 0);
    assert.equal(second.mod.verifyOtpCode('user@example.com', '123456', storedHash), true);
});

test('.env.example documents OTP_SECRET', () => {
    const envExamplePath = path.join(__dirname, '..', '.env.example');
    const content = fs.readFileSync(envExamplePath, 'utf8');
    assert.match(content, /^OTP_SECRET=/m, '.env.example must document OTP_SECRET');
});