import { parseJsonSafe, handleUnauthorized } from './api.js';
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

function bindFormInputEvents() {
    dom.serviceNameInput?.addEventListener('input', () => {
        updateRoutePreview();
        setFieldError('serviceName', '');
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
    resetWizardState({ clearStorage: false });

    bindNavEvents({ onStepChanged: persistLocalDraft });
    bindDbEvents({ onDirty: persistLocalDraft });
    bindEnvEvents({ onDirty: persistLocalDraft });
    bindDraftEvents();
    bindFormInputEvents();
    bindDeploySubmit();
}