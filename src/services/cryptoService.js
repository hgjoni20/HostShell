'use strict';

const crypto = require('crypto');

const ALGORITHM = 'aes-256-gcm';
const ENCRYPTION_PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const KEY_HEX_REGEX = /^[0-9a-fA-F]{64}$/;
const IV_HEX_REGEX = /^[0-9a-fA-F]{24}$/;
const TAG_HEX_REGEX = /^[0-9a-fA-F]{32}$/;
const CIPHER_HEX_REGEX = /^(?:[0-9a-fA-F]{2})*$/;

const DEV_FALLBACK_KEY = crypto
    .createHash('sha256')
    .update('hostshell-dev-fallback-encryption-key-v1')
    .digest();

let warnedAboutFallbackKey = false;

function resolveEncryptionKey() {
    const rawKey = typeof process.env.ENCRYPTION_KEY === 'string'
        ? process.env.ENCRYPTION_KEY.trim()
        : '';

    if (rawKey) {
        if (!KEY_HEX_REGEX.test(rawKey)) {
            throw new Error(
                'Invalid ENCRYPTION_KEY format. Expected a 32-byte hex string (64 hex characters; generate with: openssl rand -hex 32).'
            );
        }
        return Buffer.from(rawKey, 'hex');
    }

    if (process.env.NODE_ENV === 'production') {
        throw new Error(
            'ENCRYPTION_KEY is required in production. Set a 64-char hex key in /etc/hostshell/.env (generate with: openssl rand -hex 32).'
        );
    }

    if (!warnedAboutFallbackKey) {
        warnedAboutFallbackKey = true;
        console.warn(
            '[SECURITY WARNING] ENCRYPTION_KEY is not set. ' +
            'Using a deterministic fallback key for local development/test only. ' +
            'Set ENCRYPTION_KEY in .env before running in production (generate with: openssl rand -hex 32).'
        );
    }

    return DEV_FALLBACK_KEY;
}

function isEncryptedPayload(value) {
    return typeof value === 'string' && value.startsWith(ENCRYPTION_PREFIX);
}

function encryptSecretPayload(plaintext) {
    if (plaintext === null || plaintext === undefined) {
        return plaintext;
    }

    const text = typeof plaintext === 'string' ? plaintext : String(plaintext);
    const key = resolveEncryptionKey();
    const iv = crypto.randomBytes(IV_BYTES);

    const cipher = crypto.createCipheriv(ALGORITHM, key, iv, {
        authTagLength: AUTH_TAG_BYTES
    });

    const encrypted = Buffer.concat([
        cipher.update(text, 'utf8'),
        cipher.final()
    ]);
    const authTag = cipher.getAuthTag();

    return `${ENCRYPTION_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecretPayload(ciphertext) {
    if (ciphertext === null || ciphertext === undefined) {
        return ciphertext;
    }

    if (typeof ciphertext !== 'string') {
        throw new TypeError('Encrypted secret payload must be a string.');
    }

    // Transparent backward compatibility for legacy unencrypted SQLite rows
    if (!isEncryptedPayload(ciphertext)) {
        return ciphertext;
    }

    const parts = ciphertext.split(':');
    if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') {
        throw new Error('Malformed encrypted secret payload.');
    }

    const [, , ivHex, tagHex, encryptedHex] = parts;
    if (!IV_HEX_REGEX.test(ivHex) || !TAG_HEX_REGEX.test(tagHex) || !CIPHER_HEX_REGEX.test(encryptedHex)) {
        throw new Error('Malformed encrypted secret payload components.');
    }

    const key = resolveEncryptionKey();
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(tagHex, 'hex');
    const encrypted = Buffer.from(encryptedHex, 'hex');

    try {
        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, {
            authTagLength: AUTH_TAG_BYTES
        });
        decipher.setAuthTag(authTag);

        const decrypted = Buffer.concat([
            decipher.update(encrypted),
            decipher.final()
        ]);
        return decrypted.toString('utf8');
    } catch (err) {
        const authErr = new Error('Failed to decrypt secret payload: authentication tag verification failed or key mismatch.');
        authErr.code = 'SECRET_DECRYPT_FAILED';
        authErr.cause = err;
        throw authErr;
    }
}

function encryptJsonPayload(value) {
    return encryptSecretPayload(JSON.stringify(value ?? {}));
}

function decryptJsonPayload(storedValue, fallback = {}) {
    if (storedValue === null || storedValue === undefined || storedValue === '') {
        return fallback;
    }
    const rawJson = decryptSecretPayload(storedValue);
    try {
        const parsed = JSON.parse(rawJson);
        return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (_) {
        return fallback;
    }
}

function resetFallbackWarningForTests() {
    warnedAboutFallbackKey = false;
}

module.exports = {
    ALGORITHM,
    ENCRYPTION_PREFIX,
    isEncryptedPayload,
    resolveEncryptionKey,
    encryptSecretPayload,
    decryptSecretPayload,
    encryptJsonPayload,
    decryptJsonPayload,
    resetFallbackWarningForTests
};