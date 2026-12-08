import {
    SLUG_REGEX,
    BRANCH_REGEX,
    DOMAIN_REGEX,
    ENV_KEY_REGEX,
    sanitizeSlugPreview,
    isBlockedHost,
    isValidRelPath
} from './utils.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';

let form;
let serviceNameInput;
let previewUrlEl;
let computePlanSelect;
let repoUrlInput;
let branchInput;
let rootDirInput;
let buildCommandInput;
let buildCommandHelp;
let publishDirRow;
let publishDirInput;
let runtimeSection;
let environmentSection;
let navRuntimeLink;
let navEnvironmentLink;
let preDeployCommandInput;
let startCommandInput;
let internalPortInput;
let dbEngineSelect;
let dbPreviewBox;
let dbConnectionUrlPreview;
let copyDbUrlBtn;
let dbEnvNotice;
let dbSeedFileInput;
let dbSeedStatusText;
let clearDbSeedBtn;
let dbPreviewHint;
let envListEl;
let addEnvBtn;
let customDomainInput;
let maintenanceToggle;
let maintenanceStatusText;
let deployFeedbackEl;
let submitDeployBtn;
let prefixes;

let refreshProjectsList = async () => {};
let openProjectView = async () => {};

let activeDbDraft = {
    id: null,
    engine: '',
    dbName: '',
    connectionUrl: '',
    expiresAt: null,
    seedFileName: null
};
let dbPreviewRequestSeq = 0;
let isFetchingDbPreview = false;
let isUploadingDbSeed = false;

const ENGINE_FILE_ACCEPT = {
    sqlite: '.db,.sqlite,.sqlite3,.sql',
    postgres: '.sql,.dump,.backup',
    mysql: '.sql'
};

const ENGINE_FILE_LABEL = {
    sqlite: 'No file attached (.db, .sqlite, .sqlite3, or .sql)',
    postgres: 'No file attached (.sql or .dump)',
    mysql: 'No file attached (.sql)'
};

const ENGINE_ENV_NOTICE_HTML = {
    sqlite:
        '<strong>Auto-injected ENV:</strong> <code>DATABASE_URL</code> (mounted persistently inside <code>/data</code>). ' +
        'Hardcoded <code>.db</code>/<code>.sqlite</code> paths inside your project folder are also persisted automatically across redeploys.',
    postgres:
        '<strong>Auto-injected ENV:</strong> <code>DATABASE_URL</code>, <code>DB_HOST</code>, <code>DB_PORT</code>, <code>DB_USER</code>, <code>DB_PASSWORD</code>, <code>DB_NAME</code> ' +
        '(and <code>PGHOST</code>/<code>PGPORT</code>/<code>PGUSER</code>/<code>PGPASSWORD</code>/<code>PGDATABASE</code>).<br>' +
        'Connect using environment variables — hardcoded <code>localhost</code> hosts or custom local ports will not work.',
    mysql:
        '<strong>Auto-injected ENV:</strong> <code>DATABASE_URL</code>, <code>DB_HOST</code>, <code>DB_PORT</code>, <code>DB_USER</code>, <code>DB_PASSWORD</code>, <code>DB_NAME</code> ' +
        '(and <code>MYSQL_HOST</code>/<code>MYSQL_PORT</code>/<code>MYSQL_USER</code>/<code>MYSQL_PASSWORD</code>/<code>MYSQL_DATABASE</code>).<br>' +
        'Connect using environment variables — hardcoded <code>localhost</code> hosts or custom local ports will not work.'
};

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

function clearAllFieldErrors() {
    [
        'serviceName', 'computePlan', 'repoUrl', 'branch', 'rootDir',
        'buildCommand', 'publishDir', 'preDeployCommand', 'startCommand',
        'internalPort', 'dbEngineSelect', 'dbDraft', 'environment', 'customDomain'
    ].forEach((id) => setFieldError(id, ''));
}

function setDbPreviewVisible(visible) {
    if (!dbPreviewBox) return;
    dbPreviewBox.classList.toggle('hidden', !visible);
    dbPreviewBox.style.display = visible ? 'flex' : 'none';
}

function setDbEnvNotice(engine) {
    if (!dbEnvNotice) return;
    const html = ENGINE_ENV_NOTICE_HTML[engine] || '';
    dbEnvNotice.innerHTML = html;
    dbEnvNotice.classList.toggle('hidden', !html);
}

function resetSeedFileUI(engine = '') {
    isUploadingDbSeed = false;
    activeDbDraft.seedFileName = null;
    if (dbSeedFileInput) {
        dbSeedFileInput.value = '';
        dbSeedFileInput.accept = ENGINE_FILE_ACCEPT[engine] || '.db,.sqlite,.sqlite3,.sql,.dump,.backup';
    }
    if (dbSeedStatusText) {
        dbSeedStatusText.textContent = ENGINE_FILE_LABEL[engine] || 'No file attached (creates fresh database)';
    }
    if (clearDbSeedBtn) {
        clearDbSeedBtn.classList.add('hidden');
    }
}

function resetDbDraftUI() {
    dbPreviewRequestSeq++;
    isFetchingDbPreview = false;
    activeDbDraft = { id: null, engine: '', dbName: '', connectionUrl: '', expiresAt: null, seedFileName: null };
    if (dbEngineSelect) {
        dbEngineSelect.value = '';
        dbEngineSelect.classList.remove('input-invalid');
    }
    if (dbConnectionUrlPreview) dbConnectionUrlPreview.value = '';
    if (dbPreviewHint) dbPreviewHint.textContent = '';
    if (copyDbUrlBtn) {
        copyDbUrlBtn.disabled = true;
        copyDbUrlBtn.textContent = 'Copy';
    }
    setDbEnvNotice('');
    resetSeedFileUI('');
    setDbPreviewVisible(false);
    setFieldError('dbDraft', '');
}

async function handleDbEngineSelection(engine) {
    const seq = ++dbPreviewRequestSeq;
    setFieldError('dbDraft', '');
    dbEngineSelect?.classList.remove('input-invalid');
    activeDbDraft = { id: null, engine: '', dbName: '', connectionUrl: '', expiresAt: null, seedFileName: null };
    resetSeedFileUI(engine);
    setDbEnvNotice(engine);

    if (!engine) {
        isFetchingDbPreview = false;
        if (dbConnectionUrlPreview) dbConnectionUrlPreview.value = '';
        if (dbPreviewHint) dbPreviewHint.textContent = '';
        if (copyDbUrlBtn) copyDbUrlBtn.disabled = true;
        setDbPreviewVisible(false);
        return;
    }

    isFetchingDbPreview = true;
    setDbPreviewVisible(true);
    dbConnectionUrlPreview.value = 'Generating connection string...';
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
            setFieldError('dbDraft', data.error || `Failed to generate database URL (HTTP ${res.status}).`);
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
                'SQLite file will be created (or imported from your attached file) and mounted at /data on deploy. Copy this path if your app uses a custom env key (e.g. DB_PATH).';
        } else {
            const dbLabel = activeDbDraft.dbName ? ` (${activeDbDraft.dbName})` : '';
            dbPreviewHint.textContent =
                `Isolated ${activeDbDraft.engine.toUpperCase()} database${dbLabel} and user will be provisioned on deploy. All standard env variables are injected automatically—copy the URL only if your app expects a custom env key.`;
        }
    } catch (err) {
        if (seq !== dbPreviewRequestSeq) return;
        setDbPreviewVisible(false);
        dbConnectionUrlPreview.value = '';
        setFieldError('dbDraft', `Network error generating database URL: ${err.message}`);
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

function showFeedback(message, isError = false) {
    deployFeedbackEl.textContent = message;
    deployFeedbackEl.className = `feedback-banner ${isError ? 'err' : 'ok'}`;
}

export function hideFeedback() {
    deployFeedbackEl.textContent = '';
    deployFeedbackEl.className = 'feedback-banner hidden';
}

export function updateRoutePreview() {
    const slug = sanitizeSlugPreview(serviceNameInput.value) || 'project-slug';
    previewUrlEl.textContent = `/preview/${slug}/`;
}

export function syncWorkloadModeUI() {
    const isStatic = computePlanSelect.value === 'static';
    publishDirRow.classList.toggle('hidden', !isStatic);
    runtimeSection.classList.toggle('hidden', isStatic);
    environmentSection.classList.toggle('hidden', isStatic);
    navRuntimeLink.classList.toggle('hidden', isStatic);
    navEnvironmentLink.classList.toggle('hidden', isStatic);

    if (dbEngineSelect) {
        dbEngineSelect.required = !isStatic;
    }

    if (isStatic) {
        resetDbDraftUI();
        buildCommandHelp.innerHTML = 'Optional static build step (e.g. <code>npm install && npm run build</code>). Leave blank for plain HTML/CSS/JS.';
        if (buildCommandInput.value.trim() === 'npm install') {
            buildCommandInput.value = '';
        }
    } else {
        buildCommandHelp.innerHTML = 'Executed during image build (e.g. <code>npm install</code> or <code>npm run build</code>).';
        if (buildCommandInput.value.trim() === '') {
            buildCommandInput.value = 'npm install';
        }
    }
}

function validateAndBuildPayload() {
    clearAllFieldErrors();
    let firstInvalidId = null;
    const fail = (fieldId, msg) => {
        setFieldError(fieldId, msg);
        if (!firstInvalidId) firstInvalidId = fieldId;
    };

    const rawName = serviceNameInput.value.trim();
    if (!SLUG_REGEX.test(rawName)) {
        fail('serviceName', 'Use 1–50 lowercase letters (a-z), numbers, and hyphens only (no spaces or leading/trailing "-").');
    }

    const plan = computePlanSelect.value;
    const isStatic = plan === 'static';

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

    const rootDir = rootDirInput.value.trim();
    if (!isValidRelPath(rootDir, false)) {
        fail('rootDir', 'Must be a safe relative path without "..", "\\", or leading "/".');
    }

    const buildCommand = buildCommandInput.value.trim();
    if (buildCommand.length > 500 || /[\r\n\0]/.test(buildCommand)) {
        fail('buildCommand', 'Build command must be a single line (max 500 characters).');
    }

    const publishDir = publishDirInput.value.trim() || '.';
    if (isStatic && !isValidRelPath(publishDir, true)) {
        fail('publishDir', 'Enter a valid relative directory (e.g. ".", "dist", or "public").');
    }

    const preDeployCommand = preDeployCommandInput.value.trim();
    if (!isStatic && (preDeployCommand.length > 500 || /[\r\n\0]/.test(preDeployCommand))) {
        fail('preDeployCommand', 'Pre-launch hook must be a single line (max 500 characters).');
    }

    const startCommand = isStatic ? '' : startCommandInput.value.trim();
    if (!isStatic && (!startCommand || startCommand.length > 500 || /[\r\n\0]/.test(startCommand))) {
        fail('startCommand', 'Entrypoint command is required and must be a single line.');
    }

    const internalPort = isStatic ? 80 : Number(internalPortInput.value);
    if (!isStatic && (!Number.isInteger(internalPort) || internalPort < 80 || internalPort > 65535)) {
        fail('internalPort', 'Application listen port must be an integer between 80 and 65535.');
    }

    if (!isStatic) {
        if (!dbEngineSelect || !dbEngineSelect.value) {
            dbEngineSelect?.classList.add('input-invalid');
            fail('dbDraft', 'Database engine is required for fullstack/container workloads. Choose SQLite, PostgreSQL, or MySQL.');
        } else if (isFetchingDbPreview) {
            fail('dbDraft', 'Please wait for the database connection string to finish generating.');
        } else if (isUploadingDbSeed) {
            fail('dbDraft', 'Please wait for the database file upload to finish.');
        } else if (!activeDbDraft.id) {
            dbEngineSelect?.classList.add('input-invalid');
            fail('dbDraft', 'Database credentials were not generated. Please reselect the database engine.');
        }
    }

    const envVars = {};
    if (!isStatic) {
        const rows = envListEl.querySelectorAll('.env-row');
        for (const row of rows) {
            const key = row.querySelector('.env-key').value.trim();
            const val = row.querySelector('.env-val').value.trim();
            if (!key && !val) continue;
            if (!ENV_KEY_REGEX.test(key)) {
                fail('environment', `Invalid environment key "${key}". Use letters, numbers, and underscores only.`);
                break;
            }
            if (val.length > 4096 || val.includes('\0')) {
                fail('environment', `Invalid value for environment variable "${key}".`);
                break;
            }
            envVars[key] = val;
        }
    }

    const customDomain = customDomainInput.value.trim().toLowerCase();
    if (customDomain && !DOMAIN_REGEX.test(customDomain)) {
        fail('customDomain', 'Enter a valid domain hostname (e.g. app.example.com) or leave empty.');
    }

    if (firstInvalidId) {
        const target =
            (firstInvalidId === 'dbDraft' ? dbEngineSelect : null) ||
            document.getElementById(firstInvalidId) ||
            document.getElementById(`err-${firstInvalidId}`);
        target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return null;
    }

    return {
        serviceName: rawName,
        payload: {
            general: {
                name: rawName,
                computePlan: plan
            },
            build: {
                repoUrl,
                branch,
                rootDirectory: rootDir,
                buildCommand,
                ...(isStatic ? { publishDirectory: publishDir } : {})
            },
            deploy: {
                preDeployCommand: isStatic ? '' : preDeployCommand,
                startCommand
            },
            environment: envVars,
            networking: {
                internalPort,
                customDomain
            },
            operations: {
                maintenanceMode: maintenanceToggle.checked
            },
            ...(!isStatic && activeDbDraft.id ? { databaseDraftId: activeDbDraft.id } : {})
        }
    };
}

export function initDeployFormModule(callbacks = {}) {
    form = document.getElementById('paas-deploy-form');
    serviceNameInput = document.getElementById('serviceName');
    previewUrlEl = document.getElementById('previewUrl');
    computePlanSelect = document.getElementById('computePlan');
    repoUrlInput = document.getElementById('repoUrl');
    branchInput = document.getElementById('branch');
    rootDirInput = document.getElementById('rootDir');
    buildCommandInput = document.getElementById('buildCommand');
    buildCommandHelp = document.getElementById('buildCommandHelp');
    publishDirRow = document.getElementById('publishDirRow');
    publishDirInput = document.getElementById('publishDir');
    runtimeSection = document.getElementById('runtime');
    environmentSection = document.getElementById('environment');
    navRuntimeLink = document.getElementById('nav-runtime');
    navEnvironmentLink = document.getElementById('nav-environment');
    preDeployCommandInput = document.getElementById('preDeployCommand');
    startCommandInput = document.getElementById('startCommand');
    internalPortInput = document.getElementById('internalPort');
    dbEngineSelect = document.getElementById('dbEngineSelect');
    dbPreviewBox = document.getElementById('dbPreviewBox');
    dbConnectionUrlPreview = document.getElementById('dbConnectionUrlPreview');
    copyDbUrlBtn = document.getElementById('copyDbUrlBtn');
    dbEnvNotice = document.getElementById('dbEnvNotice');
    dbSeedFileInput = document.getElementById('dbSeedFileInput');
    dbSeedStatusText = document.getElementById('dbSeedStatusText');
    clearDbSeedBtn = document.getElementById('clearDbSeedBtn');
    dbPreviewHint = document.getElementById('dbPreviewHint');
    envListEl = document.getElementById('env-list');
    addEnvBtn = document.getElementById('add-env-btn');
    customDomainInput = document.getElementById('customDomain');
    maintenanceToggle = document.getElementById('maintenanceMode');
    maintenanceStatusText = document.getElementById('maintenanceStatusText');
    deployFeedbackEl = document.getElementById('deployFeedback');
    submitDeployBtn = document.getElementById('submitDeployBtn');

    prefixes = [
        document.getElementById('buildPrefix'),
        document.getElementById('preDeployPrefix'),
        document.getElementById('startPrefix')
    ];

    refreshProjectsList = callbacks.fetchProjects || (async () => {});
    openProjectView = callbacks.openProjectDetail || (async () => {});

    resetDbDraftUI();

    serviceNameInput.addEventListener('input', () => {
        updateRoutePreview();
        setFieldError('serviceName', '');
    });

    computePlanSelect.addEventListener('change', () => {
        syncWorkloadModeUI();
        setFieldError('computePlan', '');
    });

    if (dbEngineSelect) {
        dbEngineSelect.addEventListener('change', (e) => {
            handleDbEngineSelection(e.target.value);
        });
    }

    if (copyDbUrlBtn) {
        copyDbUrlBtn.addEventListener('click', async () => {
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
    }

    if (dbSeedFileInput) {
        dbSeedFileInput.addEventListener('change', (e) => {
            const file = e.target.files?.[0];
            if (file) {
                handleSeedFileUpload(file);
            }
        });
    }

    if (clearDbSeedBtn) {
        clearDbSeedBtn.addEventListener('click', () => {
            if (activeDbDraft.engine) {
                handleDbEngineSelection(activeDbDraft.engine);
            } else {
                resetSeedFileUI('');
            }
        });
    }

    repoUrlInput.addEventListener('input', () => setFieldError('repoUrl', ''));
    branchInput.addEventListener('input', () => setFieldError('branch', ''));
    buildCommandInput.addEventListener('input', () => setFieldError('buildCommand', ''));
    publishDirInput.addEventListener('input', () => setFieldError('publishDir', ''));
    preDeployCommandInput.addEventListener('input', () => setFieldError('preDeployCommand', ''));
    startCommandInput.addEventListener('input', () => setFieldError('startCommand', ''));
    internalPortInput.addEventListener('input', () => setFieldError('internalPort', ''));
    customDomainInput.addEventListener('input', () => setFieldError('customDomain', ''));

    rootDirInput.addEventListener('input', (e) => {
        const dir = e.target.value.trim().replace(/^\/+|\/+$/g, '');
        const label = dir ? `${dir}/ $` : './ $';
        prefixes.forEach((el) => {
            if (el) el.textContent = label;
        });
        setFieldError('rootDir', '');
    });

    addEnvBtn.addEventListener('click', () => {
        const row = document.createElement('div');
        row.className = 'env-row';
        row.innerHTML = `
            <input type="text" placeholder="KEY" class="env-key" maxlength="128" autocomplete="off">
            <input type="text" placeholder="VALUE" class="env-val" autocomplete="off">
            <button type="button" class="btn-icon-remove" title="Remove">✕</button>
        `;
        envListEl.appendChild(row);
    });

    envListEl.addEventListener('click', (e) => {
        if (e.target.classList.contains('btn-icon-remove')) {
            e.target.closest('.env-row').remove();
            setFieldError('environment', '');
        }
    });

    envListEl.addEventListener('input', () => setFieldError('environment', ''));

    maintenanceToggle.addEventListener('change', () => {
        maintenanceStatusText.textContent = maintenanceToggle.checked ? 'Enabled' : 'Disabled';
    });

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        hideFeedback();

        const result = validateAndBuildPayload();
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

            resetDbDraftUI();
            await refreshProjectsList();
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

    form.addEventListener('reset', () => {
        setTimeout(() => {
            clearAllFieldErrors();
            resetDbDraftUI();
            hideFeedback();
            updateRoutePreview();
            syncWorkloadModeUI();
            prefixes.forEach((el) => {
                if (el) el.textContent = './ $';
            });
            maintenanceStatusText.textContent = 'Disabled';
        }, 0);
    });
}