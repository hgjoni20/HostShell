const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dbService = require('../services/dbService');
const {
    db,
    createUnverifiedUser,
    getUserByEmail,
    getUserByEmailOrUsername,
    isUsernameTaken,
    getUserById,
    updateUserProfile,
    setUserOtp,
    incrementUserOtpAttempts,
    markUserEmailVerified
} = dbService;
const {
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
    parseCookies,
    buildSessionCookie,
    buildClearSessionCookie
} = require('../services/authService');
const mailService = require('../services/mailService');
const { sendVerificationCodeEmail } = mailService;
const { activeDeploys } = require('../services/deployPipelineService');
const { DB_SEED_STAGING_DIR } = require('../services/dbProvisionService');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_REGEX = /^[a-z0-9][a-z0-9._-]{1,28}[a-z0-9]$/;
const DUMMY_OTP_HASH = '0'.repeat(64);
const GENERIC_VERIFY_ERROR = 'Invalid or expired verification code.';

function isRegistrationDisabled() {
    return process.env.PERSONAL_MODE === 'true' || process.env.ALLOW_REGISTRATION === 'false';
}

function normalizeEmail(raw) {
    return String(raw || '').trim().toLowerCase();
}

function isMailDeliveryReady() {
    return typeof mailService.isMailConfigured === 'function'
        ? mailService.isMailConfigured()
        : true;
}

function isUniqueConstraintError(err) {
    return (
        err?.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
        err?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
        String(err?.message || '').includes('UNIQUE')
    );
}

function normalizeNamePart(raw) {
    return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 60);
}

function normalizeUsername(raw) {
    return String(raw || '').trim().toLowerCase();
}

function suggestUsernameFromName(fullName, surname) {
    const base = `${fullName}.${surname}`
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '.')
        .replace(/^\.+|\.+$/g, '')
        .slice(0, 22);
    const stem = base.length >= 2 ? base : 'user';
    const suffix = crypto.randomBytes(2).toString('hex');
    return `${stem}.${suffix}`.slice(0, 30);
}

function formatUserPayload(user) {
    if (!user) return null;
    return {
        id: user.id,
        email: user.email,
        username: user.username || null,
        fullName: user.full_name || '',
        surname: user.surname || '',
        needsProfileSetup: !user.username || !user.full_name || !user.surname
    };
}

function getSecondsSince(isoString) {
    if (!isoString) return Infinity;
    const ts = Date.parse(isoString);
    if (Number.isNaN(ts)) return Infinity;
    return Math.floor((Date.now() - ts) / 1000);
}

function removePathIfSafe(targetPath, allowedRoot) {
    if (!targetPath || !allowedRoot) return;
    const resolvedTarget = path.resolve(targetPath);
    const resolvedRoot = path.resolve(allowedRoot);
    if (resolvedTarget === resolvedRoot || !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
        return;
    }
    try {
        fs.rmSync(resolvedTarget, { recursive: true, force: true });
    } catch (_) {}
}

async function register(req, res, next) {
    try {
        if (isRegistrationDisabled()) {
            return res.status(403).json({
                success: false,
                error: 'New account registration is disabled on this server.'
            });
        }

        if (!isMailDeliveryReady()) {
            return res.status(503).json({
                success: false,
                error: 'Email verification service is not configured on this server.'
            });
        }

        const email = normalizeEmail(req.body?.email);
        const password = typeof req.body?.password === 'string' ? req.body.password : '';

        if (!email || email.length > 254 || !EMAIL_REGEX.test(email)) {
            return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
        }

        if (password.length < 8 || password.length > 128) {
            return res.status(400).json({
                success: false,
                error: 'Password must be between 8 and 128 characters.'
            });
        }

        const mxOk = await hasValidEmailDomainMx(email);
        if (!mxOk) {
            return res.status(400).json({
                success: false,
                error: 'Email domain cannot receive mail. Please use a valid email address.'
            });
        }

        const neutralMessage = 'If this email can be registered, a 6-digit verification code has been sent.';
        const existing = getUserByEmail(email);
        if (existing) {
            // Equalize password-hashing work to reduce timing-based account enumeration
            await hashPassword(password);
            return res.status(202).json({
                success: true,
                requiresVerification: true,
                email,
                message: neutralMessage
            });
        }

        const code = generateSixDigitCode();
        const codeHash = hashOtpCode(email, code);
        const expiresAt = getOtpExpiryIso();
        const sentAt = new Date().toISOString();
        const passwordHash = await hashPassword(password);

        try {
            createUnverifiedUser(email, passwordHash, codeHash, expiresAt, sentAt);
        } catch (insertErr) {
            // Handle concurrent registration race condition without leaking existence or returning 500
            if (isUniqueConstraintError(insertErr)) {
                return res.status(202).json({
                    success: true,
                    requiresVerification: true,
                    email,
                    message: neutralMessage
                });
            }
            throw insertErr;
        }

        await sendVerificationCodeEmail(email, code);

        return res.status(202).json({
            success: true,
            requiresVerification: true,
            email,
            message: neutralMessage
        });
    } catch (err) {
        if (err && err.code === 'MAIL_NOT_CONFIGURED') {
            return res.status(503).json({
                success: false,
                error: 'Email verification service is not configured on this server.'
            });
        }
        next(err);
    }
}

async function verifyEmail(req, res, next) {
    try {
        if (isRegistrationDisabled()) {
            return res.status(403).json({
                success: false,
                error: 'Email verification registration flow is disabled on this server.'
            });
        }

        const email = normalizeEmail(req.body?.email);
        const code = String(req.body?.code || '').trim();

        if (!email || !EMAIL_REGEX.test(email)) {
            return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
        }

        if (!/^\d{6}$/.test(code)) {
            return res.status(400).json({ success: false, error: 'Verification code must be 6 digits.' });
        }

        const user = getUserByEmail(email);
        const canAttemptOtp = Boolean(
            user &&
            user.email_verified !== 1 &&
            user.otp_code_hash &&
            user.otp_expires_at &&
            Date.parse(user.otp_expires_at) > Date.now() &&
            user.otp_attempts < OTP_MAX_ATTEMPTS
        );

        if (!canAttemptOtp) {
            // Constant-time dummy comparison + indistinguishable 400 response prevent account/state enumeration
            verifyOtpCode(email, code, DUMMY_OTP_HASH);
            return res.status(400).json({
                success: false,
                error: GENERIC_VERIFY_ERROR
            });
        }

        const isValid = verifyOtpCode(email, code, user.otp_code_hash);
        if (!isValid) {
            incrementUserOtpAttempts(user.id);
            return res.status(400).json({
                success: false,
                error: GENERIC_VERIFY_ERROR
            });
        }

        markUserEmailVerified(user.id);
        const { rawToken } = createSession(user.id);
        res.setHeader('Set-Cookie', buildSessionCookie(rawToken, req));

        const updatedUser = getUserById(user.id) || user;
        return res.json({
            success: true,
            user: formatUserPayload(updatedUser)
        });
    } catch (err) {
        next(err);
    }
}

async function resendCode(req, res, next) {
    try {
        if (isRegistrationDisabled()) {
            return res.status(403).json({
                success: false,
                error: 'Verification code resend is disabled on this server.'
            });
        }

        if (!isMailDeliveryReady()) {
            return res.status(503).json({
                success: false,
                error: 'Email verification service is not configured on this server.'
            });
        }

        const email = normalizeEmail(req.body?.email);
        if (!email || !EMAIL_REGEX.test(email)) {
            return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
        }

        const genericMessage = 'If an unverified account exists for this email, a new code has been sent.';
        const user = getUserByEmail(email);
        if (!user || user.email_verified === 1) {
            return res.status(200).json({
                success: true,
                message: genericMessage
            });
        }

        const elapsed = getSecondsSince(user.otp_last_sent_at);
        if (elapsed < OTP_RESEND_COOLDOWN_SECONDS) {
            // Suppress resend during cooldown without exposing account existence via a distinct 429 oracle
            return res.status(200).json({
                success: true,
                message: genericMessage
            });
        }

        const code = generateSixDigitCode();
        const codeHash = hashOtpCode(email, code);
        const expiresAt = getOtpExpiryIso();
        const sentAt = new Date().toISOString();

        setUserOtp(user.id, codeHash, expiresAt, sentAt);
        await sendVerificationCodeEmail(email, code);

        return res.status(200).json({
            success: true,
            message: genericMessage
        });
    } catch (err) {
        if (err && err.code === 'MAIL_NOT_CONFIGURED') {
            return res.status(503).json({
                success: false,
                error: 'Email verification service is not configured on this server.'
            });
        }
        next(err);
    }
}

async function login(req, res, next) {
    try {
        const rawIdentifier = String(req.body?.identifier ?? req.body?.email ?? req.body?.username ?? '').trim();
        const password = typeof req.body?.password === 'string' ? req.body.password : '';

        if (!rawIdentifier || !password || password.length > 128) {
            return res.status(400).json({ success: false, error: 'Email or username and password are required.' });
        }

        const user = getUserByEmailOrUsername(rawIdentifier);
        if (!user || !(await verifyPassword(password, user.hash))) {
            return res.status(401).json({ success: false, error: 'Invalid credentials.' });
        }

        if (user.email_verified !== 1) {
            if (getSecondsSince(user.otp_last_sent_at) >= OTP_RESEND_COOLDOWN_SECONDS) {
                if (!isMailDeliveryReady()) {
                    return res.status(503).json({
                        success: false,
                        error: 'Email verification service is not configured on this server.'
                    });
                }
                const code = generateSixDigitCode();
                const codeHash = hashOtpCode(user.email, code);
                const expiresAt = getOtpExpiryIso();
                const sentAt = new Date().toISOString();
                setUserOtp(user.id, codeHash, expiresAt, sentAt);
                await sendVerificationCodeEmail(user.email, code);
            }

            return res.status(403).json({
                success: false,
                requiresVerification: true,
                email: user.email,
                error: 'Email is not verified yet. Enter the 6-digit code sent to your inbox.'
            });
        }

        const { rawToken } = createSession(user.id);
        res.setHeader('Set-Cookie', buildSessionCookie(rawToken, req));

        return res.json({
            success: true,
            user: formatUserPayload(user)
        });
    } catch (err) {
        if (err && err.code === 'MAIL_NOT_CONFIGURED') {
            return res.status(503).json({
                success: false,
                error: 'Email verification service is not configured on this server.'
            });
        }
        next(err);
    }
}

function logout(req, res) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    revokeSession(token);
    res.setHeader('Set-Cookie', buildClearSessionCookie(req));
    return res.json({ success: true, message: 'Signed out successfully.' });
}

function me(req, res) {
    const cookies = parseCookies(req.headers.cookie);
    const sessionUser = resolveSessionUser(cookies[SESSION_COOKIE_NAME]);
    if (!sessionUser) {
        return res.status(401).json({ success: false, authenticated: false });
    }
    const dbUser = getUserById(sessionUser.id) || sessionUser;
    return res.json({ success: true, authenticated: true, user: formatUserPayload(dbUser) });
}

function checkUsername(req, res) {
    const cookies = parseCookies(req.headers.cookie);
    const sessionUser = resolveSessionUser(cookies[SESSION_COOKIE_NAME]);

    if (isRegistrationDisabled() && !sessionUser) {
        return res.status(403).json({
            success: false,
            error: 'Unauthenticated username checks are disabled on this server.'
        });
    }

    const username = normalizeUsername(req.query?.username);

    if (!USERNAME_REGEX.test(username)) {
        return res.status(400).json({
            success: false,
            available: false,
            error: 'Use 3–30 lowercase letters, digits, dots, underscores, or hyphens.'
        });
    }

    const taken = isUsernameTaken(username, sessionUser?.id || null);
    return res.json({
        success: true,
        username,
        available: !taken,
        reason: taken ? `Username "${username}" is already taken.` : null
    });
}

function updateProfile(req, res, next) {
    try {
        const cookies = parseCookies(req.headers.cookie);
        const sessionUser = resolveSessionUser(cookies[SESSION_COOKIE_NAME]);
        if (!sessionUser) {
            return res.status(401).json({ success: false, error: 'Authentication required.' });
        }

        const currentUser = getUserById(sessionUser.id);
        if (!currentUser) {
            return res.status(404).json({ success: false, error: 'Account not found.' });
        }

        const fullName = req.body?.fullName !== undefined
            ? normalizeNamePart(req.body.fullName)
            : normalizeNamePart(currentUser.full_name);
        const surname = req.body?.surname !== undefined
            ? normalizeNamePart(req.body.surname)
            : normalizeNamePart(currentUser.surname);

        if (!fullName || !surname) {
            return res.status(400).json({
                success: false,
                error: 'Both name and surname are required.'
            });
        }

        let username = req.body?.username !== undefined
            ? normalizeUsername(req.body.username)
            : normalizeUsername(currentUser.username);

        if (!username) {
            username = suggestUsernameFromName(fullName, surname);
            while (isUsernameTaken(username, currentUser.id)) {
                username = suggestUsernameFromName(fullName, surname);
            }
        }

        if (!USERNAME_REGEX.test(username)) {
            return res.status(400).json({
                success: false,
                error: 'Username must be 3–30 chars (lowercase letters, digits, ".", "_", "-") and start/end with alphanumeric.'
            });
        }

        if (isUsernameTaken(username, currentUser.id)) {
            return res.status(409).json({
                success: false,
                error: `Username "${username}" is already in use.`
            });
        }

        const updated = updateUserProfile(currentUser.id, { fullName, surname, username });
        return res.json({
            success: true,
            message: 'Profile updated successfully.',
            user: formatUserPayload(updated)
        });
    } catch (err) {
        if (isUniqueConstraintError(err)) {
            return res.status(409).json({
                success: false,
                error: 'Username is already in use.'
            });
        }
        next(err);
    }
}

async function changePassword(req, res, next) {
    try {
        const cookies = parseCookies(req.headers.cookie);
        const sessionUser = resolveSessionUser(cookies[SESSION_COOKIE_NAME]);
        if (!sessionUser) {
            return res.status(401).json({ success: false, error: 'Authentication required.' });
        }

        const user = getUserByEmail(sessionUser.email);
        if (!user || user.id !== sessionUser.id) {
            return res.status(404).json({ success: false, error: 'Account not found.' });
        }

        const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
        const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

        if (!currentPassword) {
            return res.status(400).json({ success: false, error: 'Current password is required.' });
        }
        if (currentPassword.length > 128) {
            return res.status(400).json({
                success: false,
                error: 'Current password must be at most 128 characters.'
            });
        }
        if (newPassword.length < 8 || newPassword.length > 128) {
            return res.status(400).json({
                success: false,
                error: 'New password must be between 8 and 128 characters.'
            });
        }
        if (currentPassword === newPassword) {
            return res.status(400).json({
                success: false,
                error: 'New password must be different from your current password.'
            });
        }

        if (!(await verifyPassword(currentPassword, user.hash))) {
            return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
        }

        const nextHash = await hashPassword(newPassword);

        if (typeof dbService.updateUserPasswordAndRevokeSessions === 'function') {
            dbService.updateUserPasswordAndRevokeSessions(user.id, nextHash);
        } else {
            const atomicUpdate = db.transaction((targetUserId, passwordHash) => {
                db.prepare('UPDATE users SET hash = ? WHERE id = ?').run(passwordHash, targetUserId);
                db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetUserId);
            });
            atomicUpdate(user.id, nextHash);
        }

        // Rotate session: invalidate all previous cookies (including stolen ones) and issue a fresh cookie to this caller
        const { rawToken } = createSession(user.id);
        res.setHeader('Set-Cookie', buildSessionCookie(rawToken, req));

        return res.json({
            success: true,
            message: 'Password updated successfully.'
        });
    } catch (err) {
        next(err);
    }
}

async function deleteAccount(req, res, next) {
    try {
        const cookies = parseCookies(req.headers.cookie);
        const rawToken = cookies[SESSION_COOKIE_NAME];
        const sessionUser = resolveSessionUser(rawToken);

        if (!sessionUser) {
            return res.status(401).json({
                success: false,
                error: 'Authentication required.'
            });
        }

        const user = getUserByEmail(sessionUser.email);
        if (!user || user.id !== sessionUser.id) {
            return res.status(404).json({
                success: false,
                error: 'Account not found.'
            });
        }

        if (user.id === 1) {
            return res.status(403).json({
                success: false,
                error: 'Protected system account cannot be deleted.'
            });
        }

        const password = typeof req.body?.password === 'string' ? req.body.password : '';
        if (!password || password.length > 128) {
            return res.status(400).json({
                success: false,
                error: 'Current password is required to delete your account.'
            });
        }

        if (!(await verifyPassword(password, user.hash))) {
            return res.status(401).json({
                success: false,
                error: 'Incorrect password.'
            });
        }

        const userProjects = db.prepare('SELECT name FROM projects WHERE user_id = ?').all(user.id);
        const busyProject = userProjects.find((proj) => activeDeploys.has(proj.name));
        if (busyProject) {
            return res.status(409).json({
                success: false,
                error: `Cannot delete account while deployment is active for "${busyProject.name}".`
            });
        }

        if (userProjects.length > 0) {
            return res.status(409).json({
                success: false,
                error: `Cannot delete account while you have ${userProjects.length} active project(s). Please delete all projects first.`
            });
        }

        const userDrafts = db.prepare(
            'SELECT id, seed_file_path FROM db_drafts WHERE user_id = ?'
        ).all(user.id);

        for (const draft of userDrafts) {
            if (draft.seed_file_path) {
                removePathIfSafe(draft.seed_file_path, DB_SEED_STAGING_DIR);
            }
        }

        const purgeUserTransaction = db.transaction((targetUserId) => {
            db.prepare('DELETE FROM projects WHERE user_id = ?').run(targetUserId);
            db.prepare('DELETE FROM db_drafts WHERE user_id = ?').run(targetUserId);
            db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetUserId);
            const info = db.prepare('DELETE FROM users WHERE id = ?').run(targetUserId);
            return info.changes;
        });

        const deletedCount = purgeUserTransaction(user.id);
        if (deletedCount === 0) {
            return res.status(404).json({
                success: false,
                error: 'Account could not be deleted.'
            });
        }

        revokeSession(rawToken);
        res.setHeader('Set-Cookie', buildClearSessionCookie(req));

        return res.json({
            success: true,
            deletedProjects: 0,
            message: 'Account and all associated resources deleted permanently.'
        });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    register,
    verifyEmail,
    resendCode,
    login,
    logout,
    me,
    checkUsername,
    updateProfile,
    changePassword,
    deleteAccount
};