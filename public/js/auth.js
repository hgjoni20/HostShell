import { state } from './state.js';
import { EMAIL_REGEX } from './utils.js';
import { parseJsonSafe } from './api.js';

const USERNAME_REGEX = /^[a-z0-9][a-z0-9._-]{1,28}[a-z0-9]$/;

let engineStatusPill;
let userAccountBar;
let userEmailLabel;

let authTabs;
let tabSignIn;
let tabRegister;
let authForm;
let loginIdentifierGroup;
let authIdentifierInput;
let registerEmailGroup;
let authEmailInput;
let authPasswordInput;
let confirmPasswordGroup;
let authPasswordConfirmInput;
let authFeedback;
let authSubmitBtn;

let otpBox;
let otpEmailDisplay;
let otpForm;
let otpCodeInput;
let errOtpCode;
let otpFeedback;
let otpVerifyBtn;
let resendOtpBtn;
let backToLoginBtn;

let profileSetupBox;
let profileSetupForm;
let setupFullNameInput;
let setupSurnameInput;
let setupUsernameInput;
let setupUsernameStatus;
let profileSetupFeedback;
let profileSetupSubmitBtn;

let usernameEditedManually = false;
let usernameCheckTimer = null;
let usernameCheckSeq = 0;

let navigateTo = () => {};
let onEnterWorkspace = async () => {};
let onPollTick = async () => {};
let onLeaveWorkspace = () => {};

function setAuthFieldError(fieldId, msg) {
    const wrapEl = document.getElementById(`wrap-${fieldId}`);
    const inputEl = document.getElementById(fieldId);
    const errEl = document.getElementById(`err-${fieldId}`);
    const hasErr = Boolean(msg);

    if (wrapEl) {
        wrapEl.classList.toggle('input-invalid', hasErr);
    } else if (inputEl) {
        inputEl.classList.toggle('input-invalid', hasErr);
    }
    if (errEl) {
        errEl.textContent = msg || '';
    }
}

function clearAuthFieldErrors() {
    setAuthFieldError('authIdentifier', '');
    setAuthFieldError('authEmail', '');
    setAuthFieldError('authPassword', '');
    setAuthFieldError('authPasswordConfirm', '');
}

function showAuthError(msg) {
    authFeedback.textContent = msg;
    authFeedback.classList.remove('hidden');
}

function clearAuthError() {
    authFeedback.textContent = '';
    authFeedback.classList.add('hidden');
}

function showOtpNotice(msg, isError = true) {
    otpFeedback.textContent = msg;
    otpFeedback.className = `feedback-banner ${isError ? 'err' : 'ok'}`;
}

function clearOtpNotice() {
    otpFeedback.textContent = '';
    otpFeedback.className = 'feedback-banner hidden';
}

function showProfileSetupNotice(msg, isError = true) {
    if (!profileSetupFeedback) return;
    profileSetupFeedback.textContent = msg;
    profileSetupFeedback.className = `feedback-banner ${isError ? 'err' : 'ok'}`;
}

function clearProfileSetupNotice() {
    if (!profileSetupFeedback) return;
    profileSetupFeedback.textContent = '';
    profileSetupFeedback.className = 'feedback-banner hidden';
}

function resetPasswordVisibility() {
    document.querySelectorAll('.btn-toggle-secret[data-target-password]').forEach((btn) => {
        const targetId = btn.dataset.targetPassword;
        const input = document.getElementById(targetId);
        if (input) input.type = 'password';
        btn.textContent = 'Show';
        btn.setAttribute('aria-label', 'Show password');
    });
}

function buildGeneratedUsername(fullName, surname) {
    const combined = `${fullName || ''}.${surname || ''}`
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '.')
        .replace(/^\.+|\.+$/g, '')
        .slice(0, 22);
    const stem = combined.length >= 2 ? combined : 'user';
    const suffix = Math.random().toString(36).slice(2, 6);
    return `${stem}.${suffix}`.slice(0, 30);
}

async function verifySetupUsernameUnique(candidate, seq) {
    try {
        const res = await fetch(
            `/api/auth/check-username?username=${encodeURIComponent(candidate)}`,
            { credentials: 'same-origin', cache: 'no-store' }
        );
        if (seq !== usernameCheckSeq) return;
        const data = await parseJsonSafe(res);
        if (seq !== usernameCheckSeq) return;

        if (!res.ok) {
            if (setupUsernameStatus) setupUsernameStatus.textContent = data.error || 'Invalid username.';
            return;
        }
        if (data.available) {
            if (setupUsernameStatus) setupUsernameStatus.textContent = `✓ "${candidate}" is available`;
            setAuthFieldError('setupUsername', '');
        } else {
            if (setupUsernameStatus) setupUsernameStatus.textContent = '';
            setAuthFieldError('setupUsername', data.reason || `"${candidate}" is already taken.`);
        }
    } catch (_) {}
}

function scheduleSetupUsernameCheck() {
    if (usernameCheckTimer) {
        clearTimeout(usernameCheckTimer);
        usernameCheckTimer = null;
    }
    const seq = ++usernameCheckSeq;
    const candidate = String(setupUsernameInput?.value || '').trim().toLowerCase();

    if (!candidate) {
        if (setupUsernameStatus) setupUsernameStatus.textContent = '';
        return;
    }
    if (!USERNAME_REGEX.test(candidate)) {
        if (setupUsernameStatus) setupUsernameStatus.textContent = '';
        setAuthFieldError('setupUsername', 'Use 3–30 lowercase letters, digits, ".", "_", or "-".');
        return;
    }

    setAuthFieldError('setupUsername', '');
    if (setupUsernameStatus) setupUsernameStatus.textContent = 'Checking username...';
    usernameCheckTimer = setTimeout(() => {
        verifySetupUsernameUnique(candidate, seq);
    }, 300);
}

export function setAuthMode(mode) {
    state.authMode = mode;
    const isLogin = mode === 'login';
    tabSignIn.classList.toggle('active', isLogin);
    tabRegister.classList.toggle('active', !isLogin);
    loginIdentifierGroup?.classList.toggle('hidden', !isLogin);
    registerEmailGroup?.classList.toggle('hidden', isLogin);
    confirmPasswordGroup.classList.toggle('hidden', isLogin);
    authPasswordConfirmInput.required = !isLogin;
    authPasswordConfirmInput.value = '';
    authSubmitBtn.textContent = isLogin ? 'Sign In' : 'Create Account';
    authPasswordInput.setAttribute('autocomplete', isLogin ? 'current-password' : 'new-password');
    clearAuthFieldErrors();
    clearAuthError();
}

function openOtpStep(email, notice = '') {
    state.pendingVerificationEmail = email;
    otpEmailDisplay.textContent = email;
    otpCodeInput.value = '';
    errOtpCode.textContent = '';
    clearOtpNotice();

    authTabs.classList.add('hidden');
    authForm.classList.add('hidden');
    profileSetupBox?.classList.add('hidden');
    otpBox.classList.remove('hidden');
    if (notice) {
        showOtpNotice(notice, false);
    }
    otpCodeInput.focus();
}

function openProfileSetupStep(user) {
    state.currentUser = user;
    usernameEditedManually = false;
    clearProfileSetupNotice();
    setAuthFieldError('setupFullName', '');
    setAuthFieldError('setupSurname', '');
    setAuthFieldError('setupUsername', '');

    if (setupFullNameInput) setupFullNameInput.value = user?.fullName || '';
    if (setupSurnameInput) setupSurnameInput.value = user?.surname || '';

    const initialUsername = user?.username || buildGeneratedUsername(user?.fullName, user?.surname);
    if (setupUsernameInput) setupUsernameInput.value = initialUsername;

    authTabs.classList.add('hidden');
    authForm.classList.add('hidden');
    otpBox.classList.add('hidden');
    profileSetupBox?.classList.remove('hidden');
    navigateTo('auth', 'Complete Profile');
    scheduleSetupUsernameCheck();
    setupFullNameInput?.focus();
}

function closeOtpStepToLogin() {
    state.pendingVerificationEmail = '';
    otpCodeInput.value = '';
    errOtpCode.textContent = '';
    clearOtpNotice();
    otpBox.classList.add('hidden');
    profileSetupBox?.classList.add('hidden');
    authTabs.classList.remove('hidden');
    authForm.classList.remove('hidden');
    setAuthMode('login');
}

export function showAuthGate(message = '') {
    state.currentUser = null;
    state.pendingVerificationEmail = '';
    if (state.pollTimer) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
    }
    state.activeDetailProject = null;
    state.activeBottomProject = null;
    state.containerLogsLoaded = false;
    state.cachedProjects = [];

    onLeaveWorkspace();

    authPasswordInput.value = '';
    authPasswordConfirmInput.value = '';
    otpCodeInput.value = '';
    resetPasswordVisibility();
    clearOtpNotice();
    clearProfileSetupNotice();

    userEmailLabel.textContent = '';
    userAccountBar.classList.add('hidden');
    engineStatusPill.classList.add('hidden');
    otpBox.classList.add('hidden');
    profileSetupBox?.classList.add('hidden');
    authTabs.classList.remove('hidden');
    authForm.classList.remove('hidden');

    navigateTo('auth', 'Sign In');

    if (message) {
        showAuthError(message);
    } else {
        clearAuthError();
    }
}

export async function performLogout() {
    try {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    } finally {
        showAuthGate();
    }
}

async function enterWorkspace(user) {
    state.currentUser = user;
    userEmailLabel.textContent = user.username ? `${user.username} (${user.email})` : user.email;

    userAccountBar.classList.remove('hidden');
    engineStatusPill.classList.remove('hidden');
    navigateTo('dashboard', 'Deployment Workspace');

    await onEnterWorkspace();

    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(async () => {
        if (!state.currentUser || !state.autoPollEnabled) return;
        await onPollTick();
    }, 2500);
}

export async function checkAuthOnLoad() {
    try {
        const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
        if (!res.ok) {
            showAuthGate();
            return;
        }
        const data = await parseJsonSafe(res);
        if (data.authenticated && data.user) {
            if (data.user.needsProfileSetup) {
                openProfileSetupStep(data.user);
            } else {
                await enterWorkspace(data.user);
            }
        } else {
            showAuthGate();
        }
    } catch (_) {
        showAuthGate('Unable to reach server.');
    }
}

export function initAuthModule(callbacks = {}) {
    engineStatusPill = document.getElementById('engineStatusPill');
    userAccountBar = document.getElementById('userAccountBar');
    userEmailLabel = document.getElementById('userEmailLabel');

    authTabs = document.getElementById('authTabs');
    tabSignIn = document.getElementById('tabSignIn');
    tabRegister = document.getElementById('tabRegister');
    authForm = document.getElementById('authForm');
    loginIdentifierGroup = document.getElementById('loginIdentifierGroup');
    authIdentifierInput = document.getElementById('authIdentifier');
    registerEmailGroup = document.getElementById('registerEmailGroup');
    authEmailInput = document.getElementById('authEmail');
    authPasswordInput = document.getElementById('authPassword');
    confirmPasswordGroup = document.getElementById('confirmPasswordGroup');
    authPasswordConfirmInput = document.getElementById('authPasswordConfirm');
    authFeedback = document.getElementById('authFeedback');
    authSubmitBtn = document.getElementById('authSubmitBtn');

    otpBox = document.getElementById('otpBox');
    otpEmailDisplay = document.getElementById('otpEmailDisplay');
    otpForm = document.getElementById('otpForm');
    otpCodeInput = document.getElementById('otpCodeInput');
    errOtpCode = document.getElementById('err-otpCode');
    otpFeedback = document.getElementById('otpFeedback');
    otpVerifyBtn = document.getElementById('otpVerifyBtn');
    resendOtpBtn = document.getElementById('resendOtpBtn');
    backToLoginBtn = document.getElementById('backToLoginBtn');

    profileSetupBox = document.getElementById('profileSetupBox');
    profileSetupForm = document.getElementById('profileSetupForm');
    setupFullNameInput = document.getElementById('setupFullName');
    setupSurnameInput = document.getElementById('setupSurname');
    setupUsernameInput = document.getElementById('setupUsername');
    setupUsernameStatus = document.getElementById('setupUsernameStatus');
    profileSetupFeedback = document.getElementById('profileSetupFeedback');
    profileSetupSubmitBtn = document.getElementById('profileSetupSubmitBtn');

    navigateTo = callbacks.navigateTo || (() => {});
    onEnterWorkspace = callbacks.onEnterWorkspace || (async () => {});
    onPollTick = callbacks.onPollTick || (async () => {});
    onLeaveWorkspace = callbacks.onLeaveWorkspace || (() => {});

    authForm.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-toggle-secret[data-target-password]');
        if (!btn) return;
        const input = document.getElementById(btn.dataset.targetPassword);
        if (!input) return;

        const reveal = input.type === 'password';
        input.type = reveal ? 'text' : 'password';
        btn.textContent = reveal ? 'Hide' : 'Show';
        btn.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
    });

    tabSignIn.addEventListener('click', () => setAuthMode('login'));
    tabRegister.addEventListener('click', () => setAuthMode('register'));

    authIdentifierInput?.addEventListener('input', () => {
        setAuthFieldError('authIdentifier', '');
        clearAuthError();
    });

    authEmailInput.addEventListener('input', () => {
        setAuthFieldError('authEmail', '');
        clearAuthError();
    });

    authPasswordInput.addEventListener('input', () => {
        setAuthFieldError('authPassword', '');
        if (state.authMode === 'register' && authPasswordConfirmInput.value) {
            if (authPasswordInput.value !== authPasswordConfirmInput.value) {
                setAuthFieldError('authPasswordConfirm', 'Passwords do not match.');
            } else {
                setAuthFieldError('authPasswordConfirm', '');
            }
        }
        clearAuthError();
    });

    authPasswordConfirmInput.addEventListener('input', () => {
        if (authPasswordConfirmInput.value && authPasswordInput.value !== authPasswordConfirmInput.value) {
            setAuthFieldError('authPasswordConfirm', 'Passwords do not match.');
        } else {
            setAuthFieldError('authPasswordConfirm', '');
        }
        clearAuthError();
    });

    authForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        clearAuthFieldErrors();
        clearAuthError();

        const isLogin = state.authMode === 'login';
        const identifier = String(authIdentifierInput?.value || '').trim();
        const email = authEmailInput.value.trim().toLowerCase();
        const password = authPasswordInput.value;
        const confirmPassword = authPasswordConfirmInput.value;
        let hasError = false;

        if (isLogin) {
            if (!identifier) {
                setAuthFieldError('authIdentifier', 'Enter your email address or username.');
                hasError = true;
            }
        } else if (!email || !EMAIL_REGEX.test(email)) {
            setAuthFieldError('authEmail', 'Please enter a valid email address.');
            hasError = true;
        }

        if (!password) {
            setAuthFieldError('authPassword', 'Password is required.');
            hasError = true;
        } else if (!isLogin && (password.length < 8 || password.length > 128)) {
            setAuthFieldError('authPassword', 'Password must be between 8 and 128 characters.');
            hasError = true;
        }

        if (!isLogin) {
            if (!confirmPassword) {
                setAuthFieldError('authPasswordConfirm', 'Please confirm your password.');
                hasError = true;
            } else if (password !== confirmPassword) {
                setAuthFieldError('authPasswordConfirm', 'Passwords do not match.');
                hasError = true;
            }
        }

        if (hasError) return;

        authSubmitBtn.disabled = true;
        authSubmitBtn.textContent = isLogin ? 'Signing in...' : 'Creating account...';

        try {
            const endpoint = isLogin ? '/api/auth/login' : '/api/auth/register';
            const bodyPayload = isLogin
                ? { identifier, password }
                : { email, password };
            const res = await fetch(endpoint, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(bodyPayload)
            });
            const data = await parseJsonSafe(res);

            if ((res.status === 202 || res.status === 403) && data.requiresVerification) {
                authPasswordInput.value = '';
                authPasswordConfirmInput.value = '';
                resetPasswordVisibility();
                openOtpStep(
                    data.email || email,
                    data.message || data.error || 'Enter the 6-digit verification code sent to your email.'
                );
                return;
            }

            if (!res.ok || !data.user) {
                showAuthError(data.error || 'Authentication failed.');
                return;
            }

            authPasswordInput.value = '';
            authPasswordConfirmInput.value = '';
            resetPasswordVisibility();
            if (data.user.needsProfileSetup) {
                openProfileSetupStep(data.user);
            } else {
                await enterWorkspace(data.user);
            }
        } catch (err) {
            showAuthError(`Network error: ${err.message}`);
        } finally {
            authSubmitBtn.disabled = false;
            authSubmitBtn.textContent = isLogin ? 'Sign In' : 'Create Account';
        }
    });

    otpCodeInput.addEventListener('input', () => {
        otpCodeInput.value = otpCodeInput.value.replace(/\D/g, '').slice(0, 6);
        errOtpCode.textContent = '';
        clearOtpNotice();
    });

    otpForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        errOtpCode.textContent = '';
        clearOtpNotice();

        const code = otpCodeInput.value.trim();
        if (!/^\d{6}$/.test(code)) {
            errOtpCode.textContent = 'Enter the 6-digit numeric code.';
            return;
        }

        otpVerifyBtn.disabled = true;
        otpVerifyBtn.textContent = 'Verifying...';

        try {
            const res = await fetch('/api/auth/verify-email', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: state.pendingVerificationEmail, code })
            });
            const data = await parseJsonSafe(res);

            if (!res.ok || !data.user) {
                showOtpNotice(data.error || 'Verification failed.', true);
                return;
            }

            state.pendingVerificationEmail = '';
            otpCodeInput.value = '';
            otpBox.classList.add('hidden');
            resetPasswordVisibility();
            if (data.user.needsProfileSetup) {
                openProfileSetupStep(data.user);
            } else {
                authTabs.classList.remove('hidden');
                authForm.classList.remove('hidden');
                await enterWorkspace(data.user);
            }
        } catch (err) {
            showOtpNotice(`Network error: ${err.message}`, true);
        } finally {
            otpVerifyBtn.disabled = false;
            otpVerifyBtn.textContent = 'Verify & Continue';
        }
    });

    const handleNamePartAutoUsername = () => {
        setAuthFieldError('setupFullName', '');
        setAuthFieldError('setupSurname', '');
        clearProfileSetupNotice();
        if (!usernameEditedManually && setupUsernameInput) {
            setupUsernameInput.value = buildGeneratedUsername(
                setupFullNameInput?.value || '',
                setupSurnameInput?.value || ''
            );
            scheduleSetupUsernameCheck();
        }
    };

    setupFullNameInput?.addEventListener('input', handleNamePartAutoUsername);
    setupSurnameInput?.addEventListener('input', handleNamePartAutoUsername);
    setupUsernameInput?.addEventListener('input', () => {
        usernameEditedManually = true;
        clearProfileSetupNotice();
        scheduleSetupUsernameCheck();
    });

    profileSetupForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        clearProfileSetupNotice();
        setAuthFieldError('setupFullName', '');
        setAuthFieldError('setupSurname', '');
        setAuthFieldError('setupUsername', '');

        const fullName = String(setupFullNameInput?.value || '').trim();
        const surname = String(setupSurnameInput?.value || '').trim();
        const username = String(setupUsernameInput?.value || '').trim().toLowerCase();
        let valid = true;

        if (!fullName) {
            setAuthFieldError('setupFullName', 'Name is required.');
            valid = false;
        }
        if (!surname) {
            setAuthFieldError('setupSurname', 'Surname is required.');
            valid = false;
        }
        if (!username || !USERNAME_REGEX.test(username)) {
            setAuthFieldError('setupUsername', 'Use 3–30 lowercase letters, digits, ".", "_", or "-".');
            valid = false;
        }
        if (!valid) return;

        if (profileSetupSubmitBtn) {
            profileSetupSubmitBtn.disabled = true;
            profileSetupSubmitBtn.textContent = 'Saving...';
        }

        try {
            const res = await fetch('/api/auth/profile', {
                method: 'PATCH',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ fullName, surname, username })
            });
            const data = await parseJsonSafe(res);
            if (!res.ok || !data.user) {
                showProfileSetupNotice(data.error || 'Could not save profile.', true);
                return;
            }
            profileSetupBox?.classList.add('hidden');
            authTabs.classList.remove('hidden');
            authForm.classList.remove('hidden');
            await enterWorkspace(data.user);
        } catch (err) {
            showProfileSetupNotice(`Network error: ${err.message}`, true);
        } finally {
            if (profileSetupSubmitBtn) {
                profileSetupSubmitBtn.disabled = false;
                profileSetupSubmitBtn.textContent = 'Save Profile & Enter Workspace';
            }
        }
    });

    resendOtpBtn.addEventListener('click', async () => {
        if (!state.pendingVerificationEmail) return;
        resendOtpBtn.disabled = true;
        clearOtpNotice();

        try {
            const res = await fetch('/api/auth/resend-code', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: state.pendingVerificationEmail })
            });
            const data = await parseJsonSafe(res);
            showOtpNotice(
                res.ok ? (data.message || 'New code sent.') : (data.error || 'Could not resend code.'),
                !res.ok
            );
        } catch (err) {
            showOtpNotice(`Network error: ${err.message}`, true);
        } finally {
            setTimeout(() => { resendOtpBtn.disabled = false; }, 1500);
        }
    });

    backToLoginBtn.addEventListener('click', closeOtpStepToLogin);
}