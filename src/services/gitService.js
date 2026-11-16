const simpleGit = require('simple-git');
const fs = require('fs');
const path = require('path');

const BUILDS_ROOT = path.resolve(process.env.HOME, 'minipaas/builds');

async function cloneRepository(serviceName, repoUrl, branch = 'main') {
    const targetDir = path.join(BUILDS_ROOT, serviceName);

    if (fs.existsSync(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
    }
    fs.mkdirSync(targetDir, { recursive: true });

    const git = simpleGit();
    await git.clone(repoUrl, targetDir, ['--branch', branch, '--single-branch', '--depth', '1']);

    return targetDir;
}

module.exports = { cloneRepository, BUILDS_ROOT };