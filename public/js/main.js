import { state } from './state.js';
import { setUnauthorizedHandler } from './api.js';
import { initLogsModule, fetchBottomBuildLogs, clearAllLogTerminals } from './logs.js';
import { initProjectsModule, fetchSystemStatus, fetchProjects, clearProjectsGrid } from './projects.js';
import { initProjectDetailModule, openProjectDetail, syncDetailHeader } from './projectDetail.js';
import { initDeployFormModule, updateRoutePreview, syncWorkloadModeUI, hideFeedback } from './deployForm.js';
import { initAuthModule, setAuthMode, showAuthGate, checkAuthOnLoad } from './auth.js';

document.addEventListener('DOMContentLoaded', () => {
    setUnauthorizedHandler(showAuthGate);

    initLogsModule();

    initProjectDetailModule({
        fetchProjects
    });

    initProjectsModule({
        onOpenProject: openProjectDetail,
        onDetailProjectUpdated: syncDetailHeader,
        onRefreshBottomLogs: fetchBottomBuildLogs
    });

    initDeployFormModule({
        fetchProjects,
        openProjectDetail
    });

    initAuthModule({
        onEnterWorkspace: async () => {
            updateRoutePreview();
            syncWorkloadModeUI();
            await fetchSystemStatus();
            await fetchProjects();
        },
        onPollTick: async () => {
            await fetchProjects();
            if (!state.activeDetailProject) {
                await fetchBottomBuildLogs();
            }
        },
        onLeaveWorkspace: () => {
            clearProjectsGrid();
            clearAllLogTerminals();
            hideFeedback();
        }
    });

    setAuthMode('login');
    checkAuthOnLoad();
});