const { spawn } = require('child_process');
const dns = require('dns').promises;
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isPrivateOrLocalHostname } = require('../middlewares/validateService');

const BUILDS_ROOT = path.resolve(
    (process.env.BUILDS_DIR && process.env.BUILDS_DIR.trim()) ||
    (process.env.BUILDS_ROOT && process.env.BUILDS_ROOT.trim()) ||
    path.join(os.homedir(), 'minipaas/builds')
);
const GIT_CLONE_TIMEOUT_MS = Number(process.env.GIT_CLONE_TIMEOUT_MS || 90000);

function resolveSafeBuildDir(serviceName) {
    const resolved = path.resolve(BUILDS_ROOT, serviceName);
    if (!resolved.startsWith(BUILDS_ROOT + path.sep)) {
        throw new Error('Invalid build target directory.');
    }
    return resolved;
}

async function assertPublicRepoHost(repoUrl) {
    let parsed;
    try {
        parsed = new URL(String(repoUrl || '').trim());
    } catch (_) {
        throw new Error('Invalid repository URL.');
    }

    if (parsed.protocol !== 'https:') {
        throw new Error('Only HTTPS Git repository URLs are allowed.');
    }

    if (isPrivateOrLocalHostname(parsed.hostname)) {
        throw new Error('Repository host cannot point to a private or local network address.');
    }

    let records;
    try {
        records = await dns.lookup(parsed.hostname, { all: true });
    } catch (err) {
        throw new Error(`Failed to resolve repository hostname "${parsed.hostname}": ${err.message}`);
    }

    if (!Array.isArray(records) || records.length === 0) {
        throw new Error(`Repository hostname "${parsed.hostname}" did not resolve to any IP address.`);
    }

    for (const record of records) {
        if (isPrivateOrLocalHostname(record.address)) {
            throw new Error(
                `Blocked repository clone: "${parsed.hostname}" resolved to private or local IP (${record.address}).`
            );
        }
    }
}

async function cloneRepository(serviceName, repoUrl, branch = 'main', onRaw = () => {}) {
    await assertPublicRepoHost(repoUrl);

    const targetDir = resolveSafeBuildDir(serviceName);
    const safeBranch = String(branch || 'main').trim();

    await fs.promises.rm(targetDir, { recursive: true, force: true });
    await fs.promises.mkdir(targetDir, { recursive: true });

    return new Promise((resolve, reject) => {
        const args = [
            '-c', 'core.hooksPath=/dev/null',
            '-c', 'protocol.allow=never',
            '-c', 'protocol.https.allow=always',
            '-c', 'http.followRedirects=false',
            'clone',
            '--branch', safeBranch,
            '--single-branch',
            '--depth', '1',
            '--',
            repoUrl,
            targetDir
        ];

        const child = spawn('git', args, {
            env: {
                PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
                HOME: process.env.HOME || os.homedir(),
                LANG: process.env.LANG || 'C.UTF-8',
                GIT_TERMINAL_PROMPT: '0',
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_LFS_SKIP_SMUDGE: '1'
            }
        });

        const tailLines = [];
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, GIT_CLONE_TIMEOUT_MS);

        const handleOutput = (data) => {
            const lines = data.toString('utf8').split(/\r?\n/).filter(Boolean);
            for (const line of lines) {
                onRaw(line);
                tailLines.push(line);
                if (tailLines.length > 40) tailLines.shift();
            }
        };

        child.stdout.on('data', handleOutput);
        child.stderr.on('data', handleOutput);

        child.on('error', (err) => {
            clearTimeout(timer);
            const wrapped = new Error(`Failed to execute git: ${err.message}`);
            wrapped.rawOutput = err.message;
            reject(wrapped);
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            if (timedOut) {
                const err = new Error('Git clone timed out.');
                err.rawOutput = 'timed out';
                return reject(err);
            }
            if (code !== 0) {
                const err = new Error(`Git clone exited with code ${code}.`);
                err.rawOutput = tailLines.join('\n');
                return reject(err);
            }
            resolve(targetDir);
        });
    });
}

module.exports = { cloneRepository, resolveSafeBuildDir, assertPublicRepoHost, BUILDS_ROOT };