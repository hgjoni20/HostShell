import { state } from './state.js';
import {
    SLUG_REGEX,
    BRANCH_REGEX,
    DOMAIN_REGEX,
    ENV_KEY_REGEX,
    sanitizeSlugPreview,
    isBlockedHost,
    isValidRelPath,
    escapeHtml
} from './utils.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';

const LOCAL_DRAFT_PREFIX = 'hostshell_deploy_wizard_v1:';
const ALL_STEPS = [1, 2, 3, 4, 5];
const STATIC_STEPS = [1, 2, 3, 5];

const ENGINE_FILE_ACCEPT = {
    sqlite: '.db,.sqlite,.sqlite3,.sql',
    postgres: '.sql,.sql.gz,.dump,.backup',
    mysql: '.sql,.sql.gz'
};

const ENGINE_FILE_LABEL = {
    sqlite: 'No file attached (.db, .sqlite, .sqlite3, or .sql)',
    postgres: 'No file attached (.sql, .sql.gz, or .dump)',
    mysql: 'No file attached (.sql or .sql.gz)'
};

let form;
let draftsPanel;
let draftsGrid;
let draftRestoreBanner;
let draftRestoreText;
let discardDraftBtn;
let wizardStepper;
let stepperPill4;
let wizardHeaderHint;
let wizardReviewBox;
let wizardBackBtn;
let wizardNextBtn;
let saveDraftBtn;
let draftSaveStatus;
let submitDeployBtn;
let deployFeedbackEl;

// Step 1
let serviceNameInput;
let previewUrlEl;
let computePlanSelect;

// Step 2
let repoUrlInput;
let branchInput;

// Step 3
let step3Subtitle;
let rootDirInput;
let buildCommandInput;
let buildCommandHelp;
let publishDirRow;
let publishDirInput;
let preDeployRow;
let preDeployCommandInput;
let startCommandRow;
let startCommandInput;
let prefixes = [];

// Step 4
let dbEngineSelect;
let dbPreviewBox;
let dbConnectionUrlPreview;
let copyDbUrlBtn;
let dbSeedFileInput;
let dbSeedStatusText;
let clearDbSeedBtn;
let dbPreviewHint;
let internalPortInput;
let envListEl;
let addEnvBtn;
let toggleBulkEnvBtn;
let bulkEnvPanel;
let bulkEnvTextarea;
let cancelBulkEnvBtn;
let applyBulkEnvBtn;

// Step 5
let healthCheckRow;
let healthCheckPathInput;
let customDomainInput;

// Callbacks
let refreshProjectsList = async () => {};
let openProjectView = async () => {};
let navigateToView = () => {};

// Wizard & Draft runtime state
let currentStep = 1;
let activeProjectDraftId = null;
let isDirty = false;
let lastServerSavedSignature = '';
let dbPreviewRequestSeq = 0;
let isFetchingDbPreview = false;
let isUploadingDbSeed = false;

let activeDbDraft = {
    id: null,
    engine: '',
    dbName: '',
    connectionUrl: '',
    expiresAt: null,
    seedFileName: null
};

function getLocalStorageKey() {
    const email = state.currentUser?.email || 'anon';
    return `${LOCAL_DRAFT_PREFIX}${email.toLowerCase()}`;
}

function isStaticSelected() {
    return computePlanSelect?.value === 'static';
}

function getActiveSteps() {
    return isStaticSelected() ? STATIC_STEPS : ALL_STEPS;
}

function setFieldError(fieldId, message) {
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

function clearStepErrors(step) {
    const map = {
        1: ['serviceName', 'computePlan'],
        2: ['repoUrl', 'branch'],
        3: ['rootDir', 'buildCommand', 'publishDir', 'preDeployCommand', 'startCommand'],
        4: ['dbEngineSelect', 'dbDraft', 'internalPort', 'environment'],
        5: ['healthCheckPath', 'customDomain']
    };
    (map[step] || []).forEach((id) => setFieldError(id, ''));
}

function clearAllFieldErrors() {
    ALL_STEPS.forEach(clearStepErrors);
}

function showFeedback(message, isError = false) {
    if (!deployFeedbackEl) return;
    deployFeedbackEl.textContent = message;
    deployFeedbackEl.className = `feedback-banner ${isError ? 'err' : 'ok'}`;
}

export function hideFeedback() {
    if (!deployFeedbackEl) return;
    deployFeedbackEl.textContent = '';
    deployFeedbackEl.className = 'feedback-banner hidden';
}

function setDraftStatusText(text) {
    if (draftSaveStatus) {
        draftSaveStatus.textContent = text || '';
    }
}

function showRestoreBanner(message) {
    if (!draftRestoreBanner || !draftRestoreText) return;
    draftRestoreText.textContent = message;
    draftRestoreBanner.classList.remove('hidden');
}

function hideRestoreBanner() {
    draftRestoreBanner?.classList.add('hidden');
}

export function updateRoutePreview() {
    if (!previewUrlEl) return;
    const slug = sanitizeSlugPreview(serviceNameInput?.value || '') || 'project-slug';
    const custom = customDomainInput?.value.trim().toLowerCase();
    if (custom) {
        previewUrlEl.textContent = `https://${custom}`;
    } else if (state.baseDomain) {
        previewUrlEl.textContent = `http://${slug}.${state.baseDomain}`;
    } else {
        previewUrlEl.textContent = `/preview/${slug}/`;
    }
}

function syncRootDirPrefixes() {
    const dir = (rootDirInput?.value || '').trim().replace(/^\/+|\/+$/g, '');
    const label = dir ? `${dir}/ $` : './ $';
    prefixes.forEach((el) => {
        if (el) el.textContent = label;
    });
}

function setDbPreviewVisible(visible) {
    if (!dbPreviewBox) return;
    dbPreviewBox.classList.toggle('hidden', !visible);
    dbPreviewBox.style.display = visible ? 'flex' : 'none';
}

function resetSeedFileUI(engine = '') {
    isUploadingDbSeed = false;
    activeDbDraft.seedFileName = null;
    if (dbSeedFileInput) {
        dbSeedFileInput.value = '';
        dbSeedFileInput.accept = ENGINE_FILE_ACCEPT[engine] || '.db,.sqlite,.sqlite3,.sql,.sql.gz,.dump,.backup';
    }
    if (dbSeedStatusText) {
        dbSeedStatusText.textContent = ENGINE_FILE_LABEL[engine] || 'No file attached (creates fresh database)';
    }
    if (clearDbSeedBtn) {
        clearDbSeedBtn.classList.add('hidden');
    }
}

function resetDbDraftUI(setSelectToNone = true) {
    dbPreviewRequestSeq++;
    isFetchingDbPreview = false;
    activeDbDraft = { id: null, engine: '', dbName: '', connectionUrl: '', expiresAt: null, seedFileName: null };
    if (setSelectToNone && dbEngineSelect) {
        dbEngineSelect.value = 'none';
        dbEngineSelect.classList.remove('input-invalid');
    }
    if (dbConnectionUrlPreview) dbConnectionUrlPreview.value = '';
    if (dbPreviewHint) dbPreviewHint.textContent = '';
    if (copyDbUrlBtn) {
        copyDbUrlBtn.disabled = true;
        copyDbUrlBtn.textContent = 'Copy';
    }
    resetSeedFileUI('');
    setDbPreviewVisible(false);
    setFieldError('dbDraft', '');
}

async function handleDbEngineSelection(engine, options = {}) {
    const seq = ++dbPreviewRequestSeq;
    setFieldError('dbDraft', '');
    dbEngineSelect?.classList.remove('input-invalid');

    if (!engine || engine === 'none') {
        resetDbDraftUI(false);
        if (!options.silentPersist) persistLocalDraft();
        return;
    }

    activeDbDraft = { id: null, engine, dbName: '', connectionUrl: '', expiresAt: null, seedFileName: null };
    resetSeedFileUI(engine);
    isFetchingDbPreview = true;
    setDbPreviewVisible(true);
    dbConnectionUrlPreview.value = 'Generating unique database path...';
    copyDbUrlBtn.disabled = true;
    if (dbSeedFileInput) dbSeedFileInput.disabled = true;
    dbPreviewHint.textContent = '';

    const candidateServiceName = sanitizeSlugPreview(serviceNameInput?.value || '');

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
        if (seq !== dbPreviewRequestSeq) return;

        const data = await parseJsonSafe(res);
        if (!res.ok || !data.draftId || !data.connectionUrl) {
            setDbPreviewVisible(false);
            dbConnectionUrlPreview.value = '';
            setFieldError('dbDraft', data.error || `Failed to generate database path (HTTP ${res.status}).`);
            return;
        }

        activeDbDraft = {
            id: data.draftId,
            engine: data.engine || engine,
            dbName: data.dbName || '',
            connectionUrl: data.connectionUrl,
            expiresAt: data.expiresAt || null,
            seedFileName: null
        };

        dbConnectionUrlPreview.value = activeDbDraft.connectionUrl;
        copyDbUrlBtn.disabled = false;
        if (dbSeedFileInput) dbSeedFileInput.disabled = false;

        if (activeDbDraft.engine === 'sqlite') {
            dbPreviewHint.textContent =
                'Unique SQLite file path ready. Copy this path and add it to your ENV Variables below (e.g. DB_PATH or DATABASE_URL).';
        } else {
            const dbLabel = activeDbDraft.dbName ? ` (${activeDbDraft.dbName})` : '';
            dbPreviewHint.textContent =
                `Unique ${activeDbDraft.engine.toUpperCase()} database${dbLabel} ready to provision on deploy. Copy the full connection string and split or assign it in ENV Variables below.`;
        }

        if (!options.silentPersist) persistLocalDraft();
    } catch (err) {
        if (seq !== dbPreviewRequestSeq) return;
        setDbPreviewVisible(false);
        dbConnectionUrlPreview.value = '';
        setFieldError('dbDraft', `Network error generating database path: ${err.message}`);
    } finally {
        if (seq === dbPreviewRequestSeq) {
            isFetchingDbPreview = false;
        }
    }
}

async function handleSeedFileUpload(file) {
    if (!file) return;
    setFieldError('dbDraft', '');

    if (!activeDbDraft.id) {
        setFieldError('dbDraft', 'Select a database engine first before attaching a file.');
        return;
    }

    const draftIdAtStart = activeDbDraft.id;
    const engineAtStart = activeDbDraft.engine;
    isUploadingDbSeed = true;
    dbSeedStatusText.textContent = `Uploading & validating "${file.name}"...`;
    clearDbSeedBtn.classList.add('hidden');

    try {
        const res = await fetch(`/api/databases/drafts/${encodeURIComponent(draftIdAtStart)}/seed`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                'Content-Type': 'application/octet-stream',
                'X-File-Name': encodeURIComponent(file.name)
            },
            body: file
        });
        if (handleUnauthorized(res)) return;
        if (activeDbDraft.id !== draftIdAtStart) return;

        const data = await parseJsonSafe(res);
        if (!res.ok) {
            resetSeedFileUI(engineAtStart);
            setFieldError('dbDraft', data.error || `Failed to upload database file (HTTP ${res.status}).`);
            return;
        }

        activeDbDraft.seedFileName = data.fileName || file.name;
        const sizeKb = Math.max(1, Math.round((data.sizeBytes || file.size || 0) / 1024));
        dbSeedStatusText.textContent = `Attached: ${activeDbDraft.seedFileName} (${sizeKb} KB) — ready to import on deploy`;
        clearDbSeedBtn.classList.remove('hidden');
        persistLocalDraft();
    } catch (err) {
        if (activeDbDraft.id !== draftIdAtStart) return;
        resetSeedFileUI(engineAtStart);
        setFieldError('dbDraft', `Upload failed: ${err.message}`);
    } finally {
        if (activeDbDraft.id === draftIdAtStart) {
            isUploadingDbSeed = false;
        }
    }
}

function createEnvRowElement(key = '', val = '') {
    const row = document.createElement('div');
    row.className = 'env-row';
    row.innerHTML = `
        <input type="text" placeholder="KEY (e.g. DATABASE_URL)" class="env-key" value="${escapeHtml(key)}" maxlength="128" autocomplete="off">
        <input type="text" placeholder="VALUE" class="env-val" value="${escapeHtml(val)}" autocomplete="off">
        <button type="button" class="btn-icon-remove" title="Remove">✕</button>
    `;
    return row;
}

function getEnvRowsArray() {
    if (!envListEl) return [];
    const list = [];
    envListEl.querySelectorAll('.env-row').forEach((row) => {
        const key = row.querySelector('.env-key')?.value.trim() || '';
        const val = row.querySelector('.env-val')?.value.trim() || '';
        if (key || val) {
            list.push({ key, val });
        }
    });
    return list;
}

function setEnvRowsArray(entries = []) {
    if (!envListEl) return;
    envListEl.innerHTML = '';
    if (!Array.isArray(entries) || entries.length === 0) {
        envListEl.appendChild(createEnvRowElement('NODE_ENV', 'production'));
        return;
    }
    entries.forEach(({ key, val }) => {
        envListEl.appendChild(createEnvRowElement(key || '', val || ''));
    });
}

function parseBulkEnvText(rawText) {
    const parsed = [];
    String(rawText || '').split(/\r?\n/).forEach((line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return;
        const cleanLine = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
        const eqIdx = cleanLine.indexOf('=');
        if (eqIdx === -1) return;
        const key = cleanLine.slice(0, eqIdx).trim();
        let val = cleanLine.slice(eqIdx + 1).trim();
        if (
            (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
            (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
        ) {
            val = val.slice(1, -1);
        }
        if (key) parsed.push({ key, val });
    });
    return parsed;
}

function collectWizardSnapshot() {
    const isStatic = isStaticSelected();
    return {
        draftId: activeProjectDraftId,
        currentStep,
        serviceName: serviceNameInput?.value.trim() || '',
        computePlan: computePlanSelect?.value || 'standard',
        repoUrl: repoUrlInput?.value.trim() || '',
        branch: branchInput?.value.trim() || 'main',
        rootDir: rootDirInput?.value.trim() || '',
        buildCommand: buildCommandInput?.value.trim() || '',
        publishDir: publishDirInput?.value.trim() || '.',
        preDeployCommand: isStatic ? '' : (preDeployCommandInput?.value.trim() || ''),
        startCommand: isStatic ? '' : (startCommandInput?.value.trim() || ''),
        dbEngine: isStatic ? 'none' : (dbEngineSelect?.value || 'none'),
        dbDraft: isStatic || (dbEngineSelect?.value || 'none') === 'none' ? null : { ...activeDbDraft },
        internalPort: isStatic ? 80 : (internalPortInput?.value || '3000'),
        envEntries: isStatic ? [] : getEnvRowsArray(),
        healthCheckPath: isStatic ? '/' : (healthCheckPathInput?.value.trim() || '/'),
        customDomain: customDomainInput?.value.trim().toLowerCase() || '',
        updatedAt: new Date().toISOString()
    };
}

function hasMeaningfulDraftData(snapshot) {
    if (!snapshot) return false;
    return Boolean(
        snapshot.serviceName ||
        snapshot.repoUrl ||
        snapshot.customDomain ||
        snapshot.rootDir ||
        (snapshot.dbEngine && snapshot.dbEngine !== 'none')
    );
}

function persistLocalDraft() {
    if (!state.currentUser) return;
    isDirty = true;
    setDraftStatusText('Unsaved local changes');
    try {
        const snap = collectWizardSnapshot();
        localStorage.setItem(getLocalStorageKey(), JSON.stringify(snap));
    } catch (_) {
        // Ignore storage quota issues
    }
}

function clearLocalDraftStorage() {
    try {
        localStorage.removeItem(getLocalStorageKey());
    } catch (_) {
        // Ignore
    }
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

export function syncWorkloadModeUI(options = {}) {
    const isStatic = isStaticSelected();

    // Step 3 fields
    publishDirRow?.classList.toggle('hidden', !isStatic);
    preDeployRow?.classList.toggle('hidden', isStatic);
    startCommandRow?.classList.toggle('hidden', isStatic);

    if (step3Subtitle) {
        step3Subtitle.textContent = isStatic
            ? 'Configure working folder, optional build step, and static publish directory'
            : 'Configure directory, build step, and container startup command';
    }

    if (startCommandInput) {
        startCommandInput.required = !isStatic;
    }

    // Step 4 pill completely hidden for static sites
    stepperPill4?.classList.toggle('hidden', isStatic);

    // Step 5 healthcheck hidden for static sites
    healthCheckRow?.classList.toggle('hidden', isStatic);

    if (isStatic) {
        resetDbDraftUI(true);
        if (buildCommandHelp) {
            buildCommandHelp.innerHTML = 'Optional static build step (e.g. <code>npm install && npm run build</code>). Leave blank for plain HTML/CSS/JS.';
        }
        if (!options.preserveValues && buildCommandInput && buildCommandInput.value.trim() === 'npm install') {
            buildCommandInput.value = '';
        }
        if (currentStep === 4) {
            currentStep = 3;
        }
    } else {
        if (buildCommandHelp) {
            buildCommandHelp.innerHTML = 'Executed during image build (e.g. <code>npm install</code> or <code>npm run build</code>). If your repo includes a <code>Dockerfile</code>, it takes priority.';
        }
        if (!options.preserveValues && buildCommandInput && buildCommandInput.value.trim() === '') {
            buildCommandInput.value = 'npm install';
        }
    }

    renderWizardStep();
}

function renderReviewSummary() {
    if (!wizardReviewBox) return;
    const snap = collectWizardSnapshot();
    const isStatic = snap.computePlan === 'static';
    const items = [
        ['Project', snap.serviceName || '—'],
        ['Tier', snap.computePlan],
        ['Repository', snap.repoUrl || '—'],
        ['Branch', snap.branch || 'main'],
        ['Build', snap.buildCommand || '(none)'],
        isStatic
            ? ['Publish Dir', snap.publishDir || '.']
            : ['Entrypoint', snap.startCommand || '—'],
        ...(!isStatic ? [
            ['Database', snap.dbEngine === 'none' ? 'None' : `${snap.dbEngine.toUpperCase()}${snap.dbDraft?.dbName ? ` (${snap.dbDraft.dbName})` : ''}`],
            ['Port', String(snap.internalPort || 3000)],
            ['ENV Vars', `${snap.envEntries.filter((e) => e.key).length} defined`],
            ['Healthcheck', snap.healthCheckPath || '/']
        ] : []),
        ['Custom Domain', snap.customDomain || '(auto preview)']
    ];

    wizardReviewBox.innerHTML = `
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

function renderWizardStep() {
    const activeSteps = getActiveSteps();
    if (!activeSteps.includes(currentStep)) {
        currentStep = activeSteps[0];
    }

    const stepIndex = activeSteps.indexOf(currentStep);
    const isFirst = stepIndex === 0;
    const isLast = stepIndex === activeSteps.length - 1;

    ALL_STEPS.forEach((stepNum) => {
        const section = document.getElementById(`wizardStep-${stepNum}`);
        if (section) {
            section.classList.toggle('hidden', stepNum !== currentStep);
        }
    });

    if (wizardStepper) {
        wizardStepper.querySelectorAll('.wizard-step-pill[data-step-nav]').forEach((pill) => {
            const pillStep = Number(pill.dataset.stepNav);
            const activeIdx = activeSteps.indexOf(pillStep);
            const displayNumEl = pill.querySelector('.step-num');
            if (displayNumEl && activeIdx !== -1) {
                displayNumEl.textContent = String(activeIdx + 1);
            }
            pill.classList.toggle('active', pillStep === currentStep);
            pill.classList.toggle('completed', activeIdx !== -1 && activeIdx < stepIndex);
        });
    }

    if (wizardHeaderHint) {
        wizardHeaderHint.textContent = `Step ${stepIndex + 1} of ${activeSteps.length}`;
    }

    wizardBackBtn?.classList.toggle('hidden', isFirst);
    wizardNextBtn?.classList.toggle('hidden', isLast);
    submitDeployBtn?.classList.toggle('hidden', !isLast);

    if (isLast) {
        renderReviewSummary();
    }
}

function validateStep(step) {
    clearStepErrors(step);
    const isStatic = isStaticSelected();
    let valid = true;

    const fail = (fieldId, msg) => {
        setFieldError(fieldId, msg);
        valid = false;
    };

    if (step === 1) {
        const rawName = serviceNameInput.value.trim();
        if (!SLUG_REGEX.test(rawName)) {
            fail('serviceName', 'Use 2–50 lowercase letters (a-z), digits, and hyphens only (no spaces or leading/trailing "-").');
        }
        if (!computePlanSelect.value) {
            fail('computePlan', 'Select a compute tier or Static Website.');
        }
    }

    if (step === 2) {
        const repoUrl = repoUrlInput.value.trim();
        let parsedUrl = null;
        try {
            parsedUrl = new URL(repoUrl);
        } catch (_) {
            parsedUrl = null;
        }
        if (
            !parsedUrl ||
            parsedUrl.protocol !== 'https:' ||
            repoUrl.length > 500 ||
            /[\r\n\0]/.test(repoUrl) ||
            repoUrl.startsWith('-') ||
            isBlockedHost(parsedUrl.hostname)
        ) {
            fail('repoUrl', 'Enter a valid public HTTPS repository URL (localhost and private IPs are blocked).');
        }

        const branch = branchInput.value.trim() || 'main';
        if (
            !BRANCH_REGEX.test(branch) ||
            branch.startsWith('-') ||
            branch.startsWith('/') ||
            branch.endsWith('/') ||
            branch.endsWith('.lock') ||
            branch.includes('..') ||
            branch.includes('//')
        ) {
            fail('branch', 'Invalid Git branch name.');
        }
    }

    if (step === 3) {
        const rootDir = rootDirInput.value.trim();
        if (!isValidRelPath(rootDir, false)) {
            fail('rootDir', 'Must be a safe relative path without "..", "\\", or leading "/".');
        }

        const buildCommand = buildCommandInput.value.trim();
        if (buildCommand.length > 500 || /[\r\n\0]/.test(buildCommand)) {
            fail('buildCommand', 'Build command must be a single line (max 500 characters).');
        }

        if (isStatic) {
            const publishDir = publishDirInput.value.trim() || '.';
            if (!isValidRelPath(publishDir, true)) {
                fail('publishDir', 'Enter a valid relative directory (e.g. ".", "dist", or "public").');
            }
        } else {
            const preDeployCommand = preDeployCommandInput.value.trim();
            if (preDeployCommand.length > 500 || /[\r\n\0]/.test(preDeployCommand)) {
                fail('preDeployCommand', 'Pre-launch hook must be a single line (max 500 characters).');
            }

            const startCommand = startCommandInput.value.trim();
            if (!startCommand || startCommand.length > 500 || /[\r\n\0]/.test(startCommand)) {
                fail('startCommand', 'Entrypoint command is required and must be a single line.');
            }
        }
    }

    if (step === 4 && !isStatic) {
        const selectedEngine = dbEngineSelect?.value || 'none';
        if (selectedEngine !== 'none') {
            if (isFetchingDbPreview) {
                fail('dbDraft', 'Please wait for the database path to finish generating.');
            } else if (isUploadingDbSeed) {
                fail('dbDraft', 'Please wait for the database file upload to finish.');
            } else if (!activeDbDraft.id) {
                dbEngineSelect?.classList.add('input-invalid');
                fail('dbDraft', 'Database path was not generated. Please reselect the database engine.');
            }
        }

        const internalPort = Number(internalPortInput.value);
        if (!Number.isInteger(internalPort) || internalPort < 80 || internalPort > 65535) {
            fail('internalPort', 'App port must be an integer between 80 and 65535.');
        }

        const rows = envListEl.querySelectorAll('.env-row');
        for (const row of rows) {
            const key = row.querySelector('.env-key').value.trim();
            const val = row.querySelector('.env-val').value.trim();
            if (!key && !val) continue;
            if (!ENV_KEY_REGEX.test(key)) {
                fail('environment', `Invalid environment key "${key}". Use letters, numbers, and underscores only.`);
                break;
            }
            if (key === 'PORT') {
                fail('environment', 'PORT is configured via "App Port" above — remove duplicate PORT from ENV Variables.');
                break;
            }
            if (val.length > 4096 || val.includes('\0')) {
                fail('environment', `Invalid value for environment variable "${key}".`);
                break;
            }
        }
    }

    if (step === 5) {
        if (!isStatic) {
            const hc = (healthCheckPathInput?.value || '/').trim() || '/';
            if (!hc.startsWith('/') || hc.length > 200 || /[\s\r\n\0]/.test(hc)) {
                fail('healthCheckPath', 'Healthcheck endpoint must start with "/" and contain no spaces.');
            }
        }

        const customDomain = customDomainInput.value.trim().toLowerCase();
        if (customDomain && !DOMAIN_REGEX.test(customDomain)) {
            fail('customDomain', 'Enter a valid domain hostname (e.g. app.example.com) or leave empty.');
        }
    }

    return valid;
}

function buildFinalDeployPayload() {
    const activeSteps = getActiveSteps();
    for (const stepNum of activeSteps) {
        if (!validateStep(stepNum)) {
            currentStep = stepNum;
            renderWizardStep();
            return null;
        }
    }

    const isStatic = isStaticSelected();
    const rawName = serviceNameInput.value.trim();
    const selectedEngine = isStatic ? 'none' : (dbEngineSelect?.value || 'none');

    const envVars = {};
    if (!isStatic) {
        envListEl.querySelectorAll('.env-row').forEach((row) => {
            const key = row.querySelector('.env-key').value.trim();
            const val = row.querySelector('.env-val').value.trim();
            if (key) envVars[key] = val;
        });
    }

    return {
        serviceName: rawName,
        payload: {
            general: {
                name: rawName,
                computePlan: computePlanSelect.value
            },
            build: {
                repoUrl: repoUrlInput.value.trim(),
                branch: branchInput.value.trim() || 'main',
                rootDirectory: rootDirInput.value.trim(),
                buildCommand: buildCommandInput.value.trim(),
                ...(isStatic ? { publishDirectory: publishDirInput.value.trim() || '.' } : {})
            },
            deploy: {
                preDeployCommand: isStatic ? '' : preDeployCommandInput.value.trim(),
                startCommand: isStatic ? '' : startCommandInput.value.trim(),
                healthCheckPath: isStatic ? '/' : ((healthCheckPathInput?.value || '/').trim() || '/')
            },
            environment: envVars,
            networking: {
                internalPort: isStatic ? 80 : Number(internalPortInput.value),
                customDomain: customDomainInput.value.trim().toLowerCase()
            },
            operations: {
                maintenanceMode: false
            },
            ...(!isStatic && selectedEngine !== 'none' && activeDbDraft.id ? { databaseDraftId: activeDbDraft.id } : {}),
            ...(activeProjectDraftId ? { projectDraftId: activeProjectDraftId } : {})
        }
    };
}

function applySnapshotToForm(snap) {
    if (!snap || typeof snap !== 'object') return;
    clearAllFieldErrors();
    hideFeedback();

    activeProjectDraftId = snap.draftId || snap.id || null;
    if (serviceNameInput) serviceNameInput.value = snap.serviceName || '';
    if (computePlanSelect) computePlanSelect.value = snap.computePlan || 'standard';
    if (repoUrlInput) repoUrlInput.value = snap.repoUrl || '';
    if (branchInput) branchInput.value = snap.branch || 'main';
    if (rootDirInput) rootDirInput.value = snap.rootDir || '';
    if (buildCommandInput) buildCommandInput.value = snap.buildCommand ?? (snap.computePlan === 'static' ? '' : 'npm install');
    if (publishDirInput) publishDirInput.value = snap.publishDir || '.';
    if (preDeployCommandInput) preDeployCommandInput.value = snap.preDeployCommand || '';
    if (startCommandInput) startCommandInput.value = snap.startCommand || 'node server.js';
    if (internalPortInput) internalPortInput.value = snap.internalPort || 3000;
    if (healthCheckPathInput) healthCheckPathInput.value = snap.healthCheckPath || '/';
    if (customDomainInput) customDomainInput.value = snap.customDomain || '';

    setEnvRowsArray(snap.envEntries || []);
    syncRootDirPrefixes();
    updateRoutePreview();

    const isStatic = (snap.computePlan || 'standard') === 'static';
    if (!isStatic && snap.dbEngine && snap.dbEngine !== 'none') {
        if (dbEngineSelect) dbEngineSelect.value = snap.dbEngine;
        const savedDb = snap.dbDraft;
        const isExpired = savedDb?.expiresAt && new Date(savedDb.expiresAt).getTime() <= Date.now();
        if (savedDb && savedDb.id && savedDb.connectionUrl && !isExpired) {
            activeDbDraft = { ...savedDb };
            setDbPreviewVisible(true);
            dbConnectionUrlPreview.value = activeDbDraft.connectionUrl;
            copyDbUrlBtn.disabled = false;
            if (dbSeedFileInput) {
                dbSeedFileInput.disabled = false;
                dbSeedFileInput.accept = ENGINE_FILE_ACCEPT[activeDbDraft.engine] || '.db,.sqlite,.sqlite3,.sql,.sql.gz,.dump,.backup';
            }
            if (activeDbDraft.seedFileName) {
                dbSeedStatusText.textContent = `Attached: ${activeDbDraft.seedFileName} — ready to import on deploy`;
                clearDbSeedBtn.classList.remove('hidden');
            } else {
                resetSeedFileUI(activeDbDraft.engine);
            }
        } else {
            handleDbEngineSelection(snap.dbEngine, { silentPersist: true });
        }
    } else {
        resetDbDraftUI(true);
    }

    const activeSteps = isStatic ? STATIC_STEPS : ALL_STEPS;
    currentStep = activeSteps.includes(Number(snap.currentStep)) ? Number(snap.currentStep) : activeSteps[0];
    syncWorkloadModeUI({ preserveValues: true });
    isDirty = false;
}

export function resetWizardState({ clearStorage = true } = {}) {
    activeProjectDraftId = null;
    currentStep = 1;
    isDirty = false;
    lastServerSavedSignature = '';

    clearAllFieldErrors();
    hideFeedback();
    hideRestoreBanner();
    setDraftStatusText('');

    if (form) form.reset();
    if (computePlanSelect) computePlanSelect.value = 'standard';
    if (branchInput) branchInput.value = 'main';
    if (buildCommandInput) buildCommandInput.value = 'npm install';
    if (publishDirInput) publishDirInput.value = '.';
    if (startCommandInput) startCommandInput.value = 'node server.js';
    if (internalPortInput) internalPortInput.value = '3000';
    if (healthCheckPathInput) healthCheckPathInput.value = '/';

    setEnvRowsArray([{ key: 'NODE_ENV', val: 'production' }]);
    bulkEnvPanel?.classList.add('hidden');
    resetDbDraftUI(true);
    syncRootDirPrefixes();
    updateRoutePreview();
    syncWorkloadModeUI({ preserveValues: true });

    if (clearStorage) {
        clearLocalDraftStorage();
    }
}

export function openNewProjectWizard(draftRecord = null) {
    hideFeedback();

    if (draftRecord && draftRecord.payload) {
        const snap = {
            ...draftRecord.payload,
            draftId: draftRecord.id,
            currentStep: draftRecord.currentStep || draftRecord.payload.currentStep || 1
        };
        applySnapshotToForm(snap);
        lastServerSavedSignature = JSON.stringify({
            serviceName: snap.serviceName,
            currentStep: snap.currentStep,
            payload: snap
        });
        showRestoreBanner(`Editing saved draft "${snap.serviceName || 'Untitled'}" (Step ${getActiveSteps().indexOf(currentStep) + 1}/${getActiveSteps().length}).`);
        return;
    }

    const localSnap = readLocalDraftStorage();
    if (localSnap && hasMeaningfulDraftData(localSnap)) {
        applySnapshotToForm(localSnap);
        showRestoreBanner(`Restored unfinished configuration${localSnap.serviceName ? ` for "${localSnap.serviceName}"` : ''}.`);
    } else {
        resetWizardState({ clearStorage: false });
    }
}

async function saveDraftToServer({ silent = false, keepalive = false } = {}) {
    if (!state.currentUser) return false;
    const snap = collectWizardSnapshot();
    if (!hasMeaningfulDraftData(snap)) {
        if (!silent) {
            showFeedback('Enter at least a Project Name or Git URL before saving a draft.', true);
        }
        return false;
    }

    const bodyObj = {
        id: activeProjectDraftId || undefined,
        serviceName: snap.serviceName || 'untitled-draft',
        currentStep: snap.currentStep,
        payload: snap
    };
    const signature = JSON.stringify(bodyObj);
    if (silent && signature === lastServerSavedSignature) {
        return true;
    }

    if (!silent && saveDraftBtn) {
        saveDraftBtn.disabled = true;
        saveDraftBtn.textContent = 'Saving...';
    }

    try {
        const res = await fetch('/api/drafts', {
            method: 'POST',
            credentials: 'same-origin',
            keepalive,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyObj)
        });
        if (keepalive) {
            lastServerSavedSignature = signature;
            return true;
        }
        if (handleUnauthorized(res)) return false;

        // Graceful fallback if backend /api/drafts is not wired yet
        if (res.status === 404) {
            persistLocalDraft();
            if (!silent) {
                setDraftStatusText('Saved locally (waiting for backend /api/drafts)');
            }
            return false;
        }

        const data = await parseJsonSafe(res);
        if (!res.ok) {
            if (!silent) showFeedback(data.error || `Failed to save draft (HTTP ${res.status}).`, true);
            return false;
        }

        if (data.draft?.id) {
            activeProjectDraftId = data.draft.id;
            snap.draftId = activeProjectDraftId;
            try {
                localStorage.setItem(getLocalStorageKey(), JSON.stringify(snap));
            } catch (_) {}
        }

        isDirty = false;
        lastServerSavedSignature = JSON.stringify({
            id: activeProjectDraftId || undefined,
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
        if (!silent) {
            showFeedback(`Could not save draft: ${err.message}`, true);
        }
        return false;
    } finally {
        if (!silent && saveDraftBtn) {
            saveDraftBtn.disabled = false;
            saveDraftBtn.textContent = 'Save Draft';
        }
    }
}

async function deleteServerDraft(draftId) {
    if (!draftId) return;
    try {
        const res = await fetch(`/api/drafts/${encodeURIComponent(draftId)}`, {
            method: 'DELETE',
            credentials: 'same-origin'
        });
        if (handleUnauthorized(res)) return;
    } catch (_) {
        // Ignore silent delete errors
    }
}

export function renderDraftsGrid() {
    if (!draftsPanel || !draftsGrid) return;
    const drafts = state.cachedDrafts || [];
    if (!drafts.length) {
        draftsPanel.classList.add('hidden');
        draftsGrid.innerHTML = '';
        return;
    }

    draftsPanel.classList.remove('hidden');
    draftsGrid.innerHTML = drafts.map((d) => {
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
            state.cachedDrafts = [];
            renderDraftsGrid();
            return;
        }
        const data = await parseJsonSafe(res);
        if (res.ok && Array.isArray(data.drafts)) {
            state.cachedDrafts = data.drafts;
            renderDraftsGrid();
        }
    } catch (_) {
        // Keep UI non-blocking if drafts endpoint is unreachable
    }
}

export function clearDraftsOnLogout() {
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

    if (isDirty) {
        saveDraftToServer({ silent: true, keepalive: true });
    }
}

export function initDeployFormModule(callbacks = {}) {
    form = document.getElementById('paas-deploy-form');
    draftsPanel = document.getElementById('draftsPanel');
    draftsGrid = document.getElementById('draftsGrid');
    draftRestoreBanner = document.getElementById('draftRestoreBanner');
    draftRestoreText = document.getElementById('draftRestoreText');
    discardDraftBtn = document.getElementById('discardDraftBtn');
    wizardStepper = document.getElementById('wizardStepper');
    stepperPill4 = document.getElementById('stepperPill-4');
    wizardHeaderHint = document.getElementById('wizardHeaderHint');
    wizardReviewBox = document.getElementById('wizardReviewBox');
    wizardBackBtn = document.getElementById('wizardBackBtn');
    wizardNextBtn = document.getElementById('wizardNextBtn');
    saveDraftBtn = document.getElementById('saveDraftBtn');
    draftSaveStatus = document.getElementById('draftSaveStatus');
    submitDeployBtn = document.getElementById('submitDeployBtn');
    deployFeedbackEl = document.getElementById('deployFeedback');

    serviceNameInput = document.getElementById('serviceName');
    previewUrlEl = document.getElementById('previewUrl');
    computePlanSelect = document.getElementById('computePlan');
    repoUrlInput = document.getElementById('repoUrl');
    branchInput = document.getElementById('branch');
    step3Subtitle = document.getElementById('step3Subtitle');
    rootDirInput = document.getElementById('rootDir');
    buildCommandInput = document.getElementById('buildCommand');
    buildCommandHelp = document.getElementById('buildCommandHelp');
    publishDirRow = document.getElementById('publishDirRow');
    publishDirInput = document.getElementById('publishDir');
    preDeployRow = document.getElementById('preDeployRow');
    preDeployCommandInput = document.getElementById('preDeployCommand');
    startCommandRow = document.getElementById('startCommandRow');
    startCommandInput = document.getElementById('startCommand');
    dbEngineSelect = document.getElementById('dbEngineSelect');
    dbPreviewBox = document.getElementById('dbPreviewBox');
    dbConnectionUrlPreview = document.getElementById('dbConnectionUrlPreview');
    copyDbUrlBtn = document.getElementById('copyDbUrlBtn');
    dbSeedFileInput = document.getElementById('dbSeedFileInput');
    dbSeedStatusText = document.getElementById('dbSeedStatusText');
    clearDbSeedBtn = document.getElementById('clearDbSeedBtn');
    dbPreviewHint = document.getElementById('dbPreviewHint');
    internalPortInput = document.getElementById('internalPort');
    envListEl = document.getElementById('env-list');
    addEnvBtn = document.getElementById('add-env-btn');
    toggleBulkEnvBtn = document.getElementById('toggleBulkEnvBtn');
    bulkEnvPanel = document.getElementById('bulkEnvPanel');
    bulkEnvTextarea = document.getElementById('bulkEnvTextarea');
    cancelBulkEnvBtn = document.getElementById('cancelBulkEnvBtn');
    applyBulkEnvBtn = document.getElementById('applyBulkEnvBtn');
    healthCheckRow = document.getElementById('healthCheckRow');
    healthCheckPathInput = document.getElementById('healthCheckPath');
    customDomainInput = document.getElementById('customDomain');

    prefixes = [
        document.getElementById('buildPrefix'),
        document.getElementById('preDeployPrefix'),
        document.getElementById('startPrefix')
    ];

    refreshProjectsList = callbacks.fetchProjects || (async () => {});
    openProjectView = callbacks.openProjectDetail || (async () => {});
    navigateToView = callbacks.navigateTo || (() => {});

    resetWizardState({ clearStorage: false });

    // Wizard navigation: Next / Back / Stepper pills
    wizardNextBtn?.addEventListener('click', () => {
        hideFeedback();
        if (!validateStep(currentStep)) return;
        const activeSteps = getActiveSteps();
        const idx = activeSteps.indexOf(currentStep);
        if (idx >= 0 && idx < activeSteps.length - 1) {
            currentStep = activeSteps[idx + 1];
            renderWizardStep();
            persistLocalDraft();
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
    });

    wizardBackBtn?.addEventListener('click', () => {
        hideFeedback();
        const activeSteps = getActiveSteps();
        const idx = activeSteps.indexOf(currentStep);
        if (idx > 0) {
            currentStep = activeSteps[idx - 1];
            renderWizardStep();
            persistLocalDraft();
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
    });

    wizardStepper?.addEventListener('click', (e) => {
        const pill = e.target.closest('.wizard-step-pill[data-step-nav]');
        if (!pill || pill.classList.contains('hidden')) return;
        const targetStep = Number(pill.dataset.stepNav);
        const activeSteps = getActiveSteps();
        const currentIdx = activeSteps.indexOf(currentStep);
        const targetIdx = activeSteps.indexOf(targetStep);
        if (targetIdx === -1 || targetStep === currentStep) return;

        // Validate intermediate steps when jumping forward
        if (targetIdx > currentIdx) {
            for (let i = currentIdx; i < targetIdx; i++) {
                if (!validateStep(activeSteps[i])) {
                    currentStep = activeSteps[i];
                    renderWizardStep();
                    return;
                }
            }
        }

        hideFeedback();
        currentStep = targetStep;
        renderWizardStep();
        persistLocalDraft();
    });

    // Save Draft / Discard buttons
    saveDraftBtn?.addEventListener('click', () => {
        hideFeedback();
        saveDraftToServer({ silent: false });
    });

    discardDraftBtn?.addEventListener('click', async () => {
        const draftToRemove = activeProjectDraftId;
        resetWizardState({ clearStorage: true });
        if (draftToRemove) {
            await deleteServerDraft(draftToRemove);
            await loadSavedDrafts();
        }
    });

    // Dashboard Draft cards actions (Continue / Delete)
    draftsGrid?.addEventListener('click', async (e) => {
        const resumeBtn = e.target.closest('button[data-resume-draft]');
        if (resumeBtn) {
            const draft = state.cachedDrafts.find((d) => d.id === resumeBtn.dataset.resumeDraft);
            if (draft) {
                navigateToView('newProject', 'New Project');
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
            if (activeProjectDraftId === id) {
                resetWizardState({ clearStorage: true });
            }
            await loadSavedDrafts();
        }
    });

    // Field bindings + live local auto-save
    serviceNameInput?.addEventListener('input', () => {
        updateRoutePreview();
        setFieldError('serviceName', '');
        persistLocalDraft();
    });

    computePlanSelect?.addEventListener('change', () => {
        syncWorkloadModeUI();
        setFieldError('computePlan', '');
        persistLocalDraft();
    });

    repoUrlInput?.addEventListener('input', () => { setFieldError('repoUrl', ''); persistLocalDraft(); });
    branchInput?.addEventListener('input', () => { setFieldError('branch', ''); persistLocalDraft(); });
    rootDirInput?.addEventListener('input', () => {
        syncRootDirPrefixes();
        setFieldError('rootDir', '');
        persistLocalDraft();
    });
    buildCommandInput?.addEventListener('input', () => { setFieldError('buildCommand', ''); persistLocalDraft(); });
    publishDirInput?.addEventListener('input', () => { setFieldError('publishDir', ''); persistLocalDraft(); });
    preDeployCommandInput?.addEventListener('input', () => { setFieldError('preDeployCommand', ''); persistLocalDraft(); });
    startCommandInput?.addEventListener('input', () => { setFieldError('startCommand', ''); persistLocalDraft(); });
    internalPortInput?.addEventListener('input', () => { setFieldError('internalPort', ''); persistLocalDraft(); });
    healthCheckPathInput?.addEventListener('input', () => { setFieldError('healthCheckPath', ''); persistLocalDraft(); });
    customDomainInput?.addEventListener('input', () => {
        updateRoutePreview();
        setFieldError('customDomain', '');
        persistLocalDraft();
    });

    // Database engine & seed file
    dbEngineSelect?.addEventListener('change', (e) => {
        handleDbEngineSelection(e.target.value);
    });

    copyDbUrlBtn?.addEventListener('click', async () => {
        if (!activeDbDraft.connectionUrl) return;
        try {
            await navigator.clipboard.writeText(activeDbDraft.connectionUrl);
            copyDbUrlBtn.textContent = 'Copied';
            setTimeout(() => { copyDbUrlBtn.textContent = 'Copy'; }, 1500);
        } catch (_) {
            dbConnectionUrlPreview.select();
            copyDbUrlBtn.textContent = 'Select & Copy';
            setTimeout(() => { copyDbUrlBtn.textContent = 'Copy'; }, 1800);
        }
    });

    dbSeedFileInput?.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (file) handleSeedFileUpload(file);
    });

    clearDbSeedBtn?.addEventListener('click', () => {
        if (activeDbDraft.engine) {
            handleDbEngineSelection(activeDbDraft.engine);
        } else {
            resetSeedFileUI('');
        }
    });

    // ENV Variables + Bulk Paste
    addEnvBtn?.addEventListener('click', () => {
        envListEl.appendChild(createEnvRowElement('', ''));
        persistLocalDraft();
    });

    envListEl?.addEventListener('click', (e) => {
        if (e.target.classList.contains('btn-icon-remove')) {
            e.target.closest('.env-row')?.remove();
            setFieldError('environment', '');
            persistLocalDraft();
        }
    });

    envListEl?.addEventListener('input', () => {
        setFieldError('environment', '');
        persistLocalDraft();
    });

    toggleBulkEnvBtn?.addEventListener('click', () => {
        bulkEnvPanel?.classList.toggle('hidden');
        if (!bulkEnvPanel?.classList.contains('hidden')) {
            bulkEnvTextarea?.focus();
        }
    });

    cancelBulkEnvBtn?.addEventListener('click', () => {
        bulkEnvPanel?.classList.add('hidden');
        if (bulkEnvTextarea) bulkEnvTextarea.value = '';
    });

    applyBulkEnvBtn?.addEventListener('click', () => {
        const imported = parseBulkEnvText(bulkEnvTextarea?.value || '');
        if (!imported.length) {
            bulkEnvPanel?.classList.add('hidden');
            return;
        }
        // Remove empty placeholder rows before appending
        envListEl.querySelectorAll('.env-row').forEach((row) => {
            const k = row.querySelector('.env-key')?.value.trim();
            const v = row.querySelector('.env-val')?.value.trim();
            if (!k && !v) row.remove();
        });
        imported.forEach(({ key, val }) => {
            envListEl.appendChild(createEnvRowElement(key, val));
        });
        if (bulkEnvTextarea) bulkEnvTextarea.value = '';
        bulkEnvPanel?.classList.add('hidden');
        setFieldError('environment', '');
        persistLocalDraft();
    });

    // Auto-save draft when tab is hidden, refreshed, or browser closes
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            saveDraftOnExitIfNeeded();
        }
    });
    window.addEventListener('pagehide', () => {
        saveDraftOnExitIfNeeded();
    });

    // Final Deploy submit -> opens Build Logs immediately
    form?.addEventListener('submit', async (e) => {
        e.preventDefault();
        hideFeedback();

        const result = buildFinalDeployPayload();
        if (!result) {
            showFeedback('Please fix the highlighted validation errors before deploying.', true);
            return;
        }

        submitDeployBtn.disabled = true;
        submitDeployBtn.textContent = 'Deploying...';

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
                deployFeedbackEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
                return;
            }

            const deployedDraftId = activeProjectDraftId;
            resetWizardState({ clearStorage: true });
            if (deployedDraftId) {
                await deleteServerDraft(deployedDraftId);
            }

            await Promise.all([refreshProjectsList(), loadSavedDrafts()]);
            await openProjectView(result.serviceName, {
                openRuntimeLogs: true,
                startWatch: true
            });
        } catch (err) {
            showFeedback(`Network error: ${err.message}`, true);
        } finally {
            submitDeployBtn.disabled = false;
            submitDeployBtn.textContent = 'Deploy Workload';
        }
    });
}