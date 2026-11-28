import { state } from './state.js';
import { EMAIL_REGEX } from './utils.js';
import { parseJsonSafe } from './api.js';

let headerTitle;
let engineStatusPill;
let userAccountBar;
let userEmailLabel;
let logoutBtn;
let authView;
let workspaceView;
let projectDetailView;
let bottomBuildConsole;

let authTabs;
let tabSignIn;
let tabRegister;
let authForm;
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

function resetPasswordVisibility() {
    document.querySelectorAll('.btn-toggle-secret[data-target-password]').forEach((btn) => {
        const targetId = btn.dataset.targetPassword;
        const input = document.getElementById(targetId);
        if (input) input.type = 'password';
        btn.textContent = 'Show';
        btn.setAttribute('aria-label', 'Show password');
    });
}

export function setAuthMode(mode) {
    state.authMode = mode;
    const isLogin = mode === 'login';
    tabSignIn.classList.toggle('active', isLogin);
    tabRegister.classList.toggle('active', !isLogin);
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
    otpBox.classList.remove('hidden');
    if (notice) {
        showOtpNotice(notice, false);
    }
    otpCodeInput.focus();
}

function closeOtpStepToLogin() {
    state.pendingVerificationEmail = '';
    otpCodeInput.value = '';
    errOtpCode.textContent = '';
    clearOtpNotice();
    otpBox.classList.add('hidden');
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

    headerTitle.textContent = 'Sign In';
    userEmailLabel.textContent = '';
    userAccountBar.classList.add('hidden');
    engineStatusPill.classList.add('hidden');
    workspaceView.classList.add('hidden');
    projectDetailView.classList.add('hidden');
    bottomBuildConsole.classList.add('hidden');
    otpBox.classList.add('hidden');
    authTabs.classList.remove('hidden');
    authForm.classList.remove('hidden');
    authView.classList.remove('hidden');

    if (message) {
        showAuthError(message);
    } else {
        clearAuthError();
    }
}

async function enterWorkspace(user) {
    state.currentUser = user;
    userEmailLabel.textContent = user.email;
    headerTitle.textContent = 'Deployment Workspace';

    authView.classList.add('hidden');
    projectDetailView.classList.add('hidden');
    workspaceView.classList.remove('hidden');
    userAccountBar.classList.remove('hidden');
    engineStatusPill.classList.remove('hidden');

    await onEnterWorkspace();

    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(async () => {
        if (!state.currentUser) return;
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
            await enterWorkspace(data.user);
        } else {
            showAuthGate();
        }
    } catch (_) {
        showAuthGate('Unable to reach server.');
    }
}

export function initAuthModule(callbacks = {}) {
    headerTitle = document.getElementById('headerTitle');
    engineStatusPill = document.getElementById('engineStatusPill');
    userAccountBar = document.getElementById('userAccountBar');
    userEmailLabel = document.getElementById('userEmailLabel');
    logoutBtn = document.getElementById('logoutBtn');
    authView = document.getElementById('authView');
    workspaceView = document.getElementById('workspaceView');
    projectDetailView = document.getElementById('projectDetailView');
    bottomBuildConsole = document.getElementById('bottomBuildConsole');

    authTabs = document.getElementById('authTabs');
    tabSignIn = document.getElementById('tabSignIn');
    tabRegister = document.getElementById('tabRegister');
    authForm = document.getElementById('authForm');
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

        const email = authEmailInput.value.trim().toLowerCase();
        const password = authPasswordInput.value;
        const confirmPassword = authPasswordConfirmInput.value;
        let hasError = false;

        if (!email || !EMAIL_REGEX.test(email)) {
            setAuthFieldError('authEmail', 'Please enter a valid email address.');
            hasError = true;
        }

        if (!password) {
            setAuthFieldError('authPassword', 'Password is required.');
            hasError = true;
        } else if (state.authMode === 'register' && (password.length < 8 || password.length > 128)) {
            setAuthFieldError('authPassword', 'Password must be between 8 and 128 characters.');
            hasError = true;
        }

        if (state.authMode === 'register') {
            if (!confirmPassword) {
                setAuthFieldError('authPasswordConfirm', 'Please confirm your password.');
                hasError = true;
            } else if (password !== confirmPassword) {
                setAuthFieldError('authPasswordConfirm', 'Passwords do not match.');
                hasError = true;
            }
        }

        if (hasError) {
            return;
        }

        authSubmitBtn.disabled = true;
        authSubmitBtn.textContent = state.authMode === 'login' ? 'Signing in...' : 'Creating account...';

        try {
            const endpoint = state.authMode === 'login' ? '/api/auth/login' : '/api/auth/register';
            const res = await fetch(endpoint, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password })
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
            await enterWorkspace(data.user);
        } catch (err) {
            showAuthError(`Network error: ${err.message}`);
        } finally {
            authSubmitBtn.disabled = false;
            authSubmitBtn.textContent = state.authMode === 'login' ? 'Sign In' : 'Create Account';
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
            authTabs.classList.remove('hidden');
            authForm.classList.remove('hidden');
            resetPasswordVisibility();
            await enterWorkspace(data.user);
        } catch (err) {
            showOtpNotice(`Network error: ${err.message}`, true);
        } finally {
            otpVerifyBtn.disabled = false;
            otpVerifyBtn.textContent = 'Verify & Continue';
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

    logoutBtn.addEventListener('click', async () => {
        logoutBtn.disabled = true;
        try {
            await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
        } finally {
            logoutBtn.disabled = false;
            showAuthGate();
        }
    });
}