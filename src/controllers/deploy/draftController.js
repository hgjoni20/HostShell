const crypto = require('crypto');
const fs = require('fs');
const {
    createDbDraft,
    getValidDbDraftForUser,
    attachSeedToDbDraft,
    listProjectDraftsByUser,
    countProjectDraftsByUser,
    getProjectDraftByIdForUser,
    upsertProjectDraft,
    deleteProjectDraftForUser
} = require('../../services/dbService');
const {
    DRAFT_ID_REGEX,
    generateDraftCredentials,
    stageDatabaseSeedFile
} = require('../../services/dbProvisionService');
const { PROJECT_DRAFT_ID_REGEX } = require('./helpers');

const MAX_DRAFTS_PER_USER = Number(process.env.MAX_DRAFTS_PER_USER || 30);

async function listProjectDrafts(req, res, next) {
    try {
        const drafts = listProjectDraftsByUser(req.user.id);
        res.json({ success: true, drafts });
    } catch (err) {
        next(err);
    }
}

async function saveProjectDraft(req, res, next) {
    try {
        const userId = req.user.id;
        const payloadObj = req.body?.payload;

        if (!payloadObj || typeof payloadObj !== 'object' || Array.isArray(payloadObj)) {
            return res.status(400).json({
                success: false,
                error: 'Draft payload must be a valid object.'
            });
        }

        const rawId = String(req.body?.id || payloadObj.draftId || '').trim();
        if (rawId && !PROJECT_DRAFT_ID_REGEX.test(rawId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid project draft identifier.'
            });
        }

        const rawServiceName = String(
            req.body?.serviceName || payloadObj.serviceName || 'untitled-draft'
        ).trim().slice(0, 60) || 'untitled-draft';

        const existingById = rawId ? getProjectDraftByIdForUser(rawId, userId) : null;
        const existingByName = !existingById && rawServiceName !== 'untitled-draft'
            ? listProjectDraftsByUser(userId).find((d) => d.serviceName === rawServiceName)
            : null;
        const existing = existingById || existingByName || null;

        if (!existing && countProjectDraftsByUser(userId) >= MAX_DRAFTS_PER_USER) {
            return res.status(400).json({
                success: false,
                error: `Maximum saved drafts limit (${MAX_DRAFTS_PER_USER}) reached. Delete an older draft first.`
            });
        }

        const draftId = existing ? existing.id : `pdr_${crypto.randomBytes(12).toString('hex')}`;

        const parsedStep = Number(req.body?.currentStep ?? payloadObj.currentStep ?? 1);
        const currentStep = Number.isInteger(parsedStep) && parsedStep >= 1 && parsedStep <= 5
            ? parsedStep
            : 1;

        const cleanPayload = {
            ...payloadObj,
            draftId,
            currentStep
        };

        const draft = upsertProjectDraft({
            id: draftId,
            userId,
            serviceName: rawServiceName,
            currentStep,
            payloadObj: cleanPayload
        });

        res.status(existing ? 200 : 201).json({
            success: true,
            draft
        });
    } catch (err) {
        next(err);
    }
}

async function deleteProjectDraft(req, res, next) {
    try {
        const draftId = String(req.params?.draftId || '').trim();
        if (!PROJECT_DRAFT_ID_REGEX.test(draftId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid project draft identifier.'
            });
        }

        const deleted = deleteProjectDraftForUser(draftId, req.user.id);
        if (!deleted) {
            return res.status(404).json({
                success: false,
                error: 'Draft not found.'
            });
        }

        res.json({ success: true, message: 'Draft deleted.' });
    } catch (err) {
        next(err);
    }
}

async function previewDatabaseUrl(req, res, next) {
    try {
        const engine = String(req.body?.engine || '').trim().toLowerCase();
        const rawServiceName = String(req.body?.serviceName || req.body?.name || '').trim().toLowerCase();
        const creds = generateDraftCredentials(engine, rawServiceName || null);
        const draftId = `dbd_${crypto.randomBytes(12).toString('hex')}`;
        const ttlMs = Number(process.env.DB_DRAFT_TTL_MS || 60 * 60 * 1000);
        const expiresAtIso = new Date(Date.now() + ttlMs).toISOString();

        const draft = createDbDraft({
            id: draftId,
            userId: req.user.id,
            engine,
            dbName: creds.dbName,
            dbUser: creds.dbUser,
            dbPass: creds.dbPass,
            connectionUrl: creds.connectionUrl,
            expiresAtIso
        });

        res.status(201).json({
            success: true,
            draftId: draft.id,
            engine: draft.engine,
            dbName: creds.dbName,
            connectionUrl: draft.connectionUrl,
            expiresAt: draft.expiresAt
        });
    } catch (err) {
        next(err);
    }
}

async function uploadDatabaseSeed(req, res, next) {
    try {
        const draftId = String(req.params?.draftId || '').trim();
        if (!DRAFT_ID_REGEX.test(draftId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid database draft identifier.'
            });
        }

        const draft = getValidDbDraftForUser(draftId, req.user.id);
        if (!draft) {
            return res.status(404).json({
                success: false,
                error: 'Database draft not found, expired, or already used.'
            });
        }

        const rawHeaderName = req.get('X-File-Name') || '';
        let decodedName = rawHeaderName;
        try {
            decodedName = decodeURIComponent(rawHeaderName);
        } catch (_) {}

        const staged = await stageDatabaseSeedFile({
            draftId: draft.id,
            engine: draft.engine,
            originalName: decodedName,
            inputStream: req,
            buffer: Buffer.isBuffer(req.body) ? req.body : undefined
        });

        const attached = attachSeedToDbDraft(
            draft.id,
            req.user.id,
            staged.stagingPath,
            staged.originalName
        );

        if (!attached) {
            await fs.promises.rm(staged.stagingPath, { force: true }).catch(() => {});
            return res.status(409).json({
                success: false,
                error: 'Database draft expired or was consumed during upload.'
            });
        }

        res.status(200).json({
            success: true,
            draftId: draft.id,
            engine: draft.engine,
            fileName: staged.originalName,
            sizeBytes: staged.sizeBytes
        });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    listProjectDrafts,
    saveProjectDraft,
    deleteProjectDraft,
    previewDatabaseUrl,
    uploadDatabaseSeed
};