import { state } from './state.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';
import { escapeHtml, safeStorageGet, safeStorageSet } from './utils.js';

const STORAGE_KEY = 'hostshell_ui_prefs';
const ALLOWED_FONT_SIZES = new Set(['11px', '12px', '13.5px']);
const ALLOWED_ACCENT_COLORS = new Set(['#8b5cf6', '#10b981', '#3b82f6', '#f59e0b']);

let backFromUserSettingsBtn;
let userSettingsNav;
let userTabs = {};
let profileEmailInput;
let profileProjectCount;
let prefTerminalFontSize;
let prefAccentColor;
let securitySignOutBtn;
let prefAutoPoll;
let prefAutoPollLabel;
let deleteAccountBtn;
let deleteAccountFeedback;

let deleteAccountModal;
let deleteAccountProjectBlock;
let deleteAccountProjectList;
let deleteAccountPasswordInput;
let errDeleteAccountPassword;
let deleteAccountModalFeedback;
let cancelDeleteAccountBtn;
let confirmDeleteAccountBtn;

let navigateTo = () => {};
let onSignOut = async () => {};
let onOpenProject = () => {};

function loadPrefs() {
    try {
        const raw = safeStorageGet(STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
        return {};
    }
}

function savePrefs(patch) {
    const current = loadPrefs();
    safeStorageSet(STORAGE_KEY, JSON.stringify({ ...current, ...patch }));
}

export function applySavedPreferences() {
    const prefs = loadPrefs();

    const fontSize = ALLOWED_FONT_SIZES.has(prefs.terminalFontSize) ? prefs.terminalFontSize : '12px';
    document.querySelectorAll('.terminal-box').forEach((el) => {
        el.style.fontSize = fontSize;
    });
    if (prefTerminalFontSize) prefTerminalFontSize.value = fontSize;

    const accent = ALLOWED_ACCENT_COLORS.has(prefs.accentColor) ? prefs.accentColor : '#8b5cf6';
    document.documentElement.style.setProperty('--accent-purple', accent);
    if (prefAccentColor) prefAccentColor.value = accent;

    const autoPoll = prefs.autoPoll !== undefined ? Boolean(prefs.autoPoll) : true;
    state.autoPollEnabled = autoPoll;
    if (prefAutoPoll) prefAutoPoll.checked = autoPoll;
    if (prefAutoPollLabel) prefAutoPollLabel.textContent = autoPoll ? 'Enabled' : 'Disabled';
}

export function syncUserSettingsInfo() {
    if (profileEmailInput) {
        profileEmailInput.value = state.currentUser?.email || '';
    }
    if (profileProjectCount) {
        const count = state.cachedProjects.length;
        profileProjectCount.textContent = `${count} ${count === 1 ? 'project' : 'projects'}`;
    }
}

function setUserTab(tab) {
    const valid = ['profile', 'appearance', 'security', 'other'].includes(tab) ? tab : 'profile';
    Object.entries(userTabs).forEach(([key, el]) => {
        if (el) el.classList.toggle('hidden', key !== valid);
    });
    if (userSettingsNav) {
        userSettingsNav.querySelectorAll('.user-nav-btn[data-user-tab]').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.userTab === valid);
        });
    }
}

function renderActiveProjectsGuard() {
    const projects = Array.isArray(state.cachedProjects) ? state.cachedProjects : [];
    const hasProjects = projects.length > 0;

    deleteAccountProjectBlock?.classList.toggle('hidden', !hasProjects);
    if (deleteAccountProjectList) {
        deleteAccountProjectList.innerHTML = hasProjects
            ? projects.map((proj) => {
                const name = String(proj.name || proj.general?.name || '');
                return `<li><a href="#" class="delete-guard-project-link" data-project-name="${escapeHtml(name)}">${escapeHtml(name)}</a></li>`;
            }).join('')
            : '';
    }

    if (confirmDeleteAccountBtn) {
        confirmDeleteAccountBtn.disabled = hasProjects;
    }
    if (deleteAccountPasswordInput) {
        deleteAccountPasswordInput.disabled = hasProjects;
    }
}

function openDeleteAccountModal() {
    if (errDeleteAccountPassword) errDeleteAccountPassword.textContent = '';
    if (deleteAccountModalFeedback) {
        deleteAccountModalFeedback.textContent = '';
        deleteAccountModalFeedback.classList.add('hidden');
    }
    if (deleteAccountPasswordInput) {
        deleteAccountPasswordInput.value = '';
    }
    renderActiveProjectsGuard();
    deleteAccountModal?.classList.remove('hidden');
    if (state.cachedProjects.length === 0) {
        deleteAccountPasswordInput?.focus();
    }
}

function closeDeleteAccountModal() {
    deleteAccountModal?.classList.add('hidden');
    if (deleteAccountPasswordInput) {
        deleteAccountPasswordInput.value = '';
    }
    if (errDeleteAccountPassword) errDeleteAccountPassword.textContent = '';
    if (deleteAccountModalFeedback) {
        deleteAccountModalFeedback.textContent = '';
        deleteAccountModalFeedback.classList.add('hidden');
    }
}

export function openUserSettings(tab = 'profile') {
    syncUserSettingsInfo();
    setUserTab(tab);
    if (deleteAccountFeedback) deleteAccountFeedback.textContent = '';
    closeDeleteAccountModal();
    navigateTo('userSettings', 'User Settings');
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

export function initUserSettingsModule(callbacks = {}) {
    backFromUserSettingsBtn = document.getElementById('backFromUserSettingsBtn');
    userSettingsNav = document.getElementById('userSettingsNav');
    userTabs = {
        profile: document.getElementById('userTab-profile'),
        appearance: document.getElementById('userTab-appearance'),
        security: document.getElementById('userTab-security'),
        other: document.getElementById('userTab-other')
    };

    profileEmailInput = document.getElementById('profileEmailInput');
    profileProjectCount = document.getElementById('profileProjectCount');
    prefTerminalFontSize = document.getElementById('prefTerminalFontSize');
    prefAccentColor = document.getElementById('prefAccentColor');
    securitySignOutBtn = document.getElementById('securitySignOutBtn');
    prefAutoPoll = document.getElementById('prefAutoPoll');
    prefAutoPollLabel = document.getElementById('prefAutoPollLabel');
    deleteAccountBtn = document.getElementById('deleteAccountBtn');
    deleteAccountFeedback = document.getElementById('deleteAccountFeedback');

    deleteAccountModal = document.getElementById('deleteAccountModal');
    deleteAccountProjectBlock = document.getElementById('deleteAccountProjectBlock');
    deleteAccountProjectList = document.getElementById('deleteAccountProjectList');
    deleteAccountPasswordInput = document.getElementById('deleteAccountPasswordInput');
    errDeleteAccountPassword = document.getElementById('err-deleteAccountPassword');
    deleteAccountModalFeedback = document.getElementById('deleteAccountModalFeedback');
    cancelDeleteAccountBtn = document.getElementById('cancelDeleteAccountBtn');
    confirmDeleteAccountBtn = document.getElementById('confirmDeleteAccountBtn');

    navigateTo = callbacks.navigateTo || (() => {});
    onSignOut = callbacks.onSignOut || (async () => {});
    onOpenProject = callbacks.onOpenProject || (() => {});

    applySavedPreferences();

    backFromUserSettingsBtn?.addEventListener('click', () => {
        navigateTo('dashboard', 'Deployment Workspace');
    });

    userSettingsNav?.addEventListener('click', (e) => {
        const btn = e.target.closest('.user-nav-btn[data-user-tab]');
        if (!btn) return;
        setUserTab(btn.dataset.userTab);
    });

    prefTerminalFontSize?.addEventListener('change', () => {
        savePrefs({ terminalFontSize: prefTerminalFontSize.value });
        applySavedPreferences();
    });

    prefAccentColor?.addEventListener('change', () => {
        savePrefs({ accentColor: prefAccentColor.value });
        applySavedPreferences();
    });

    prefAutoPoll?.addEventListener('change', () => {
        savePrefs({ autoPoll: prefAutoPoll.checked });
        applySavedPreferences();
    });

    securitySignOutBtn?.addEventListener('click', onSignOut);

    deleteAccountBtn?.addEventListener('click', openDeleteAccountModal);
    cancelDeleteAccountBtn?.addEventListener('click', closeDeleteAccountModal);

    deleteAccountPasswordInput?.addEventListener('input', () => {
        if (errDeleteAccountPassword) errDeleteAccountPassword.textContent = '';
        if (deleteAccountModalFeedback) {
            deleteAccountModalFeedback.textContent = '';
            deleteAccountModalFeedback.classList.add('hidden');
        }
    });

    deleteAccountProjectList?.addEventListener('click', (e) => {
        const link = e.target.closest('.delete-guard-project-link[data-project-name]');
        if (!link) return;
        e.preventDefault();
        const projectName = link.dataset.projectName;
        closeDeleteAccountModal();
        if (projectName) onOpenProject(projectName);
    });

    confirmDeleteAccountBtn?.addEventListener('click', async () => {
        if (Array.isArray(state.cachedProjects) && state.cachedProjects.length > 0) {
            renderActiveProjectsGuard();
            return;
        }

        const password = deleteAccountPasswordInput?.value || '';
        if (!password) {
            if (errDeleteAccountPassword) {
                errDeleteAccountPassword.textContent = 'Enter your current password to confirm.';
            }
            return;
        }

        confirmDeleteAccountBtn.disabled = true;
        if (deleteAccountModalFeedback) {
            deleteAccountModalFeedback.textContent = 'Deleting account...';
            deleteAccountModalFeedback.classList.remove('hidden');
        }

        try {
            const res = await fetch('/api/auth/account', {
                method: 'DELETE',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password })
            });
            if (handleUnauthorized(res)) {
                closeDeleteAccountModal();
                return;
            }
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                const msg = data.error || `Failed to delete account (HTTP ${res.status}).`;
                if (deleteAccountModalFeedback) {
                    deleteAccountModalFeedback.textContent = msg;
                    deleteAccountModalFeedback.classList.remove('hidden');
                }
                if (deleteAccountFeedback) deleteAccountFeedback.textContent = msg;
                return;
            }
            closeDeleteAccountModal();
            await onSignOut();
        } catch (err) {
            const msg = `Network error: ${err.message}`;
            if (deleteAccountModalFeedback) {
                deleteAccountModalFeedback.textContent = msg;
                deleteAccountModalFeedback.classList.remove('hidden');
            }
            if (deleteAccountFeedback) deleteAccountFeedback.textContent = msg;
        } finally {
            confirmDeleteAccountBtn.disabled = Array.isArray(state.cachedProjects) && state.cachedProjects.length > 0;
        }
    });
}