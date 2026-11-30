import { state } from './state.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';

const STORAGE_KEY = 'hostshell_ui_prefs';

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

let navigateTo = () => {};
let onSignOut = async () => {};

function loadPrefs() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (_) {
        return {};
    }
}

function savePrefs(patch) {
    try {
        const current = loadPrefs();
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...current, ...patch }));
    } catch (_) {
        // Ignore storage quota errors
    }
}

export function applySavedPreferences() {
    const prefs = loadPrefs();

    const fontSize = prefs.terminalFontSize || '12px';
    document.querySelectorAll('.terminal-box').forEach((el) => {
        el.style.fontSize = fontSize;
    });
    if (prefTerminalFontSize) prefTerminalFontSize.value = fontSize;

    const accent = prefs.accentColor || '#8b5cf6';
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

export function openUserSettings(tab = 'profile') {
    syncUserSettingsInfo();
    setUserTab(tab);
    if (deleteAccountFeedback) deleteAccountFeedback.textContent = '';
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

    navigateTo = callbacks.navigateTo || (() => {});
    onSignOut = callbacks.onSignOut || (async () => {});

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

    deleteAccountBtn?.addEventListener('click', async () => {
        const email = state.currentUser?.email || '';
        const typed = window.prompt(
            `This will permanently delete your account and all deployed services.\nType "${email}" to confirm:`
        );
        if (typed === null) return;
        if (typed.trim().toLowerCase() !== email.toLowerCase()) {
            deleteAccountFeedback.textContent = 'Confirmation email did not match.';
            return;
        }

        deleteAccountBtn.disabled = true;
        deleteAccountFeedback.textContent = 'Deleting account...';

        try {
            const res = await fetch('/api/auth/account', {
                method: 'DELETE',
                credentials: 'same-origin'
            });
            if (handleUnauthorized(res)) return;
            if (res.status === 404) {
                deleteAccountFeedback.textContent = 'Account deletion endpoint (DELETE /api/auth/account) is scheduled for Phase 2.';
                return;
            }
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                deleteAccountFeedback.textContent = data.error || `Failed to delete account (HTTP ${res.status}).`;
                return;
            }
            await onSignOut();
        } catch (err) {
            deleteAccountFeedback.textContent = `Network error: ${err.message}`;
        } finally {
            deleteAccountBtn.disabled = false;
        }
    });
}