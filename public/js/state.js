export const state = {
    currentUser: null,
    authMode: 'login', // 'login' | 'register'
    pendingVerificationEmail: '',
    pollTimer: null,
    cachedProjects: [],
    activeBottomProject: null,
    activeDetailProject: null,
    containerLogsLoaded: false
};