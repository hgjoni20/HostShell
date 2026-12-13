const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const authRoutes = require('../src/routes/authRoutes');
const { errorHandler } = require('../src/middlewares/errorHandler');
const {
    db,
    createUnverifiedUser,
    markUserEmailVerified
} = require('../src/services/dbService');
const { hashPassword } = require('../src/services/authService');

function createTestServer() {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    app.use(errorHandler);
    return new Promise((resolve) => {
        const server = app.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
        });
    });
}

test('Auth API Integration & Security Regressions', async (t) => {
    const { server, baseUrl } = await createTestServer();
    const testEmail = `test-${Date.now()}@example.com`;
    const testPassword = 'ValidPassword123!';
    const user = createUnverifiedUser(
        testEmail,
        await hashPassword(testPassword),
        null,
        null,
        new Date().toISOString()
    );
    markUserEmailVerified(user.id);

    let sessionCookie = '';

    t.after(() => {
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
        db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
        server.close();
    });

    await t.test('POST /api/auth/login issues HttpOnly session cookie for valid credentials', async () => {
        const res = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: testEmail, password: testPassword })
        });
        assert.equal(res.status, 200);

        const setCookie = res.headers.get('set-cookie') || '';
        assert.match(setCookie, /minipaas_sid=/);
        assert.match(setCookie, /HttpOnly/i);
        sessionCookie = setCookie.split(';')[0];
    });

    await t.test('GET /api/auth/me accepts valid session cookie and rejects unauthenticated requests', async () => {
        const unauth = await fetch(`${baseUrl}/api/auth/me`);
        assert.equal(unauth.status, 401);

        const auth = await fetch(`${baseUrl}/api/auth/me`, {
            headers: { Cookie: sessionCookie }
        });
        assert.equal(auth.status, 200);
        const body = await auth.json();
        assert.equal(body.user.email, testEmail);
    });

    await t.test('[SECURITY #1] POST /api/auth/verify-email must NOT issue a session for already-verified emails', async () => {
        const res = await fetch(`${baseUrl}/api/auth/verify-email`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: testEmail, code: '000000' })
        });
        assert.equal(res.status, 400);
        assert.equal(res.headers.get('set-cookie'), null);
    });

    await t.test('[SECURITY #4] DELETE /api/auth/account must reject invalid current password', async () => {
        const res = await fetch(`${baseUrl}/api/auth/account`, {
            method: 'DELETE',
            headers: {
                'Content-Type': 'application/json',
                Cookie: sessionCookie
            },
            body: JSON.stringify({ password: 'WrongPassword!' })
        });
        assert.ok(res.status === 400 || res.status === 401, `Expected 400/401, received ${res.status}`);
    });

    await t.test('POST /api/auth/logout revokes the active session', async () => {
        const res = await fetch(`${baseUrl}/api/auth/logout`, {
            method: 'POST',
            headers: { Cookie: sessionCookie }
        });
        assert.equal(res.status, 200);

        const afterLogout = await fetch(`${baseUrl}/api/auth/me`, {
            headers: { Cookie: sessionCookie }
        });
        assert.equal(afterLogout.status, 401);
    });
});