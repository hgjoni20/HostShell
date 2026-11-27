export const SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
export const BRANCH_REGEX = /^[a-zA-Z0-9._/-]{1,100}$/;
export const REL_PATH_REGEX = /^[a-zA-Z0-9._/-]{1,200}$/;
export const DOMAIN_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
export const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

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