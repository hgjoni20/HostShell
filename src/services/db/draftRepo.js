const fs = require('fs');
const { db } = require('./connection');
const {
    isEncryptedPayload,
    encryptSecretPayload,
    decryptSecretPayload
} = require('../cryptoService');

function encryptFieldIfPresent(value) {
    if (!value) return '';
    return isEncryptedPayload(value) ? value : encryptSecretPayload(value);
}

function decryptDbDraftRow(row) {
    if (!row) return row;
    return {
        ...row,
        db_pass: row.db_pass ? decryptSecretPayload(row.db_pass) : '',
        connection_url: row.connection_url ? decryptSecretPayload(row.connection_url) : ''
    };
}

// --- Database Drafts ---
function purgeExpiredDbDrafts() {
    const nowIso = new Date().toISOString();
    const staleRows = db.prepare(`
        SELECT seed_file_path
        FROM db_drafts
        WHERE (consumed = 0 AND expires_at <= ?)
           OR (consumed = 1 AND created_at <= datetime('now', '-24 hours'))
    `).all(nowIso);

    for (const row of staleRows) {
        if (row.seed_file_path) {
            try {
                fs.rmSync(row.seed_file_path, { force: true });
            } catch (_) {}
        }
    }

    db.prepare(`
        DELETE FROM db_drafts
        WHERE (consumed = 0 AND expires_at <= ?)
           OR (consumed = 1 AND created_at <= datetime('now', '-24 hours'))
    `).run(nowIso);
}

function createDbDraft({ id, userId, engine, dbName, dbUser, dbPass, connectionUrl, expiresAtIso }) {
    purgeExpiredDbDrafts();
    const encryptedDbPass = encryptFieldIfPresent(dbPass || '');
    const encryptedConnectionUrl = encryptFieldIfPresent(connectionUrl || '');

    db.prepare(`
        INSERT INTO db_drafts (
            id, user_id, engine, db_name, db_user, db_pass, connection_url, consumed, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(id, userId, engine, dbName, dbUser || '', encryptedDbPass, encryptedConnectionUrl, expiresAtIso);

    return {
        id,
        engine,
        connectionUrl,
        expiresAt: expiresAtIso
    };
}

function getValidDbDraftForUser(draftId, userId) {
    purgeExpiredDbDrafts();
    const nowIso = new Date().toISOString();
    const row = db.prepare(`
        SELECT *
        FROM db_drafts
        WHERE id = ? AND user_id = ? AND consumed = 0 AND expires_at > ?
    `).get(draftId, userId, nowIso);
    return decryptDbDraftRow(row);
}

function attachSeedToDbDraft(draftId, userId, seedFilePath, seedOriginalName) {
    const existing = getValidDbDraftForUser(draftId, userId);
    if (!existing) {
        return false;
    }

    if (existing.seed_file_path && existing.seed_file_path !== seedFilePath) {
        try {
            fs.rmSync(existing.seed_file_path, { force: true });
        } catch (_) {}
    }

    const nowIso = new Date().toISOString();
    const info = db.prepare(`
        UPDATE db_drafts
        SET seed_file_path = ?,
            seed_original_name = ?
        WHERE id = ? AND user_id = ? AND consumed = 0 AND expires_at > ?
    `).run(seedFilePath, seedOriginalName, draftId, userId, nowIso);

    return info.changes > 0;
}

function consumeDbDraft(draftId, userId, serviceName = null) {
    const nowIso = new Date().toISOString();
    const info = db.prepare(`
        UPDATE db_drafts
        SET consumed = 1,
            seed_file_path = NULL,
            service_name = COALESCE(?, service_name)
        WHERE id = ? AND user_id = ? AND consumed = 0 AND expires_at > ?
    `).run(serviceName, draftId, userId, nowIso);
    return info.changes > 0;
}

// --- Project Wizard Drafts ---
function mapProjectDraftRow(row) {
    let payload = {};
    try {
        payload = JSON.parse(row.payload_json || '{}');
    } catch (_) {
        payload = {};
    }

    return {
        id: row.id,
        serviceName: row.service_name,
        currentStep: row.current_step,
        payload,
        updatedAt: row.updated_at,
        createdAt: row.created_at
    };
}

function listProjectDraftsByUser(userId) {
    return db.prepare(`
        SELECT id, user_id, service_name, current_step, payload_json, updated_at, created_at
        FROM project_drafts
        WHERE user_id = ?
        ORDER BY updated_at DESC
    `).all(userId).map(mapProjectDraftRow);
}

function countProjectDraftsByUser(userId) {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM project_drafts WHERE user_id = ?').get(userId);
    return Number(row?.cnt || 0);
}

function getProjectDraftByIdForUser(draftId, userId) {
    const row = db.prepare(`
        SELECT id, user_id, service_name, current_step, payload_json, updated_at, created_at
        FROM project_drafts
        WHERE id = ? AND user_id = ?
    `).get(draftId, userId);
    return row ? mapProjectDraftRow(row) : null;
}

function upsertProjectDraft({ id, userId, serviceName, currentStep, payloadObj }) {
    const now = new Date().toISOString();
    const payloadJson = JSON.stringify(payloadObj || {});
    const existing = db.prepare('SELECT id FROM project_drafts WHERE id = ? AND user_id = ?').get(id, userId);

    if (existing) {
        db.prepare(`
            UPDATE project_drafts
            SET service_name = ?,
                current_step = ?,
                payload_json = ?,
                updated_at = ?
            WHERE id = ? AND user_id = ?
        `).run(serviceName, currentStep, payloadJson, now, id, userId);
    } else {
        db.prepare(`
            INSERT INTO project_drafts (
                id, user_id, service_name, current_step, payload_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)
        `).run(id, userId, serviceName, currentStep, payloadJson, now);
    }

    return getProjectDraftByIdForUser(id, userId);
}

function deleteProjectDraftForUser(draftId, userId) {
    const info = db.prepare('DELETE FROM project_drafts WHERE id = ? AND user_id = ?').run(draftId, userId);
    return info.changes > 0;
}

module.exports = {
    purgeExpiredDbDrafts,
    createDbDraft,
    getValidDbDraftForUser,
    attachSeedToDbDraft,
    consumeDbDraft,
    listProjectDraftsByUser,
    countProjectDraftsByUser,
    getProjectDraftByIdForUser,
    upsertProjectDraft,
    deleteProjectDraftForUser
};