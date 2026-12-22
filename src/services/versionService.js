'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const REQUEST_TIMEOUT_MS = 5000;
const DEFAULT_GITHUB_REPO = process.env.HOSTSHELL_GITHUB_REPO || 'hgjoni20/HostShell';

let cache = {
  data: null,
  expiresAt: 0
};

function readCurrentVersion() {
  const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return String(pkg.version || '0.0.0').trim().replace(/^v/i, '');
}

function parseSemver(version) {
  const clean = String(version || '0.0.0').trim().replace(/^v/i, '').split('-')[0];
  const parts = clean.split('.').map((n) => Number.parseInt(n, 10));
  return [
    Number.isFinite(parts[0]) ? parts[0] : 0,
    Number.isFinite(parts[1]) ? parts[1] : 0,
    Number.isFinite(parts[2]) ? parts[2] : 0
  ];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function sanitizeReleaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

async function getVersionInfo(options = {}) {
  const fetchImpl = options.fetchImpl || global.fetch;
  const now = options.now || Date.now;
  const refresh = Boolean(options.refresh);
  const repo = String(options.repo || DEFAULT_GITHUB_REPO).trim();
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : REQUEST_TIMEOUT_MS;

  const currentVersion = readCurrentVersion();
  const currentTime = now();

  if (!refresh && cache.data && currentTime < cache.expiresAt) {
    return { ...cache.data, cached: true };
  }

  const base = {
    currentVersion,
    latestVersion: null,
    releaseUrl: null,
    publishedAt: null,
    changelog: '',
    updateAvailable: false,
    cached: false,
    error: null
  };

  if (typeof fetchImpl !== 'function') {
    return {
      ...base,
      error: 'Fetch API is unavailable in this Node.js runtime'
    };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  if (timeoutId && typeof timeoutId.unref === 'function') {
    timeoutId.unref();
  }

  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      signal: controller ? controller.signal : undefined,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': `HostShell/${currentVersion}`
      }
    });

    if (!res || !res.ok) {
      const status = res ? res.status : 'unknown';
      return {
        ...base,
        error: `GitHub API responded with status ${status}`
      };
    }

    const payload = await res.json();
    const latestVersion = String(payload.tag_name || '').trim().replace(/^v/i, '') || null;
    const updateAvailable = latestVersion ? compareSemver(latestVersion, currentVersion) > 0 : false;

    const result = {
      ...base,
      latestVersion,
      releaseUrl: sanitizeReleaseUrl(payload.html_url),
      publishedAt: payload.published_at || null,
      changelog: typeof payload.body === 'string' ? payload.body : '',
      updateAvailable
    };

    cache = {
      data: result,
      expiresAt: currentTime + CACHE_TTL_MS
    };

    return result;
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    return {
      ...base,
      error: isAbort
        ? 'GitHub Releases API request timed out'
        : (err && err.message ? err.message : 'Unable to reach GitHub Releases API')
    };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

module.exports = {
  CACHE_TTL_MS,
  REQUEST_TIMEOUT_MS,
  compareSemver,
  getVersionInfo
};