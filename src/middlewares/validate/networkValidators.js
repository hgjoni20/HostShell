const SERVICE_NAME_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
const BRANCH_REGEX = /^[a-zA-Z0-9._/-]{1,100}$/;
const RELATIVE_DIR_REGEX = /^[a-zA-Z0-9._/-]{1,200}$/;
const CUSTOM_DOMAIN_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const DB_DRAFT_ID_REGEX = /^dbd_[a-f0-9]{24}$/;
const PROJECT_DRAFT_ID_REGEX = /^pdr_[a-f0-9]{24}$/;
const ALLOWED_PLANS = new Set(['micro', 'standard', 'pro', 'static']);
const CONTROL_CHARS_REGEX = /[\r\n\0]/;

function isPrivateIpv4(ip) {
    const match = String(ip || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!match) return false;

    const octets = match.slice(1).map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return true;

    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC 6598)
    if (a === 169 && b === 254) return true; // Link-local / Cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
    if (a === 192 && b === 168) return true; // RFC 1918
    if (a >= 224) return true; // Multicast & reserved

    return false;
}

function isPrivateOrLocalHostname(hostname) {
    const host = String(hostname || '')
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/%.*$/, ''); // Strip IPv6 zone index

    if (!host) return true;

    if (
        host === 'localhost' ||
        host === '0.0.0.0' ||
        host === '::' ||
        host === '::1' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal')
    ) {
        return true;
    }

    // Block single-label hostnames (e.g. Docker internal service names like "hostshell-postgres")
    if (!host.includes('.') && !host.includes(':')) {
        return true;
    }

    // Block private IPv4 ranges
    if (isPrivateIpv4(host)) {
        return true;
    }

    // Block private, link-local, loopback, and IPv4-mapped IPv6 addresses
    if (host.includes(':')) {
        // IPv4-mapped IPv6 in dotted-quad form (e.g., ::ffff:172.16.0.1 or 0:0:0:0:0:ffff:169.254.169.254)
        const mappedDotted = host.match(/^(?:::(?:ffff:)?|(?:0{1,4}:){5}ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/i);
        if (mappedDotted) {
            return isPrivateIpv4(mappedDotted[1]);
        }

        // IPv4-mapped IPv6 in hex form (e.g., ::ffff:7f00:1, ::ffff:ac10:0001, ::ffff:a9fe:a9fe)
        const mappedHex = host.match(/^(?:::(?:ffff:)?|(?:0{1,4}:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
        if (mappedHex) {
            const hi = parseInt(mappedHex[1], 16);
            const lo = parseInt(mappedHex[2], 16);
            const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
            return isPrivateIpv4(ipv4);
        }

        // Loopback / unspecified expanded forms (0:0:0:0:0:0:0:0, 0:0:0:0:0:0:0:1)
        if (/^(?:0{1,4}:){7}0{0,3}[01]$/.test(host)) {
            return true;
        }

        // Unique Local (fc00::/7), Link-Local (fe80::/10), Multicast (ff00::/8)
        if (/^(fc|fd|fe[89ab]|ff)/i.test(host)) {
            return true;
        }
    }

    return false;
}

function validateSafeRelativePath(rawPath, label) {
    const cleaned = String(rawPath ?? '').trim();
    if (!cleaned) return null;
    if (
        cleaned.length > 200 ||
        CONTROL_CHARS_REGEX.test(cleaned) ||
        !RELATIVE_DIR_REGEX.test(cleaned) ||
        cleaned.startsWith('/') ||
        cleaned.startsWith('~') ||
        cleaned.includes('\\') ||
        cleaned.split('/').includes('..') ||
        cleaned.includes('..')
    ) {
        return `${label} must be a safe relative path without "..", "\\", leading "/", or control characters.`;
    }
    return null;
}

function validateHealthCheckPath(rawPath) {
    if (rawPath === undefined || rawPath === null || String(rawPath).trim() === '') {
        return { path: '/', error: null };
    }
    const cleaned = String(rawPath).trim();
    if (!cleaned.startsWith('/') || cleaned.length > 200 || /[\s\r\n\0]/.test(cleaned)) {
        return {
            path: cleaned,
            error: 'deploy.healthCheckPath must start with "/" and contain no spaces or control characters (max 200 chars).'
        };
    }
    return { path: cleaned, error: null };
}

function validateRepoUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return 'Repository URL is required.';
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > 500 || CONTROL_CHARS_REGEX.test(trimmed) || trimmed.startsWith('-')) {
        return 'Repository URL format is invalid.';
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch (_) {
        return 'Repository URL must be a valid HTTPS URL.';
    }

    if (parsed.protocol !== 'https:') {
        return 'Only HTTPS Git repository URLs are allowed.';
    }

    if (isPrivateOrLocalHostname(parsed.hostname)) {
        return 'Repository host cannot point to a private or local network address.';
    }

    return null;
}

function validateCustomDomain(rawDomain) {
    const domain = String(rawDomain ?? '').trim().toLowerCase();
    if (!domain) return { domain: '', error: null };

    if (!CUSTOM_DOMAIN_REGEX.test(domain) || isPrivateOrLocalHostname(domain)) {
        return {
            domain,
            error: 'Custom domain must be a valid public hostname (e.g., app.example.com) without protocol or path.'
        };
    }

    const baseDomain = String(process.env.BASE_DOMAIN || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    if (baseDomain && (domain === baseDomain || domain.endsWith(`.${baseDomain}`))) {
        return {
            domain,
            error: `Custom domain cannot use the reserved platform domain "${baseDomain}" or its subdomains.`
        };
    }

    return { domain, error: null };
}

module.exports = {
    SERVICE_NAME_REGEX,
    BRANCH_REGEX,
    RELATIVE_DIR_REGEX,
    CUSTOM_DOMAIN_REGEX,
    ENV_KEY_REGEX,
    DB_DRAFT_ID_REGEX,
    PROJECT_DRAFT_ID_REGEX,
    ALLOWED_PLANS,
    CONTROL_CHARS_REGEX,
    isPrivateOrLocalHostname,
    validateSafeRelativePath,
    validateHealthCheckPath,
    validateRepoUrl,
    validateCustomDomain
};