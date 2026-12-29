import { state } from '../state.js';
import { sanitizeSlugPreview } from '../utils.js';

export const LOCAL_DRAFT_PREFIX = 'hostshell_deploy_wizard_v1:';
export const ALL_STEPS = [1, 2, 3, 4, 5];
export const STATIC_STEPS = [1, 2, 3, 5];

export const ENGINE_FILE_ACCEPT = {
    sqlite: '.db,.sqlite,.sqlite3,.sql',
    postgres: '.sql,.sql.gz,.dump,.backup',
    mysql: '.sql,.sql.gz'
};

export const ENGINE_FILE_LABEL = {
    sqlite: 'No file attached (.db, .sqlite, .sqlite3, or .sql)',
    postgres: 'No file attached (.sql, .sql.gz, or .dump)',
    mysql: 'No file attached (.sql or .sql.gz)'
};

const STEP_ERROR_FIELDS = {
    1: ['serviceName', 'computePlan'],
    2: ['repoUrl', 'branch'],
    3: ['rootDir', 'buildCommand', 'publishDir', 'preDeployCommand', 'startCommand'],
    4: ['dbEngineSelect', 'dbDraft', 'internalPort', 'environment'],
    5: ['healthCheckPath', 'customDomain']
};

export const dom = {};

export const ctx = {
    currentStep: 1,
    activeProjectDraftId: null,
    pendingResumableDraft: null,
    bannerMode: 'hidden',
    promptDismissed: false,
    draftsLoaded: false,
    serviceNameTaken: false,
    isCheckingServiceName: false,
    isDirty: false,
    lastServerSavedSignature: '',
    dbPreviewRequestSeq: 0,
    isFetchingDbPreview: false,
    isUploadingDbSeed: false,
    activeDbDraft: createEmptyDbDraft(),
    callbacks: {
        fetchProjects: async () => {},
        openProjectDetail: async () => {},
        navigateTo: () => {}
    }
};

export function createEmptyDbDraft() {
    return {
        id: null,
        engine: '',
        dbName: '',
        connectionUrl: '',
        expiresAt: null,
        seedFileName: null
    };
}

export function initWizardDom(callbacks = {}) {
    dom.form = document.getElementById('paas-deploy-form');
    dom.draftsPanel = document.getElementById('draftsPanel');
    dom.draftsGrid = document.getElementById('draftsGrid');
    dom.draftRestoreBanner = document.getElementById('draftRestoreBanner');
    dom.draftRestoreText = document.getElementById('draftRestoreText');
    dom.resumeDraftBtn = document.getElementById('resumeDraftBtn');
    dom.discardDraftBtn = document.getElementById('discardDraftBtn');
    dom.wizardStepper = document.getElementById('wizardStepper');
    dom.stepperPill4 = document.getElementById('stepperPill-4');
    dom.wizardHeaderHint = document.getElementById('wizardHeaderHint');
    dom.wizardReviewBox = document.getElementById('wizardReviewBox');
    dom.wizardBackBtn = document.getElementById('wizardBackBtn');
    dom.wizardNextBtn = document.getElementById('wizardNextBtn');
    dom.saveDraftBtn = document.getElementById('saveDraftBtn');
    dom.draftSaveStatus = document.getElementById('draftSaveStatus');
    dom.submitDeployBtn = document.getElementById('submitDeployBtn');
    dom.deployFeedbackEl = document.getElementById('deployFeedback');

    // Step 1
    dom.serviceNameInput = document.getElementById('serviceName');
    dom.serviceNameStatus = document.getElementById('serviceNameAvailability');
    dom.previewUrlEl = document.getElementById('previewUrl');
    dom.computePlanSelect = document.getElementById('computePlan');

    // Step 2
    dom.repoUrlInput = document.getElementById('repoUrl');
    dom.branchInput = document.getElementById('branch');

    // Step 3
    dom.step3Subtitle = document.getElementById('step3Subtitle');
    dom.rootDirInput = document.getElementById('rootDir');
    dom.buildCommandInput = document.getElementById('buildCommand');
    dom.buildCommandHelp = document.getElementById('buildCommandHelp');
    dom.publishDirRow = document.getElementById('publishDirRow');
    dom.publishDirInput = document.getElementById('publishDir');
    dom.preDeployRow = document.getElementById('preDeployRow');
    dom.preDeployCommandInput = document.getElementById('preDeployCommand');
    dom.startCommandRow = document.getElementById('startCommandRow');
    dom.startCommandInput = document.getElementById('startCommand');
    dom.prefixes = [
        document.getElementById('buildPrefix'),
        document.getElementById('preDeployPrefix'),
        document.getElementById('startPrefix')
    ];

    // Step 4
    dom.dbEngineSelect = document.getElementById('dbEngineSelect');
    dom.dbPreviewBox = document.getElementById('dbPreviewBox');
    dom.dbConnectionUrlPreview = document.getElementById('dbConnectionUrlPreview');
    dom.copyDbUrlBtn = document.getElementById('copyDbUrlBtn');
    dom.dbSeedFileInput = document.getElementById('dbSeedFileInput');
    dom.dbSeedStatusText = document.getElementById('dbSeedStatusText');
    dom.clearDbSeedBtn = document.getElementById('clearDbSeedBtn');
    dom.dbPreviewHint = document.getElementById('dbPreviewHint');
    dom.internalPortInput = document.getElementById('internalPort');
    dom.envListEl = document.getElementById('env-list');
    dom.addEnvBtn = document.getElementById('add-env-btn');
    dom.toggleBulkEnvBtn = document.getElementById('toggleBulkEnvBtn');
    dom.bulkEnvPanel = document.getElementById('bulkEnvPanel');
    dom.bulkEnvTextarea = document.getElementById('bulkEnvTextarea');
    dom.cancelBulkEnvBtn = document.getElementById('cancelBulkEnvBtn');
    dom.applyBulkEnvBtn = document.getElementById('applyBulkEnvBtn');

    // Step 5
    dom.advancedRoutingToggle = document.getElementById('toggleAdvancedRoutingBtn');
    dom.advancedRoutingPanel = document.getElementById('advancedRoutingPanel');
    dom.healthCheckRow = document.getElementById('healthCheckRow');
    dom.healthCheckPathInput = document.getElementById('healthCheckPath');
    dom.customDomainInput = document.getElementById('customDomain');

    ctx.callbacks = {
        fetchProjects: callbacks.fetchProjects || (async () => {}),
        openProjectDetail: callbacks.openProjectDetail || (async () => {}),
        navigateTo: callbacks.navigateTo || (() => {})
    };
}

export function isStaticSelected() {
    return dom.computePlanSelect?.value === 'static';
}

export function getActiveSteps() {
    return isStaticSelected() ? STATIC_STEPS : ALL_STEPS;
}

export function setFieldError(fieldId, message) {
    const wrapEl = document.getElementById(`wrap-${fieldId}`);
    const inputEl = document.getElementById(fieldId);
    const errEl = document.getElementById(`err-${fieldId}`);
    const hasErr = Boolean(message);

    if (wrapEl) {
        wrapEl.classList.toggle('input-invalid', hasErr);
    } else if (inputEl) {
        inputEl.classList.toggle('input-invalid', hasErr);
    }

    if (errEl) {
        errEl.textContent = message || '';
    }
}

export function clearStepErrors(step) {
    (STEP_ERROR_FIELDS[step] || []).forEach((id) => setFieldError(id, ''));
}

export function clearAllFieldErrors() {
    ALL_STEPS.forEach(clearStepErrors);
}

export function showFeedback(message, isError = false) {
    if (!dom.deployFeedbackEl) return;
    dom.deployFeedbackEl.textContent = message;
    dom.deployFeedbackEl.className = `feedback-banner ${isError ? 'err' : 'ok'}`;
}

export function hideFeedback() {
    if (!dom.deployFeedbackEl) return;
    dom.deployFeedbackEl.textContent = '';
    dom.deployFeedbackEl.className = 'feedback-banner hidden';
}

export function setDraftStatusText(text) {
    if (dom.draftSaveStatus) {
        dom.draftSaveStatus.textContent = text || '';
    }
}

export function showRestoreBanner(message, { mode = 'editing' } = {}) {
    if (!dom.draftRestoreBanner || !dom.draftRestoreText) return;
    const isPrompt = mode === 'prompt';
    ctx.bannerMode = isPrompt ? 'prompt' : 'editing';
    dom.draftRestoreText.textContent = message;
    dom.resumeDraftBtn?.classList.toggle('hidden', !isPrompt);
    if (dom.discardDraftBtn) {
        dom.discardDraftBtn.textContent = isPrompt ? 'Dismiss' : 'Start Fresh';
    }
    dom.draftRestoreBanner.classList.remove('hidden');
}

export function hideRestoreBanner() {
    ctx.bannerMode = 'hidden';
    dom.draftRestoreBanner?.classList.add('hidden');
    dom.resumeDraftBtn?.classList.add('hidden');
}

export function updateRoutePreview() {
    if (!dom.previewUrlEl) return;
    const slug = sanitizeSlugPreview(dom.serviceNameInput?.value || '') || 'project-slug';
    const custom = dom.customDomainInput?.value.trim().toLowerCase();
    if (custom) {
        dom.previewUrlEl.textContent = `https://${custom}`;
    } else if (state.baseDomain) {
        dom.previewUrlEl.textContent = `http://${slug}.${state.baseDomain}`;
    } else {
        dom.previewUrlEl.textContent = `/preview/${slug}/`;
    }
}

export function syncRootDirPrefixes() {
    const dir = (dom.rootDirInput?.value || '').trim().replace(/^\/+|\/+$/g, '');
    const label = dir ? `${dir}/ $` : './ $';
    (dom.prefixes || []).forEach((el) => {
        if (el) el.textContent = label;
    });
}