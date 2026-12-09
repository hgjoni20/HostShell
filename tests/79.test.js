const test = require('node:test');
const assert = require('node:assert/strict');

const authControllerPath = require.resolve('../src/controllers/authController');
const dbServicePath = require.resolve('../src/services/dbService');
const authServicePath = require.resolve('../src/services/authService');
const mailServicePath = require.resolve('../src/services/mailService');

function createMockRes() {
    return {
        statusCode: 200,
        body: null,
        headers: {},
        setHeader(k, v) {
            this.headers[k] = v;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        }
    };
}

function loadAuthControllerWithStubs(t, usersByEmail) {
    const sentEmails = [];
    const createdUsers = [];
    const updatedOtps = [];

    const realAuth = require(authServicePath);

    const mocks = new Map([
        [dbServicePath, {
            db: { prepare: () => ({ all: () => [], run: () => ({ changes: 0 }) }), transaction: (fn) => fn },
            getUserByEmail: (email) => usersByEmail.get(email) || null,
            createUnverifiedUser: (email, hash, otpHash, expiresAt, sentAt) => {
                createdUsers.push({ email, hash, otpHash, expiresAt, sentAt });
                return { id: createdUsers.length + 10, email, email_verified: 0 };
            },
            setUserOtp: (userId, otpHash, expiresAt, sentAt) => {
                updatedOtps.push({ userId, otpHash, expiresAt, sentAt });
            },
            incrementUserOtpAttempts: () => {},
            markUserEmailVerified: () => {}
        }],
        [authServicePath, {
            ...realAuth,
            hasValidEmailDomainMx: async () => true
        }],
        [mailServicePath, {
            sendVerificationCodeEmail: async (email, code) => {
                sentEmails.push({ email, code });
            }
        }]
    ]);

    const saved = new Map();
    for (const p of [...mocks.keys(), authControllerPath]) {
        saved.set(p, require.cache[p]);
    }
    for (const [p, exportsObj] of mocks.entries()) {
        require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
    }
    delete require.cache[authControllerPath];

    t.after(() => {
        for (const [p, orig] of saved.entries()) {
            if (orig) require.cache[p] = orig;
            else delete require.cache[p];
        }
    });

    const controller = require(authControllerPath);
    return { controller, sentEmails, createdUsers, updatedOtps };
}

test('[SECURITY #79] Prevent account enumeration in register and resendCode', async (t) => {
    const prevAllowReg = process.env.ALLOW_REGISTRATION;
    delete process.env.ALLOW_REGISTRATION;
    t.after(() => {
        if (prevAllowReg === undefined) delete process.env.ALLOW_REGISTRATION;
        else process.env.ALLOW_REGISTRATION = prevAllowReg;
    });

    await t.test('register returns identical 202 neutral response for existing and new emails (no 409 leak)', async (sub) => {
        const users = new Map([
            ['existing@example.com', { id: 2, email: 'existing@example.com', email_verified: 1 }]
        ]);
        const { controller, sentEmails, createdUsers } = loadAuthControllerWithStubs(sub, users);

        const resExisting = createMockRes();
        await controller.register(
            { body: { email: 'existing@example.com', password: 'StrongPassword123!' } },
            resExisting,
            (err) => { throw err; }
        );

        const resNew = createMockRes();
        await controller.register(
            { body: { email: 'fresh@example.com', password: 'StrongPassword123!' } },
            resNew,
            (err) => { throw err; }
        );

        assert.equal(resExisting.statusCode, 202);
        assert.notEqual(resExisting.statusCode, 409);
        assert.equal(resNew.statusCode, 202);
        assert.equal(resExisting.body.message, resNew.body.message);
        assert.equal(resExisting.body.requiresVerification, true);
        assert.equal(resNew.body.requiresVerification, true);

        // Existing user must not trigger duplicate account creation or email spam
        assert.equal(createdUsers.length, 1);
        assert.equal(createdUsers[0].email, 'fresh@example.com');
        assert.equal(sentEmails.length, 1);
        assert.equal(sentEmails[0].email, 'fresh@example.com');
    });

    await t.test('resendCode returns identical 200 generic message for missing, verified, and unverified accounts (no 404 leak)', async (sub) => {
        const oldSentAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        const users = new Map([
            ['verified@example.com', { id: 3, email: 'verified@example.com', email_verified: 1, otp_last_sent_at: oldSentAt }],
            ['pending@example.com', { id: 4, email: 'pending@example.com', email_verified: 0, otp_last_sent_at: oldSentAt }]
        ]);
        const { controller, sentEmails, updatedOtps } = loadAuthControllerWithStubs(sub, users);

        const resMissing = createMockRes();
        await controller.resendCode({ body: { email: 'nobody@example.com' } }, resMissing, (err) => { throw err; });

        const resVerified = createMockRes();
        await controller.resendCode({ body: { email: 'verified@example.com' } }, resVerified, (err) => { throw err; });

        const resPending = createMockRes();
        await controller.resendCode({ body: { email: 'pending@example.com' } }, resPending, (err) => { throw err; });

        const expectedMsg = 'If an unverified account exists for this email, a new code has been sent.';
        for (const res of [resMissing, resVerified, resPending]) {
            assert.equal(res.statusCode, 200);
            assert.equal(res.body.success, true);
            assert.equal(res.body.message, expectedMsg);
        }

        // Only the unverified account actually rotates OTP and triggers mail delivery
        assert.equal(updatedOtps.length, 1);
        assert.equal(updatedOtps[0].userId, 4);
        assert.equal(sentEmails.length, 1);
        assert.equal(sentEmails[0].email, 'pending@example.com');
    });
});