import { escapeHtml } from '../utils.js';
import {
    dom,
    ctx,
    ALL_STEPS,
    isStaticSelected,
    getActiveSteps,
    hideFeedback
} from './wizardContext.js';
import { resetDbDraftUI } from './wizardDb.js';
import { getEnvRowsArray } from './wizardEnv.js';
import { validateStep } from './wizardValidation.js';

export function renderReviewSummary() {
    if (!dom.wizardReviewBox) return;

    const isStatic = isStaticSelected();
    const dbEngine = isStatic ? 'none' : (dom.dbEngineSelect?.value || 'none');
    const envCount = isStatic ? 0 : getEnvRowsArray().filter((e) => e.key).length;

    const items = [
        ['Project', dom.serviceNameInput?.value.trim() || '—'],
        ['Tier', dom.computePlanSelect?.value || 'standard'],
        ['Repository', dom.repoUrlInput?.value.trim() || '—'],
        ['Branch', dom.branchInput?.value.trim() || 'main'],
        ['Build', dom.buildCommandInput?.value.trim() || '(none)'],
        isStatic
            ? ['Publish Dir', dom.publishDirInput?.value.trim() || '.']
            : ['Entrypoint', dom.startCommandInput?.value.trim() || '(Dockerfile CMD / auto)'],
        ...(!isStatic ? [
            ['Database', dbEngine === 'none' ? 'None' : `${dbEngine.toUpperCase()}${ctx.activeDbDraft?.dbName ? ` (${ctx.activeDbDraft.dbName})` : ''}`],
            ['Port', String(dom.internalPortInput?.value || 3000)],
            ['ENV Vars', `${envCount} defined`],
            ['Healthcheck', dom.healthCheckPathInput?.value.trim() || '/']
        ] : []),
        ['Custom Domain', dom.customDomainInput?.value.trim().toLowerCase() || '(auto preview)']
    ];

    dom.wizardReviewBox.innerHTML = `
        <div class="wizard-review-title">Deployment Summary</div>
        <div class="wizard-review-grid">
            ${items.map(([label, value]) => `
                <div class="wizard-review-item">
                    <span class="review-label">${escapeHtml(label)}</span>
                    <span class="review-value">${escapeHtml(String(value))}</span>
                </div>
            `).join('')}
        </div>
    `;
}

export function renderWizardStep() {
    const activeSteps = getActiveSteps();
    if (!activeSteps.includes(ctx.currentStep)) {
        ctx.currentStep = activeSteps[0];
    }

    const stepIndex = activeSteps.indexOf(ctx.currentStep);
    const isFirst = stepIndex === 0;
    const isLast = stepIndex === activeSteps.length - 1;

    ALL_STEPS.forEach((stepNum) => {
        const section = document.getElementById(`wizardStep-${stepNum}`);
        if (section) {
            section.classList.toggle('hidden', stepNum !== ctx.currentStep);
        }
    });

    if (dom.wizardStepper) {
        dom.wizardStepper.querySelectorAll('.wizard-step-pill[data-step-nav]').forEach((pill) => {
            const pillStep = Number(pill.dataset.stepNav);
            const activeIdx = activeSteps.indexOf(pillStep);
            const displayNumEl = pill.querySelector('.step-num');
            if (displayNumEl && activeIdx !== -1) {
                displayNumEl.textContent = String(activeIdx + 1);
            }
            pill.classList.toggle('active', pillStep === ctx.currentStep);
            pill.classList.toggle('completed', activeIdx !== -1 && activeIdx < stepIndex);
        });
    }

    if (dom.wizardHeaderHint) {
        dom.wizardHeaderHint.textContent = `Step ${stepIndex + 1} of ${activeSteps.length}`;
    }

    dom.wizardBackBtn?.classList.toggle('hidden', isFirst);
    dom.wizardNextBtn?.classList.toggle('hidden', isLast);
    dom.submitDeployBtn?.classList.toggle('hidden', !isLast);

    if (isLast) {
        renderReviewSummary();
    }
}

export function syncWorkloadModeUI(options = {}) {
    const isStatic = isStaticSelected();

    dom.publishDirRow?.classList.toggle('hidden', !isStatic);
    dom.preDeployRow?.classList.toggle('hidden', isStatic);
    dom.startCommandRow?.classList.toggle('hidden', isStatic);

    if (dom.step3Subtitle) {
        dom.step3Subtitle.textContent = isStatic
            ? 'Configure working folder, optional build step, and static publish directory'
            : 'Configure directory, build step, and container startup command';
    }

    if (dom.startCommandInput) {
        dom.startCommandInput.required = false;
    }

    dom.stepperPill4?.classList.toggle('hidden', isStatic);
    dom.healthCheckRow?.classList.toggle('hidden', isStatic);

    if (isStatic) {
        resetDbDraftUI(true);
        if (dom.buildCommandHelp) {
            dom.buildCommandHelp.innerHTML = 'Optional static build step (e.g. <code>npm install && npm run build</code>). Leave blank for plain HTML/CSS/JS.';
        }
        if (!options.preserveValues && dom.buildCommandInput && dom.buildCommandInput.value.trim() === 'npm install') {
            dom.buildCommandInput.value = '';
        }
        if (ctx.currentStep === 4) {
            ctx.currentStep = 3;
        }
    } else {
        if (dom.buildCommandHelp) {
            dom.buildCommandHelp.innerHTML = 'Executed during image build (e.g. <code>npm install</code> or <code>npm run build</code>). If your repo includes a <code>Dockerfile</code>, it takes priority.';
        }
        if (!options.preserveValues && dom.buildCommandInput && dom.buildCommandInput.value.trim() === '') {
            dom.buildCommandInput.value = 'npm install';
        }
    }

    renderWizardStep();
}

export function bindNavEvents({ onStepChanged = () => {} } = {}) {
    dom.wizardNextBtn?.addEventListener('click', () => {
        hideFeedback();
        if (!validateStep(ctx.currentStep)) return;
        const activeSteps = getActiveSteps();
        const idx = activeSteps.indexOf(ctx.currentStep);
        if (idx >= 0 && idx < activeSteps.length - 1) {
            ctx.currentStep = activeSteps[idx + 1];
            renderWizardStep();
            onStepChanged();
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
    });

    dom.wizardBackBtn?.addEventListener('click', () => {
        hideFeedback();
        const activeSteps = getActiveSteps();
        const idx = activeSteps.indexOf(ctx.currentStep);
        if (idx > 0) {
            ctx.currentStep = activeSteps[idx - 1];
            renderWizardStep();
            onStepChanged();
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
    });

    dom.wizardStepper?.addEventListener('click', (e) => {
        const pill = e.target.closest('.wizard-step-pill[data-step-nav]');
        if (!pill || pill.classList.contains('hidden')) return;
        const targetStep = Number(pill.dataset.stepNav);
        const activeSteps = getActiveSteps();
        const currentIdx = activeSteps.indexOf(ctx.currentStep);
        const targetIdx = activeSteps.indexOf(targetStep);
        if (targetIdx === -1 || targetStep === ctx.currentStep) return;

        if (targetIdx > currentIdx) {
            for (let i = currentIdx; i < targetIdx; i++) {
                if (!validateStep(activeSteps[i])) {
                    ctx.currentStep = activeSteps[i];
                    renderWizardStep();
                    return;
                }
            }
        }

        hideFeedback();
        ctx.currentStep = targetStep;
        renderWizardStep();
        onStepChanged();
    });
}