const crypto = require('crypto');
const dns = require('dns').promises;
const {
    insertSession,
    findActiveSession,
    deleteSessionByHash,
    deleteSessionsByUserId,
    purgeExpiredSessions
} = require('./dbService');

const SESSION_COOKIE_NAME = 'minipaas_sid';
const SESSION_TTL_SECONDS = Number(process.env.SESSION_TTL_SECONDS) || 7 * 24 * 60 * 60;
const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 60;

const configuredOtpSecret = typeof process.env.OTP_SECRET === 'string'
    ? process.env.OTP_SECRET.trim()
    : '';

if (!configuredOtpSecret && process.env.NODE_ENV === 'production') {
    console.warn(
        '[SECURITY WARNING] OTP_SECRET is not set in production. ' +
        'Falling back to an ephemeral random secret — server restarts will invalidate all active 6-digit email verification codes. ' +
        'Set OTP_SECRET in .env (generate with: openssl rand -hex 32).'
    );
}

const OTP_SECRET = configuredOtpSecret || crypto.randomBytes(32).toString('hex');

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

function scryptAsync(password, salt, keylen, options) {
    return new Promise((resolve, reject) => {
        crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
            if (err) reject(err);
            else resolve(derivedKey);
        });
    });
}

async function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = (await scryptAsync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS)).toString('hex');
    return `scrypt$${salt}$${derived}`;
}

async function verifyPassword(password, storedHash) {
    if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
    const parts = storedHash.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;

    const [, salt, keyHex] = parts;
    try {
        const expected = Buffer.from(keyHex, 'hex');
        if (expected.length === 0) return false;
        const actual = await scryptAsync(password, salt, expected.length, SCRYPT_PARAMS);
        if (actual.length !== expected.length) return false;
        return crypto.timingSafeEqual(actual, expected);
    } catch (_) {
        return false;
    }
}

function hashToken(rawToken) {
    return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function generateSixDigitCode() {
    return String(crypto.randomInt(100000, 1000000));
}

function hashOtpCode(email, code) {
    return crypto
        .createHmac('sha256', OTP_SECRET)
        .update(`${String(email).toLowerCase()}:${String(code).trim()}`)
        .digest('hex');
}

function verifyOtpCode(email, submittedCode, storedOtpHash) {
    if (!/^\d{6}$/.test(String(submittedCode || '').trim()) || !storedOtpHash) {
        return false;
    }
    const actualHex = hashOtpCode(email, submittedCode);
    const actualBuf = Buffer.from(actualHex, 'hex');
    const expectedBuf = Buffer.from(String(storedOtpHash), 'hex');
    if (actualBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function getOtpExpiryIso() {
    return new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000).toISOString();
}

async function hasValidEmailDomainMx(email) {
    const atIdx = email.lastIndexOf('@');
    if (atIdx === -1) return false;
    const domain = email.slice(atIdx + 1).trim().toLowerCase();
    if (!domain) return false;

    try {
        const records = await dns.resolveMx(domain);
        return Array.isArray(records) && records.length > 0;
    } catch (err) {
        if (err && (err.code === 'ENOTFOUND' || err.code === 'ENODATA')) {
            return false;
        }
        return true;
    }
}

function createSession(userId) {
    purgeExpiredSessions();
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();

    insertSession(tokenHash, userId, expiresAt);
    return { rawToken, expiresAt };
}

function resolveSessionUser(rawToken) {
    if (!rawToken || typeof rawToken !== 'string' || rawToken.length < 32) return null;
    const row = findActiveSession(hashToken(rawToken));
    if (!row) return null;
    return { id: row.user_id, email: row.email };
}

function revokeSession(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return;
    deleteSessionByHash(hashToken(rawToken));
}

function revokeAllUserSessions(userId) {
    if (!userId) return 0;
    return deleteSessionsByUserId(userId);
}

function parseCookies(cookieHeader) {
    const cookies = {};
    if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;

    for (const pair of cookieHeader.split(';')) {
        const idx = pair.indexOf('=');
        if (idx === -1) continue;
        const key = pair.slice(0, idx).trim();
        const rawVal = pair.slice(idx + 1).trim();
        if (!key) continue;
        try {
            cookies[key] = decodeURIComponent(rawVal);
        } catch (_) {
            cookies[key] = rawVal;
        }
    }
    return cookies;
}

function shouldUseSecureCookie(req) {
    return process.env.CADDY_HTTPS === 'true' || Boolean(req.secure);
}

function buildSessionCookie(rawToken, req) {
    const parts = [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
        'Path=/api',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${SESSION_TTL_SECONDS}`
    ];
    if (shouldUseSecureCookie(req)) {
        parts.push('Secure');
    }
    return parts.join('; ');
}

function buildClearSessionCookie(req) {
    const parts = [
        `${SESSION_COOKIE_NAME}=`,
        'Path=/api',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=0`
    ];
    if (shouldUseSecureCookie(req)) {
        parts.push('Secure');
    }
    return parts.join('; ');
}

module.exports = {
    SESSION_COOKIE_NAME,
    OTP_MAX_ATTEMPTS,
    OTP_RESEND_COOLDOWN_SECONDS,
    hashPassword,
    verifyPassword,
    generateSixDigitCode,
    hashOtpCode,
    verifyOtpCode,
    getOtpExpiryIso,
    hasValidEmailDomainMx,
    createSession,
    resolveSessionUser,
    revokeSession,
    revokeAllUserSessions,
    parseCookies,
    buildSessionCookie,
    buildClearSessionCookie
};