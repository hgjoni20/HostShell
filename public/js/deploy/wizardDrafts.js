import { state } from '../state.js';
import { escapeHtml } from '../utils.js';
import { parseJsonSafe, handleUnauthorized } from '../api.js';
import {
    dom,
    ctx,
    LOCAL_DRAFT_PREFIX,
    ALL_STEPS,
    STATIC_STEPS,
    isStaticSelected,
    getActiveSteps,
    clearAllFieldErrors,
    showFeedback,
    hideFeedback,
    setDraftStatusText,
    showRestoreBanner,
    hideRestoreBanner,
    updateRoutePreview,
    syncRootDirPrefixes
} from './wizardContext.js';
import { resetDbDraftUI, restoreDbDraftFromSnapshot } from './wizardDb.js';
import { getEnvRowsArray, setEnvRowsArray } from './wizardEnv.js';
import { syncWorkloadModeUI } from './wizardNav.js';

let wizardSessionEpoch = 0;
let inFlightSavePromise = null;
let queuedSaveOptions = null;
let lastExitSaveSignature = '';

function getLocalStorageKey() {
    const email = state.currentUser?.email || 'anon';
    return `${LOCAL_DRAFT_PREFIX}${email.toLowerCase()}`;
}

export function collectWizardSnapshot() {
    const isStatic = isStaticSelected();
    return {
        draftId: ctx.activeProjectDraftId,
        currentStep: ctx.currentStep,
        serviceName: dom.serviceNameInput?.value.trim() || '',
        computePlan: dom.computePlanSelect?.value || 'standard',
        repoUrl: dom.repoUrlInput?.value.trim() || '',
        branch: dom.branchInput?.value.trim() || 'main',
        rootDir: dom.rootDirInput?.value.trim() || '',
        buildCommand: dom.buildCommandInput?.value.trim() || '',
        publishDir: dom.publishDirInput?.value.trim() || '.',
        preDeployCommand: isStatic ? '' : (dom.preDeployCommandInput?.value.trim() || ''),
        startCommand: isStatic ? '' : (dom.startCommandInput?.value.trim() || ''),
        dbEngine: isStatic ? 'none' : (dom.dbEngineSelect?.value || 'none'),
        dbDraft: isStatic || (dom.dbEngineSelect?.value || 'none') === 'none' ? null : { ...ctx.activeDbDraft },
        internalPort: isStatic ? 80 : (dom.internalPortInput?.value || '3000'),
        envEntries: isStatic ? [] : getEnvRowsArray(),
        healthCheckPath: isStatic ? '/' : (dom.healthCheckPathInput?.value.trim() || '/'),
        customDomain: dom.customDomainInput?.value.trim().toLowerCase() || '',
        updatedAt: new Date().toISOString()
    };
}

export function hasMeaningfulDraftData(snapshot) {
    if (!snapshot) return false;
    return Boolean(
        snapshot.serviceName ||
        snapshot.repoUrl ||
        snapshot.customDomain ||
        snapshot.rootDir ||
        (snapshot.dbEngine && snapshot.dbEngine !== 'none')
    );
}

export function persistLocalDraft() {
    if (!state.currentUser) return;
    ctx.isDirty = true;
    lastExitSaveSignature = '';
    setDraftStatusText('Unsaved local changes');
    try {
        localStorage.setItem(getLocalStorageKey(), JSON.stringify(collectWizardSnapshot()));
    } catch (_) {
        // Ignore storage quota issues
    }
}

export function clearLocalDraftStorage() {
    try {
        localStorage.removeItem(getLocalStorageKey());
    } catch (_) {}
}

function readLocalDraftStorage() {
    try {
        const raw = localStorage.getItem(getLocalStorageKey());
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
        return null;
    }
}

function getLatestServerDraft() {
    const drafts = Array.isArray(state.cachedDrafts) ? state.cachedDrafts : [];
    if (!drafts.length) return null;
    return [...drafts].sort((a, b) => {
        const ta = Date.parse(a?.updatedAt || a?.payload?.updatedAt || 0) || 0;
        const tb = Date.parse(b?.updatedAt || b?.payload?.updatedAt || 0) || 0;
        return tb - ta;
    })[0] || null;
}

function getResumableDraftCandidate() {
    const localSnap = readLocalDraftStorage();
    const latestServer = getLatestServerDraft();

    if (localSnap && hasMeaningfulDraftData(localSnap)) {
        if (localSnap.draftId) {
            const matchedServer = (state.cachedDrafts || []).find((d) => d.id === localSnap.draftId);
            if (matchedServer) {
                const localTs = Date.parse(localSnap.updatedAt || 0) || 0;
                const serverTs = Date.parse(matchedServer.updatedAt || matchedServer.payload?.updatedAt || 0) || 0;
                if (localTs > serverTs) {
                    return {
                        type: 'local',
                        snap: localSnap,
                        label: localSnap.serviceName || matchedServer.serviceName || 'Untitled'
                    };
                }
                return {
                    type: 'server',
                    record: matchedServer,
                    label: matchedServer.serviceName || matchedServer.payload?.serviceName || 'Untitled'
                };
            }

            if (latestServer) {
                return {
                    type: 'server',
                    record: latestServer,
                    label: latestServer.serviceName || latestServer.payload?.serviceName || 'Untitled'
                };
            }

            if (ctx.draftsLoaded) {
                clearLocalDraftStorage();
                return null;
            }
        }

        return {
            type: 'local',
            snap: localSnap,
            label: localSnap.serviceName || 'Untitled'
        };
    }

    if (latestServer) {
        return {
            type: 'server',
            record: latestServer,
            label: latestServer.serviceName || latestServer.payload?.serviceName || 'Untitled'
        };
    }

    return null;
}

function syncPendingDraftPromptBanner() {
    if (ctx.activeProjectDraftId || ctx.isDirty || ctx.promptDismissed) return;
    const candidate = getResumableDraftCandidate();
    ctx.pendingResumableDraft = candidate;
    if (candidate) {
        const cleanLabel = candidate.label && candidate.label !== 'untitled-draft' && candidate.label !== 'Untitled'
            ? ` "${candidate.label}"`
            : '';
        showRestoreBanner(`You have a saved draft${cleanLabel}.`, { mode: 'prompt' });
    } else {
        hideRestoreBanner();
    }
}

function applySnapshotToForm(snap) {
    if (!snap || typeof snap !== 'object') return;
    clearAllFieldErrors();
    hideFeedback();

    ctx.activeProjectDraftId = snap.draftId || snap.id || null;
    ctx.pendingResumableDraft = null;
    ctx.promptDismissed = false;

    if (dom.serviceNameInput) dom.serviceNameInput.value = snap.serviceName || '';
    if (dom.serviceNameStatus) {
        dom.serviceNameStatus.textContent = '';
        dom.serviceNameStatus.className = 'field-availability is-neutral';
    }
    ctx.serviceNameTaken = false;
    ctx.isCheckingServiceName = false;

    if (dom.computePlanSelect) dom.computePlanSelect.value = snap.computePlan || 'standard';
    if (dom.repoUrlInput) dom.repoUrlInput.value = snap.repoUrl || '';
    if (dom.branchInput) dom.branchInput.value = snap.branch || 'main';
    if (dom.rootDirInput) dom.rootDirInput.value = snap.rootDir || '';
    if (dom.buildCommandInput) dom.buildCommandInput.value = snap.buildCommand ?? (snap.computePlan === 'static' ? '' : 'npm install');
    if (dom.publishDirInput) dom.publishDirInput.value = snap.publishDir || '.';
    if (dom.preDeployCommandInput) dom.preDeployCommandInput.value = snap.preDeployCommand || '';
    if (dom.startCommandInput) dom.startCommandInput.value = snap.startCommand ?? 'node server.js';
    if (dom.internalPortInput) dom.internalPortInput.value = snap.internalPort || 3000;
    if (dom.healthCheckPathInput) dom.healthCheckPathInput.value = snap.healthCheckPath || '/';
    if (dom.customDomainInput) dom.customDomainInput.value = snap.customDomain || '';

    setEnvRowsArray(snap.envEntries || []);
    syncRootDirPrefixes();
    updateRoutePreview();
    restoreDbDraftFromSnapshot(snap);

    const isStatic = (snap.computePlan || 'standard') === 'static';
    const activeSteps = isStatic ? STATIC_STEPS : ALL_STEPS;
    ctx.currentStep = activeSteps.includes(Number(snap.currentStep)) ? Number(snap.currentStep) : activeSteps[0];
    syncWorkloadModeUI({ preserveValues: true });
    ctx.isDirty = false;
    lastExitSaveSignature = '';
}

export function resetWizardState({ clearStorage = true } = {}) {
    wizardSessionEpoch += 1;
    queuedSaveOptions = null;
    lastExitSaveSignature = '';

    ctx.activeProjectDraftId = null;
    ctx.pendingResumableDraft = null;
    ctx.promptDismissed = false;
    ctx.serviceNameTaken = false;
    ctx.isCheckingServiceName = false;
    ctx.currentStep = 1;
    ctx.isDirty = false;
    ctx.lastServerSavedSignature = '';

    clearAllFieldErrors();
    hideFeedback();
    hideRestoreBanner();
    setDraftStatusText('');

    dom.form?.reset();
    if (dom.serviceNameStatus) {
        dom.serviceNameStatus.textContent = '';
        dom.serviceNameStatus.className = 'field-availability is-neutral';
    }
    if (dom.computePlanSelect) dom.computePlanSelect.value = 'standard';
    if (dom.branchInput) dom.branchInput.value = 'main';
    if (dom.buildCommandInput) dom.buildCommandInput.value = 'npm install';
    if (dom.publishDirInput) dom.publishDirInput.value = '.';
    if (dom.startCommandInput) dom.startCommandInput.value = 'node server.js';
    if (dom.internalPortInput) dom.internalPortInput.value = '3000';
    if (dom.healthCheckPathInput) dom.healthCheckPathInput.value = '/';

    if (dom.advancedRoutingToggle) dom.advancedRoutingToggle.setAttribute('aria-expanded', 'false');
    dom.advancedRoutingPanel?.classList.add('hidden');

    setEnvRowsArray([{ key: 'NODE_ENV', val: 'production' }]);
    dom.bulkEnvPanel?.classList.add('hidden');
    resetDbDraftUI(true);
    syncRootDirPrefixes();
    updateRoutePreview();
    syncWorkloadModeUI({ preserveValues: true });

    if (clearStorage) {
        clearLocalDraftStorage();
    }
}

export function openNewProjectWizard(draftRecord = null) {
    wizardSessionEpoch += 1;
    queuedSaveOptions = null;
    lastExitSaveSignature = '';
    hideFeedback();

    if (draftRecord && draftRecord.payload) {
        const snap = {
            ...draftRecord.payload,
            draftId: draftRecord.id,
            currentStep: draftRecord.currentStep || draftRecord.payload.currentStep || 1
        };
        applySnapshotToForm(snap);
        ctx.lastServerSavedSignature = JSON.stringify({
            id: ctx.activeProjectDraftId || undefined,
            serviceName: snap.serviceName || 'untitled-draft',
            currentStep: snap.currentStep,
            payload: snap
        });
        const steps = getActiveSteps();
        showRestoreBanner(
            `Editing saved draft "${snap.serviceName || 'Untitled'}" (Step ${steps.indexOf(ctx.currentStep) + 1}/${steps.length}).`,
            { mode: 'editing' }
        );
        return;
    }

    // Start New Project with a clean, detached form; only offer to resume via the banner
    resetWizardState({ clearStorage: false });
    syncPendingDraftPromptBanner();
}

function resumePendingDraft() {
    const candidate = ctx.pendingResumableDraft || getResumableDraftCandidate();
    if (!candidate) {
        hideRestoreBanner();
        return;
    }

    ctx.pendingResumableDraft = null;
    ctx.promptDismissed = false;

    if (candidate.type === 'server' && candidate.record?.payload) {
        openNewProjectWizard(candidate.record);
        return;
    }

    if (candidate.type === 'local' && candidate.snap) {
        wizardSessionEpoch += 1;
        queuedSaveOptions = null;
        lastExitSaveSignature = '';
        applySnapshotToForm(candidate.snap);
        const steps = getActiveSteps();
        showRestoreBanner(
            `Editing unfinished draft${candidate.snap.serviceName ? ` "${candidate.snap.serviceName}"` : ''} (Step ${steps.indexOf(ctx.currentStep) + 1}/${steps.length}).`,
            { mode: 'editing' }
        );
    }
}

async function executeSaveDraftRequest({ silent = false, keepalive = false } = {}) {
    if (!state.currentUser) return false;
    const sessionEpoch = wizardSessionEpoch;
    const snap = collectWizardSnapshot();
    if (!hasMeaningfulDraftData(snap)) {
        if (!silent) {
            showFeedback('Enter at least a Project Name or Git URL before saving a draft.', true);
        }
        return false;
    }

    const requestDraftId = ctx.activeProjectDraftId || undefined;
    const bodyObj = {
        id: requestDraftId,
        serviceName: snap.serviceName || 'untitled-draft',
        currentStep: snap.currentStep,
        payload: snap
    };
    const signature = JSON.stringify(bodyObj);
    if (silent && signature === ctx.lastServerSavedSignature) {
        ctx.isDirty = false;
        return true;
    }

    if (!silent && dom.saveDraftBtn) {
        dom.saveDraftBtn.disabled = true;
        dom.saveDraftBtn.textContent = 'Saving...';
    }

    try {
        const res = await fetch('/api/drafts', {
            method: 'POST',
            credentials: 'same-origin',
            keepalive,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyObj)
        });

        // Wizard was reset, discarded, or deployed while save was in-flight
        if (sessionEpoch !== wizardSessionEpoch) {
            if (!requestDraftId && res.ok) {
                const staleData = await parseJsonSafe(res);
                if (staleData.draft?.id) {
                    await deleteServerDraft(staleData.draft.id);
                }
            }
            return false;
        }

        if (handleUnauthorized(res)) return false;

        if (res.status === 404) {
            persistLocalDraft();
            if (!silent) setDraftStatusText('Saved locally (waiting for backend /api/drafts)');
            return false;
        }

        const data = await parseJsonSafe(res);
        if (sessionEpoch !== wizardSessionEpoch) {
            if (!requestDraftId && data.draft?.id) {
                await deleteServerDraft(data.draft.id);
            }
            return false;
        }

        if (!res.ok) {
            if (!silent) showFeedback(data.error || `Failed to save draft (HTTP ${res.status}).`, true);
            return false;
        }

        if (data.draft?.id) {
            ctx.activeProjectDraftId = data.draft.id;
            ctx.pendingResumableDraft = null;
            if (ctx.bannerMode === 'prompt') {
                hideRestoreBanner();
            }
            snap.draftId = ctx.activeProjectDraftId;
            try {
                localStorage.setItem(getLocalStorageKey(), JSON.stringify(snap));
            } catch (_) {}
        }

        ctx.isDirty = false;
        ctx.lastServerSavedSignature = JSON.stringify({
            id: ctx.activeProjectDraftId || undefined,
            serviceName: snap.serviceName || 'untitled-draft',
            currentStep: snap.currentStep,
            payload: snap
        });
        setDraftStatusText(`Saved at ${new Date().toLocaleTimeString()}`);
        if (!silent) {
            showFeedback('Draft saved. You can continue anytime from the Dashboard.', false);
            await loadSavedDrafts();
        }
        return true;
    } catch (err) {
        if (!silent && sessionEpoch === wizardSessionEpoch) {
            showFeedback(`Could not save draft: ${err.message}`, true);
        }
        return false;
    } finally {
        if (!silent && dom.saveDraftBtn) {
            dom.saveDraftBtn.disabled = false;
            dom.saveDraftBtn.textContent = 'Save Draft';
        }
    }
}

export function saveDraftToServer({ silent = false, keepalive = false } = {}) {
    if (!state.currentUser) return Promise.resolve(false);

    if (inFlightSavePromise) {
        queuedSaveOptions = {
            silent: queuedSaveOptions ? (queuedSaveOptions.silent && silent) : silent,
            keepalive: Boolean(queuedSaveOptions?.keepalive || keepalive)
        };
        return inFlightSavePromise;
    }

    const runSave = async (opts) => {
        const result = await executeSaveDraftRequest(opts);
        if (queuedSaveOptions) {
            const nextOpts = queuedSaveOptions;
            queuedSaveOptions = null;
            return runSave(nextOpts);
        }
        return result;
    };

    inFlightSavePromise = runSave({ silent, keepalive }).finally(() => {
        inFlightSavePromise = null;
    });

    return inFlightSavePromise;
}

export async function deleteServerDraft(draftId) {
    if (!draftId) return;
    try {
        const res = await fetch(`/api/drafts/${encodeURIComponent(draftId)}`, {
            method: 'DELETE',
            credentials: 'same-origin'
        });
        if (handleUnauthorized(res)) return;
    } catch (_) {}
}

export function renderDraftsGrid() {
    if (!dom.draftsPanel || !dom.draftsGrid) return;
    const drafts = state.cachedDrafts || [];
    if (!drafts.length) {
        dom.draftsPanel.classList.add('hidden');
        dom.draftsGrid.innerHTML = '';
        return;
    }

    dom.draftsPanel.classList.remove('hidden');
    dom.draftsGrid.innerHTML = drafts.map((d) => {
        const name = d.serviceName || d.payload?.serviceName || 'untitled-draft';
        const plan = d.payload?.computePlan || 'standard';
        const step = d.currentStep || d.payload?.currentStep || 1;
        const totalSteps = plan === 'static' ? 4 : 5;
        const updated = d.updatedAt ? new Date(d.updatedAt).toLocaleString() : 'Saved';

        return `
            <div class="project-tile draft-tile" data-draft-id="${escapeHtml(d.id)}">
                <div class="project-tile-top">
                    <span class="project-tile-name">${escapeHtml(name)}</span>
                    <span class="state-badge maintenance">draft · step ${escapeHtml(String(step))}/${totalSteps}</span>
                </div>
                <div class="project-tile-meta">
                    <span class="muted">${escapeHtml(updated)}</span>
                    <span class="tier-chip">${escapeHtml(plan)}</span>
                </div>
                <div class="draft-tile-actions">
                    <button type="button" class="btn-primary btn-compact" data-resume-draft="${escapeHtml(d.id)}">Continue</button>
                    <button type="button" class="btn-secondary btn-compact" data-delete-draft="${escapeHtml(d.id)}">Delete</button>
                </div>
            </div>
        `;
    }).join('');
}

export async function loadSavedDrafts() {
    if (!state.currentUser) return;
    try {
        const res = await fetch('/api/drafts', {
            credentials: 'same-origin',
            cache: 'no-store'
        });
        if (handleUnauthorized(res)) return;
        if (res.status === 404) {
            ctx.draftsLoaded = false;
            state.cachedDrafts = [];
            renderDraftsGrid();
            return;
        }
        const data = await parseJsonSafe(res);
        if (res.ok && Array.isArray(data.drafts)) {
            ctx.draftsLoaded = true;
            state.cachedDrafts = data.drafts;
            renderDraftsGrid();
            if (state.activeView === 'newProject' && ctx.bannerMode !== 'editing') {
                syncPendingDraftPromptBanner();
            }
        }
    } catch (_) {}
}

export function clearDraftsOnLogout() {
    ctx.draftsLoaded = false;
    state.cachedDrafts = [];
    renderDraftsGrid();
    resetWizardState({ clearStorage: false });
}

export function saveDraftOnExitIfNeeded() {
    if (!state.currentUser || state.activeView !== 'newProject') return;
    const snap = collectWizardSnapshot();
    if (!hasMeaningfulDraftData(snap)) return;

    try {
        localStorage.setItem(getLocalStorageKey(), JSON.stringify(snap));
    } catch (_) {}

    if (!ctx.isDirty) return;

    const exitSig = JSON.stringify({
        id: ctx.activeProjectDraftId || undefined,
        serviceName: snap.serviceName || 'untitled-draft',
        currentStep: snap.currentStep,
        payload: snap
    });
    if (exitSig === lastExitSaveSignature || exitSig === ctx.lastServerSavedSignature) {
        return;
    }

    lastExitSaveSignature = exitSig;
    saveDraftToServer({ silent: true, keepalive: true });
}

export function bindDraftEvents() {
    dom.saveDraftBtn?.addEventListener('click', () => {
        hideFeedback();
        saveDraftToServer({ silent: false });
    });

    dom.resumeDraftBtn?.addEventListener('click', () => {
        resumePendingDraft();
    });

    dom.discardDraftBtn?.addEventListener('click', async () => {
        if (ctx.bannerMode === 'prompt') {
            ctx.pendingResumableDraft = null;
            ctx.promptDismissed = true;
            hideRestoreBanner();
            return;
        }

        const draftToRemove = ctx.activeProjectDraftId;
        const pendingSave = inFlightSavePromise;
        resetWizardState({ clearStorage: true });
        if (pendingSave) {
            await pendingSave.catch(() => {});
        }
        if (draftToRemove) {
            await deleteServerDraft(draftToRemove);
            await loadSavedDrafts();
        }
    });

    dom.draftsGrid?.addEventListener('click', async (e) => {
        const resumeBtn = e.target.closest('button[data-resume-draft]');
        if (resumeBtn) {
            const draft = state.cachedDrafts.find((d) => d.id === resumeBtn.dataset.resumeDraft);
            if (draft) {
                ctx.callbacks.navigateTo('newProject', 'New Project');
                openNewProjectWizard(draft);
                window.scrollTo({ top: 0, behavior: 'smooth' });
            }
            return;
        }

        const delBtn = e.target.closest('button[data-delete-draft]');
        if (delBtn) {
            const id = delBtn.dataset.deleteDraft;
            delBtn.disabled = true;
            await deleteServerDraft(id);
            if (ctx.activeProjectDraftId === id) {
                resetWizardState({ clearStorage: true });
            }
            await loadSavedDrafts();
        }
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            saveDraftOnExitIfNeeded();
        }
    });

    window.addEventListener('pagehide', () => {
        saveDraftOnExitIfNeeded();
    });
}