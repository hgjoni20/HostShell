const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BUILDS_ROOT = process.env.BUILDS_ROOT || path.resolve(os.homedir(), 'minipaas/builds');

function cloneRepository(serviceName, repoUrl, branch = 'main', onLog = () => {}) {
    return new Promise((resolve, reject) => {
        const targetDir = path.join(BUILDS_ROOT, serviceName);

        if (fs.existsSync(targetDir)) {
            fs.rmSync(targetDir, { recursive: true, force: true });
        }
        fs.mkdirSync(targetDir, { recursive: true });

        const args = ['clone', '--progress', '--branch', branch || 'main', '--single-branch', '--depth', '1', repoUrl, targetDir];
        onLog(`$ git ${args.join(' ')}`);

        const child = spawn('git', args);

        const handleOutput = (data) => {
            const lines = data.toString('utf8').split(/\r?\n/).filter(Boolean);
            for (const line of lines) onLog(line);
        };

        child.stdout.on('data', handleOutput);
        child.stderr.on('data', handleOutput);

        child.on('error', (err) => reject(new Error(`Git nuk mund të niset: ${err.message}`)));
        child.on('close', (code) => {
            if (code !== 0) {
                return reject(new Error(`Git clone dështoi me kodin ${code}. Kontrollo URL-në ose degën '${branch}'.`));
            }
            resolve(targetDir);
        });
    });
}

module.exports = { cloneRepository, BUILDS_ROOT };