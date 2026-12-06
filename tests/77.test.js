const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const serverPath = path.resolve(__dirname, '../server.js');

test('[SECURITY #77] Control panel sets Content-Security-Policy and conditional HSTS headers', async (t) => {
    const src = fs.readFileSync(serverPath, 'utf8');

    await t.test('Sets strict Content-Security-Policy header for the control panel', () => {
        const expectedCsp =
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'";

        assert.match(src, /Content-Security-Policy/i, 'Missing Content-Security-Policy header in server.js');
        assert.ok(
            src.includes(expectedCsp),
            `Expected exact Content-Security-Policy value: ${expectedCsp}`
        );
    });

    await t.test('Sets Strict-Transport-Security only when process.env.CADDY_HTTPS === "true"', () => {
        assert.match(src, /Strict-Transport-Security/i, 'Missing Strict-Transport-Security header in server.js');
        assert.match(
            src,
            /max-age=31536000;\s*includeSubDomains/,
            'Expected HSTS value "max-age=31536000; includeSubDomains"'
        );
        assert.match(
            src,
            /CADDY_HTTPS\s*===\s*['"]true['"]/,
            'Expected HSTS header to be guarded by process.env.CADDY_HTTPS === "true"'
        );
    });
});