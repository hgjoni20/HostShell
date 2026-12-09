export const state = {
    currentUser: null,
    authMode: 'login', // 'login' | 'register'
    pendingVerificationEmail: '',
    pollTimer: null,
    autoPollEnabled: true,
    activeView: 'auth', // 'auth' | 'dashboard' | 'newProject' | 'projectDetail' | 'userSettings'
    cachedProjects: [],
    cachedDrafts: [],
    baseDomain: '',
    projectSearchQuery: '',
    activeDetailProject: null,
    activeDetailSection: 'logs', // 'logs' | 'metrics' | 'settings'
    activeSettingsTab: 'general', // 'general' | 'build' | 'deploy' | 'env'
    activeLogMode: 'app', // 'app' | 'runtime' | 'request'
    containerLogsLoaded: false
};