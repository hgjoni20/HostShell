import { state } from './state.js';
import { setUnauthorizedHandler } from './api.js';
import { initLogsModule, fetchBottomBuildLogs, clearAllLogTerminals } from './logs.js';
import { initProjectsModule, fetchSystemStatus, fetchProjects, clearProjectsGrid } from './projects.js';
import { initProjectDetailModule, openProjectDetail, syncDetailHeader } from './projectDetail.js';
import { initDeployFormModule, updateRoutePreview, syncWorkloadModeUI, hideFeedback } from './deployForm.js';
import { initUserSettingsModule, openUserSettings, syncUserSettingsInfo, applySavedPreferences } from './userSettings.js';
import { initAuthModule, setAuthMode, showAuthGate, checkAuthOnLoad, performLogout } from './auth.js';

document.addEventListener('DOMContentLoaded', () => {
    const headerTitle = document.getElementById('headerTitle');
    const views = {
        auth: document.getElementById('authView'),
        dashboard: document.getElementById('workspaceView'),
        newProject: document.getElementById('newProjectView'),
        projectDetail: document.getElementById('projectDetailView'),
        userSettings: document.getElementById('userSettingsView')
    };

    function navigateTo(viewName, titleText) {
        state.activeView = viewName;
        Object.entries(views).forEach(([key, el]) => {
            if (el) el.classList.toggle('hidden', key !== viewName);
        });
        if (titleText && headerTitle) {
            headerTitle.textContent = titleText;
        }
    }

    setUnauthorizedHandler(showAuthGate);

    initLogsModule();

    initProjectDetailModule({
        fetchProjects,
        navigateTo
    });

    initProjectsModule({
        onOpenProject: openProjectDetail,
        onDetailProjectUpdated: syncDetailHeader,
        onRefreshBottomLogs: fetchBottomBuildLogs,
        onProjectsLoaded: syncUserSettingsInfo
    });

    initDeployFormModule({
        fetchProjects,
        openProjectDetail
    });

    initUserSettingsModule({
        navigateTo,
        onSignOut: performLogout
    });

    initAuthModule({
        navigateTo,
        onEnterWorkspace: async () => {
            applySavedPreferences();
            updateRoutePreview();
            syncWorkloadModeUI();
            syncUserSettingsInfo();
            await fetchSystemStatus();
            await fetchProjects();
        },
        onPollTick: async () => {
            await fetchProjects();
            if (state.activeView === 'newProject') {
                await fetchBottomBuildLogs();
            }
        },
        onLeaveWorkspace: () => {
            clearProjectsGrid();
            clearAllLogTerminals();
            hideFeedback();
        }
    });

    // Global navigation buttons
    document.getElementById('brandHomeBtn')?.addEventListener('click', () => {
        if (!state.currentUser) return;
        state.activeDetailProject = null;
        navigateTo('dashboard', 'Deployment Workspace');
    });

    document.getElementById('openNewProjectBtn')?.addEventListener('click', () => {
        hideFeedback();
        navigateTo('newProject', 'New Project');
        window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    document.getElementById('backFromNewProjectBtn')?.addEventListener('click', () => {
        navigateTo('dashboard', 'Deployment Workspace');
        window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    document.getElementById('openUserSettingsBtn')?.addEventListener('click', () => {
        openUserSettings('profile');
    });

    document.getElementById('dashUserSettingsBtn')?.addEventListener('click', () => {
        openUserSettings('profile');
    });

    setAuthMode('login');
    checkAuthOnLoad();
});