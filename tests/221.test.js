const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-221-'));
const tempDbFile = path.join(tempBase, 'hostshell-test.db');

process.env.DB_PATH = tempDbFile;
process.env.DB_FILE = tempDbFile;
process.env.SQLITE_DB_PATH = tempDbFile;
process.env.SKIP_DEFAULT_USER_SEED = 'true';

const {
    isMailConfigured,
    setMailTransport,
    resetMailTransport,
    sendVerificationCodeEmail
} = require('../src/services/mailService');
const { getUserByEmail } = require('../src/services/dbService');
const { register, resendCode } = require('../src/controllers/authController');

function captureConsole(fn) {
    const logs = [];
    const orig = {
        log: console.log,
        warn: console.warn,
        error: console.error,
        info: console.info
    };

    const record = (...args) => {
        logs.push(args.map((a) => String(a)).join(' '));
    };

    console.log = record;
    console.warn = record;
    console.error = record;
    console.info = record;

    return Promise.resolve()
        .then(fn)
        .then(
            (value) => ({ value, error: null, logs }),
            (error) => ({ value: null, error, logs })
        )
        .finally(() => {
            console.log = orig.log;
            console.warn = orig.warn;
            console.error = orig.error;
            console.info = orig.info;
        });
}

function invokeController(handler, body = {}) {
    return new Promise((resolve, reject) => {
        const req = { body, headers: {} };
        let statusCode = 200;
        const res = {
            status(code) {
                statusCode = code;
                return this;
            },
            json(payload) {
                resolve({ statusCode, body: payload });
                return this;
            }
        };

        Promise.resolve(handler(req, res, reject)).catch(reject);
    });
}

describe('Issue #221 — Never log OTP codes & fail closed when mail is unconfigured', () => {
    const prevEnv = {
        NODE_ENV: process.env.NODE_ENV,
        RESEND_API_KEY: process.env.RESEND_API_KEY,
        MAIL_FROM: process.env.MAIL_FROM,
        PERSONAL_MODE: process.env.PERSONAL_MODE,
        ALLOW_REGISTRATION: process.env.ALLOW_REGISTRATION
    };

    beforeEach(() => {
        resetMailTransport();
        delete process.env.RESEND_API_KEY;
        delete process.env.MAIL_FROM;
        process.env.PERSONAL_MODE = 'false';
        process.env.ALLOW_REGISTRATION = 'true';
    });

    afterEach(() => {
        resetMailTransport();
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });

    after(() => {
        fs.rmSync(tempBase, { recursive: true, force: true });
    });

    it('fails closed in production when RESEND_API_KEY or MAIL_FROM is missing and never logs the OTP code', async () => {
        process.env.NODE_ENV = 'production';
        const secretOtp = '482913';

        const { error, logs } = await captureConsole(() =>
            sendVerificationCodeEmail('victim@example.com', secretOtp)
        );

        assert.ok(error, 'Expected sendVerificationCodeEmail to reject');
        assert.equal(error.code, 'MAIL_NOT_CONFIGURED');
        assert.equal(error.statusCode, 503);
        assert.equal(error.message.includes(secretOtp), false);
        assert.equal(logs.join('\n').includes(secretOtp), false, 'OTP code must never appear in logs');
    });

    it('fails closed even outside production when mail config is partial or missing', async () => {
        process.env.NODE_ENV = 'development';
        process.env.RESEND_API_KEY = 're_only_key_no_from';
        const secretOtp = '739104';

        const { error, logs } = await captureConsole(() =>
            sendVerificationCodeEmail('dev@example.com', secretOtp)
        );

        assert.ok(error);
        assert.equal(error.code, 'MAIL_NOT_CONFIGURED');
        assert.equal(logs.join('\n').includes(secretOtp), false);
    });

    it('sends via Resend API when configured without logging the OTP code', async () => {
        process.env.NODE_ENV = 'production';
        process.env.RESEND_API_KEY = 're_test_123456';
        process.env.MAIL_FROM = 'HostShell <noreply@example.com>';
        const secretOtp = '519283';

        let capturedReq = null;
        const mockFetch = async (url, init) => {
            capturedReq = { url, init };
            return {
                ok: true,
                status: 200,
                text: async () => '{"id":"msg_1"}'
            };
        };

        const { value, error, logs } = await captureConsole(() =>
            sendVerificationCodeEmail('user@example.com', secretOtp, { fetchImpl: mockFetch })
        );

        assert.equal(error, null);
        assert.deepEqual(value, { delivered: true, provider: 'resend' });
        assert.equal(capturedReq.url, 'https://api.resend.com/emails');
        assert.equal(capturedReq.init.headers.Authorization, 'Bearer re_test_123456');
        const payload = JSON.parse(capturedReq.init.body);
        assert.equal(payload.from, 'HostShell <noreply@example.com>');
        assert.deepEqual(payload.to, ['user@example.com']);
        assert.ok(payload.text.includes(secretOtp));
        assert.equal(logs.join('\n').includes(secretOtp), false);
    });

    it('throws MAIL_PROVIDER_ERROR (502) on upstream HTTP error without leaking OTP', async () => {
        process.env.RESEND_API_KEY = 're_test_123456';
        process.env.MAIL_FROM = 'HostShell <noreply@example.com>';
        const secretOtp = '604821';

        const failingFetch = async () => ({
            ok: false,
            status: 500,
            text: async () => 'upstream outage'
        });

        const { error, logs } = await captureConsole(() =>
            sendVerificationCodeEmail('user@example.com', secretOtp, { fetchImpl: failingFetch })
        );

        assert.ok(error);
        assert.equal(error.code, 'MAIL_PROVIDER_ERROR');
        assert.equal(error.statusCode, 502);
        assert.equal(error.message.includes(secretOtp), false);
        assert.equal(logs.join('\n').includes(secretOtp), false);
    });

    it('supports injected test transport without printing codes to stdout', async () => {
        const sent = [];
        setMailTransport(async (msg) => {
            sent.push(msg);
            return { delivered: true, provider: 'test-double' };
        });

        assert.equal(isMailConfigured(), true);
        const { value, error, logs } = await captureConsole(() =>
            sendVerificationCodeEmail('qa@example.com', '112233')
        );

        assert.equal(error, null);
        assert.deepEqual(value, { delivered: true, provider: 'test-double' });
        assert.deepEqual(sent, [{ to: 'qa@example.com', code: '112233' }]);
        assert.equal(logs.length, 0);
    });

    it('authController register and resendCode return 503 when mail is unconfigured and do not create stranded users', async () => {
        process.env.NODE_ENV = 'production';
        assert.equal(isMailConfigured(), false);

        const regRes = await invokeController(register, {
            email: 'newuser@example.com',
            password: 'StrongPassword123!'
        });
        assert.equal(regRes.statusCode, 503);
        assert.equal(regRes.body.success, false);
        assert.equal(getUserByEmail('newuser@example.com'), undefined);

        const resendRes = await invokeController(resendCode, {
            email: 'newuser@example.com'
        });
        assert.equal(resendRes.statusCode, 503);
        assert.equal(resendRes.body.success, false);
    });
});