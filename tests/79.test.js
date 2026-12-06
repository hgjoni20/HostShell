const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const authControllerPath = path.resolve(__dirname, '../src/controllers/authController.js');

test('[SECURITY #79] Prevent account enumeration in resendCode and register', async (t) => {
    const src = fs.readFileSync(authControllerPath, 'utf8');

    await t.test('resendCode returns generic 200 message when account is missing or already verified', () => {
        const fnStart = src.indexOf('async function resendCode');
        assert.notEqual(fnStart, -1, 'Could not find async function resendCode in authController.js');

        const nextFnIdx = src.indexOf('\nasync function ', fnStart + 1);
        const resendSection = nextFnIdx !== -1 ? src.slice(fnStart, nextFnIdx) : src.slice(fnStart);

        assert.ok(
            resendSection.includes('If an unverified account exists for this email, a new code has been sent.'),
            'Expected generic 200 message in resendCode'
        );
        assert.doesNotMatch(
            resendSection,
            /status\s*\(\s*404\s*\)/,
            'resendCode must not return 404 when account is not found'
        );
    });

    await t.test('register avoids 409 email-exists enumeration', () => {
        const fnStart = src.indexOf('async function register');
        assert.notEqual(fnStart, -1, 'Could not find async function register in authController.js');

        const nextFnIdx = src.indexOf('\nasync function ', fnStart + 1);
        const registerSection = nextFnIdx !== -1 ? src.slice(fnStart, nextFnIdx) : src.slice(fnStart);

        assert.doesNotMatch(
            registerSection,
            /status\s*\(\s*409\s*\)/,
            'register should return a neutral response instead of 409 when email already exists'
        );
    });
});