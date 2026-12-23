const { describe, it, before, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const dns = require('dns').promises;
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hostshell-210-212-'));
const tempDbFile = path.join(tempBase, 'hostshell-test.db');

process.env.DB_PATH = tempDbFile;
process.env.DB_FILE = tempDbFile;
process.env.SQLITE_DB_PATH = tempDbFile;
process.env.SKIP_DEFAULT_USER_SEED = 'true';

const {
    db,
    createUnverifiedUser,
    getUserByEmail,
    markUserEmailVerified,
    setUserOtp
} = require('../src/services/dbService');
const {
    SESSION_COOKIE_NAME,
    OTP_MAX_ATTEMPTS,
    hashPassword,
    verifyPassword,
    hashOtpCode,
    createSession,
    resolveSessionUser
} = require('../src/services/authService');
const {
    setMailTransport,
    resetMailTransport
} = require('../src/services/mailService');
const {
    register,
    verifyEmail,
    resendCode,
    checkUsername,
    changePassword
} = require('../src/controllers/authController');

function invokeController(handler, reqOverrides = {}) {
    return new Promise((resolve, reject) => {
        const headers = {};
        const req = {
            body: reqOverrides.body || {},
            query: reqOverrides.query || {},
            headers: reqOverrides.headers || {},
            secure: Boolean(reqOverrides.secure)
        };
        let statusCode = 200;

        const res = {
            setHeader(k, v) {
                headers[String(k).toLowerCase()] = v;
            },
            status(code) {
                statusCode = code;
                return this;
            },
            json(payload) {
                resolve({ statusCode, body: payload, headers });
                return this;
            }
        };

        Promise.resolve(handler(req, res, reject)).catch(reject);
    });
}

function extractSessionTokenFromSetCookie(setCookieHeader) {
    assert.ok(typeof setCookieHeader === 'string', 'Expected Set-Cookie header');
    const match = setCookieHeader.match(new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`));
    assert.ok(match && match[1], 'Expected session token in Set-Cookie');
    return decodeURIComponent(match[1]);
}

describe('Issues #210, #211, #212 — Auth Security Hardening', () => {
    const origResolveMx = dns.resolveMx;
    const prevEnv = {
        PERSONAL_MODE: process.env.PERSONAL_MODE,
        ALLOW_REGISTRATION: process.env.ALLOW_REGISTRATION
    };
    let sentEmails = [];

    before(() => {
        dns.resolveMx = async (domain) => {
            if (domain === 'invalid.test') {
                const err = new Error('NXDOMAIN');
                err.code = 'ENOTFOUND';
                throw err;
            }
            return [{ exchange: `mx.${domain}`, priority: 10 }];
        };
    });

    beforeEach(() => {
        sentEmails = [];
        process.env.PERSONAL_MODE = 'false';
        process.env.ALLOW_REGISTRATION = 'true';
        setMailTransport(async (msg) => {
            sentEmails.push(msg);
            return { delivered: true, provider: 'test-double' };
        });
    });

    afterEach(() => {
        resetMailTransport();
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });

    after(() => {
        dns.resolveMx = origResolveMx;
        fs.rmSync(tempBase, { recursive: true, force: true });
    });

    describe('Issue #210 — changePassword session revocation & currentPassword length limit', () => {
        it('rejects currentPassword longer than 128 characters without revoking sessions', async () => {
            const email = 'pwlimit@example.com';
            const initialHash = await hashPassword('InitialPass123!');
            const created = createUnverifiedUser(email, initialHash, null, null, null);
            markUserEmailVerified(created.id);

            const { rawToken } = createSession(created.id);
            const res = await invokeController(changePassword, {
                headers: { cookie: `${SESSION_COOKIE_NAME}=${rawToken}` },
                body: {
                    currentPassword: 'A'.repeat(129),
                    newPassword: 'NewStrongPassword123!'
                }
            });

            assert.equal(res.statusCode, 400);
            assert.equal(res.body.success, false);
            assert.ok(resolveSessionUser(rawToken), 'Session must remain active on rejected input');
        });

        it('revokes all existing sessions (including stolen tokens) and rotates current session cookie', async () => {
            const email = 'rotate@example.com';
            const oldPass = 'OldPassword123!';
            const newPass = 'NewPassword456!';
            const initialHash = await hashPassword(oldPass);
            const created = createUnverifiedUser(email, initialHash, null, null, null);
            markUserEmailVerified(created.id);

            const callerSession = createSession(created.id);
            const stolenSession1 = createSession(created.id);
            const stolenSession2 = createSession(created.id);

            const res = await invokeController(changePassword, {
                headers: { cookie: `${SESSION_COOKIE_NAME}=${callerSession.rawToken}` },
                body: {
                    currentPassword: oldPass,
                    newPassword: newPass
                }
            });

            assert.equal(res.statusCode, 200);
            assert.equal(res.body.success, true);

            // All previous sessions — including caller's old token and stolen tokens — must be revoked
            assert.equal(resolveSessionUser(callerSession.rawToken), null);
            assert.equal(resolveSessionUser(stolenSession1.rawToken), null);
            assert.equal(resolveSessionUser(stolenSession2.rawToken), null);

            // Caller receives a brand-new rotated session cookie that works immediately
            const rotatedToken = extractSessionTokenFromSetCookie(res.headers['set-cookie']);
            assert.notEqual(rotatedToken, callerSession.rawToken);
            const resolved = resolveSessionUser(rotatedToken);
            assert.equal(resolved.id, created.id);

            // Exactly 1 active session remains for this user and password hash is updated
            const remainingSessions = db
                .prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE user_id = ?')
                .get(created.id).cnt;
            assert.equal(remainingSessions, 1);

            const updatedRow = getUserByEmail(email);
            assert.equal(await verifyPassword(newPass, updatedRow.hash), true);
            assert.equal(await verifyPassword(oldPass, updatedRow.hash), false);
        });
    });

    describe('Issue #211 — Block unauthenticated checkUsername when registration is disabled', () => {
        it('returns 403 for unauthenticated callers when PERSONAL_MODE=true or ALLOW_REGISTRATION=false', async () => {
            process.env.PERSONAL_MODE = 'true';
            const resPersonal = await invokeController(checkUsername, {
                query: { username: 'admin' }
            });
            assert.equal(resPersonal.statusCode, 403);
            assert.equal(resPersonal.body.success, false);

            process.env.PERSONAL_MODE = 'false';
            process.env.ALLOW_REGISTRATION = 'false';
            const resDisabled = await invokeController(checkUsername, {
                query: { username: 'admin' }
            });
            assert.equal(resDisabled.statusCode, 403);
            assert.equal(resDisabled.body.success, false);
        });

        it('still allows authenticated users to check username availability when registration is disabled', async () => {
            const email = 'authedcheck@example.com';
            const hash = await hashPassword('ValidPass123!');
            const created = createUnverifiedUser(email, hash, null, null, null);
            markUserEmailVerified(created.id);
            const { rawToken } = createSession(created.id);

            process.env.PERSONAL_MODE = 'true';
            process.env.ALLOW_REGISTRATION = 'false';

            const res = await invokeController(checkUsername, {
                headers: { cookie: `${SESSION_COOKIE_NAME}=${rawToken}` },
                query: { username: 'new_handle' }
            });

            assert.equal(res.statusCode, 200);
            assert.equal(res.body.success, true);
            assert.equal(res.body.available, true);
        });

        it('allows unauthenticated checkUsername when registration is enabled', async () => {
            process.env.PERSONAL_MODE = 'false';
            process.env.ALLOW_REGISTRATION = 'true';

            const res = await invokeController(checkUsername, {
                query: { username: 'open_user' }
            });

            assert.equal(res.statusCode, 200);
            assert.equal(res.body.success, true);
            assert.equal(res.body.available, true);
        });
    });

    describe('Issue #212 — Anti-enumeration & concurrent UNIQUE race hardening', () => {
        it('register handles concurrent duplicate requests cleanly (both return identical 202, no 500, 1 email)', async () => {
            const email = 'race-user@example.com';
            const body = { email, password: 'RacePassword123!' };

            const [resA, resB] = await Promise.all([
                invokeController(register, { body }),
                invokeController(register, { body })
            ]);

            assert.equal(resA.statusCode, 202);
            assert.equal(resB.statusCode, 202);
            assert.deepEqual(resA.body, resB.body);

            const count = db
                .prepare('SELECT COUNT(*) AS cnt FROM users WHERE email = ?')
                .get(email).cnt;
            assert.equal(count, 1);
            assert.equal(sentEmails.length, 1);
        });

        it('verifyEmail returns indistinguishable 400 error across missing, verified, expired, locked, and wrong-code states', async () => {
            const hash = await hashPassword('VerifyPass123!');

            // 1. Verified user
            const verifiedEmail = 'already-verified@example.com';
            const verifiedUser = createUnverifiedUser(verifiedEmail, hash, null, null, null);
            markUserEmailVerified(verifiedUser.id);

            // 2. Expired OTP user
            const expiredEmail = 'expired-otp@example.com';
            const expiredOtpHash = hashOtpCode(expiredEmail, '123456');
            createUnverifiedUser(
                expiredEmail,
                hash,
                expiredOtpHash,
                new Date(Date.now() - 60_000).toISOString(),
                new Date(Date.now() - 120_000).toISOString()
            );

            // 3. No active OTP user
            const noOtpEmail = 'no-otp@example.com';
            createUnverifiedUser(noOtpEmail, hash, null, null, null);

            // 4. Active OTP user (for wrong-code + lockout check)
            const activeEmail = 'active-otp@example.com';
            const validCode = '654321';
            const activeUser = createUnverifiedUser(
                activeEmail,
                hash,
                hashOtpCode(activeEmail, validCode),
                new Date(Date.now() + 10 * 60_000).toISOString(),
                new Date().toISOString()
            );

            const resMissing = await invokeController(verifyEmail, {
                body: { email: 'does-not-exist@example.com', code: '111111' }
            });
            const resVerified = await invokeController(verifyEmail, {
                body: { email: verifiedEmail, code: '111111' }
            });
            const resExpired = await invokeController(verifyEmail, {
                body: { email: expiredEmail, code: '123456' }
            });
            const resNoOtp = await invokeController(verifyEmail, {
                body: { email: noOtpEmail, code: '111111' }
            });
            const resWrongCode = await invokeController(verifyEmail, {
                body: { email: activeEmail, code: '999999' }
            });

            // Exhaust remaining attempts to trigger lockout
            for (let i = 1; i < OTP_MAX_ATTEMPTS; i += 1) {
                await invokeController(verifyEmail, {
                    body: { email: activeEmail, code: '999999' }
                });
            }
            // Even the correct code must fail once locked, with the exact same 400 error (not 429)
            const resLocked = await invokeController(verifyEmail, {
                body: { email: activeEmail, code: validCode }
            });

            const allResponses = [resMissing, resVerified, resExpired, resNoOtp, resWrongCode, resLocked];
            for (const res of allResponses) {
                assert.equal(res.statusCode, 400);
                assert.deepEqual(res.body, {
                    success: false,
                    error: 'Invalid or expired verification code.'
                });
            }

            // Fresh OTP succeeds cleanly after reset
            const freshCode = '246810';
            setUserOtp(
                activeUser.id,
                hashOtpCode(activeEmail, freshCode),
                new Date(Date.now() + 10 * 60_000).toISOString(),
                new Date().toISOString()
            );
            const resSuccess = await invokeController(verifyEmail, {
                body: { email: activeEmail, code: freshCode }
            });
            assert.equal(resSuccess.statusCode, 200);
            assert.equal(resSuccess.body.success, true);
            assert.ok(resSuccess.headers['set-cookie']);
        });

        it('resendCode returns identical 200 generic response during cooldown without 429 oracle or duplicate emails', async () => {
            const email = 'cooldown-user@example.com';
            const hash = await hashPassword('CooldownPass123!');
            const oldSentAt = new Date(Date.now() - 5 * 60_000).toISOString();
            createUnverifiedUser(
                email,
                hash,
                hashOtpCode(email, '111111'),
                new Date(Date.now() + 10 * 60_000).toISOString(),
                oldSentAt
            );

            // First resend succeeds and sends email
            const firstRes = await invokeController(resendCode, { body: { email } });
            assert.equal(firstRes.statusCode, 200);
            assert.equal(sentEmails.length, 1);

            // Immediate second resend is suppressed silently (200, identical body, no second email)
            const secondRes = await invokeController(resendCode, { body: { email } });
            const missingRes = await invokeController(resendCode, {
                body: { email: 'nonexistent-cooldown@example.com' }
            });

            assert.equal(secondRes.statusCode, 200);
            assert.deepEqual(secondRes.body, missingRes.body);
            assert.equal(sentEmails.length, 1, 'Cooldown must still prevent duplicate email delivery');
        });
    });
});