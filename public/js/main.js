import { state } from './state.js';
import { setUnauthorizedHandler } from './api.js';
import {
    initLogsModule,
    clearAllLogTerminals,
    isBuildWatchActive,
    syncBuildWatch
} from './logs.js';
import { initProjectsModule, fetchSystemStatus, fetchProjects, clearProjectsGrid } from './projects.js';
import { initProjectDetailModule, openProjectDetail, syncDetailHeader } from './projectDetail.js';
import {
    initDeployFormModule,
    updateRoutePreview,
    syncWorkloadModeUI,
    hideFeedback,
    openNewProjectWizard,
    loadSavedDrafts,
    clearDraftsOnLogout,
    saveDraftOnExitIfNeeded
} from './deployForm.js';
import {
    initUserSettingsModule,
    openUserSettings,
    syncUserSettingsInfo,
    applySavedPreferences,
    loadHostShellVersion
} from './userSettings.js';
import { initAuthModule, setAuthMode, showAuthGate, checkAuthOnLoad, performLogout } from './auth.js';

document.addEventListener('DOMContentLoaded', () => {
    const headerTitle = document.getElementById('headerTitle');
    const hostshellVersionBadge = document.getElementById('hostshellVersionBadge');
    const views = {
        auth: document.getElementById('authView'),
        dashboard: document.getElementById('workspaceView'),
        newProject: document.getElementById('newProjectView'),
        projectDetail: document.getElementById('projectDetailView'),
        userSettings: document.getElementById('userSettingsView')
    };

    const openUserSettingsBtn = document.getElementById('openUserSettingsBtn');
    const userAccountDropdown = document.getElementById('userAccountDropdown');
    const dropdownSettingsBtn = document.getElementById('dropdownSettingsBtn');
    const dropdownNewProjectBtn = document.getElementById('dropdownNewProjectBtn');
    const dropdownSignOutBtn = document.getElementById('dropdownSignOutBtn');

    const engineStatusBtn = document.getElementById('engineStatusPill');
    const engineStatusPopover = document.getElementById('engineStatusPopover');

    function closeAccountDropdown() {
        userAccountDropdown?.classList.add('hidden');
        openUserSettingsBtn?.setAttribute('aria-expanded', 'false');
    }

    function closeEnginePopover() {
        engineStatusPopover?.classList.add('hidden');
        engineStatusBtn?.setAttribute('aria-expanded', 'false');
    }

    function closeHeaderMenus() {
        closeAccountDropdown();
        closeEnginePopover();
    }

    function toggleAccountDropdown(e) {
        e.stopPropagation();
        if (!userAccountDropdown || !openUserSettingsBtn) return;
        const willOpen = userAccountDropdown.classList.contains('hidden');
        closeHeaderMenus();
        if (willOpen) {
            userAccountDropdown.classList.remove('hidden');
            openUserSettingsBtn.setAttribute('aria-expanded', 'true');
        }
    }

    function toggleEnginePopover(e) {
        e.stopPropagation();
        if (!engineStatusPopover || !engineStatusBtn) return;
        const willOpen = engineStatusPopover.classList.contains('hidden');
        closeHeaderMenus();
        if (willOpen) {
            engineStatusPopover.classList.remove('hidden');
            engineStatusBtn.setAttribute('aria-expanded', 'true');
        }
    }

    function navigateTo(viewName, titleText) {
        closeHeaderMenus();
        state.activeView = viewName;
        Object.entries(views).forEach(([key, el]) => {
            if (el) el.classList.toggle('hidden', key !== viewName);
        });
        if (titleText && headerTitle) {
            headerTitle.textContent = titleText;
        }
    }

    function goToNewProject() {
        closeHeaderMenus();
        hideFeedback();
        navigateTo('newProject', 'New Project');
        openNewProjectWizard();
        window.scrollTo({ top: 0, behavior: 'smooth' });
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
        onProjectsLoaded: syncUserSettingsInfo
    });

    initDeployFormModule({
        fetchProjects,
        openProjectDetail,
        navigateTo
    });

    initUserSettingsModule({
        navigateTo,
        onSignOut: performLogout,
        onOpenProject: openProjectDetail,
        onCloseHeaderMenus: closeHeaderMenus
    });

    initAuthModule({
        navigateTo,
        onEnterWorkspace: async () => {
            applySavedPreferences();
            updateRoutePreview();
            syncWorkloadModeUI();
            syncUserSettingsInfo();
            await fetchSystemStatus();
            await Promise.all([fetchProjects(), loadSavedDrafts(), loadHostShellVersion(false)]);
        },
        onPollTick: async () => {
            if (isBuildWatchActive()) return;
            await fetchProjects();
        },
        onLeaveWorkspace: () => {
            closeHeaderMenus();
            hostshellVersionBadge?.classList.add('hidden');
            clearProjectsGrid();
            clearAllLogTerminals();
            clearDraftsOnLogout();
            hideFeedback();
        }
    });

    // Global navigation buttons
    document.getElementById('brandHomeBtn')?.addEventListener('click', () => {
        if (!state.currentUser) return;
        saveDraftOnExitIfNeeded();
        state.activeDetailProject = null;
        state.containerLogsLoaded = false;
        syncBuildWatch();
        navigateTo('dashboard', 'Deployment Workspace');
        loadSavedDrafts();
    });

    document.getElementById('openNewProjectBtn')?.addEventListener('click', goToNewProject);

    document.getElementById('backFromNewProjectBtn')?.addEventListener('click', () => {
        saveDraftOnExitIfNeeded();
        navigateTo('dashboard', 'Deployment Workspace');
        loadSavedDrafts();
        window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    openUserSettingsBtn?.addEventListener('click', toggleAccountDropdown);
    engineStatusBtn?.addEventListener('click', toggleEnginePopover);

    engineStatusBtn?.addEventListener('focus', () => {
        if (!engineStatusBtn.matches(':focus-visible')) return;
        closeAccountDropdown();
        engineStatusPopover?.classList.remove('hidden');
        engineStatusBtn.setAttribute('aria-expanded', 'true');
    });

    engineStatusBtn?.addEventListener('blur', () => {
        closeEnginePopover();
    });

    dropdownSettingsBtn?.addEventListener('click', () => {
        closeHeaderMenus();
        openUserSettings('profile');
    });

    dropdownNewProjectBtn?.addEventListener('click', goToNewProject);

    dropdownSignOutBtn?.addEventListener('click', async () => {
        closeHeaderMenus();
        await performLogout();
    });

    document.addEventListener('pointerdown', (e) => {
        if (e.target.closest('#userAccountBar') || e.target.closest('.engine-indicator-wrap')) {
            return;
        }
        closeHeaderMenus();
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeHeaderMenus();
        }
    });

    document.getElementById('dashUserSettingsBtn')?.addEventListener('click', () => {
        closeHeaderMenus();
        openUserSettings('profile');
    });

    setAuthMode('login');
    checkAuthOnLoad();
});