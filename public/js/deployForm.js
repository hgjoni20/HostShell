import { state } from './state.js';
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
import { renderPipelineLogs, fetchBottomBuildLogs } from './logs.js';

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
let envListEl;
let addEnvBtn;
let customDomainInput;
let maintenanceToggle;
let maintenanceStatusText;
let deployFeedbackEl;
let submitDeployBtn;
let prefixes;

let bottomBuildConsole;
let bottomBuildTitle;
let bottomBuildBadge;
let bottomBuildTerminal;
let openDeployedProjectBtn;
let closeBottomConsoleBtn;

let refreshProjectsList = async () => {};
let openProjectView = () => {};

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
        'internalPort', 'environment', 'customDomain'
    ].forEach((id) => setFieldError(id, ''));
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

    if (isStatic) {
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
        const target = document.getElementById(firstInvalidId) || document.getElementById(`err-${firstInvalidId}`);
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
            }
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

    bottomBuildConsole = document.getElementById('bottomBuildConsole');
    bottomBuildTitle = document.getElementById('bottomBuildTitle');
    bottomBuildBadge = document.getElementById('bottomBuildBadge');
    bottomBuildTerminal = document.getElementById('bottomBuildTerminal');
    openDeployedProjectBtn = document.getElementById('openDeployedProjectBtn');
    closeBottomConsoleBtn = document.getElementById('closeBottomConsoleBtn');

    refreshProjectsList = callbacks.fetchProjects || (async () => {});
    openProjectView = callbacks.openProjectDetail || (() => {});

    serviceNameInput.addEventListener('input', () => {
        updateRoutePreview();
        setFieldError('serviceName', '');
    });

    computePlanSelect.addEventListener('change', () => {
        syncWorkloadModeUI();
        setFieldError('computePlan', '');
    });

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

    openDeployedProjectBtn.addEventListener('click', () => {
        if (state.activeBottomProject) {
            openProjectView(state.activeBottomProject);
        }
    });

    closeBottomConsoleBtn.addEventListener('click', () => {
        bottomBuildConsole.classList.add('hidden');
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

            showFeedback(data.message || `Deployment started for "${result.serviceName}".`, false);
            state.activeBottomProject = result.serviceName;
            bottomBuildTitle.textContent = `Deployment Pipeline — ${result.serviceName}`;
            bottomBuildBadge.textContent = 'building';
            bottomBuildBadge.className = 'state-badge building';
            delete bottomBuildTerminal.dataset.renderKey;
            renderPipelineLogs(bottomBuildTerminal, '', 'building');
            bottomBuildConsole.classList.remove('hidden');

            await refreshProjectsList();
            await fetchBottomBuildLogs();
            bottomBuildConsole.scrollIntoView({ behavior: 'smooth' });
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