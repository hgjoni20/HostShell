import { state } from '../state.js';
import { getProjectPlan, isStaticService, normalizeDisplayStatus, isSafePreviewUrl } from '../utils.js';
import { parseJsonSafe, handleUnauthorized } from '../api.js';
import {
    fetchContainerLogsOnDemand,
    setProjectLogMode,
    startBuildWatch,
    clearDetailLogsForNewBuild
} from '../logs.js';
import {
    dom,
    ctx,
    PLAN_SPECS,
    showDetailAction,
    clearDetailAction,
    formatUpdatedTime,
    getActiveProjectObj
} from './projectContext.js';

export function openDrawer() {
    if (!dom.projectDrawer || !dom.projectDrawerBackdrop) return;
    dom.projectDrawerBackdrop.classList.remove('hidden');
    dom.projectDrawer.classList.remove('hidden');
    dom.projectMenuToggleBtn?.setAttribute('aria-expanded', 'true');
}

export function closeDrawer() {
    if (!dom.projectDrawer || !dom.projectDrawerBackdrop) return;
    dom.projectDrawerBackdrop.classList.add('hidden');
    dom.projectDrawer.classList.add('hidden');
    dom.projectMenuToggleBtn?.setAttribute('aria-expanded', 'false');
}

function syncDrawerActiveItem() {
    if (!dom.projectDrawer) return;
    const currentKey = state.activeDetailSection === 'settings'
        ? `settings:${state.activeSettingsTab}`
        : state.activeDetailSection;

    dom.projectDrawer.querySelectorAll('.drawer-item[data-drawer-target]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.drawerTarget === currentKey);
    });
}

export function setSettingsTab(tab) {
    const valid = ['general', 'build', 'deploy', 'env'].includes(tab) ? tab : 'general';
    state.activeSettingsTab = valid;

    Object.entries(dom.projSetTabs || {}).forEach(([key, el]) => {
        if (el) el.classList.toggle('hidden', key !== valid);
    });

    if (dom.projectSettingsTabs) {
        dom.projectSettingsTabs.querySelectorAll('.settings-subtab[data-settings-tab]').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.settingsTab === valid);
        });
    }

    if (dom.detailActiveSectionTag) {
        dom.detailActiveSectionTag.textContent = `SETTINGS · ${valid.toUpperCase()}`;
    }
    syncDrawerActiveItem();
}

export function setProjectDetailSection(section, settingsTab = null) {
    const valid = ['logs', 'metrics', 'settings'].includes(section) ? section : 'logs';
    state.activeDetailSection = valid;

    dom.projectSectionLogs?.classList.toggle('hidden', valid !== 'logs');
    dom.projectSectionMetrics?.classList.toggle('hidden', valid !== 'metrics');
    dom.projectSectionSettings?.classList.toggle('hidden', valid !== 'settings');

    if (valid === 'settings') {
        setSettingsTab(settingsTab || state.activeSettingsTab || 'general');
    } else if (dom.detailActiveSectionTag) {
        dom.detailActiveSectionTag.textContent = valid.toUpperCase();
    }

    syncDrawerActiveItem();
    closeDrawer();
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

    dom.detailNameEl.textContent = name;
    if (dom.drawerProjectName) dom.drawerProjectName.textContent = name;
    dom.detailStatusBadge.textContent = displayStatus;
    dom.detailStatusBadge.className = `state-badge ${displayStatus}`;
    dom.detailTierBadge.textContent = plan;
    dom.detailBranchMeta.textContent = `branch: ${branch}`;

    if (srv.status === 'live' || srv.status === 'static') {
        const candidates = [srv.url, srv.previewUrl, `/preview/${encodeURIComponent(name)}/`];
        const safeHref = candidates.find((u) => isSafePreviewUrl(u)) || `/preview/${encodeURIComponent(name)}/`;
        dom.detailPreviewLink.href = safeHref;
        dom.detailPreviewLink.classList.remove('hidden');
    } else {
        dom.detailPreviewLink.removeAttribute('href');
        dom.detailPreviewLink.classList.add('hidden');
    }

    if (srv.lastError) {
        dom.detailErrorBanner.textContent = srv.lastError;
        dom.detailErrorBanner.classList.remove('hidden');
    } else {
        dom.detailErrorBanner.textContent = '';
        dom.detailErrorBanner.classList.add('hidden');
    }

    // Meta cards
    if (dom.detailMetaStatusText) dom.detailMetaStatusText.textContent = displayStatus.toUpperCase();
    if (dom.detailMetaStatusSub) {
        if (isBuilding) {
            dom.detailMetaStatusSub.textContent = 'Building & verifying startup health check...';
        } else if (isMaintenance) {
            dom.detailMetaStatusSub.textContent = 'Returning HTTP 503 Maintenance';
        } else if (displayStatus === 'live' || displayStatus === 'static') {
            dom.detailMetaStatusSub.textContent = 'Serving live traffic via Caddy';
        } else {
            dom.detailMetaStatusSub.textContent = 'Container not routing traffic';
        }
    }

    if (dom.detailMaintenanceBtn) {
        dom.detailMaintenanceBtn.textContent = isMaintenance ? '503 Maintenance: ON' : '503 Maintenance: OFF';
        dom.detailMaintenanceBtn.classList.toggle('is-active', isMaintenance);
    }
    if (dom.detailMaintenanceToggle) {
        dom.detailMaintenanceToggle.checked = isMaintenance;
    }
    if (dom.detailMaintenanceLabel) {
        dom.detailMaintenanceLabel.textContent = isMaintenance ? 'Enabled (HTTP 503)' : 'Disabled (Live traffic)';
    }
    if (dom.drawerSuspendBtn) {
        dom.drawerSuspendBtn.textContent = isMaintenance
            ? 'Resume Traffic (Disable 503)'
            : 'Suspend (503 Maintenance)';
    }

    if (dom.detailMetaRuntimeText) dom.detailMetaRuntimeText.textContent = planSpec.label;
    if (dom.detailMetaRuntimeSub) {
        dom.detailMetaRuntimeSub.textContent = isStatic
            ? `Branch ${branch} · Static Bundle`
            : `Port ${port} · paas-net`;
    }
    if (dom.detailMetaUpdatedText) dom.detailMetaUpdatedText.textContent = formatUpdatedTime(srv);
    if (dom.detailMetaUpdatedSub) dom.detailMetaUpdatedSub.textContent = `Branch: ${branch}`;

    // Metrics
    if (dom.metricRamLimit) dom.metricRamLimit.textContent = planSpec.ram;
    if (dom.metricCpuLimit) dom.metricCpuLimit.textContent = planSpec.cpu;
    if (dom.metricNetName) dom.metricNetName.textContent = isStatic ? 'caddy-static' : 'paas-net';
    if (dom.metricStateText) dom.metricStateText.textContent = displayStatus.toUpperCase();
    if (dom.metricStateNote) {
        dom.metricStateNote.textContent = isBuilding
            ? 'Deployment & health verification running'
            : (isMaintenance ? 'Traffic paused (503)' : 'Live status synced');
    }

    if (dom.detailRestartBtn) dom.detailRestartBtn.disabled = isStatic || isBuilding;
    if (dom.detailQuickRestartBtn) dom.detailQuickRestartBtn.disabled = isStatic || isBuilding;
    if (dom.detailManualDeployBtn && dom.detailManualDeployBtn.textContent !== 'Deploying...') {
        dom.detailManualDeployBtn.disabled = isBuilding;
    }

    dom.deleteConfirmSlug.textContent = name;
}

async function toggleMaintenanceMode(targetEnabled) {
    if (!state.activeDetailProject) return;
    clearDetailAction();
    if (dom.detailMaintenanceBtn) dom.detailMaintenanceBtn.disabled = true;
    if (dom.detailMaintenanceToggle) dom.detailMaintenanceToggle.disabled = true;
    if (dom.drawerSuspendBtn) dom.drawerSuspendBtn.disabled = true;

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
        await ctx.callbacks.fetchProjects();
    } catch (err) {
        showDetailAction(`Maintenance toggle error: ${err.message}`, true);
    } finally {
        if (dom.detailMaintenanceBtn) dom.detailMaintenanceBtn.disabled = false;
        if (dom.detailMaintenanceToggle) dom.detailMaintenanceToggle.disabled = false;
        if (dom.drawerSuspendBtn) dom.drawerSuspendBtn.disabled = false;
        closeDrawer();
    }
}

async function triggerRestart() {
    if (!state.activeDetailProject) return;
    if (dom.detailRestartBtn) dom.detailRestartBtn.disabled = true;
    if (dom.detailQuickRestartBtn) dom.detailQuickRestartBtn.disabled = true;
    if (dom.detailRestartFeedback) dom.detailRestartFeedback.textContent = 'Restarting instance...';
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
        if (dom.detailRestartFeedback) dom.detailRestartFeedback.textContent = msg;
        showDetailAction(msg, !res.ok);

        await ctx.callbacks.fetchProjects();
        if (state.containerLogsLoaded) {
            await fetchContainerLogsOnDemand();
        }
    } catch (err) {
        const msg = `Restart failed: ${err.message}`;
        if (dom.detailRestartFeedback) dom.detailRestartFeedback.textContent = msg;
        showDetailAction(msg, true);
    } finally {
        const srv = getActiveProjectObj();
        const isStatic = Boolean(srv && isStaticService(srv));
        if (dom.detailRestartBtn) dom.detailRestartBtn.disabled = isStatic;
        if (dom.detailQuickRestartBtn) dom.detailQuickRestartBtn.disabled = isStatic;
    }
}

async function triggerManualDeploy() {
    const projectName = state.activeDetailProject;
    if (!projectName) return;

    dom.detailManualDeployBtn.disabled = true;
    dom.detailManualDeployBtn.textContent = 'Deploying...';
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
        dom.detailManualDeployBtn.textContent = 'Manual Deploy';
        const srv = getActiveProjectObj();
        const isBuilding = Boolean(
            srv && (normalizeDisplayStatus(srv.status, srv) === 'building' || srv.status === 'building')
        );
        dom.detailManualDeployBtn.disabled = isBuilding;
    }
}

export function bindHeaderAndNavEvents({ onCloseDetail = () => {} } = {}) {
    dom.backToWorkspaceBtn.addEventListener('click', onCloseDetail);

    dom.detailRefreshBtn.addEventListener('click', async () => {
        await ctx.callbacks.fetchProjects();
        if (state.containerLogsLoaded) {
            await fetchContainerLogsOnDemand();
        }
    });

    dom.detailManualDeployBtn?.addEventListener('click', triggerManualDeploy);

    // Drawer events
    dom.projectMenuToggleBtn?.addEventListener('click', () => {
        if (dom.projectDrawer.classList.contains('hidden')) openDrawer();
        else closeDrawer();
    });
    dom.closeProjectDrawerBtn?.addEventListener('click', closeDrawer);
    dom.projectDrawerBackdrop?.addEventListener('click', closeDrawer);

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && dom.projectDrawer && !dom.projectDrawer.classList.contains('hidden')) {
            closeDrawer();
        }
    });

    dom.projectDrawer?.addEventListener('click', (e) => {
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
    dom.projectSettingsTabs?.addEventListener('click', (e) => {
        const btn = e.target.closest('.settings-subtab[data-settings-tab]');
        if (!btn) return;
        setSettingsTab(btn.dataset.settingsTab);
    });

    // Maintenance 503 toggles (synchronized across 3 triggers)
    const getCurrentMaintenance = () => Boolean(dom.detailMaintenanceToggle?.checked);
    dom.detailMaintenanceBtn?.addEventListener('click', () => toggleMaintenanceMode(!getCurrentMaintenance()));
    dom.drawerSuspendBtn?.addEventListener('click', () => toggleMaintenanceMode(!getCurrentMaintenance()));
    dom.detailMaintenanceToggle?.addEventListener('change', () => toggleMaintenanceMode(dom.detailMaintenanceToggle.checked));

    // Restart buttons
    dom.detailRestartBtn?.addEventListener('click', triggerRestart);
    dom.detailQuickRestartBtn?.addEventListener('click', triggerRestart);
}