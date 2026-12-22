'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const GITATTRIBUTES_PATH = path.join(ROOT, '.gitattributes');
const INSTALL_SCRIPT = fs.existsSync(path.join(ROOT, 'install.sh'))
  ? path.join(ROOT, 'install.sh')
  : path.join(ROOT, 'scripts', 'install.sh');
const UPDATE_SCRIPT = path.join(ROOT, 'scripts', 'update.sh');

function walkJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

test('.gitattributes exists and defines export-ignore rules for release archives', () => {
  assert.ok(fs.existsSync(GITATTRIBUTES_PATH), 'Missing .gitattributes at repository root');
  const content = fs.readFileSync(GITATTRIBUTES_PATH, 'utf8');

  const requiredRules = [
    'tests/',
    'scripts/smoke-test.js',
    '.github/',
    '.gitignore',
    '.gitattributes'
  ];

  for (const rule of requiredRules) {
    const escaped = rule.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const lineRegex = new RegExp(`^\\s*${escaped}\\s+export-ignore\\s*$`, 'm');
    assert.match(content, lineRegex, `Missing '${rule} export-ignore' rule in .gitattributes`);
  }
});

test('install.sh excludes test suites and smoke-test.js when syncing to /opt/hostshell', () => {
  assert.ok(fs.existsSync(INSTALL_SCRIPT), 'Missing install.sh');
  const normalized = fs.readFileSync(INSTALL_SCRIPT, 'utf8').replace(/['"]/g, '');

  for (const excl of ['--exclude=tests', '--exclude=test', '--exclude=*.test.js', '--exclude=scripts/smoke-test.js']) {
    assert.ok(normalized.includes(excl), `install.sh must contain ${excl}`);
  }
});

test('scripts/update.sh excludes test suites and smoke-test.js when syncing to /opt/hostshell', () => {
  assert.ok(fs.existsSync(UPDATE_SCRIPT), 'Missing scripts/update.sh');
  const normalized = fs.readFileSync(UPDATE_SCRIPT, 'utf8').replace(/['"]/g, '');

  for (const excl of ['--exclude=tests', '--exclude=test', '--exclude=*.test.js', '--exclude=scripts/smoke-test.js']) {
    assert.ok(normalized.includes(excl), `scripts/update.sh must contain ${excl}`);
  }
});

test('server.js and src/ have no runtime imports referencing tests/ or scripts/smoke-test.js', () => {
  const files = [
    path.join(ROOT, 'server.js'),
    ...walkJsFiles(path.join(ROOT, 'src'))
  ].filter((f) => fs.existsSync(f));

  const forbidden = /(?:require|from)\s*\(?\s*['"][^'"]*(?:tests\/|scripts\/smoke-test\.js)[^'"]*['"]/i;

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      content,
      forbidden,
      `Runtime file ${path.relative(ROOT, file)} must not import from tests/ or scripts/smoke-test.js`
    );
  }
});