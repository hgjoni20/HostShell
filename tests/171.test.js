'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SERVICE_PATH = path.join(ROOT, 'src', 'services', 'versionService.js');
const CONTROLLER_PATH = path.join(ROOT, 'src', 'controllers', 'systemController.js');
const DEPLOY_ROUTES_PATH = path.join(ROOT, 'src', 'routes', 'deployRoutes.js');

function loadVersionService() {
  assert.ok(fs.existsSync(SERVICE_PATH), 'Missing src/services/versionService.js');
  // Clear require cache to keep tests isolated
  delete require.cache[require.resolve(SERVICE_PATH)];
  return require(SERVICE_PATH);
}

function loadSystemController() {
  assert.ok(fs.existsSync(CONTROLLER_PATH), 'Missing src/controllers/systemController.js');
  delete require.cache[require.resolve(SERVICE_PATH)];
  delete require.cache[require.resolve(CONTROLLER_PATH)];
  return require(CONTROLLER_PATH);
}

test('package.json defines a valid SemVer version (e.g. 1.0.0)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
});

test('compareSemver accurately compares MAJOR.MINOR.PATCH with optional v prefix', () => {
  const svc = loadVersionService();
  assert.equal(typeof svc.compareSemver, 'function', 'Must export compareSemver(a, b)');

  assert.equal(svc.compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(svc.compareSemver('v1.0.0', '1.0.0'), 0);
  assert.equal(svc.compareSemver('1.0.1', '1.0.0'), 1);
  assert.equal(svc.compareSemver('1.1.0', '1.0.9'), 1);
  assert.equal(svc.compareSemver('2.0.0', '1.9.9'), 1);
  assert.equal(svc.compareSemver('1.0.0', '1.0.1'), -1);
  assert.equal(svc.compareSemver('1.2.0', '1.10.0'), -1);
});

test('getVersionInfo returns release metadata and caches results for 6 hours', async () => {
  const svc = loadVersionService();
  assert.equal(typeof svc.getVersionInfo, 'function', 'Must export getVersionInfo(options)');

  let fetchCalls = 0;
  const fakeFetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          tag_name: 'v9.9.9',
          html_url: 'https://github.com/hgjoni20/HostShell/releases/tag/v9.9.9',
          published_at: '2026-12-22T10:00:00Z',
          body: 'Release notes test'
        };
      }
    };
  };

  let nowMs = 1_700_000_000_000;
  const opts = { fetchImpl: fakeFetch, now: () => nowMs };

  const first = await svc.getVersionInfo(opts);
  assert.equal(first.latestVersion, '9.9.9');
  assert.equal(first.updateAvailable, true);
  assert.equal(first.releaseUrl, 'https://github.com/hgjoni20/HostShell/releases/tag/v9.9.9');
  assert.equal(first.publishedAt, '2026-12-22T10:00:00Z');
  assert.equal(first.changelog, 'Release notes test');
  assert.equal(fetchCalls, 1);

  // Within 6-hour TTL -> should serve from cache
  nowMs += 5 * 60 * 60 * 1000;
  const second = await svc.getVersionInfo(opts);
  assert.equal(second.latestVersion, '9.9.9');
  assert.equal(fetchCalls, 1, 'Should reuse cached response within 6-hour TTL');

  // Past 6-hour TTL -> should fetch fresh release data
  nowMs += 2 * 60 * 60 * 1000;
  await svc.getVersionInfo(opts);
  assert.equal(fetchCalls, 2, 'Should refresh after 6-hour TTL expires');

  // Explicit refresh: true -> should bypass cache
  await svc.getVersionInfo({ ...opts, refresh: true });
  assert.equal(fetchCalls, 3, 'refresh=true should force a new GitHub API request');
});

test('getVersionInfo fails gracefully when GitHub API is offline or rate-limited (403)', async () => {
  const svc = loadVersionService();

  const offlineFetch = async () => {
    throw new Error('ENOTFOUND api.github.com');
  };

  const resOffline = await svc.getVersionInfo({ fetchImpl: offlineFetch, refresh: true });
  assert.ok(resOffline.currentVersion, 'Should still return currentVersion when offline');
  assert.equal(resOffline.updateAvailable, false);
  assert.ok(resOffline.error, 'Should return an error field without throwing');

  const rateLimitedFetch = async () => ({
    ok: false,
    status: 403,
    async json() {
      return { message: 'API rate limit exceeded' };
    }
  });

  const resRateLimit = await svc.getVersionInfo({ fetchImpl: rateLimitedFetch, refresh: true });
  assert.equal(resRateLimit.updateAvailable, false);
  assert.ok(resRateLimit.error, 'Should handle HTTP 403 rate limit gracefully');
});

test('GET /api/system/version is mounted behind requireAuth and rate limiting in deployRoutes.js', () => {
  const routesSrc = fs.readFileSync(DEPLOY_ROUTES_PATH, 'utf8');
  assert.match(routesSrc, /router\.use\(\s*requireAuth\s*\)/, 'deployRoutes must enforce requireAuth');
  assert.match(
    routesSrc,
    /router\.get\(\s*['"]\/system\/version['"]\s*,\s*systemVersionRateLimit\s*,\s*systemVersion\s*\)/,
    'Must mount GET /system/version with rate limiting and systemVersion controller'
  );
  assert.match(routesSrc, /system-version-refresh/, 'Must define dedicated rate limiter for ?refresh=1');
});

test('systemVersion controller returns 200 payload and honors ?refresh=1', async () => {
  const originalFetch = global.fetch;
  let fetchCalls = 0;

  global.fetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          tag_name: 'v2.0.0',
          html_url: 'https://github.com/hgjoni20/HostShell/releases/tag/v2.0.0',
          published_at: '2026-12-22T12:00:00Z',
          body: 'Major release notes'
        };
      }
    };
  };

  try {
    const { systemVersion } = loadSystemController();
    assert.equal(typeof systemVersion, 'function', 'Must export systemVersion(req, res)');

    const makeRes = () => {
      const out = { statusCode: null, body: null };
      return {
        out,
        status(code) {
          out.statusCode = code;
          return this;
        },
        json(payload) {
          out.body = payload;
          return this;
        }
      };
    };

    // First call populates cache
    const res1 = makeRes();
    await systemVersion({ query: {} }, res1);
    assert.equal(res1.out.statusCode, 200);
    assert.equal(res1.out.body.success, true);
    assert.equal(res1.out.body.latestVersion, '2.0.0');
    assert.equal(res1.out.body.updateAvailable, true);
    assert.equal(fetchCalls, 1);

    // Second call uses cache
    const res2 = makeRes();
    await systemVersion({ query: {} }, res2);
    assert.equal(res2.out.body.cached, true);
    assert.equal(fetchCalls, 1);

    // ?refresh=1 bypasses cache
    const res3 = makeRes();
    await systemVersion({ query: { refresh: '1' } }, res3);
    assert.equal(res3.out.body.cached, false);
    assert.equal(fetchCalls, 2);
  } finally {
    global.fetch = originalFetch;
  }
});