const test = require('node:test');
const assert = require('node:assert/strict');
const { app } = require('../server');

const EXPECTED_CSP =
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'";

test('[SECURITY #77] Control panel sends Content-Security-Policy, hardening headers & conditional HSTS over HTTP', async (t) => {
    const prevCaddyHttps = process.env.CADDY_HTTPS;
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    t.after(async () => {
        if (prevCaddyHttps === undefined) delete process.env.CADDY_HTTPS;
        else process.env.CADDY_HTTPS = prevCaddyHttps;
        await new Promise((resolve) => server.close(resolve));
    });

    await t.test('Returns strict CSP and security headers without HSTS when CADDY_HTTPS is not true', async () => {
        process.env.CADDY_HTTPS = 'false';

        const res = await fetch(`${baseUrl}/api/auth/me`);

        assert.equal(res.headers.get('content-security-policy'), EXPECTED_CSP);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(res.headers.get('x-powered-by'), null);
        assert.equal(res.headers.get('strict-transport-security'), null);
    });

    await t.test('Returns Strict-Transport-Security when CADDY_HTTPS === "true"', async () => {
        process.env.CADDY_HTTPS = 'true';

        const res = await fetch(`${baseUrl}/api/auth/me`);

        assert.equal(res.headers.get('content-security-policy'), EXPECTED_CSP);
        assert.equal(
            res.headers.get('strict-transport-security'),
            'max-age=31536000; includeSubDomains'
        );
    });
});