import { state } from './state.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';
import {
    escapeHtml,
    safeStorageGet,
    safeStorageSet,
    copyToClipboard,
    showCopyButtonFeedback
} from './utils.js';

const STORAGE_KEY = 'hostshell_ui_prefs';
const USERNAME_REGEX = /^[a-z0-9][a-z0-9._-]{1,28}[a-z0-9]$/;
const ALLOWED_FONT_SIZES = new Set(['11px', '12px', '13.5px', '14px', '16px']);
const ALLOWED_ACCENT_COLORS = new Set(['#8b5cf6', '#10b981', '#3b82f6', '#f59e0b']);
const ALLOWED_BORDER_COLORS = new Set(['#26262a', '#8b5cf6', '#a1a1aa', '#10b981', '#3b82f6', '#f59e0b']);
const ALLOWED_DARKNESS_THEMES = new Set(['obsidian', 'pitch', 'charcoal', 'slate']);

let backFromUserSettingsBtn;
let userSettingsNav;
let userTabs = {};
let profileFullNameInput;
let profileSurnameInput;
let profileUsernameInput;
let profileUsernameStatus;
let profileEmailInput;
let profileProjectCount;
let profileSaveFeedback;
let saveProfileBtn;
let prefTerminalFontSize;
let prefAccentColor;
let prefBorderColor;
let prefThemeDarkness;

let toggleResetPasswordBtn;
let resetPasswordBox;
let resetPasswordForm;
let currentPasswordInput;
let newPasswordInput;
let repeatNewPasswordInput;
let errCurrentPassword;
let errNewPassword;
let errRepeatNewPassword;
let resetPasswordFeedback;
let submitResetPasswordBtn;
let cancelResetPasswordBtn;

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

let hostshellVersionBadge;
let hsCurrentVersionBadge;
let hsUpdateStatusBadge;
let hsCheckUpdatesBtn;
let hsUpdateDetailsBox;
let hsUpdateCliCommand;
let hsCopyUpdateCmdBtn;
let hsReleaseNotesLink;
let hsReleaseNotesPreview;
let hsVersionFeedback;

let deleteAccountKeydownBound = false;
let usernameCheckTimer = null;
let usernameCheckSeq = 0;

let navigateTo = () => {};
let onSignOut = async () => {};
let onOpenProject = () => {};
let onCloseHeaderMenus = () => {};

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

function normalizePxFontSize(rawVal) {
    if (!rawVal) return '12px';
    const str = String(rawVal).trim();
    if (ALLOWED_FONT_SIZES.has(str)) return str;
    const num = Number(str.replace(/px$/i, ''));
    if (Number.isFinite(num) && num >= 10 && num <= 24) {
        return `${num}px`;
    }
    return '12px';
}

function isSafeHttpsUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
        return new URL(rawUrl.trim()).protocol === 'https:';
    } catch (_) {
        return false;
    }
}

export function applySavedPreferences() {
    const prefs = loadPrefs();

    const fontSize = normalizePxFontSize(prefs.terminalFontSize);
    document.documentElement.style.setProperty('--terminal-font-size', fontSize);
    document.querySelectorAll('.terminal-box').forEach((el) => {
        el.style.fontSize = fontSize;
    });
    if (prefTerminalFontSize) {
        if (!Array.from(prefTerminalFontSize.options).some((opt) => opt.value === fontSize)) {
            const customOpt = document.createElement('option');
            customOpt.value = fontSize;
            customOpt.textContent = `${fontSize} (Custom)`;
            prefTerminalFontSize.appendChild(customOpt);
        }
        prefTerminalFontSize.value = fontSize;
    }

    const accent = ALLOWED_ACCENT_COLORS.has(prefs.accentColor) ? prefs.accentColor : '#8b5cf6';
    document.documentElement.style.setProperty('--accent-purple', accent);
    document.documentElement.style.setProperty('--accent-primary', accent);
    if (prefAccentColor) prefAccentColor.value = accent;

    const borderColor = ALLOWED_BORDER_COLORS.has(prefs.borderColor) ? prefs.borderColor : '#26262a';
    document.documentElement.style.setProperty('--accent-border', borderColor);
    if (prefBorderColor) prefBorderColor.value = borderColor;

    const darkness = ALLOWED_DARKNESS_THEMES.has(prefs.themeDarkness) ? prefs.themeDarkness : 'obsidian';
    document.documentElement.dataset.themeDarkness = darkness;
    if (prefThemeDarkness) prefThemeDarkness.value = darkness;

    const autoPoll = prefs.autoPoll !== undefined ? Boolean(prefs.autoPoll) : true;
    state.autoPollEnabled = autoPoll;
    if (prefAutoPoll) prefAutoPoll.checked = autoPoll;
    if (prefAutoPollLabel) prefAutoPollLabel.textContent = autoPoll ? 'Enabled' : 'Disabled';
}

export function syncUserSettingsInfo() {
    if (profileFullNameInput) {
        profileFullNameInput.value = state.currentUser?.fullName || '';
    }
    if (profileSurnameInput) {
        profileSurnameInput.value = state.currentUser?.surname || '';
    }
    if (profileUsernameInput) {
        profileUsernameInput.value = state.currentUser?.username || '';
    }
    if (profileUsernameStatus) {
        profileUsernameStatus.textContent = '';
    }
    if (profileEmailInput) {
        profileEmailInput.value = state.currentUser?.email || '';
    }
    if (profileProjectCount) {
        const count = state.cachedProjects.length;
        profileProjectCount.textContent = `${count} ${count === 1 ? 'project' : 'projects'}`;
    }
}

export async function loadHostShellVersion(refresh = false) {
    if (hsCheckUpdatesBtn) {
        hsCheckUpdatesBtn.disabled = true;
        hsCheckUpdatesBtn.textContent = refresh ? 'Checking...' : 'Check for Updates';
    }
    if (hsVersionFeedback && refresh) {
        hsVersionFeedback.textContent = 'Checking GitHub Releases...';
    }

    try {
        const url = refresh ? '/api/system/version?refresh=1' : '/api/system/version';
        const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store' });
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);

        if (!res.ok) {
            if (hsVersionFeedback) {
                hsVersionFeedback.textContent = data.error || 'Could not check for updates right now.';
            }
            return;
        }

        const currentLabel = data.currentVersion ? `v${data.currentVersion}` : 'v—';
        if (hsCurrentVersionBadge) hsCurrentVersionBadge.textContent = currentLabel;
        if (hostshellVersionBadge) {
            hostshellVersionBadge.textContent = data.updateAvailable
                ? `${currentLabel} • Update`
                : currentLabel;
            hostshellVersionBadge.classList.remove('hidden');
        }

        if (data.updateAvailable && data.latestVersion) {
            if (hsUpdateStatusBadge) {
                hsUpdateStatusBadge.textContent = `Update available: v${data.latestVersion}`;
                hsUpdateStatusBadge.className = 'state-badge live';
                hsUpdateStatusBadge.classList.remove('hidden');
            }
            hsUpdateDetailsBox?.classList.remove('hidden');
            if (hsUpdateCliCommand) {
                hsUpdateCliCommand.value = 'sudo hostshell update';
                hsUpdateCliCommand.dataset.copyValue = 'sudo hostshell update';
            }
            if (hsReleaseNotesLink) {
                if (isSafeHttpsUrl(data.releaseUrl)) {
                    hsReleaseNotesLink.href = data.releaseUrl;
                    hsReleaseNotesLink.classList.remove('hidden');
                } else {
                    hsReleaseNotesLink.removeAttribute('href');
                    hsReleaseNotesLink.classList.add('hidden');
                }
            }
            if (hsReleaseNotesPreview) {
                if (data.changelog && String(data.changelog).trim()) {
                    hsReleaseNotesPreview.textContent = String(data.changelog).trim();
                    hsReleaseNotesPreview.classList.remove('hidden');
                } else {
                    hsReleaseNotesPreview.textContent = '';
                    hsReleaseNotesPreview.classList.add('hidden');
                }
            }
            if (hsVersionFeedback) {
                const publishedDate = data.publishedAt ? new Date(data.publishedAt) : null;
                hsVersionFeedback.textContent =
                    publishedDate && !Number.isNaN(publishedDate.getTime())
                        ? `Published: ${publishedDate.toLocaleDateString()}`
                        : '';
            }
        } else {
            if (hsUpdateStatusBadge) {
                hsUpdateStatusBadge.textContent = data.error ? 'Offline / Unchecked' : 'Up to date';
                hsUpdateStatusBadge.className = 'state-badge';
                hsUpdateStatusBadge.classList.remove('hidden');
            }
            hsUpdateDetailsBox?.classList.add('hidden');
            if (hsVersionFeedback) {
                hsVersionFeedback.textContent = data.error
                    ? `Update check unavailable: ${data.error}`
                    : (data.cached ? 'Showing cached release status (6h TTL).' : 'Running the latest release.');
            }
        }
    } catch (err) {
        if (hsVersionFeedback) {
            hsVersionFeedback.textContent = `Offline or unreachable: ${err.message}`;
        }
    } finally {
        if (hsCheckUpdatesBtn) {
            hsCheckUpdatesBtn.disabled = false;
            hsCheckUpdatesBtn.textContent = 'Check for Updates';
        }
    }
}

function clearResetPasswordForm(hideBox = false) {
    if (errCurrentPassword) errCurrentPassword.textContent = '';
    if (errNewPassword) errNewPassword.textContent = '';
    if (errRepeatNewPassword) errRepeatNewPassword.textContent = '';
    if (resetPasswordFeedback) {
        resetPasswordFeedback.textContent = '';
        resetPasswordFeedback.className = 'feedback-banner err hidden';
    }
    if (currentPasswordInput) currentPasswordInput.value = '';
    if (newPasswordInput) newPasswordInput.value = '';
    if (repeatNewPasswordInput) repeatNewPasswordInput.value = '';
    if (hideBox && resetPasswordBox) {
        resetPasswordBox.classList.add('hidden');
    }
}

async function handleResetPasswordSubmit(e) {
    e.preventDefault();
    if (errCurrentPassword) errCurrentPassword.textContent = '';
    if (errNewPassword) errNewPassword.textContent = '';
    if (errRepeatNewPassword) errRepeatNewPassword.textContent = '';
    if (resetPasswordFeedback) {
        resetPasswordFeedback.textContent = '';
        resetPasswordFeedback.className = 'feedback-banner err hidden';
    }

    const currentPassword = currentPasswordInput?.value || '';
    const newPassword = newPasswordInput?.value || '';
    const repeatNewPassword = repeatNewPasswordInput?.value || '';
    let valid = true;

    if (!currentPassword) {
        if (errCurrentPassword) errCurrentPassword.textContent = 'Enter your current password.';
        valid = false;
    }
    if (!newPassword || newPassword.length < 8 || newPassword.length > 128) {
        if (errNewPassword) errNewPassword.textContent = 'New password must be 8–128 characters.';
        valid = false;
    }
    if (!repeatNewPassword || newPassword !== repeatNewPassword) {
        if (errRepeatNewPassword) errRepeatNewPassword.textContent = 'Passwords do not match.';
        valid = false;
    }
    if (!valid) return;

    if (submitResetPasswordBtn) {
        submitResetPasswordBtn.disabled = true;
        submitResetPasswordBtn.textContent = 'Updating...';
    }

    try {
        const res = await fetch('/api/auth/change-password', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ currentPassword, newPassword })
        });
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);

        if (!res.ok) {
            if (resetPasswordFeedback) {
                resetPasswordFeedback.textContent = data.error || 'Failed to update password.';
                resetPasswordFeedback.className = 'feedback-banner err';
            }
            return;
        }

        clearResetPasswordForm(false);
        if (resetPasswordFeedback) {
            resetPasswordFeedback.textContent = data.message || 'Password updated successfully.';
            resetPasswordFeedback.className = 'feedback-banner ok';
        }
    } catch (err) {
        if (resetPasswordFeedback) {
            resetPasswordFeedback.textContent = `Network error: ${err.message}`;
            resetPasswordFeedback.className = 'feedback-banner err';
        }
    } finally {
        if (submitResetPasswordBtn) {
            submitResetPasswordBtn.disabled = false;
            submitResetPasswordBtn.textContent = 'Update Password';
        }
    }
}

async function checkProfileUsernameAvailability(candidate, seq) {
    try {
        const res = await fetch(
            `/api/auth/check-username?username=${encodeURIComponent(candidate)}`,
            { credentials: 'same-origin', cache: 'no-store' }
        );
        if (seq !== usernameCheckSeq) return;
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);
        if (seq !== usernameCheckSeq) return;

        if (!res.ok) {
            if (profileUsernameStatus) profileUsernameStatus.textContent = data.error || 'Invalid username.';
            return;
        }
        if (profileUsernameStatus) {
            profileUsernameStatus.textContent = data.available
                ? `✓ "${candidate}" is available`
                : (data.reason || `"${candidate}" is already taken.`);
        }
    } catch (_) {}
}

function scheduleProfileUsernameCheck() {
    if (usernameCheckTimer) {
        clearTimeout(usernameCheckTimer);
        usernameCheckTimer = null;
    }
    const seq = ++usernameCheckSeq;
    const candidate = String(profileUsernameInput?.value || '').trim().toLowerCase();
    const current = String(state.currentUser?.username || '').trim().toLowerCase();

    if (!candidate || candidate === current) {
        if (profileUsernameStatus) profileUsernameStatus.textContent = '';
        return;
    }
    if (!USERNAME_REGEX.test(candidate)) {
        if (profileUsernameStatus) {
            profileUsernameStatus.textContent = 'Use 3–30 lowercase letters, digits, ".", "_", or "-".';
        }
        return;
    }

    if (profileUsernameStatus) profileUsernameStatus.textContent = 'Checking availability...';
    usernameCheckTimer = setTimeout(() => {
        checkProfileUsernameAvailability(candidate, seq);
    }, 300);
}

async function handleSaveProfile() {
    const fullName = String(profileFullNameInput?.value || '').trim();
    const surname = String(profileSurnameInput?.value || '').trim();
    const username = String(profileUsernameInput?.value || '').trim().toLowerCase();

    if (!fullName || !surname) {
        if (profileSaveFeedback) profileSaveFeedback.textContent = 'Name and surname are required.';
        return;
    }
    if (!USERNAME_REGEX.test(username)) {
        if (profileSaveFeedback) {
            profileSaveFeedback.textContent = 'Username must be 3–30 chars (a-z, 0-9, ".", "_", "-").';
        }
        return;
    }

    if (saveProfileBtn) {
        saveProfileBtn.disabled = true;
        saveProfileBtn.textContent = 'Saving...';
    }
    if (profileSaveFeedback) profileSaveFeedback.textContent = '';

    try {
        const res = await fetch('/api/auth/profile', {
            method: 'PATCH',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fullName, surname, username })
        });
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);
        if (!res.ok || !data.user) {
            if (profileSaveFeedback) profileSaveFeedback.textContent = data.error || 'Could not update profile.';
            return;
        }
        state.currentUser = { ...state.currentUser, ...data.user };
        const emailBadge = document.getElementById('userEmailLabel');
        if (emailBadge) {
            emailBadge.textContent = state.currentUser.username
                ? `${state.currentUser.username} (${state.currentUser.email})`
                : state.currentUser.email;
        }
        syncUserSettingsInfo();
        if (profileSaveFeedback) profileSaveFeedback.textContent = data.message || 'Profile saved.';
    } catch (err) {
        if (profileSaveFeedback) profileSaveFeedback.textContent = `Save error: ${err.message}`;
    } finally {
        if (saveProfileBtn) {
            saveProfileBtn.disabled = false;
            saveProfileBtn.textContent = 'Save Profile';
        }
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
    onCloseHeaderMenus();
    syncUserSettingsInfo();
    loadHostShellVersion(false);
    setUserTab(tab);
    if (profileSaveFeedback) profileSaveFeedback.textContent = '';
    if (deleteAccountFeedback) deleteAccountFeedback.textContent = '';
    clearResetPasswordForm(true);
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

    profileFullNameInput = document.getElementById('profileFullNameInput');
    profileSurnameInput = document.getElementById('profileSurnameInput');
    profileUsernameInput = document.getElementById('profileUsernameInput');
    profileUsernameStatus = document.getElementById('profileUsernameStatus');
    profileEmailInput = document.getElementById('profileEmailInput');
    profileProjectCount = document.getElementById('profileProjectCount');
    profileSaveFeedback = document.getElementById('profileSaveFeedback');
    saveProfileBtn = document.getElementById('saveProfileBtn');
    prefTerminalFontSize = document.getElementById('prefTerminalFontSize');
    prefAccentColor = document.getElementById('prefAccentColor');
    prefBorderColor = document.getElementById('prefBorderColor');
    prefThemeDarkness = document.getElementById('prefThemeDarkness');

    toggleResetPasswordBtn = document.getElementById('toggleResetPasswordBtn');
    resetPasswordBox = document.getElementById('resetPasswordBox');
    resetPasswordForm = document.getElementById('resetPasswordForm');
    currentPasswordInput = document.getElementById('currentPasswordInput');
    newPasswordInput = document.getElementById('newPasswordInput');
    repeatNewPasswordInput = document.getElementById('repeatNewPasswordInput');
    errCurrentPassword = document.getElementById('err-currentPassword');
    errNewPassword = document.getElementById('err-newPassword');
    errRepeatNewPassword = document.getElementById('err-repeatNewPassword');
    resetPasswordFeedback = document.getElementById('resetPasswordFeedback');
    submitResetPasswordBtn = document.getElementById('submitResetPasswordBtn');
    cancelResetPasswordBtn = document.getElementById('cancelResetPasswordBtn');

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

    hostshellVersionBadge = document.getElementById('hostshellVersionBadge');
    hsCurrentVersionBadge = document.getElementById('hsCurrentVersionBadge');
    hsUpdateStatusBadge = document.getElementById('hsUpdateStatusBadge');
    hsCheckUpdatesBtn = document.getElementById('hsCheckUpdatesBtn');
    hsUpdateDetailsBox = document.getElementById('hsUpdateDetailsBox');
    hsUpdateCliCommand = document.getElementById('hsUpdateCliCommand');
    hsCopyUpdateCmdBtn = document.getElementById('hsCopyUpdateCmdBtn');
    hsReleaseNotesLink = document.getElementById('hsReleaseNotesLink');
    hsReleaseNotesPreview = document.getElementById('hsReleaseNotesPreview');
    hsVersionFeedback = document.getElementById('hsVersionFeedback');

    navigateTo = callbacks.navigateTo || (() => {});
    onSignOut = callbacks.onSignOut || (async () => {});
    onOpenProject = callbacks.onOpenProject || (() => {});
    onCloseHeaderMenus = callbacks.onCloseHeaderMenus || (() => {});

    applySavedPreferences();

    backFromUserSettingsBtn?.addEventListener('click', () => {
        navigateTo('dashboard', 'Deployment Workspace');
    });

    userSettingsNav?.addEventListener('click', (e) => {
        const btn = e.target.closest('.user-nav-btn[data-user-tab]');
        if (!btn) return;
        setUserTab(btn.dataset.userTab);
    });

    profileUsernameInput?.addEventListener('input', scheduleProfileUsernameCheck);
    saveProfileBtn?.addEventListener('click', handleSaveProfile);

    prefTerminalFontSize?.addEventListener('change', () => {
        savePrefs({ terminalFontSize: prefTerminalFontSize.value });
        applySavedPreferences();
    });

    prefAccentColor?.addEventListener('change', () => {
        savePrefs({ accentColor: prefAccentColor.value });
        applySavedPreferences();
    });

    prefBorderColor?.addEventListener('change', () => {
        savePrefs({ borderColor: prefBorderColor.value });
        applySavedPreferences();
    });

    prefThemeDarkness?.addEventListener('change', () => {
        savePrefs({ themeDarkness: prefThemeDarkness.value });
        applySavedPreferences();
    });

    toggleResetPasswordBtn?.addEventListener('click', () => {
        const willOpen = resetPasswordBox?.classList.contains('hidden');
        clearResetPasswordForm(false);
        resetPasswordBox?.classList.toggle('hidden', !willOpen);
        if (willOpen) currentPasswordInput?.focus();
    });

    cancelResetPasswordBtn?.addEventListener('click', () => {
        clearResetPasswordForm(true);
    });

    resetPasswordForm?.addEventListener('submit', handleResetPasswordSubmit);

    prefAutoPoll?.addEventListener('change', () => {
        savePrefs({ autoPoll: prefAutoPoll.checked });
        applySavedPreferences();
    });

    hsCheckUpdatesBtn?.addEventListener('click', () => {
        loadHostShellVersion(true);
    });

    hsCopyUpdateCmdBtn?.addEventListener('click', async () => {
        const cmd = hsUpdateCliCommand?.dataset.copyValue || hsUpdateCliCommand?.value || 'sudo hostshell update';
        const ok = await copyToClipboard(cmd);
        showCopyButtonFeedback(hsCopyUpdateCmdBtn, ok);
        if (hsVersionFeedback) {
            hsVersionFeedback.textContent = ok
                ? `Copied: ${cmd}`
                : 'Could not copy automatically. Select and copy the command manually.';
        }
    });

    securitySignOutBtn?.addEventListener('click', onSignOut);

    deleteAccountBtn?.addEventListener('click', openDeleteAccountModal);
    cancelDeleteAccountBtn?.addEventListener('click', closeDeleteAccountModal);

    deleteAccountModal?.addEventListener('click', (e) => {
        if (e.target === deleteAccountModal) {
            closeDeleteAccountModal();
        }
    });

    if (!deleteAccountKeydownBound) {
        deleteAccountKeydownBound = true;
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && deleteAccountModal && !deleteAccountModal.classList.contains('hidden')) {
                closeDeleteAccountModal();
            }
        });
    }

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