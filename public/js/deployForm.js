import { parseJsonSafe, handleUnauthorized } from './api.js';
import { SLUG_REGEX } from './utils.js';
import {
    dom,
    ctx,
    initWizardDom,
    setFieldError,
    showFeedback,
    hideFeedback,
    updateRoutePreview,
    syncRootDirPrefixes
} from './deploy/wizardContext.js';
import { bindDbEvents } from './deploy/wizardDb.js';
import { bindEnvEvents } from './deploy/wizardEnv.js';
import { buildFinalDeployPayload } from './deploy/wizardValidation.js';
import { syncWorkloadModeUI, renderWizardStep, bindNavEvents } from './deploy/wizardNav.js';
import {
    persistLocalDraft,
    resetWizardState,
    openNewProjectWizard,
    deleteServerDraft,
    renderDraftsGrid,
    loadSavedDrafts,
    clearDraftsOnLogout,
    saveDraftOnExitIfNeeded,
    bindDraftEvents
} from './deploy/wizardDrafts.js';

export {
    hideFeedback,
    updateRoutePreview,
    syncWorkloadModeUI,
    resetWizardState,
    openNewProjectWizard,
    renderDraftsGrid,
    loadSavedDrafts,
    clearDraftsOnLogout,
    saveDraftOnExitIfNeeded
};

let nameCheckTimer = null;
let nameCheckSeq = 0;

function setNameAvailabilityStatus(text = '', status = 'neutral') {
    const el = dom.serviceNameStatus || document.getElementById('serviceNameAvailability');
    if (!el) return;
    el.textContent = text;
    el.className = `field-availability is-${status}`;
}

function resetNameAvailabilityState() {
    if (nameCheckTimer) {
        clearTimeout(nameCheckTimer);
        nameCheckTimer = null;
    }
    nameCheckSeq++;
    ctx.serviceNameTaken = false;
    ctx.isCheckingServiceName = false;
    setNameAvailabilityStatus('', 'neutral');
}

async function runNameAvailabilityCheck(candidate, seq) {
    ctx.isCheckingServiceName = true;
    try {
        const res = await fetch(
            `/api/services/check-name?name=${encodeURIComponent(candidate)}`,
            { credentials: 'same-origin', cache: 'no-store' }
        );
        if (seq !== nameCheckSeq) return;
        if (handleUnauthorized(res)) return;

        const data = await parseJsonSafe(res);
        if (seq !== nameCheckSeq) return;

        if (!res.ok) {
            ctx.serviceNameTaken = false;
            setNameAvailabilityStatus(data.error || 'Could not verify name availability.', 'error');
            return;
        }

        if (data.available === false || data.taken === true) {
            ctx.serviceNameTaken = true;
            const reason = data.reason || `"${candidate}" is already in use.`;
            setNameAvailabilityStatus(reason, 'taken');
            setFieldError('serviceName', reason);
        } else {
            ctx.serviceNameTaken = false;
            setNameAvailabilityStatus(`"${candidate}" is available`, 'available');
        }
    } catch (_) {
        if (seq !== nameCheckSeq) return;
        ctx.serviceNameTaken = false;
        setNameAvailabilityStatus('', 'neutral');
    } finally {
        if (seq === nameCheckSeq) {
            ctx.isCheckingServiceName = false;
        }
    }
}

function scheduleNameAvailabilityCheck() {
    if (nameCheckTimer) {
        clearTimeout(nameCheckTimer);
        nameCheckTimer = null;
    }
    const seq = ++nameCheckSeq;
    const candidate = (dom.serviceNameInput?.value || '').trim().toLowerCase();

    ctx.serviceNameTaken = false;
    if (!candidate || !SLUG_REGEX.test(candidate)) {
        ctx.isCheckingServiceName = false;
        setNameAvailabilityStatus('', 'neutral');
        return;
    }

    ctx.isCheckingServiceName = true;
    setNameAvailabilityStatus('Checking availability...', 'checking');

    nameCheckTimer = setTimeout(() => {
        runNameAvailabilityCheck(candidate, seq);
    }, 350);
}

function bindAdvancedSectionToggle() {
    const toggleBtn = dom.advancedRoutingToggle || document.getElementById('toggleAdvancedRoutingBtn');
    const panelEl = dom.advancedRoutingPanel || document.getElementById('advancedRoutingPanel');
    if (!toggleBtn || !panelEl) return;

    toggleBtn.addEventListener('click', () => {
        const isExpanded = toggleBtn.getAttribute('aria-expanded') === 'true';
        const nextExpanded = !isExpanded;
        toggleBtn.setAttribute('aria-expanded', String(nextExpanded));
        panelEl.classList.toggle('hidden', !nextExpanded);
    });
}

function bindFormInputEvents() {
    dom.serviceNameInput?.addEventListener('input', () => {
        updateRoutePreview();
        setFieldError('serviceName', '');
        scheduleNameAvailabilityCheck();
        persistLocalDraft();
    });

    dom.computePlanSelect?.addEventListener('change', () => {
        syncWorkloadModeUI();
        setFieldError('computePlan', '');
        persistLocalDraft();
    });

    dom.rootDirInput?.addEventListener('input', () => {
        syncRootDirPrefixes();
        setFieldError('rootDir', '');
        persistLocalDraft();
    });

    dom.customDomainInput?.addEventListener('input', () => {
        updateRoutePreview();
        setFieldError('customDomain', '');
        persistLocalDraft();
    });

    const simpleFields = [
        [dom.repoUrlInput, 'repoUrl'],
        [dom.branchInput, 'branch'],
        [dom.buildCommandInput, 'buildCommand'],
        [dom.publishDirInput, 'publishDir'],
        [dom.preDeployCommandInput, 'preDeployCommand'],
        [dom.startCommandInput, 'startCommand'],
        [dom.internalPortInput, 'internalPort'],
        [dom.healthCheckPathInput, 'healthCheckPath']
    ];

    simpleFields.forEach(([el, fieldId]) => {
        el?.addEventListener('input', () => {
            setFieldError(fieldId, '');
            persistLocalDraft();
        });
    });
}

function bindDeploySubmit() {
    dom.form?.addEventListener('submit', async (e) => {
        e.preventDefault();
        hideFeedback();

        const result = buildFinalDeployPayload({
            onJumpToStep: () => renderWizardStep()
        });
        if (!result) {
            showFeedback('Please fix the highlighted validation errors before deploying.', true);
            return;
        }

        dom.submitDeployBtn.disabled = true;
        dom.submitDeployBtn.textContent = 'Deploying...';

        try {
            const res = await fetch('/api/services/deploy', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(result.payload)
            });
            if (handleUnauthorized(res)) return;
            const data = await parseJsonSafe(res);

            if (!res.ok) {
                showFeedback(data.error || `Deployment rejected (HTTP ${res.status}).`, true);
                dom.deployFeedbackEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
                return;
            }

            const deployedDraftId = ctx.activeProjectDraftId;
            resetNameAvailabilityState();
            resetWizardState({ clearStorage: true });
            if (deployedDraftId) {
                await deleteServerDraft(deployedDraftId);
            }

            await Promise.all([ctx.callbacks.fetchProjects(), loadSavedDrafts()]);
            await ctx.callbacks.openProjectDetail(result.serviceName, {
                openRuntimeLogs: true,
                startWatch: true
            });
        } catch (err) {
            showFeedback(`Network error: ${err.message}`, true);
        } finally {
            dom.submitDeployBtn.disabled = false;
            dom.submitDeployBtn.textContent = 'Deploy Workload';
        }
    });
}

export function initDeployFormModule(callbacks = {}) {
    initWizardDom(callbacks);
    resetNameAvailabilityState();
    resetWizardState({ clearStorage: false });

    bindNavEvents({ onStepChanged: persistLocalDraft });
    bindDbEvents({ onDirty: persistLocalDraft });
    bindEnvEvents({ onDirty: persistLocalDraft });
    bindDraftEvents();
    bindAdvancedSectionToggle();
    bindFormInputEvents();
    bindDeploySubmit();
}