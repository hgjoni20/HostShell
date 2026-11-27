let onUnauthorized = () => {};

export function setUnauthorizedHandler(fn) {
    onUnauthorized = typeof fn === 'function' ? fn : () => {};
}

export async function parseJsonSafe(res) {
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
        try {
            return await res.json();
        } catch (_) {
            return { error: `Invalid server JSON response (HTTP ${res.status}).` };
        }
    }
    const text = await res.text().catch(() => '');
    return { error: text.trim() || `Request failed with HTTP ${res.status}.` };
}

export function handleUnauthorized(res) {
    if (res.status === 401) {
        onUnauthorized('Session expired. Please sign in again.');
        return true;
    }
    return false;
}