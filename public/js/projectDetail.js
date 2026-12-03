import { state } from './state.js';
import { escapeHtml, getProjectPlan, isStaticService, normalizeDisplayStatus } from './utils.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';
import {
    fetchContainerLogsOnDemand,
    resetDetailLogsUI,
    setProjectLogMode,
    startBuildWatch,
    syncBuildWatch,
    clearDetailLogsForNewBuild
} from './logs.js';

const SERVICE_SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;

let backToWorkspaceBtn;
let detailNameEl;
let detailStatusBadge;
let detailTierBadge;
let detailBranchMeta;
let detailPreviewLink;
let detailManualDeployBtn;
let detailRefreshBtn;
let projectMenuToggleBtn;
let detailErrorBanner;
let detailActionBanner;

// Meta strip
let detailMaintenanceBtn;
let detailMetaStatusText;
let detailMetaStatusSub;
let detailQuickRestartBtn;
let detailMetaRuntimeText;
let detailMetaRuntimeSub;
let detailActiveSectionTag;
let detailMetaUpdatedText;
let detailMetaUpdatedSub;

// Sections
let projectSectionLogs;
let projectSectionMetrics;
let projectSectionSettings;

// Metrics
let metricRamLimit;
let metricCpuLimit;
let metricNetName;
let metricStateText;
let metricStateNote;

// Settings tabs
let projectSettingsTabs;
let projSetTabs = {};
let editProjectNameInput;
let saveProjectNameBtn;
let editProjectNameStatus;
let errEditProjectName;
let detailMaintenanceToggle;
let detailMaintenanceLabel;
let detailRestartBtn;
let detailRestartFeedback;
let detailExportDbBtn;
let detailDbFeedback;
let deleteConfirmSlug;
let deleteConfirmInput;
let detailDeleteBtn;
let errDeleteConfirm;

// Edit form controls
let editRepoUrl;
let editBranch;
let editRootDir;
let editBuildCommand;
let editPublishDirRow;
let editPublishDir;
let editBuildFeedback;
let saveBuildSettingsBtn;
let editPreDeployCommand;
let editStartCommand;
let editInternalPort;
let editCustomDomain;
let editDeployFeedback;
let saveDeploySettingsBtn;
let envModeKvBtn;
let envModeRawBtn;
let editEnvKvWrap;
let editEnvRawWrap;
let editEnvList;
let editAddEnvBtn;
let editEnvRawTextarea;
let editEnvFeedback;
let saveEnvSettingsBtn;

// Drawer
let projectDrawerBackdrop;
let projectDrawer;
let drawerProjectName;
let closeProjectDrawerBtn;
let drawerSuspendBtn;

let refreshProjectsList = async () => {};
let navigateTo = () => {};

let envEditorMode = 'kv'; // 'kv' | 'raw'
let renameCheckTimer = null;
let renameCheckSeq = 0;
let renameNameAvailable = false;

const PLAN_SPECS = {
    static: { ram: 'Static (Caddy)', cpu: 'Edge / File Host', label: 'Static · Caddy' },
    micro: { ram: '256 MB', cpu: '0.5 vCPU', label: 'Micro · Container' },
    standard: { ram: '512 MB', cpu: '1.0 vCPU', label: 'Standard · Container' },
    pro: { ram: '1024 MB', cpu: '2.0 vCPU', label: 'Pro · Container' }
};

function showDetailAction(msg, isError = false) {
    if (!detailActionBanner) return;
    detailActionBanner.textContent = msg;
    detailActionBanner.className = `feedback-banner ${isError ? 'err' : 'ok'}`;
}

function clearDetailAction() {
    if (!detailActionBanner) return;
    detailActionBanner.textContent = '';
    detailActionBanner.className = 'feedback-banner hidden';
}

function resetRenameControls(projectName = '') {
    if (renameCheckTimer) {
        clearTimeout(renameCheckTimer);
        renameCheckTimer = null;
    }
    renameCheckSeq++;
    renameNameAvailable = false;

    if (editProjectNameInput) editProjectNameInput.value = projectName;
    if (saveProjectNameBtn) {
        saveProjectNameBtn.disabled = true;
        saveProjectNameBtn.textContent = 'Rename';
    }
    if (editProjectNameStatus) editProjectNameStatus.textContent = '';
    if (errEditProjectName) errEditProjectName.textContent = '';
}

function formatUpdatedTime(srv) {
    const raw = srv.updatedAt || srv.updated_at || srv.lastDeployedAt || srv.createdAt || srv.created_at;
    if (!raw) return 'Active session';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return String(raw);
    return d.toLocaleString();
}

function getActiveProjectObj() {
    return state.cachedProjects.find(
        (p) => (p.general?.name || p.name) === state.activeDetailProject
    ) || null;
}

function openDrawer() {
    if (!projectDrawer || !projectDrawerBackdrop) return;
    projectDrawerBackdrop.classList.remove('hidden');
    projectDrawer.classList.remove('hidden');
    projectMenuToggleBtn?.setAttribute('aria-expanded', 'true');
}

function closeDrawer() {
    if (!projectDrawer || !projectDrawerBackdrop) return;
    projectDrawerBackdrop.classList.add('hidden');
    projectDrawer.classList.add('hidden');
    projectMenuToggleBtn?.setAttribute('aria-expanded', 'false');
}

function syncDrawerActiveItem() {
    if (!projectDrawer) return;
    const currentKey = state.activeDetailSection === 'settings'
        ? `settings:${state.activeSettingsTab}`
        : state.activeDetailSection;

    projectDrawer.querySelectorAll('.drawer-item[data-drawer-target]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.drawerTarget === currentKey);
    });
}

function setSettingsTab(tab) {
    const valid = ['general', 'build', 'deploy', 'env'].includes(tab) ? tab : 'general';
    state.activeSettingsTab = valid;

    Object.entries(projSetTabs).forEach(([key, el]) => {
        if (el) el.classList.toggle('hidden', key !== valid);
    });

    if (projectSettingsTabs) {
        projectSettingsTabs.querySelectorAll('.settings-subtab[data-settings-tab]').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.settingsTab === valid);
        });
    }

    if (detailActiveSectionTag) {
        detailActiveSectionTag.textContent = `SETTINGS · ${valid.toUpperCase()}`;
    }
    syncDrawerActiveItem();
}

export function setProjectDetailSection(section, settingsTab = null) {
    const valid = ['logs', 'metrics', 'settings'].includes(section) ? section : 'logs';
    state.activeDetailSection = valid;

    projectSectionLogs?.classList.toggle('hidden', valid !== 'logs');
    projectSectionMetrics?.classList.toggle('hidden', valid !== 'metrics');
    projectSectionSettings?.classList.toggle('hidden', valid !== 'settings');

    if (valid === 'settings') {
        setSettingsTab(settingsTab || state.activeSettingsTab || 'general');
    } else if (detailActiveSectionTag) {
        detailActiveSectionTag.textContent = valid.toUpperCase();
    }

    syncDrawerActiveItem();
    closeDrawer();
}

function createEditEnvRow(key = '', val = '') {
    const row = document.createElement('div');
    row.className = 'env-row';
    row.innerHTML = `
        <input type="text" placeholder="KEY" class="env-key" value="${escapeHtml(key)}" maxlength="128" autocomplete="off">
        <input type="text" placeholder="VALUE (leave blank to keep masked)" class="env-val" value="${escapeHtml(val)}" autocomplete="off">
        <button type="button" class="btn-icon-remove" title="Remove">✕</button>
    `;
    return row;
}

function populateSettingsForm(srv) {
    if (!srv) return;
    const name = srv.general?.name || srv.name || '';
    const isStatic = isStaticService(srv);

    resetRenameControls(name);

    if (editRepoUrl) editRepoUrl.value = srv.build?.repoUrl || srv.repo_url || '';
    if (editBranch) editBranch.value = srv.build?.branch || srv.branch || 'main';
    if (editRootDir) editRootDir.value = srv.build?.rootDirectory || srv.root_directory || '';
    if (editBuildCommand) editBuildCommand.value = srv.build?.buildCommand || srv.build_command || '';
    if (editPublishDir) editPublishDir.value = srv.build?.publishDirectory || srv.publish_directory || '.';
    if (editPublishDirRow) editPublishDirRow.classList.toggle('hidden', !isStatic);

    if (editPreDeployCommand) editPreDeployCommand.value = srv.deploy?.preDeployCommand || srv.pre_deploy_command || '';
    if (editStartCommand) editStartCommand.value = srv.deploy?.startCommand || srv.start_command || '';
    if (editInternalPort) editInternalPort.value = srv.networking?.internalPort || srv.internal_port || 3000;
    if (editCustomDomain) editCustomDomain.value = srv.networking?.customDomain || srv.custom_domain || '';

    if (editEnvList) {
        editEnvList.innerHTML = '';
        const envObj = srv.environment && typeof srv.environment === 'object' ? srv.environment : {};
        const entries = Object.entries(envObj);
        if (entries.length === 0) {
            editEnvList.appendChild(createEditEnvRow('NODE_ENV', 'production'));
        } else {
            entries.forEach(([k, v]) => editEnvList.appendChild(createEditEnvRow(k, v)));
        }
        if (editEnvRawTextarea) {
            editEnvRawTextarea.value = entries.map(([k, v]) => `${k}=${v}`).join('\n');
        }
    }
}

export function syncDetailHeader(srv) {
    const name = srv.general?.name || srv.name;
    const isStatic = isStaticService(srv);
    const displayStatus = normalizeDisplayStatus(srv.status, srv);
    const isMaintenance = displayStatus === 'maintenance' || Boolean(srv.operations?.maintenanceMode || srv.maintenance_mode);
    const isBuilding = displayStatus === 'building' || srv.status === 'building';
    const plan = getProjectPlan(srv);
    const planSpec = PLAN_SPECS[plan] || PLAN_SPECS.standard;
    const branch = srv.build?.branch || srv.branch || 'main';
    const port = srv.networking?.internalPort || srv.internal_port || (isStatic ? 80 : 3000);

    detailNameEl.textContent = name;
    if (drawerProjectName) drawerProjectName.textContent = name;
    detailStatusBadge.textContent = displayStatus;
    detailStatusBadge.className = `state-badge ${displayStatus}`;
    detailTierBadge.textContent = plan;
    detailBranchMeta.textContent = `branch: ${branch}`;

    if (srv.status === 'live' || srv.status === 'static') {
        detailPreviewLink.href = srv.previewUrl || `/preview/${encodeURIComponent(name)}/`;
        detailPreviewLink.classList.remove('hidden');
    } else {
        detailPreviewLink.classList.add('hidden');
    }

    if (srv.lastError) {
        detailErrorBanner.textContent = srv.lastError;
        detailErrorBanner.classList.remove('hidden');
    } else {
        detailErrorBanner.textContent = '';
        detailErrorBanner.classList.add('hidden');
    }

    // Meta cards
    if (detailMetaStatusText) detailMetaStatusText.textContent = displayStatus.toUpperCase();
    if (detailMetaStatusSub) {
        if (isBuilding) {
            detailMetaStatusSub.textContent = 'Building & verifying startup health check...';
        } else if (isMaintenance) {
            detailMetaStatusSub.textContent = 'Returning HTTP 503 Maintenance';
        } else if (displayStatus === 'live' || displayStatus === 'static') {
            detailMetaStatusSub.textContent = 'Serving live traffic via Caddy';
        } else {
            detailMetaStatusSub.textContent = 'Container not routing traffic';
        }
    }

    if (detailMaintenanceBtn) {
        detailMaintenanceBtn.textContent = isMaintenance ? '503 Maintenance: ON' : '503 Maintenance: OFF';
        detailMaintenanceBtn.classList.toggle('is-active', isMaintenance);
    }
    if (detailMaintenanceToggle) {
        detailMaintenanceToggle.checked = isMaintenance;
    }
    if (detailMaintenanceLabel) {
        detailMaintenanceLabel.textContent = isMaintenance ? 'Enabled (HTTP 503)' : 'Disabled (Live traffic)';
    }
    if (drawerSuspendBtn) {
        drawerSuspendBtn.textContent = isMaintenance
            ? 'Resume Traffic (Disable 503)'
            : 'Suspend (503 Maintenance)';
    }

    if (detailMetaRuntimeText) detailMetaRuntimeText.textContent = planSpec.label;
    if (detailMetaRuntimeSub) {
        detailMetaRuntimeSub.textContent = isStatic
            ? `Branch ${branch} · Static Bundle`
            : `Port ${port} · paas-net`;
    }
    if (detailMetaUpdatedText) detailMetaUpdatedText.textContent = formatUpdatedTime(srv);
    if (detailMetaUpdatedSub) detailMetaUpdatedSub.textContent = `Branch: ${branch}`;

    // Metrics
    if (metricRamLimit) metricRamLimit.textContent = planSpec.ram;
    if (metricCpuLimit) metricCpuLimit.textContent = planSpec.cpu;
    if (metricNetName) metricNetName.textContent = isStatic ? 'caddy-static' : 'paas-net';
    if (metricStateText) metricStateText.textContent = displayStatus.toUpperCase();
    if (metricStateNote) {
        metricStateNote.textContent = isBuilding
            ? 'Deployment & health verification running'
            : (isMaintenance ? 'Traffic paused (503)' : 'Live status synced');
    }

    if (detailRestartBtn) detailRestartBtn.disabled = isStatic || isBuilding;
    if (detailQuickRestartBtn) detailQuickRestartBtn.disabled = isStatic || isBuilding;
    if (detailManualDeployBtn && detailManualDeployBtn.textContent !== 'Deploying...') {
        detailManualDeployBtn.disabled = isBuilding;
    }

    deleteConfirmSlug.textContent = name;
}

async function checkRenameAvailability(candidate, seq) {
    try {
        const res = await fetch(
            `/api/services/check-name?name=${encodeURIComponent(candidate)}`,
            { credentials: 'same-origin' }
        );
        if (seq !== renameCheckSeq) return;
        if (handleUnauthorized(res)) return;

        const data = await parseJsonSafe(res);
        if (seq !== renameCheckSeq) return;

        if (!res.ok) {
            renameNameAvailable = false;
            if (saveProjectNameBtn) saveProjectNameBtn.disabled = true;
            if (editProjectNameStatus) editProjectNameStatus.textContent = '';
            if (errEditProjectName) errEditProjectName.textContent = data.error || 'Could not validate name.';
            return;
        }

        if (data.available) {
            renameNameAvailable = true;
            if (saveProjectNameBtn) saveProjectNameBtn.disabled = false;
            if (editProjectNameStatus) editProjectNameStatus.textContent = `✓ "${candidate}" is available`;
            if (errEditProjectName) errEditProjectName.textContent = '';
        } else {
            renameNameAvailable = false;
            if (saveProjectNameBtn) saveProjectNameBtn.disabled = true;
            if (editProjectNameStatus) editProjectNameStatus.textContent = '';
            if (errEditProjectName) errEditProjectName.textContent = data.reason || `"${candidate}" is already taken.`;
        }
    } catch (err) {
        if (seq !== renameCheckSeq) return;
        renameNameAvailable = false;
        if (saveProjectNameBtn) saveProjectNameBtn.disabled = true;
        if (editProjectNameStatus) editProjectNameStatus.textContent = '';
        if (errEditProjectName) errEditProjectName.textContent = `Validation error: ${err.message}`;
    }
}

async function handleProjectRename() {
    const oldName = state.activeDetailProject;
    const newName = String(editProjectNameInput?.value || '').trim().toLowerCase();

    if (!oldName || !newName || oldName === newName || !renameNameAvailable) return;
    if (!SERVICE_SLUG_REGEX.test(newName)) {
        if (errEditProjectName) errEditProjectName.textContent = 'Use 2–50 lowercase letters, digits, or hyphens.';
        return;
    }

    if (saveProjectNameBtn) {
        saveProjectNameBtn.disabled = true;
        saveProjectNameBtn.textContent = 'Renaming...';
    }
    if (errEditProjectName) errEditProjectName.textContent = '';
    if (editProjectNameStatus) editProjectNameStatus.textContent = 'Applying rename...';
    clearDetailAction();

    try {
        const res = await fetch(
            `/api/services/${encodeURIComponent(oldName)}/rename`,
            {
                method: 'PATCH',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ newName })
            }
        );
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);

        if (!res.ok) {
            const msg = data.error || `Rename failed (HTTP ${res.status}).`;
            if (errEditProjectName) errEditProjectName.textContent = msg;
            if (editProjectNameStatus) editProjectNameStatus.textContent = '';
            showDetailAction(msg, true);
            return;
        }

        const finalName = data.newName || newName;
        state.activeDetailProject = finalName;
        navigateTo('projectDetail', `Project · ${finalName}`);

        if (deleteConfirmInput) deleteConfirmInput.value = '';
        if (detailDeleteBtn) detailDeleteBtn.disabled = true;

        showDetailAction(data.message || `Project renamed to "${finalName}".`, false);
        await refreshProjectsList();

        const updatedSrv = getActiveProjectObj();
        if (updatedSrv) {
            syncDetailHeader(updatedSrv);
            populateSettingsForm(updatedSrv);
        } else {
            resetRenameControls(finalName);
        }
    } catch (err) {
        const msg = `Rename error: ${err.message}`;
        if (errEditProjectName) errEditProjectName.textContent = msg;
        if (editProjectNameStatus) editProjectNameStatus.textContent = '';
        showDetailAction(msg, true);
    } finally {
        if (saveProjectNameBtn) {
            saveProjectNameBtn.textContent = 'Rename';
            const currentVal = String(editProjectNameInput?.value || '').trim().toLowerCase();
            saveProjectNameBtn.disabled = !renameNameAvailable || currentVal === state.activeDetailProject;
        }
    }
}

async function toggleMaintenanceMode(targetEnabled) {
    if (!state.activeDetailProject) return;
    clearDetailAction();
    if (detailMaintenanceBtn) detailMaintenanceBtn.disabled = true;
    if (detailMaintenanceToggle) detailMaintenanceToggle.disabled = true;
    if (drawerSuspendBtn) drawerSuspendBtn.disabled = true;

    try {
        const res = await fetch(
            `/api/services/${encodeURIComponent(state.activeDetailProject)}/maintenance`,
            {
                method: 'PATCH',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ maintenanceMode: Boolean(targetEnabled) })
            }
        );
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);
        if (!res.ok) {
            showDetailAction(data.error || `Failed to update maintenance mode (HTTP ${res.status}).`, true);
            return;
        }
        showDetailAction(
            data.message || (targetEnabled ? '503 Maintenance mode enabled.' : 'Service resumed to live traffic.'),
            false
        );
        await refreshProjectsList();
    } catch (err) {
        showDetailAction(`Maintenance toggle error: ${err.message}`, true);
    } finally {
        if (detailMaintenanceBtn) detailMaintenanceBtn.disabled = false;
        if (detailMaintenanceToggle) detailMaintenanceToggle.disabled = false;
        if (drawerSuspendBtn) drawerSuspendBtn.disabled = false;
        closeDrawer();
    }
}

async function triggerRestart() {
    if (!state.activeDetailProject) return;
    if (detailRestartBtn) detailRestartBtn.disabled = true;
    if (detailQuickRestartBtn) detailQuickRestartBtn.disabled = true;
    if (detailRestartFeedback) detailRestartFeedback.textContent = 'Restarting instance...';
    clearDetailAction();

    try {
        const res = await fetch(
            `/api/services/${encodeURIComponent(state.activeDetailProject)}/restart`,
            { method: 'POST', credentials: 'same-origin' }
        );
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);
        const msg = res.ok
            ? (data.message || 'Instance restarted successfully.')
            : (data.error || 'Failed to restart instance.');
        if (detailRestartFeedback) detailRestartFeedback.textContent = msg;
        showDetailAction(msg, !res.ok);

        await refreshProjectsList();
        if (state.containerLogsLoaded) {
            await fetchContainerLogsOnDemand();
        }
    } catch (err) {
        const msg = `Restart failed: ${err.message}`;
        if (detailRestartFeedback) detailRestartFeedback.textContent = msg;
        showDetailAction(msg, true);
    } finally {
        const srv = getActiveProjectObj();
        const isStatic = Boolean(srv && isStaticService(srv));
        if (detailRestartBtn) detailRestartBtn.disabled = isStatic;
        if (detailQuickRestartBtn) detailQuickRestartBtn.disabled = isStatic;
    }
}

async function triggerManualDeploy() {
    const projectName = state.activeDetailProject;
    if (!projectName) return;

    detailManualDeployBtn.disabled = true;
    detailManualDeployBtn.textContent = 'Deploying...';
    clearDetailAction();

    try {
        const res = await fetch(
            `/api/services/${encodeURIComponent(projectName)}/redeploy`,
            { method: 'POST', credentials: 'same-origin' }
        );
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);
        if (!res.ok) {
            showDetailAction(data.error || `Redeploy failed (HTTP ${res.status}).`, true);
            return;
        }

        const activeSrv = getActiveProjectObj();
        if (activeSrv) {
            activeSrv.status = 'building';
            activeSrv.lastError = null;
            syncDetailHeader(activeSrv);
        }

        showDetailAction(data.message || 'Manual redeploy triggered.', false);
        setProjectDetailSection('logs');
        setProjectLogMode('runtime', false);
        clearDetailLogsForNewBuild();
        startBuildWatch(projectName);
    } catch (err) {
        showDetailAction(`Manual deploy error: ${err.message}`, true);
    } finally {
        detailManualDeployBtn.textContent = 'Manual Deploy';
        const srv = getActiveProjectObj();
        const isBuilding = Boolean(srv && (normalizeDisplayStatus(srv.status, srv) === 'building' || srv.status === 'building'));
        detailManualDeployBtn.disabled = isBuilding;
    }
}

async function saveProjectPatch(payload, feedbackEl, btnEl) {
    if (!state.activeDetailProject) return;
    if (btnEl) btnEl.disabled = true;
    if (feedbackEl) feedbackEl.textContent = 'Saving changes...';
    clearDetailAction();

    try {
        const res = await fetch(
            `/api/services/${encodeURIComponent(state.activeDetailProject)}`,
            {
                method: 'PATCH',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            }
        );
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);
        if (!res.ok) {
            const msg = data.error || `Save failed (HTTP ${res.status}).`;
            if (feedbackEl) feedbackEl.textContent = msg;
            showDetailAction(msg, true);
            return;
        }
        const msg = data.message || 'Settings saved. Run Manual Deploy to apply changes.';
        if (feedbackEl) feedbackEl.textContent = msg;
        showDetailAction(msg, false);
        await refreshProjectsList();
    } catch (err) {
        const msg = `Save error: ${err.message}`;
        if (feedbackEl) feedbackEl.textContent = msg;
        showDetailAction(msg, true);
    } finally {
        if (btnEl) btnEl.disabled = false;
    }
}

function setEnvEditorMode(mode) {
    envEditorMode = mode;
    const isKv = mode === 'kv';
    envModeKvBtn?.classList.toggle('active', isKv);
    envModeRawBtn?.classList.toggle('active', !isKv);
    editEnvKvWrap?.classList.toggle('hidden', !isKv);
    editEnvRawWrap?.classList.toggle('hidden', isKv);

    if (!isKv && editEnvList && editEnvRawTextarea) {
        const lines = [];
        editEnvList.querySelectorAll('.env-row').forEach((row) => {
            const k = row.querySelector('.env-key').value.trim();
            const v = row.querySelector('.env-val').value.trim();
            if (k) lines.push(`${k}=${v}`);
        });
        editEnvRawTextarea.value = lines.join('\n');
    } else if (isKv && editEnvList && editEnvRawTextarea) {
        const lines = editEnvRawTextarea.value.split(/\r?\n/);
        editEnvList.innerHTML = '';
        let added = 0;
        lines.forEach((line) => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) return;
            const eq = trimmed.indexOf('=');
            if (eq === -1) return;
            const k = trimmed.slice(0, eq).trim();
            const v = trimmed.slice(eq + 1).trim();
            if (k) {
                editEnvList.appendChild(createEditEnvRow(k, v));
                added++;
            }
        });
        if (!added) editEnvList.appendChild(createEditEnvRow('', ''));
    }
}

function collectEditedEnvVars() {
    const envVars = {};
    if (envEditorMode === 'raw' && editEnvRawTextarea) {
        editEnvRawTextarea.value.split(/\r?\n/).forEach((line) => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) return;
            const eq = trimmed.indexOf('=');
            if (eq === -1) return;
            const k = trimmed.slice(0, eq).trim();
            const v = trimmed.slice(eq + 1).trim();
            if (k) envVars[k] = v;
        });
    } else if (editEnvList) {
        editEnvList.querySelectorAll('.env-row').forEach((row) => {
            const k = row.querySelector('.env-key').value.trim();
            const v = row.querySelector('.env-val').value.trim();
            if (k) envVars[k] = v;
        });
    }
    return envVars;
}

export async function openProjectDetail(name, options = {}) {
    const openRuntimeLogs = Boolean(options?.openRuntimeLogs);
    const forceWatch = Boolean(options?.startWatch);
    let srv = state.cachedProjects.find((p) => (p.general?.name || p.name) === name) || null;

    state.activeDetailProject = name;
    clearDetailAction();
    resetDetailLogsUI(Boolean(srv && isStaticService(srv)));
    setProjectDetailSection('logs');

    navigateTo('projectDetail', `Project · ${name}`);

    if (detailRestartFeedback) detailRestartFeedback.textContent = '';
    if (detailDbFeedback) detailDbFeedback.textContent = '';
    if (editBuildFeedback) editBuildFeedback.textContent = '';
    if (editDeployFeedback) editDeployFeedback.textContent = '';
    if (editEnvFeedback) editEnvFeedback.textContent = '';
    if (errDeleteConfirm) errDeleteConfirm.textContent = '';
    if (deleteConfirmInput) deleteConfirmInput.value = '';
    if (detailDeleteBtn) detailDeleteBtn.disabled = true;

    if (srv) {
        syncDetailHeader(srv);
        populateSettingsForm(srv);
    } else {
        detailNameEl.textContent = name;
        deleteConfirmSlug.textContent = name;
        resetRenameControls(name);
        await refreshProjectsList();
        srv = getActiveProjectObj();
        if (srv) {
            syncDetailHeader(srv);
            populateSettingsForm(srv);
        }
    }

    const isBuilding = Boolean(
        forceWatch ||
        (srv && (normalizeDisplayStatus(srv.status, srv) === 'building' || srv.status === 'building'))
    );

    if (openRuntimeLogs || isBuilding) {
        setProjectLogMode('runtime', false);
        if (forceWatch) {
            clearDetailLogsForNewBuild();
            startBuildWatch(name);
        } else if (isBuilding) {
            startBuildWatch(name);
        } else {
            await fetchContainerLogsOnDemand();
        }
    } else {
        syncBuildWatch();
    }

    window.scrollTo({ top: 0, behavior: 'smooth' });
}

export function closeProjectDetail() {
    closeDrawer();
    if (renameCheckTimer) {
        clearTimeout(renameCheckTimer);
        renameCheckTimer = null;
    }
    state.activeDetailProject = null;
    state.containerLogsLoaded = false;
    syncBuildWatch();
    navigateTo('dashboard', 'Deployment Workspace');
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

export function initProjectDetailModule(callbacks = {}) {
    backToWorkspaceBtn = document.getElementById('backToWorkspaceBtn');
    detailNameEl = document.getElementById('detailName');
    detailStatusBadge = document.getElementById('detailStatusBadge');
    detailTierBadge = document.getElementById('detailTierBadge');
    detailBranchMeta = document.getElementById('detailBranchMeta');
    detailPreviewLink = document.getElementById('detailPreviewLink');
    detailManualDeployBtn = document.getElementById('detailManualDeployBtn');
    detailRefreshBtn = document.getElementById('detailRefreshBtn');
    projectMenuToggleBtn = document.getElementById('projectMenuToggleBtn');
    detailErrorBanner = document.getElementById('detailErrorBanner');
    detailActionBanner = document.getElementById('detailActionBanner');

    detailMaintenanceBtn = document.getElementById('detailMaintenanceBtn');
    detailMetaStatusText = document.getElementById('detailMetaStatusText');
    detailMetaStatusSub = document.getElementById('detailMetaStatusSub');
    detailQuickRestartBtn = document.getElementById('detailQuickRestartBtn');
    detailMetaRuntimeText = document.getElementById('detailMetaRuntimeText');
    detailMetaRuntimeSub = document.getElementById('detailMetaRuntimeSub');
    detailActiveSectionTag = document.getElementById('detailActiveSectionTag');
    detailMetaUpdatedText = document.getElementById('detailMetaUpdatedText');
    detailMetaUpdatedSub = document.getElementById('detailMetaUpdatedSub');

    projectSectionLogs = document.getElementById('projectSectionLogs');
    projectSectionMetrics = document.getElementById('projectSectionMetrics');
    projectSectionSettings = document.getElementById('projectSectionSettings');

    metricRamLimit = document.getElementById('metricRamLimit');
    metricCpuLimit = document.getElementById('metricCpuLimit');
    metricNetName = document.getElementById('metricNetName');
    metricStateText = document.getElementById('metricStateText');
    metricStateNote = document.getElementById('metricStateNote');

    projectSettingsTabs = document.getElementById('projectSettingsTabs');
    projSetTabs = {
        general: document.getElementById('projSetTab-general'),
        build: document.getElementById('projSetTab-build'),
        deploy: document.getElementById('projSetTab-deploy'),
        env: document.getElementById('projSetTab-env')
    };

    editProjectNameInput = document.getElementById('editProjectNameInput');
    saveProjectNameBtn = document.getElementById('saveProjectNameBtn');
    editProjectNameStatus = document.getElementById('editProjectNameStatus');
    errEditProjectName = document.getElementById('err-editProjectName');

    detailMaintenanceToggle = document.getElementById('detailMaintenanceToggle');
    detailMaintenanceLabel = document.getElementById('detailMaintenanceLabel');
    detailRestartBtn = document.getElementById('detailRestartBtn');
    detailRestartFeedback = document.getElementById('detailRestartFeedback');
    detailExportDbBtn = document.getElementById('detailExportDbBtn');
    detailDbFeedback = document.getElementById('detailDbFeedback');
    deleteConfirmSlug = document.getElementById('deleteConfirmSlug');
    deleteConfirmInput = document.getElementById('deleteConfirmInput');
    detailDeleteBtn = document.getElementById('detailDeleteBtn');
    errDeleteConfirm = document.getElementById('err-deleteConfirm');

    editRepoUrl = document.getElementById('editRepoUrl');
    editBranch = document.getElementById('editBranch');
    editRootDir = document.getElementById('editRootDir');
    editBuildCommand = document.getElementById('editBuildCommand');
    editPublishDirRow = document.getElementById('editPublishDirRow');
    editPublishDir = document.getElementById('editPublishDir');
    editBuildFeedback = document.getElementById('editBuildFeedback');
    saveBuildSettingsBtn = document.getElementById('saveBuildSettingsBtn');
    editPreDeployCommand = document.getElementById('editPreDeployCommand');
    editStartCommand = document.getElementById('editStartCommand');
    editInternalPort = document.getElementById('editInternalPort');
    editCustomDomain = document.getElementById('editCustomDomain');
    editDeployFeedback = document.getElementById('editDeployFeedback');
    saveDeploySettingsBtn = document.getElementById('saveDeploySettingsBtn');
    envModeKvBtn = document.getElementById('envModeKvBtn');
    envModeRawBtn = document.getElementById('envModeRawBtn');
    editEnvKvWrap = document.getElementById('editEnvKvWrap');
    editEnvRawWrap = document.getElementById('editEnvRawWrap');
    editEnvList = document.getElementById('editEnvList');
    editAddEnvBtn = document.getElementById('editAddEnvBtn');
    editEnvRawTextarea = document.getElementById('editEnvRawTextarea');
    editEnvFeedback = document.getElementById('editEnvFeedback');
    saveEnvSettingsBtn = document.getElementById('saveEnvSettingsBtn');

    projectDrawerBackdrop = document.getElementById('projectDrawerBackdrop');
    projectDrawer = document.getElementById('projectDrawer');
    drawerProjectName = document.getElementById('drawerProjectName');
    closeProjectDrawerBtn = document.getElementById('closeProjectDrawerBtn');
    drawerSuspendBtn = document.getElementById('drawerSuspendBtn');

    refreshProjectsList = callbacks.fetchProjects || (async () => {});
    navigateTo = callbacks.navigateTo || (() => {});

    backToWorkspaceBtn.addEventListener('click', closeProjectDetail);

    detailRefreshBtn.addEventListener('click', async () => {
        await refreshProjectsList();
        if (state.containerLogsLoaded) {
            await fetchContainerLogsOnDemand();
        }
    });

    detailManualDeployBtn?.addEventListener('click', triggerManualDeploy);

    // Project Rename live validation + submit
    editProjectNameInput?.addEventListener('input', () => {
        if (renameCheckTimer) {
            clearTimeout(renameCheckTimer);
            renameCheckTimer = null;
        }
        const seq = ++renameCheckSeq;
        renameNameAvailable = false;
        if (saveProjectNameBtn) saveProjectNameBtn.disabled = true;

        const candidate = editProjectNameInput.value.trim().toLowerCase();
        if (!candidate || candidate === state.activeDetailProject) {
            if (editProjectNameStatus) editProjectNameStatus.textContent = '';
            if (errEditProjectName) errEditProjectName.textContent = '';
            return;
        }

        if (!SERVICE_SLUG_REGEX.test(candidate)) {
            if (editProjectNameStatus) editProjectNameStatus.textContent = '';
            if (errEditProjectName) errEditProjectName.textContent = 'Use 2–50 lowercase letters, digits, or hyphens.';
            return;
        }

        if (errEditProjectName) errEditProjectName.textContent = '';
        if (editProjectNameStatus) editProjectNameStatus.textContent = 'Checking availability...';

        renameCheckTimer = setTimeout(() => {
            checkRenameAvailability(candidate, seq);
        }, 350);
    });

    saveProjectNameBtn?.addEventListener('click', handleProjectRename);

    // Drawer events
    projectMenuToggleBtn?.addEventListener('click', () => {
        if (projectDrawer.classList.contains('hidden')) openDrawer();
        else closeDrawer();
    });
    closeProjectDrawerBtn?.addEventListener('click', closeDrawer);
    projectDrawerBackdrop?.addEventListener('click', closeDrawer);

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && projectDrawer && !projectDrawer.classList.contains('hidden')) {
            closeDrawer();
        }
    });

    projectDrawer?.addEventListener('click', (e) => {
        const item = e.target.closest('.drawer-item[data-drawer-target]');
        if (!item) return;
        const target = item.dataset.drawerTarget;
        if (target.startsWith('settings:')) {
            setProjectDetailSection('settings', target.split(':')[1]);
        } else {
            setProjectDetailSection(target);
        }
    });

    // Back-to-logs buttons inside Metrics / Settings
    document.querySelectorAll('[data-project-nav="logs"]').forEach((btn) => {
        btn.addEventListener('click', () => setProjectDetailSection('logs'));
    });

    // Settings subtabs
    projectSettingsTabs?.addEventListener('click', (e) => {
        const btn = e.target.closest('.settings-subtab[data-settings-tab]');
        if (!btn) return;
        setSettingsTab(btn.dataset.settingsTab);
    });

    // Maintenance 503 toggles (synchronized across 3 triggers)
    const getCurrentMaintenance = () => Boolean(detailMaintenanceToggle?.checked);
    detailMaintenanceBtn?.addEventListener('click', () => toggleMaintenanceMode(!getCurrentMaintenance()));
    drawerSuspendBtn?.addEventListener('click', () => toggleMaintenanceMode(!getCurrentMaintenance()));
    detailMaintenanceToggle?.addEventListener('change', () => toggleMaintenanceMode(detailMaintenanceToggle.checked));

    // Restart buttons
    detailRestartBtn?.addEventListener('click', triggerRestart);
    detailQuickRestartBtn?.addEventListener('click', triggerRestart);

    // Save Build / Deploy / Env
    saveBuildSettingsBtn?.addEventListener('click', () => {
        saveProjectPatch({
            build: {
                repoUrl: editRepoUrl.value.trim(),
                branch: editBranch.value.trim() || 'main',
                rootDirectory: editRootDir.value.trim(),
                buildCommand: editBuildCommand.value.trim(),
                publishDirectory: editPublishDir.value.trim() || '.'
            }
        }, editBuildFeedback, saveBuildSettingsBtn);
    });

    saveDeploySettingsBtn?.addEventListener('click', () => {
        saveProjectPatch({
            deploy: {
                preDeployCommand: editPreDeployCommand.value.trim(),
                startCommand: editStartCommand.value.trim()
            },
            networking: {
                internalPort: Number(editInternalPort.value) || 3000,
                customDomain: editCustomDomain.value.trim().toLowerCase()
            }
        }, editDeployFeedback, saveDeploySettingsBtn);
    });

    envModeKvBtn?.addEventListener('click', () => setEnvEditorMode('kv'));
    envModeRawBtn?.addEventListener('click', () => setEnvEditorMode('raw'));

    editAddEnvBtn?.addEventListener('click', () => {
        editEnvList.appendChild(createEditEnvRow('', ''));
    });

    editEnvList?.addEventListener('click', (e) => {
        if (e.target.classList.contains('btn-icon-remove')) {
            e.target.closest('.env-row')?.remove();
        }
    });

    saveEnvSettingsBtn?.addEventListener('click', () => {
        saveProjectPatch(
            { environment: collectEditedEnvVars() },
            editEnvFeedback,
            saveEnvSettingsBtn
        );
    });

    // Database Backup Export
    detailExportDbBtn.addEventListener('click', async () => {
        if (!state.activeDetailProject) return;
        detailExportDbBtn.disabled = true;
        detailDbFeedback.textContent = 'Checking for database backup...';
        try {
            const url = `/api/services/${encodeURIComponent(state.activeDetailProject)}/database/download`;
            const res = await fetch(url, { credentials: 'same-origin' });
            if (handleUnauthorized(res)) return;
            if (!res.ok) {
                const data = await parseJsonSafe(res);
                detailDbFeedback.textContent = res.status === 404
                    ? 'No downloadable database found for this project.'
                    : (data.error || `Export failed (HTTP ${res.status}).`);
                return;
            }
            const blob = await res.blob();
            const downloadUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = downloadUrl;
            a.download = `${state.activeDetailProject}-backup.db`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(downloadUrl);
            detailDbFeedback.textContent = 'Database backup downloaded.';
        } catch (err) {
            detailDbFeedback.textContent = `Download error: ${err.message}`;
        } finally {
            detailExportDbBtn.disabled = false;
        }
    });

    // Delete project
    deleteConfirmInput.addEventListener('input', () => {
        errDeleteConfirm.textContent = '';
        detailDeleteBtn.disabled = deleteConfirmInput.value.trim() !== state.activeDetailProject;
    });

    detailDeleteBtn.addEventListener('click', async () => {
        if (!state.activeDetailProject) return;
        if (deleteConfirmInput.value.trim() !== state.activeDetailProject) {
            errDeleteConfirm.textContent = `Type "${state.activeDetailProject}" exactly to confirm deletion.`;
            return;
        }

        detailDeleteBtn.disabled = true;
        errDeleteConfirm.textContent = '';
        try {
            const res = await fetch(`/api/services/${encodeURIComponent(state.activeDetailProject)}`, {
                method: 'DELETE',
                credentials: 'same-origin'
            });
            if (handleUnauthorized(res)) return;
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                errDeleteConfirm.textContent = data.error || 'Failed to delete project.';
                detailDeleteBtn.disabled = false;
                return;
            }

            closeProjectDetail();
            await refreshProjectsList();
        } catch (err) {
            errDeleteConfirm.textContent = `Network error: ${err.message}`;
            detailDeleteBtn.disabled = false;
        }
    });
}