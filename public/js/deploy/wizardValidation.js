import {
    SLUG_REGEX,
    BRANCH_REGEX,
    DOMAIN_REGEX,
    ENV_KEY_REGEX,
    isBlockedHost,
    isValidRelPath
} from '../utils.js';
import {
    dom,
    ctx,
    isStaticSelected,
    getActiveSteps,
    setFieldError,
    clearStepErrors
} from './wizardContext.js';

export function validateStep(step) {
    clearStepErrors(step);
    const isStatic = isStaticSelected();
    let valid = true;

    const fail = (fieldId, msg) => {
        setFieldError(fieldId, msg);
        valid = false;
    };

    if (step === 1) {
        const rawName = dom.serviceNameInput.value.trim();
        if (!SLUG_REGEX.test(rawName)) {
            fail('serviceName', 'Use 2–50 lowercase letters (a-z), digits, and hyphens only (no spaces or leading/trailing "-").');
        } else if (ctx.isCheckingServiceName) {
            fail('serviceName', 'Checking project name availability. Please wait a moment...');
        } else if (ctx.serviceNameTaken) {
            fail('serviceName', `Project name "${rawName}" is already in use.`);
        }
        if (!dom.computePlanSelect.value) {
            fail('computePlan', 'Select a compute tier or Static Website.');
        }
    }

    if (step === 2) {
        const repoUrl = dom.repoUrlInput.value.trim();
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

        const branch = dom.branchInput.value.trim() || 'main';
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
        const rootDir = dom.rootDirInput.value.trim();
        if (!isValidRelPath(rootDir, false)) {
            fail('rootDir', 'Must be a safe relative path without "..", "\\", or leading "/".');
        }

        const buildCommand = dom.buildCommandInput.value.trim();
        if (buildCommand.length > 500 || /[\r\n\0]/.test(buildCommand)) {
            fail('buildCommand', 'Build command must be a single line (max 500 characters).');
        }

        if (isStatic) {
            const publishDir = dom.publishDirInput.value.trim() || '.';
            if (!isValidRelPath(publishDir, true)) {
                fail('publishDir', 'Enter a valid relative directory (e.g. ".", "dist", or "public").');
            }
        } else {
            const preDeployCommand = dom.preDeployCommandInput.value.trim();
            if (preDeployCommand.length > 500 || /[\r\n\0]/.test(preDeployCommand)) {
                fail('preDeployCommand', 'Pre-launch hook must be a single line (max 500 characters).');
            }

            const startCommand = dom.startCommandInput.value.trim();
            if (startCommand.length > 500 || /[\r\n\0]/.test(startCommand)) {
                fail('startCommand', 'Entrypoint command must be a single line (max 500 characters).');
            }
        }
    }

    if (step === 4 && !isStatic) {
        const selectedEngine = dom.dbEngineSelect?.value || 'none';
        if (selectedEngine !== 'none') {
            if (ctx.isFetchingDbPreview) {
                fail('dbDraft', 'Please wait for the database path to finish generating.');
            } else if (ctx.isUploadingDbSeed) {
                fail('dbDraft', 'Please wait for the database file upload to finish.');
            } else if (!ctx.activeDbDraft.id) {
                dom.dbEngineSelect?.classList.add('input-invalid');
                fail('dbDraft', 'Database path was not generated. Please reselect the database engine.');
            }
        }

        const internalPort = Number(dom.internalPortInput.value);
        if (!Number.isInteger(internalPort) || internalPort < 80 || internalPort > 65535) {
            fail('internalPort', 'App port must be an integer between 80 and 65535.');
        }

        const rows = dom.envListEl.querySelectorAll('.env-row');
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
            const hc = (dom.healthCheckPathInput?.value || '/').trim() || '/';
            if (!hc.startsWith('/') || hc.length > 200 || /[\s\r\n\0]/.test(hc)) {
                fail('healthCheckPath', 'Healthcheck endpoint must start with "/" and contain no spaces.');
            }
        }

        const customDomain = dom.customDomainInput.value.trim().toLowerCase();
        if (customDomain && !DOMAIN_REGEX.test(customDomain)) {
            fail('customDomain', 'Enter a valid domain hostname (e.g. app.example.com) or leave empty.');
        }
    }

    return valid;
}

export function buildFinalDeployPayload({ onJumpToStep = () => {} } = {}) {
    const activeSteps = getActiveSteps();
    for (const stepNum of activeSteps) {
        if (!validateStep(stepNum)) {
            ctx.currentStep = stepNum;
            onJumpToStep(stepNum);
            return null;
        }
    }

    const isStatic = isStaticSelected();
    const rawName = dom.serviceNameInput.value.trim();
    const selectedEngine = isStatic ? 'none' : (dom.dbEngineSelect?.value || 'none');

    const envVars = {};
    if (!isStatic) {
        dom.envListEl.querySelectorAll('.env-row').forEach((row) => {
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
                computePlan: dom.computePlanSelect.value
            },
            build: {
                repoUrl: dom.repoUrlInput.value.trim(),
                branch: dom.branchInput.value.trim() || 'main',
                rootDirectory: dom.rootDirInput.value.trim(),
                buildCommand: dom.buildCommandInput.value.trim(),
                ...(isStatic ? { publishDirectory: dom.publishDirInput.value.trim() || '.' } : {})
            },
            deploy: {
                preDeployCommand: isStatic ? '' : dom.preDeployCommandInput.value.trim(),
                startCommand: isStatic ? '' : dom.startCommandInput.value.trim(),
                healthCheckPath: isStatic ? '/' : ((dom.healthCheckPathInput?.value || '/').trim() || '/')
            },
            environment: envVars,
            networking: {
                internalPort: isStatic ? 80 : Number(dom.internalPortInput.value),
                customDomain: dom.customDomainInput.value.trim().toLowerCase()
            },
            operations: {
                maintenanceMode: false
            },
            ...(!isStatic && selectedEngine !== 'none' && ctx.activeDbDraft.id
                ? { databaseDraftId: ctx.activeDbDraft.id }
                : {}),
            ...(ctx.activeProjectDraftId ? { projectDraftId: ctx.activeProjectDraftId } : {})
        }
    };
}