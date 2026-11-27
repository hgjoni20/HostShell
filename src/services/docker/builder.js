const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DOCKER_BUILD_TIMEOUT_MS = Number(process.env.DOCKER_BUILD_TIMEOUT_MS || 5 * 60 * 1000);

function resolveNodeVersion(buildDir, config) {
    const explicitVersion =
        config?.build?.nodeVersion ||
        config?.environment?.NODE_VERSION ||
        '';

    const candidateDirs = [];
    if (config?.build?.rootDirectory) {
        const resolvedSub = path.resolve(buildDir, config.build.rootDirectory);
        if (resolvedSub.startsWith(path.resolve(buildDir) + path.sep)) {
            candidateDirs.push(resolvedSub);
        }
    }
    candidateDirs.push(buildDir);

    for (const dir of candidateDirs) {
        for (const fileName of ['.nvmrc', '.node-version']) {
            const filePath = path.join(dir, fileName);
            if (fs.existsSync(filePath)) {
                const raw = fs.readFileSync(filePath, 'utf8').trim().replace(/^v/i, '');
                if (raw) return raw;
            }
        }
    }

    for (const dir of candidateDirs) {
        const pkgPath = path.join(dir, 'package.json');
        if (fs.existsSync(pkgPath)) {
            try {
                const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
                const engineSpec = pkg?.engines?.node;
                if (typeof engineSpec === 'string') {
                    const match = engineSpec.match(/\d+(?:\.\d+){0,2}/);
                    if (match) return match[0];
                }
            } catch (_) {}
        }
    }

    if (explicitVersion && String(explicitVersion).trim()) {
        return String(explicitVersion).trim().replace(/^v/i, '');
    }

    return '22';
}

function sanitizeNodeTag(rawVersion) {
    const cleaned = String(rawVersion || '').trim().replace(/^v/i, '');
    if (/^(\d+(\.\d+){0,2}|lts|current)$/i.test(cleaned)) {
        return `${cleaned.toLowerCase()}-alpine`;
    }
    return '22-alpine';
}

function sanitizeSingleLine(value, fieldName) {
    const str = String(value || '').trim();
    if (/[\r\n\0]/.test(str)) {
        throw new Error(`Invalid multi-line input in ${fieldName}.`);
    }
    return str;
}

function generateDockerfile(buildDir, config, onStep = () => {}) {
    const { build, deploy, networking } = config;
    const dockerfilePath = path.join(buildDir, 'Dockerfile');

    if (fs.existsSync(dockerfilePath)) {
        onStep('BUILD', 'Using existing Dockerfile from repository.');
        return dockerfilePath;
    }

    const detectedVersion = resolveNodeVersion(buildDir, config);
    const baseImageTag = sanitizeNodeTag(detectedVersion);

    const safeRootDir = build.rootDirectory
        ? sanitizeSingleLine(build.rootDirectory, 'rootDirectory').replace(/^\/+|\/+$/g, '')
        : '';
    const workDir = safeRootDir ? `/app/${safeRootDir}` : '/app';

    const buildCommand = sanitizeSingleLine(build.buildCommand, 'buildCommand');
    const preDeployCommand = sanitizeSingleLine(deploy.preDeployCommand, 'preDeployCommand');
    const startCommand = sanitizeSingleLine(deploy.startCommand, 'startCommand');

    const buildDeps = buildCommand ? 'RUN apk add --no-cache python3 make g++' : '';
    const buildStep = buildCommand ? `RUN ${buildCommand}` : '# No build command specified';
    const preDeploy = preDeployCommand ? `RUN ${preDeployCommand}` : '';

    const content = `FROM node:${baseImageTag}
WORKDIR /app
COPY . .
WORKDIR ${workDir}
${buildDeps}
${buildStep}
${preDeploy}
ENV PORT=${Number(networking.internalPort)}
EXPOSE ${Number(networking.internalPort)}
CMD ["sh", "-c", ${JSON.stringify(startCommand)}]
`;
    fs.writeFileSync(dockerfilePath, content, 'utf8');
    onStep('BUILD', `Generated Dockerfile automatically (node:${baseImageTag}).`);
    return dockerfilePath;
}

function runDockerBuild(imageTag, buildDir, onRaw = () => {}) {
    return new Promise((resolve, reject) => {
        const args = ['build', '-t', imageTag, buildDir];
        const child = spawn('docker', args);

        const tailLines = [];
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, DOCKER_BUILD_TIMEOUT_MS);

        const handleOutput = (data) => {
            const lines = data.toString('utf8').split(/\r?\n/).filter(Boolean);
            for (const line of lines) {
                onRaw(line);
                tailLines.push(line);
                if (tailLines.length > 50) tailLines.shift();
            }
        };

        child.stdout.on('data', handleOutput);
        child.stderr.on('data', handleOutput);

        child.on('error', (err) => {
            clearTimeout(timer);
            const wrapped = new Error(`Failed to execute Docker CLI: ${err.message}`);
            wrapped.rawOutput = err.message;
            reject(wrapped);
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            if (timedOut) {
                const err = new Error('Docker build timed out.');
                err.rawOutput = 'timeout';
                return reject(err);
            }
            if (code !== 0) {
                const err = new Error(`Docker build exited with code ${code}.`);
                err.rawOutput = tailLines.join('\n');
                return reject(err);
            }
            resolve();
        });
    });
}

module.exports = {
    resolveNodeVersion,
    sanitizeNodeTag,
    sanitizeSingleLine,
    generateDockerfile,
    runDockerBuild
};