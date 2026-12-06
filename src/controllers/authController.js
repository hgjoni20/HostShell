const fs = require('fs');
const path = require('path');
const {
    db,
    createUnverifiedUser,
    getUserByEmail,
    setUserOtp,
    incrementUserOtpAttempts,
    markUserEmailVerified
} = require('../services/dbService');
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
const { sendVerificationCodeEmail } = require('../services/mailService');
const { removeContainer } = require('../services/dockerService');
const {
    removeCaddyRoute,
    resolveSafeStaticDir,
    STATIC_SERVE_ROOT
} = require('../services/caddyService');
const { activeDeploys } = require('../services/deployPipelineService');
const { clearStaticPreviewCache } = require('../services/staticService');
const {
    SQLITE_DATA_DIR,
    DB_SEED_STAGING_DIR,
    removeSqliteServiceDir,
    dropProvisionedDatabase
} = require('../services/dbProvisionService');
const { BUILDS_ROOT, resolveSafeBuildDir } = require('../services/gitService');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function normalizeEmail(raw) {
    return String(raw || '').trim().toLowerCase();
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

function extractDbTargetFromProject(project, userDrafts) {
    const engine = project.db_engine;
    if (engine !== 'postgres' && engine !== 'mysql') {
        return null;
    }

    const matchingDraft = userDrafts.find(
        (d) => d.service_name === project.name && d.engine === engine && d.db_name
    );
    if (matchingDraft) {
        return {
            engine,
            dbName: matchingDraft.db_name,
            dbUser: matchingDraft.db_user || ''
        };
    }

    try {
        const envObj = JSON.parse(project.env_json || '{}');
        if (envObj.DATABASE_URL) {
            const parsed = new URL(envObj.DATABASE_URL);
            const dbName = parsed.pathname.replace(/^\/+/, '');
            const dbUser = decodeURIComponent(parsed.username || '');
            if (dbName) {
                return { engine, dbName, dbUser };
            }
        }
    } catch (_) {}

    return null;
}

async function register(req, res, next) {
    try {
        if (process.env.ALLOW_REGISTRATION === 'false') {
            return res.status(403).json({
                success: false,
                error: 'New account registration is disabled on this server.'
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

        const neutralMessage = 'If this email can be registered, a 6-digit verification code has been sent.';
        const existing = getUserByEmail(email);
        if (existing) {
            return res.status(202).json({
                success: true,
                requiresVerification: true,
                email,
                message: neutralMessage
            });
        }

        const mxOk = await hasValidEmailDomainMx(email);
        if (!mxOk) {
            return res.status(400).json({
                success: false,
                error: 'Email domain cannot receive mail. Please use a valid email address.'
            });
        }

        const code = generateSixDigitCode();
        const codeHash = hashOtpCode(email, code);
        const expiresAt = getOtpExpiryIso();
        const sentAt = new Date().toISOString();
        const passwordHash = hashPassword(password);

        createUnverifiedUser(email, passwordHash, codeHash, expiresAt, sentAt);
        await sendVerificationCodeEmail(email, code);

        return res.status(202).json({
            success: true,
            requiresVerification: true,
            email,
            message: neutralMessage
        });
    } catch (err) {
        next(err);
    }
}

async function verifyEmail(req, res, next) {
    try {
        const email = normalizeEmail(req.body?.email);
        const code = String(req.body?.code || '').trim();

        if (!email || !EMAIL_REGEX.test(email)) {
            return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
        }

        if (!/^\d{6}$/.test(code)) {
            return res.status(400).json({ success: false, error: 'Verification code must be 6 digits.' });
        }

        const user = getUserByEmail(email);
        if (!user) {
            return res.status(400).json({ success: false, error: 'Invalid email or verification code.' });
        }

        if (user.email_verified === 1) {
            return res.status(400).json({
                success: false,
                error: 'Email is already verified. Please sign in.'
            });
        }

        if (!user.otp_code_hash || !user.otp_expires_at) {
            return res.status(400).json({
                success: false,
                error: 'No active verification code found. Click Resend Code to get a new one.'
            });
        }

        if (Date.parse(user.otp_expires_at) <= Date.now()) {
            return res.status(400).json({
                success: false,
                error: 'Verification code has expired. Click Resend Code to request a new code.'
            });
        }

        if (user.otp_attempts >= OTP_MAX_ATTEMPTS) {
            return res.status(429).json({
                success: false,
                error: 'Too many invalid attempts. Click Resend Code to generate a fresh code.'
            });
        }

        const isValid = verifyOtpCode(email, code, user.otp_code_hash);
        if (!isValid) {
            incrementUserOtpAttempts(user.id);
            return res.status(400).json({
                success: false,
                error: 'Invalid 6-digit verification code.'
            });
        }

        markUserEmailVerified(user.id);
        const { rawToken } = createSession(user.id);
        res.setHeader('Set-Cookie', buildSessionCookie(rawToken, req));

        return res.json({
            success: true,
            user: { id: user.id, email: user.email }
        });
    } catch (err) {
        next(err);
    }
}

async function resendCode(req, res, next) {
    try {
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
            const waitSec = OTP_RESEND_COOLDOWN_SECONDS - elapsed;
            return res.status(429).json({
                success: false,
                error: `Please wait ${waitSec}s before requesting another code.`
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
        next(err);
    }
}

async function login(req, res, next) {
    try {
        const email = normalizeEmail(req.body?.email);
        const password = typeof req.body?.password === 'string' ? req.body.password : '';

        if (!email || !password || password.length > 128) {
            return res.status(400).json({ success: false, error: 'Email and password are required.' });
        }

        const user = getUserByEmail(email);
        if (!user || !verifyPassword(password, user.hash)) {
            return res.status(401).json({ success: false, error: 'Invalid email or password.' });
        }

        if (user.email_verified !== 1) {
            if (getSecondsSince(user.otp_last_sent_at) >= OTP_RESEND_COOLDOWN_SECONDS) {
                const code = generateSixDigitCode();
                const codeHash = hashOtpCode(email, code);
                const expiresAt = getOtpExpiryIso();
                const sentAt = new Date().toISOString();
                setUserOtp(user.id, codeHash, expiresAt, sentAt);
                await sendVerificationCodeEmail(email, code);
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
            user: { id: user.id, email: user.email }
        });
    } catch (err) {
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
    const user = resolveSessionUser(cookies[SESSION_COOKIE_NAME]);
    if (!user) {
        return res.status(401).json({ success: false, authenticated: false });
    }
    return res.json({ success: true, authenticated: true, user });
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

        if (!verifyPassword(password, user.hash)) {
            return res.status(401).json({
                success: false,
                error: 'Incorrect password.'
            });
        }

        const userProjects = db.prepare('SELECT * FROM projects WHERE user_id = ?').all(user.id);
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
            'SELECT id, engine, db_name, db_user, service_name, seed_file_path FROM db_drafts WHERE user_id = ?'
        ).all(user.id);

        const altStaticRoot = process.env.STATIC_DIR ? path.resolve(process.env.STATIC_DIR) : null;

        for (const proj of userProjects) {
            try {
                await removeContainer(proj.name);
            } catch (_) {}

            try {
                await removeCaddyRoute(proj.name);
            } catch (_) {}

            try {
                clearStaticPreviewCache(proj.name);
            } catch (_) {}

            try {
                removePathIfSafe(resolveSafeBuildDir(proj.name), BUILDS_ROOT);
            } catch (_) {}

            try {
                removePathIfSafe(resolveSafeStaticDir(proj.name), STATIC_SERVE_ROOT);
            } catch (_) {}

            if (altStaticRoot && altStaticRoot !== STATIC_SERVE_ROOT) {
                removePathIfSafe(path.join(altStaticRoot, proj.name), altStaticRoot);
            }

            if (proj.db_engine === 'sqlite' || proj.db_storage_path) {
                await removeSqliteServiceDir(proj.name);
                if (proj.db_storage_path) {
                    removePathIfSafe(proj.db_storage_path, SQLITE_DATA_DIR);
                    removePathIfSafe(`${proj.db_storage_path}-wal`, SQLITE_DATA_DIR);
                    removePathIfSafe(`${proj.db_storage_path}-shm`, SQLITE_DATA_DIR);
                }
            } else {
                const dbTarget = extractDbTargetFromProject(proj, userDrafts);
                if (dbTarget) {
                    await dropProvisionedDatabase(dbTarget);
                }
            }
        }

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
            deletedProjects: userProjects.length,
            message: 'Account and all associated resources deleted permanently.'
        });
    } catch (err) {
        next(err);
    }
}

module.exports = { register, verifyEmail, resendCode, login, logout, me, deleteAccount };