import { state } from './state.js';
import { getProjectPlan, isStaticService, normalizeDisplayStatus } from './utils.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';
import { fetchContainerLogsOnDemand, resetDetailLogsUI } from './logs.js';

let headerTitle;
let workspaceView;
let projectDetailView;
let bottomBuildConsole;
let backToWorkspaceBtn;
let detailNameEl;
let detailStatusBadge;
let detailTierBadge;
let detailBranchMeta;
let detailPreviewLink;
let detailRefreshBtn;
let detailErrorBanner;
let detailLogsPanel;
let detailRestartBtn;
let detailRestartFeedback;
let detailExportDbBtn;
let detailDbFeedback;
let deleteConfirmSlug;
let deleteConfirmInput;
let detailDeleteBtn;
let errDeleteConfirm;

let refreshProjectsList = async () => {};

export function syncDetailHeader(srv) {
    const name = srv.general?.name || srv.name;
    const isStatic = isStaticService(srv);
    const displayStatus = normalizeDisplayStatus(srv.status, srv);
    const plan = getProjectPlan(srv);
    const branch = srv.build?.branch || srv.branch || 'main';

    detailNameEl.textContent = name;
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

    // Static sites have no post-deploy logs panel or runtime container restart
    detailLogsPanel.classList.toggle('hidden', isStatic);
    detailRestartBtn.disabled = isStatic;

    deleteConfirmSlug.textContent = name;
}

export async function openProjectDetail(name) {
    const srv = state.cachedProjects.find((p) => (p.general?.name || p.name) === name);
    state.activeDetailProject = name;
    resetDetailLogsUI();

    headerTitle.textContent = `Project · ${name}`;
    workspaceView.classList.add('hidden');
    projectDetailView.classList.remove('hidden');

    detailRestartFeedback.textContent = '';
    detailDbFeedback.textContent = '';
    errDeleteConfirm.textContent = '';
    deleteConfirmInput.value = '';
    detailDeleteBtn.disabled = true;

    if (srv) {
        syncDetailHeader(srv);
    } else {
        detailNameEl.textContent = name;
        deleteConfirmSlug.textContent = name;
        await refreshProjectsList();
    }

    // Do not auto-fetch container logs on open; wait for explicit button press
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

export function closeProjectDetail() {
    state.activeDetailProject = null;
    state.containerLogsLoaded = false;
    headerTitle.textContent = 'Deployment Workspace';
    projectDetailView.classList.add('hidden');
    workspaceView.classList.remove('hidden');
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

export function initProjectDetailModule(callbacks = {}) {
    headerTitle = document.getElementById('headerTitle');
    workspaceView = document.getElementById('workspaceView');
    projectDetailView = document.getElementById('projectDetailView');
    bottomBuildConsole = document.getElementById('bottomBuildConsole');
    backToWorkspaceBtn = document.getElementById('backToWorkspaceBtn');
    detailNameEl = document.getElementById('detailName');
    detailStatusBadge = document.getElementById('detailStatusBadge');
    detailTierBadge = document.getElementById('detailTierBadge');
    detailBranchMeta = document.getElementById('detailBranchMeta');
    detailPreviewLink = document.getElementById('detailPreviewLink');
    detailRefreshBtn = document.getElementById('detailRefreshBtn');
    detailErrorBanner = document.getElementById('detailErrorBanner');
    detailLogsPanel = document.getElementById('detailLogsPanel');
    detailRestartBtn = document.getElementById('detailRestartBtn');
    detailRestartFeedback = document.getElementById('detailRestartFeedback');
    detailExportDbBtn = document.getElementById('detailExportDbBtn');
    detailDbFeedback = document.getElementById('detailDbFeedback');
    deleteConfirmSlug = document.getElementById('deleteConfirmSlug');
    deleteConfirmInput = document.getElementById('deleteConfirmInput');
    detailDeleteBtn = document.getElementById('detailDeleteBtn');
    errDeleteConfirm = document.getElementById('err-deleteConfirm');

    refreshProjectsList = callbacks.fetchProjects || (async () => {});

    backToWorkspaceBtn.addEventListener('click', closeProjectDetail);

    detailRefreshBtn.addEventListener('click', async () => {
        await refreshProjectsList();
        if (state.containerLogsLoaded) {
            await fetchContainerLogsOnDemand();
        }
    });

    detailRestartBtn.addEventListener('click', async () => {
        if (!state.activeDetailProject) return;
        detailRestartBtn.disabled = true;
        detailRestartFeedback.textContent = 'Restarting instance...';
        try {
            const res = await fetch(
                `/api/services/${encodeURIComponent(state.activeDetailProject)}/restart`,
                { method: 'POST', credentials: 'same-origin' }
            );
            if (handleUnauthorized(res)) return;
            const data = await parseJsonSafe(res);
            detailRestartFeedback.textContent = res.ok
                ? (data.message || 'Instance restarted successfully.')
                : (data.error || 'Failed to restart instance.');
            await refreshProjectsList();
            if (state.containerLogsLoaded) {
                await fetchContainerLogsOnDemand();
            }
        } catch (err) {
            detailRestartFeedback.textContent = `Restart failed: ${err.message}`;
        } finally {
            const srv = state.cachedProjects.find(
                (p) => (p.general?.name || p.name) === state.activeDetailProject
            );
            detailRestartBtn.disabled = Boolean(srv && isStaticService(srv));
        }
    });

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

            if (state.activeBottomProject === state.activeDetailProject) {
                state.activeBottomProject = null;
                bottomBuildConsole.classList.add('hidden');
            }
            closeProjectDetail();
            await refreshProjectsList();
        } catch (err) {
            errDeleteConfirm.textContent = `Network error: ${err.message}`;
            detailDeleteBtn.disabled = false;
        }
    });
}