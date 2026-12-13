const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { detectRuntime, generateDockerfile } = require('../src/services/docker/builder');

test('detectRuntime returns null when no supported runtime files exist', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-unknown-rt-'));
    fs.writeFileSync(path.join(tmpDir, 'main.rb'), 'puts "hello"', 'utf8');

    try {
        assert.equal(detectRuntime(tmpDir, { build: {} }), null);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('generateDockerfile throws clear error for unsupported runtime without Dockerfile', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-unsupported-df-'));
    fs.writeFileSync(path.join(tmpDir, 'main.rb'), 'puts "hello"', 'utf8');

    try {
        assert.throws(
            () => generateDockerfile(tmpDir, {
                build: {},
                deploy: { startCommand: 'ruby main.rb' },
                networking: { internalPort: 3000 }
            }),
            /Runtime not detected\. Supported runtimes: Node\.js, Python, PHP, Rust, Java, Go\. For other languages, add a Dockerfile to your repository\./
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('generateDockerfile throws clear error when startCommand is empty and no Dockerfile exists', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-empty-cmd-'));
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"name":"demo"}', 'utf8');

    try {
        assert.throws(
            () => generateDockerfile(tmpDir, {
                build: {},
                deploy: { startCommand: '' },
                networking: { internalPort: 3000 }
            }),
            /deploy\.startCommand is required/i
        );
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});