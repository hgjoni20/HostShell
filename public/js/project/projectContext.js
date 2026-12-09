import { state } from '../state.js';

export const SERVICE_SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;

export const PLAN_SPECS = {
    static: { ram: 'Static (Caddy)', cpu: 'Edge / File Host', label: 'Static · Caddy' },
    micro: { ram: '256 MB', cpu: '0.5 vCPU', label: 'Micro · Container' },
    standard: { ram: '512 MB', cpu: '1.0 vCPU', label: 'Standard · Container' },
    pro: { ram: '1024 MB', cpu: '2.0 vCPU', label: 'Pro · Container' }
};

export const dom = {};

export const ctx = {
    envEditorMode: 'kv', // 'kv' | 'raw'
    renameCheckTimer: null,
    renameCheckSeq: 0,
    renameNameAvailable: false,
    callbacks: {
        fetchProjects: async () => {},
        navigateTo: () => {}
    }
};

export function initProjectDom(callbacks = {}) {
    dom.backToWorkspaceBtn = document.getElementById('backToWorkspaceBtn');
    dom.detailNameEl = document.getElementById('detailName');
    dom.detailStatusBadge = document.getElementById('detailStatusBadge');
    dom.detailTierBadge = document.getElementById('detailTierBadge');
    dom.detailBranchMeta = document.getElementById('detailBranchMeta');
    dom.detailPreviewLink = document.getElementById('detailPreviewLink');
    dom.detailManualDeployBtn = document.getElementById('detailManualDeployBtn');
    dom.detailRefreshBtn = document.getElementById('detailRefreshBtn');
    dom.projectMenuToggleBtn = document.getElementById('projectMenuToggleBtn');
    dom.detailErrorBanner = document.getElementById('detailErrorBanner');
    dom.detailActionBanner = document.getElementById('detailActionBanner');

    // Meta strip
    dom.detailMaintenanceBtn = document.getElementById('detailMaintenanceBtn');
    dom.detailMetaStatusText = document.getElementById('detailMetaStatusText');
    dom.detailMetaStatusSub = document.getElementById('detailMetaStatusSub');
    dom.detailQuickRestartBtn = document.getElementById('detailQuickRestartBtn');
    dom.detailMetaRuntimeText = document.getElementById('detailMetaRuntimeText');
    dom.detailMetaRuntimeSub = document.getElementById('detailMetaRuntimeSub');
    dom.detailActiveSectionTag = document.getElementById('detailActiveSectionTag');
    dom.detailMetaUpdatedText = document.getElementById('detailMetaUpdatedText');
    dom.detailMetaUpdatedSub = document.getElementById('detailMetaUpdatedSub');

    // Sections
    dom.projectSectionLogs = document.getElementById('projectSectionLogs');
    dom.projectSectionMetrics = document.getElementById('projectSectionMetrics');
    dom.projectSectionSettings = document.getElementById('projectSectionSettings');

    // Metrics
    dom.metricRamLimit = document.getElementById('metricRamLimit');
    dom.metricCpuLimit = document.getElementById('metricCpuLimit');
    dom.metricNetName = document.getElementById('metricNetName');
    dom.metricStateText = document.getElementById('metricStateText');
    dom.metricStateNote = document.getElementById('metricStateNote');

    // Settings tabs
    dom.projectSettingsTabs = document.getElementById('projectSettingsTabs');
    dom.projSetTabs = {
        general: document.getElementById('projSetTab-general'),
        build: document.getElementById('projSetTab-build'),
        deploy: document.getElementById('projSetTab-deploy'),
        env: document.getElementById('projSetTab-env')
    };

    // General & Danger Zone
    dom.editProjectNameInput = document.getElementById('editProjectNameInput');
    dom.saveProjectNameBtn = document.getElementById('saveProjectNameBtn');
    dom.editProjectNameStatus = document.getElementById('editProjectNameStatus');
    dom.errEditProjectName = document.getElementById('err-editProjectName');
    dom.detailMaintenanceToggle = document.getElementById('detailMaintenanceToggle');
    dom.detailMaintenanceLabel = document.getElementById('detailMaintenanceLabel');
    dom.detailRestartBtn = document.getElementById('detailRestartBtn');
    dom.detailRestartFeedback = document.getElementById('detailRestartFeedback');
    dom.detailExportDbBtn = document.getElementById('detailExportDbBtn');
    dom.detailDbFeedback = document.getElementById('detailDbFeedback');
    dom.deleteConfirmSlug = document.getElementById('deleteConfirmSlug');
    dom.deleteConfirmInput = document.getElementById('deleteConfirmInput');
    dom.detailDeleteBtn = document.getElementById('detailDeleteBtn');
    dom.errDeleteConfirm = document.getElementById('err-deleteConfirm');

    // Edit form controls
    dom.editRepoUrl = document.getElementById('editRepoUrl');
    dom.editBranch = document.getElementById('editBranch');
    dom.editRootDir = document.getElementById('editRootDir');
    dom.editBuildCommand = document.getElementById('editBuildCommand');
    dom.editPublishDirRow = document.getElementById('editPublishDirRow');
    dom.editPublishDir = document.getElementById('editPublishDir');
    dom.editBuildFeedback = document.getElementById('editBuildFeedback');
    dom.saveBuildSettingsBtn = document.getElementById('saveBuildSettingsBtn');
    dom.editPreDeployCommand = document.getElementById('editPreDeployCommand');
    dom.editStartCommand = document.getElementById('editStartCommand');
    dom.editInternalPort = document.getElementById('editInternalPort');
    dom.editCustomDomain = document.getElementById('editCustomDomain');
    dom.editDeployFeedback = document.getElementById('editDeployFeedback');
    dom.saveDeploySettingsBtn = document.getElementById('saveDeploySettingsBtn');
    dom.envModeKvBtn = document.getElementById('envModeKvBtn');
    dom.envModeRawBtn = document.getElementById('envModeRawBtn');
    dom.editEnvKvWrap = document.getElementById('editEnvKvWrap');
    dom.editEnvRawWrap = document.getElementById('editEnvRawWrap');
    dom.editEnvList = document.getElementById('editEnvList');
    dom.editAddEnvBtn = document.getElementById('editAddEnvBtn');
    dom.editEnvRawTextarea = document.getElementById('editEnvRawTextarea');
    dom.editEnvFeedback = document.getElementById('editEnvFeedback');
    dom.saveEnvSettingsBtn = document.getElementById('saveEnvSettingsBtn');

    // Drawer
    dom.projectDrawerBackdrop = document.getElementById('projectDrawerBackdrop');
    dom.projectDrawer = document.getElementById('projectDrawer');
    dom.drawerProjectName = document.getElementById('drawerProjectName');
    dom.closeProjectDrawerBtn = document.getElementById('closeProjectDrawerBtn');
    dom.drawerSuspendBtn = document.getElementById('drawerSuspendBtn');

    ctx.callbacks = {
        fetchProjects: callbacks.fetchProjects || (async () => {}),
        navigateTo: callbacks.navigateTo || (() => {})
    };
}

export function showDetailAction(msg, isError = false) {
    if (!dom.detailActionBanner) return;
    dom.detailActionBanner.textContent = msg;
    dom.detailActionBanner.className = `feedback-banner ${isError ? 'err' : 'ok'}`;
}

export function clearDetailAction() {
    if (!dom.detailActionBanner) return;
    dom.detailActionBanner.textContent = '';
    dom.detailActionBanner.className = 'feedback-banner hidden';
}

export function resetRenameControls(projectName = '') {
    if (ctx.renameCheckTimer) {
        clearTimeout(ctx.renameCheckTimer);
        ctx.renameCheckTimer = null;
    }
    ctx.renameCheckSeq++;
    ctx.renameNameAvailable = false;

    if (dom.editProjectNameInput) dom.editProjectNameInput.value = projectName;
    if (dom.saveProjectNameBtn) {
        dom.saveProjectNameBtn.disabled = true;
        dom.saveProjectNameBtn.textContent = 'Rename';
    }
    if (dom.editProjectNameStatus) dom.editProjectNameStatus.textContent = '';
    if (dom.errEditProjectName) dom.errEditProjectName.textContent = '';
}

export function formatUpdatedTime(srv) {
    const raw = srv.updatedAt || srv.updated_at || srv.lastDeployedAt || srv.createdAt || srv.created_at;
    if (!raw) return 'Active session';
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return String(raw);
    return d.toLocaleString();
}

export function getActiveProjectObj() {
    return state.cachedProjects.find(
        (p) => (p.general?.name || p.name) === state.activeDetailProject
    ) || null;
}