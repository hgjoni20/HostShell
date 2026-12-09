import { state } from './state.js';
import { isStaticService, normalizeDisplayStatus } from './utils.js';
import {
    fetchContainerLogsOnDemand,
    resetDetailLogsUI,
    setProjectLogMode,
    startBuildWatch,
    syncBuildWatch,
    clearDetailLogsForNewBuild
} from './logs.js';
import {
    dom,
    ctx,
    initProjectDom,
    clearDetailAction,
    resetRenameControls,
    getActiveProjectObj
} from './project/projectContext.js';
import {
    closeDrawer,
    setProjectDetailSection,
    syncDetailHeader,
    bindHeaderAndNavEvents
} from './project/projectHeader.js';
import {
    populateSettingsForm,
    bindSettingsEvents
} from './project/projectSettings.js';
import { bindDangerZoneEvents } from './project/projectDangerZone.js';

export { setProjectDetailSection, syncDetailHeader };

export async function openProjectDetail(name, options = {}) {
    const openRuntimeLogs = Boolean(options?.openRuntimeLogs);
    const forceWatch = Boolean(options?.startWatch);
    let srv = state.cachedProjects.find((p) => (p.general?.name || p.name) === name) || null;

    state.activeDetailProject = name;
    clearDetailAction();
    resetDetailLogsUI(Boolean(srv && isStaticService(srv)));
    setProjectDetailSection('logs');

    ctx.callbacks.navigateTo('projectDetail', `Project · ${name}`);

    if (dom.detailRestartFeedback) dom.detailRestartFeedback.textContent = '';
    if (dom.detailDbFeedback) dom.detailDbFeedback.textContent = '';
    if (dom.editBuildFeedback) dom.editBuildFeedback.textContent = '';
    if (dom.editDeployFeedback) dom.editDeployFeedback.textContent = '';
    if (dom.editEnvFeedback) dom.editEnvFeedback.textContent = '';
    if (dom.errDeleteConfirm) dom.errDeleteConfirm.textContent = '';
    if (dom.deleteConfirmInput) dom.deleteConfirmInput.value = '';
    if (dom.detailDeleteBtn) dom.detailDeleteBtn.disabled = true;

    if (srv) {
        syncDetailHeader(srv);
        populateSettingsForm(srv);
    } else {
        dom.detailNameEl.textContent = name;
        dom.deleteConfirmSlug.textContent = name;
        resetRenameControls(name);
        await ctx.callbacks.fetchProjects();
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
    if (ctx.renameCheckTimer) {
        clearTimeout(ctx.renameCheckTimer);
        ctx.renameCheckTimer = null;
    }
    state.activeDetailProject = null;
    state.containerLogsLoaded = false;
    syncBuildWatch();
    ctx.callbacks.navigateTo('dashboard', 'Deployment Workspace');
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

export function initProjectDetailModule(callbacks = {}) {
    initProjectDom(callbacks);
    bindHeaderAndNavEvents({ onCloseDetail: closeProjectDetail });
    bindSettingsEvents();
    bindDangerZoneEvents({ onCloseDetail: closeProjectDetail });
}