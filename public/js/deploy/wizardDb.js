import { sanitizeSlugPreview, copyToClipboard, showCopyButtonFeedback } from '../utils.js';
import { parseJsonSafe, handleUnauthorized } from '../api.js';
import {
    dom,
    ctx,
    ENGINE_FILE_ACCEPT,
    ENGINE_FILE_LABEL,
    createEmptyDbDraft,
    setFieldError
} from './wizardContext.js';

function setDbPreviewVisible(visible) {
    if (!dom.dbPreviewBox) return;
    dom.dbPreviewBox.classList.toggle('hidden', !visible);
    dom.dbPreviewBox.style.display = visible ? 'flex' : 'none';
}

function resetCopyDbButtonState(disabled = true) {
    if (!dom.copyDbUrlBtn) return;
    if (dom.copyDbUrlBtn._copyResetTimer) {
        clearTimeout(dom.copyDbUrlBtn._copyResetTimer);
        dom.copyDbUrlBtn._copyResetTimer = null;
    }
    dom.copyDbUrlBtn.disabled = disabled;
    dom.copyDbUrlBtn.textContent = dom.copyDbUrlBtn.dataset.defaultLabel || 'Copy';
    dom.copyDbUrlBtn.classList.remove('is-copied', 'is-copy-error');
    if (disabled) {
        delete dom.copyDbUrlBtn.dataset.copyValue;
    }
}

function setConnectionUrlPreview(connectionUrl = '', placeholderText = '') {
    const fullUri = String(connectionUrl || '').trim();
    if (dom.dbConnectionUrlPreview) {
        dom.dbConnectionUrlPreview.value = fullUri || placeholderText;
        if (fullUri) {
            dom.dbConnectionUrlPreview.title = fullUri;
            dom.dbConnectionUrlPreview.dataset.copyValue = fullUri;
        } else {
            dom.dbConnectionUrlPreview.removeAttribute('title');
            delete dom.dbConnectionUrlPreview.dataset.copyValue;
        }
    }
    if (dom.copyDbUrlBtn) {
        if (fullUri) {
            dom.copyDbUrlBtn.dataset.copyValue = fullUri;
            resetCopyDbButtonState(false);
        } else {
            resetCopyDbButtonState(true);
        }
    }
}

function updateDbPreviewHint(draft) {
    if (!dom.dbPreviewHint) return;
    if (!draft?.engine) {
        dom.dbPreviewHint.textContent = '';
        return;
    }
    if (draft.engine === 'sqlite') {
        dom.dbPreviewHint.textContent =
            'Unique SQLite file path ready. Copy this path and add it to your ENV Variables below (e.g. DB_PATH or DATABASE_URL).';
    } else {
        const dbLabel = draft.dbName ? ` (${draft.dbName})` : '';
        dom.dbPreviewHint.textContent =
            `Unique ${draft.engine.toUpperCase()} database${dbLabel} ready to provision on deploy. Copy the full connection string and split or assign it in ENV Variables below.`;
    }
}

export function resetSeedFileUI(engine = '') {
    ctx.isUploadingDbSeed = false;
    ctx.activeDbDraft.seedFileName = null;
    if (dom.dbSeedFileInput) {
        dom.dbSeedFileInput.value = '';
        dom.dbSeedFileInput.disabled = false;
        dom.dbSeedFileInput.accept = ENGINE_FILE_ACCEPT[engine] || '.db,.sqlite,.sqlite3,.sql,.sql.gz,.dump,.backup';
    }
    if (dom.dbSeedStatusText) {
        dom.dbSeedStatusText.textContent = ENGINE_FILE_LABEL[engine] || 'No file attached (creates fresh database)';
    }
    dom.clearDbSeedBtn?.classList.add('hidden');
}

export function resetDbDraftUI(setSelectToNone = true) {
    ctx.dbPreviewRequestSeq++;
    ctx.isFetchingDbPreview = false;
    ctx.activeDbDraft = createEmptyDbDraft();

    if (setSelectToNone && dom.dbEngineSelect) {
        dom.dbEngineSelect.value = 'none';
        dom.dbEngineSelect.classList.remove('input-invalid');
    }
    setConnectionUrlPreview('', '');
    if (dom.dbPreviewHint) dom.dbPreviewHint.textContent = '';
    resetSeedFileUI('');
    setDbPreviewVisible(false);
    setFieldError('dbDraft', '');
}

export async function handleDbEngineSelection(engine, options = {}) {
    const seq = ++ctx.dbPreviewRequestSeq;
    const onDirty = options.onDirty || (() => {});

    setFieldError('dbDraft', '');
    dom.dbEngineSelect?.classList.remove('input-invalid');

    if (!engine || engine === 'none') {
        resetDbDraftUI(false);
        if (!options.silentPersist) onDirty();
        return;
    }

    ctx.activeDbDraft = { ...createEmptyDbDraft(), engine };
    resetSeedFileUI(engine);
    ctx.isFetchingDbPreview = true;
    setDbPreviewVisible(true);
    setConnectionUrlPreview('', 'Generating unique database path...');
    if (dom.dbSeedFileInput) dom.dbSeedFileInput.disabled = true;
    if (dom.dbPreviewHint) dom.dbPreviewHint.textContent = '';

    const candidateServiceName = sanitizeSlugPreview(dom.serviceNameInput?.value || '');

    try {
        const res = await fetch('/api/databases/preview-url', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                engine,
                ...(candidateServiceName ? { serviceName: candidateServiceName } : {})
            })
        });
        if (handleUnauthorized(res)) return;
        if (seq !== ctx.dbPreviewRequestSeq) return;

        const data = await parseJsonSafe(res);
        if (!res.ok || !data.draftId || !data.connectionUrl) {
            setDbPreviewVisible(false);
            setConnectionUrlPreview('', '');
            setFieldError('dbDraft', data.error || `Failed to generate database path (HTTP ${res.status}).`);
            return;
        }

        ctx.activeDbDraft = {
            id: data.draftId,
            engine: data.engine || engine,
            dbName: data.dbName || '',
            connectionUrl: data.connectionUrl,
            expiresAt: data.expiresAt || null,
            seedFileName: null
        };

        setConnectionUrlPreview(ctx.activeDbDraft.connectionUrl);
        if (dom.dbSeedFileInput) dom.dbSeedFileInput.disabled = false;
        updateDbPreviewHint(ctx.activeDbDraft);

        if (!options.silentPersist) onDirty();
    } catch (err) {
        if (seq !== ctx.dbPreviewRequestSeq) return;
        setDbPreviewVisible(false);
        setConnectionUrlPreview('', '');
        setFieldError('dbDraft', `Network error generating database path: ${err.message}`);
    } finally {
        if (seq === ctx.dbPreviewRequestSeq) {
            ctx.isFetchingDbPreview = false;
        }
    }
}

export async function handleSeedFileUpload(file, { onDirty = () => {} } = {}) {
    if (!file) return;
    setFieldError('dbDraft', '');

    if (!ctx.activeDbDraft.id) {
        setFieldError('dbDraft', 'Select a database engine first before attaching a file.');
        return;
    }

    const draftIdAtStart = ctx.activeDbDraft.id;
    const engineAtStart = ctx.activeDbDraft.engine;
    ctx.isUploadingDbSeed = true;
    const sizeLabel = file.size >= 1024 * 1024
        ? `${(file.size / (1024 * 1024)).toFixed(1)} MB`
        : `${Math.max(1, Math.round(file.size / 1024))} KB`;
    dom.dbSeedStatusText.textContent = `Uploading & validating "${file.name}" (${sizeLabel})...`;
    dom.clearDbSeedBtn.classList.add('hidden');

    try {
        const res = await fetch(`/api/databases/drafts/${encodeURIComponent(draftIdAtStart)}/seed`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                'Content-Type': 'application/octet-stream',
                'X-File-Name': encodeURIComponent(file.name),
                'X-File-Size': String(file.size || 0)
            },
            body: file
        });
        if (handleUnauthorized(res)) return;
        if (ctx.activeDbDraft.id !== draftIdAtStart) return;

        const data = await parseJsonSafe(res);
        if (!res.ok) {
            resetSeedFileUI(engineAtStart);
            setFieldError('dbDraft', data.error || `Failed to upload database file (HTTP ${res.status}).`);
            return;
        }

        ctx.activeDbDraft.seedFileName = data.fileName || file.name;
        const bytes = data.sizeBytes || file.size || 0;
        const formattedSize = bytes >= 1024 * 1024
            ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
            : `${Math.max(1, Math.round(bytes / 1024))} KB`;
        dom.dbSeedStatusText.textContent = `Attached: ${ctx.activeDbDraft.seedFileName} (${formattedSize}) — queued & ready to import on deploy`;
        dom.clearDbSeedBtn.classList.remove('hidden');
        onDirty();
    } catch (err) {
        if (ctx.activeDbDraft.id !== draftIdAtStart) return;
        resetSeedFileUI(engineAtStart);
        setFieldError('dbDraft', `Upload failed: ${err.message}`);
    } finally {
        if (ctx.activeDbDraft.id === draftIdAtStart) {
            ctx.isUploadingDbSeed = false;
        }
    }
}

export function restoreDbDraftFromSnapshot(snap) {
    const isStatic = (snap.computePlan || 'standard') === 'static';
    if (isStatic || !snap.dbEngine || snap.dbEngine === 'none') {
        resetDbDraftUI(true);
        return;
    }

    if (dom.dbEngineSelect) dom.dbEngineSelect.value = snap.dbEngine;
    const savedDb = snap.dbDraft;
    const isExpired = savedDb?.expiresAt && new Date(savedDb.expiresAt).getTime() <= Date.now();

    if (savedDb && savedDb.id && savedDb.connectionUrl && !isExpired) {
        ctx.activeDbDraft = { ...savedDb };
        setDbPreviewVisible(true);
        setConnectionUrlPreview(ctx.activeDbDraft.connectionUrl);
        updateDbPreviewHint(ctx.activeDbDraft);

        if (dom.dbSeedFileInput) {
            dom.dbSeedFileInput.disabled = false;
            dom.dbSeedFileInput.accept = ENGINE_FILE_ACCEPT[ctx.activeDbDraft.engine] || '.db,.sqlite,.sqlite3,.sql,.sql.gz,.dump,.backup';
        }
        if (ctx.activeDbDraft.seedFileName) {
            dom.dbSeedStatusText.textContent = `Attached: ${ctx.activeDbDraft.seedFileName} — ready to import on deploy`;
            dom.clearDbSeedBtn.classList.remove('hidden');
        } else {
            resetSeedFileUI(ctx.activeDbDraft.engine);
        }
    } else {
        handleDbEngineSelection(snap.dbEngine, { silentPersist: true });
    }
}

export function bindDbEvents({ onDirty = () => {} } = {}) {
    dom.dbEngineSelect?.addEventListener('change', (e) => {
        handleDbEngineSelection(e.target.value, { onDirty });
    });

    dom.copyDbUrlBtn?.addEventListener('click', async () => {
        const fullUri =
            ctx.activeDbDraft.connectionUrl ||
            dom.copyDbUrlBtn.dataset.copyValue ||
            dom.dbConnectionUrlPreview?.dataset.copyValue ||
            '';
        if (!fullUri) return;

        const ok = await copyToClipboard(fullUri);
        showCopyButtonFeedback(dom.copyDbUrlBtn, ok);
        if (!ok) {
            dom.dbConnectionUrlPreview?.focus();
            dom.dbConnectionUrlPreview?.select();
        }
    });

    dom.dbSeedFileInput?.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (file) handleSeedFileUpload(file, { onDirty });
    });

    dom.clearDbSeedBtn?.addEventListener('click', () => {
        if (ctx.activeDbDraft.engine) {
            handleDbEngineSelection(ctx.activeDbDraft.engine, { onDirty });
        } else {
            resetSeedFileUI('');
        }
    });
}