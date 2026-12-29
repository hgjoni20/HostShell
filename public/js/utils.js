export const SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
export const BRANCH_REGEX = /^[a-zA-Z0-9._/-]{1,100}$/;
export const REL_PATH_REGEX = /^[a-zA-Z0-9._/-]{1,200}$/;
export const DOMAIN_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
export const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const ALLOWED_STORAGE_PREFIXES = ['hostshell_deploy_wizard_v1:'];
const ALLOWED_STORAGE_KEYS = new Set([
    'hostshell_ui_prefs'
]);

export function isAllowedStorageKey(key) {
    if (typeof key !== 'string' || !key) return false;
    if (ALLOWED_STORAGE_KEYS.has(key)) return true;
    return ALLOWED_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function safeStorageGet(key) {
    if (!isAllowedStorageKey(key)) return null;
    try {
        return window.localStorage.getItem(key);
    } catch (_) {
        return null;
    }
}

export function safeStorageSet(key, value) {
    if (!isAllowedStorageKey(key)) return false;
    try {
        window.localStorage.setItem(key, String(value));
        return true;
    } catch (_) {
        return false;
    }
}

export function safeStorageRemove(key) {
    if (!isAllowedStorageKey(key)) return false;
    try {
        window.localStorage.removeItem(key);
        return true;
    } catch (_) {
        return false;
    }
}

export function isSafePreviewUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return false;
    const trimmed = rawUrl.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;

    if (trimmed.startsWith('/')) {
        return !trimmed.startsWith('//');
    }

    try {
        const parsed = new URL(trimmed);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_) {
        return false;
    }
}

export function getProjectPlan(srv) {
    return String(srv?.general?.computePlan || srv?.compute_plan || 'standard').toLowerCase();
}

export function isStaticService(srv) {
    return getProjectPlan(srv) === 'static';
}

export function normalizeDisplayStatus(rawStatus, srv = null) {
    const s = String(rawStatus || '').toLowerCase();
    if (srv && isStaticService(srv) && (s === 'live' || s === 'static')) {
        return 'static';
    }
    if (s === 'static') return 'static';
    if (s === 'stopped' || s === 'missing' || s === 'exited') return 'offline';
    return s || 'offline';
}

export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function sanitizeSlugPreview(raw) {
    return String(raw || '')
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
}

export function isBlockedHost(hostname) {
    const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host === '0.0.0.0' || host === '::1') return true;
    if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;

    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
        const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 192 && b === 168) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
    }
    return false;
}

export function isValidRelPath(val, allowDot = false) {
    if (!val) return true;
    if (val.includes('..') || val.startsWith('/') || val.includes('\\') || /[\r\n\0]/.test(val)) {
        return false;
    }
    if (allowDot && val === '.') return true;
    return REL_PATH_REGEX.test(val);
}

export async function copyToClipboard(text) {
    const value = String(text ?? '');
    if (!value) return false;

    if (navigator.clipboard && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(value);
            return true;
        } catch (_) {
            // Fall through to textarea fallback (HTTP / Tailscale / mobile)
        }
    }

    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    textarea.style.fontSize = '16px';

    document.body.appendChild(textarea);

    const selection = document.getSelection();
    const prevRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, value.length);

    let ok = false;
    try {
        ok = document.execCommand('copy');
    } catch (_) {
        ok = false;
    }

    document.body.removeChild(textarea);

    if (prevRange && selection) {
        selection.removeAllRanges();
        selection.addRange(prevRange);
    }

    return ok;
}

export function showCopyButtonFeedback(buttonEl, ok, labels = {}) {
    if (!buttonEl) return;
    if (!buttonEl.dataset.defaultLabel) {
        buttonEl.dataset.defaultLabel = labels.defaultLabel || buttonEl.textContent.trim() || 'Copy';
    }

    if (buttonEl._copyResetTimer) {
        clearTimeout(buttonEl._copyResetTimer);
    }

    const successLabel = labels.successLabel || 'Copied';
    const errorLabel = labels.errorLabel || 'Copy failed';

    buttonEl.textContent = ok ? successLabel : errorLabel;
    buttonEl.classList.toggle('is-copied', ok);
    buttonEl.classList.toggle('is-copy-error', !ok);

    buttonEl._copyResetTimer = setTimeout(() => {
        buttonEl.textContent = buttonEl.dataset.defaultLabel;
        buttonEl.classList.remove('is-copied', 'is-copy-error');
        buttonEl._copyResetTimer = null;
    }, 1800);
}