const { db } = require('./connection');

function createUnverifiedUser(email, passwordHash, otpCodeHash, otpExpiresAtIso, sentAtIso) {
    const stmt = db.prepare(`
        INSERT INTO users (
            email, hash, email_verified,
            otp_code_hash, otp_expires_at, otp_attempts, otp_last_sent_at
        ) VALUES (?, ?, 0, ?, ?, 0, ?)
    `);
    const info = stmt.run(email, passwordHash, otpCodeHash, otpExpiresAtIso, sentAtIso);
    return {
        id: info.lastInsertRowid,
        email,
        username: null,
        full_name: '',
        surname: '',
        email_verified: 0
    };
}

function getUserByEmail(email) {
    return db.prepare(`
        SELECT id, email, username, full_name, surname, hash, email_verified,
               otp_code_hash, otp_expires_at, otp_attempts, otp_last_sent_at,
               created_at
        FROM users
        WHERE email = ?
    `).get(email);
}

function getUserByUsername(username) {
    const normalized = String(username || '').trim().toLowerCase();
    if (!normalized) return null;
    return db.prepare(`
        SELECT id, email, username, full_name, surname, hash, email_verified,
               otp_code_hash, otp_expires_at, otp_attempts, otp_last_sent_at,
               created_at
        FROM users
        WHERE LOWER(username) = ?
    `).get(normalized);
}

function getUserByEmailOrUsername(identifier) {
    const trimmed = String(identifier || '').trim().toLowerCase();
    if (!trimmed) return null;
    if (trimmed.includes('@')) {
        return getUserByEmail(trimmed);
    }
    return getUserByUsername(trimmed) || getUserByEmail(trimmed);
}

function isUsernameTaken(username, excludeUserId = null) {
    const normalized = String(username || '').trim().toLowerCase();
    if (!normalized) return false;
    const row = excludeUserId
        ? db.prepare('SELECT id FROM users WHERE LOWER(username) = ? AND id != ?').get(normalized, excludeUserId)
        : db.prepare('SELECT id FROM users WHERE LOWER(username) = ?').get(normalized);
    return Boolean(row);
}

function getUserById(id) {
    return db.prepare(`
        SELECT id, email, username, full_name, surname, email_verified, created_at
        FROM users
        WHERE id = ?
    `).get(id);
}

function updateUserProfile(userId, { fullName, surname, username }) {
    db.prepare(`
        UPDATE users
        SET full_name = ?,
            surname = ?,
            username = ?
        WHERE id = ?
    `).run(fullName, surname, username || null, userId);
    return getUserById(userId);
}

function setUserOtp(userId, otpCodeHash, otpExpiresAtIso, sentAtIso) {
    db.prepare(`
        UPDATE users
        SET otp_code_hash = ?,
            otp_expires_at = ?,
            otp_attempts = 0,
            otp_last_sent_at = ?
        WHERE id = ?
    `).run(otpCodeHash, otpExpiresAtIso, sentAtIso, userId);
}

function incrementUserOtpAttempts(userId) {
    db.prepare(`
        UPDATE users
        SET otp_attempts = otp_attempts + 1
        WHERE id = ?
    `).run(userId);
}

function markUserEmailVerified(userId) {
    db.prepare(`
        UPDATE users
        SET email_verified = 1,
            otp_code_hash = NULL,
            otp_expires_at = NULL,
            otp_attempts = 0
        WHERE id = ?
    `).run(userId);
}

// --- Sessions ---
function insertSession(tokenHash, userId, expiresAtIso) {
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
        .run(tokenHash, userId, expiresAtIso);
}

function findActiveSession(tokenHash) {
    return db.prepare(`
        SELECT s.token_hash, s.expires_at,
               u.id AS user_id, u.email, u.username, u.full_name, u.surname, u.email_verified
        FROM sessions s
        INNER JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ? AND u.email_verified = 1
    `).get(tokenHash, new Date().toISOString());
}

function deleteSessionByHash(tokenHash) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

function deleteSessionsByUserId(userId) {
    return db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId).changes;
}

const updateUserPasswordAndRevokeSessionsTx = db.transaction((userId, nextHash) => {
    const info = db.prepare('UPDATE users SET hash = ? WHERE id = ?').run(nextHash, userId);
    const revokedSessions = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId).changes;
    return { updated: info.changes > 0, revokedSessions };
});

function updateUserPasswordAndRevokeSessions(userId, nextHash) {
    return updateUserPasswordAndRevokeSessionsTx(userId, nextHash);
}

function purgeExpiredSessions() {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(new Date().toISOString());
}

module.exports = {
    createUnverifiedUser,
    getUserByEmail,
    getUserByUsername,
    getUserByEmailOrUsername,
    isUsernameTaken,
    getUserById,
    updateUserProfile,
    setUserOtp,
    incrementUserOtpAttempts,
    markUserEmailVerified,
    insertSession,
    findActiveSession,
    deleteSessionByHash,
    deleteSessionsByUserId,
    updateUserPasswordAndRevokeSessions,
    purgeExpiredSessions
};