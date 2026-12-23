const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DOCKER_BUILD_TIMEOUT_MS = Number(process.env.DOCKER_BUILD_TIMEOUT_MS || 5 * 60 * 1000);
const MAX_CONFIG_FILE_BYTES = 64 * 1024; // 64 KB

const BUILD_PLAN_LIMITS = {
    micro: { memory: '256m', cpus: '0.5' },
    standard: { memory: '512m', cpus: '1' },
    pro: { memory: '1024m', cpus: '2' }
};

const RUNTIMES = {
    python: {
        baseImage: 'python:3.12-alpine',
        extraEnv: 'ENV PATH="/home/appuser/.local/bin:${PATH}"'
    },
    php: {
        baseImage: 'php:8.3-cli-alpine',
        extraEnv: ''
    },
    rust: {
        baseImage: 'rust:1.83-alpine',
        extraEnv: ''
    },
    java: {
        baseImage: 'eclipse-temurin:21-jdk-alpine',
        extraEnv: ''
    },
    go: {
        baseImage: 'golang:1.23-alpine',
        extraEnv: ''
    }
};

function isDirAccessible(dirPath, mode = fs.constants.R_OK | fs.constants.X_OK) {
    if (!dirPath) return false;
    try {
        fs.accessSync(dirPath, mode);
        return true;
    } catch (_) {
        return false;
    }
}

function buildDockerCliEnv(baseEnv = process.env) {
    const env = { ...baseEnv };
    const defaultVarLib = '/var/lib/hostshell';
    const fallbackHome = isDirAccessible(defaultVarLib, fs.constants.W_OK | fs.constants.X_OK)
        ? defaultVarLib
        : os.tmpdir();

    const currentHome = String(env.HOME || '').trim();
    if (!currentHome || currentHome === '/nonexistent' || !isDirAccessible(currentHome)) {
        env.HOME = fallbackHome;
    }

    if (!env.DOCKER_CONFIG || !isDirAccessible(path.dirname(env.DOCKER_CONFIG))) {
        env.DOCKER_CONFIG = path.join(env.HOME, '.docker');
    }
    if (!env.XDG_CONFIG_HOME || !isDirAccessible(path.dirname(env.XDG_CONFIG_HOME))) {
        env.XDG_CONFIG_HOME = path.join(env.HOME, '.config');
    }

    try {
        fs.mkdirSync(env.DOCKER_CONFIG, { recursive: true, mode: 0o700 });
        fs.mkdirSync(env.XDG_CONFIG_HOME, { recursive: true, mode: 0o700 });
    } catch (_) {}

    return env;
}

function getBuildResourceLimits(computePlan) {
    const planKey = String(computePlan || 'standard').trim().toLowerCase();
    const defaults = BUILD_PLAN_LIMITS[planKey] || BUILD_PLAN_LIMITS.standard;
    return {
        memory: process.env.DOCKER_BUILD_MEMORY || defaults.memory,
        cpus: process.env.DOCKER_BUILD_CPUS || defaults.cpus
    };
}

function readSafeTextFile(filePath, maxBytes = MAX_CONFIG_FILE_BYTES) {
    try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() || stat.size > maxBytes) {
            return null;
        }
        return fs.readFileSync(filePath, 'utf8');
    } catch (_) {
        return null;
    }
}

function getCandidateDirs(buildDir, config) {
    const dirs = [];
    if (config?.build?.rootDirectory) {
        const resolvedSub = path.resolve(buildDir, config.build.rootDirectory);
        if (resolvedSub.startsWith(path.resolve(buildDir) + path.sep)) {
            dirs.push(resolvedSub);
        }
    }
    dirs.push(buildDir);
    return dirs;
}

function detectRuntime(buildDir, config) {
    const explicit = String(config?.build?.runtime || '').trim().toLowerCase();
    if (explicit === 'node' || RUNTIMES[explicit]) {
        return explicit;
    }

    const candidateDirs = getCandidateDirs(buildDir, config);

    for (const dir of candidateDirs) {
        let files = [];
        try {
            files = fs.readdirSync(dir);
        } catch (_) {
            continue;
        }

        if (files.includes('package.json')) return 'node';
        if (
            files.includes('requirements.txt') ||
            files.includes('pyproject.toml') ||
            files.includes('Pipfile') ||
            files.some((f) => f.endsWith('.py'))
        ) {
            return 'python';
        }
        if (files.includes('composer.json') || files.some((f) => f.endsWith('.php'))) {
            return 'php';
        }
        if (files.includes('Cargo.toml') || files.some((f) => f.endsWith('.rs'))) {
            return 'rust';
        }
        if (
            files.includes('pom.xml') ||
            files.includes('build.gradle') ||
            files.includes('build.gradle.kts') ||
            files.some((f) => f.endsWith('.java'))
        ) {
            return 'java';
        }
        if (files.includes('go.mod') || files.some((f) => f.endsWith('.go'))) {
            return 'go';
        }
    }

    return null;
}

function resolveNodeVersion(buildDir, config) {
    const explicitVersion =
        config?.build?.nodeVersion ||
        config?.environment?.NODE_VERSION ||
        '';

    const candidateDirs = getCandidateDirs(buildDir, config);

    for (const dir of candidateDirs) {
        for (const fileName of ['.nvmrc', '.node-version']) {
            const filePath = path.join(dir, fileName);
            const content = readSafeTextFile(filePath);
            if (content !== null) {
                const raw = content.trim().replace(/^v/i, '');
                if (raw) return raw;
            }
        }
    }

    for (const dir of candidateDirs) {
        const pkgPath = path.join(dir, 'package.json');
        const content = readSafeTextFile(pkgPath);
        if (content !== null) {
            try {
                const pkg = JSON.parse(content);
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

function resolveSubdirDockerfile(buildDir, safeRootDir) {
    if (!safeRootDir) return null;
    const absBuildDir = path.resolve(buildDir);
    const subDir = path.resolve(absBuildDir, safeRootDir);
    if (!subDir.startsWith(absBuildDir + path.sep)) {
        throw new Error('Invalid rootDirectory path.');
    }
    const candidate = path.join(subDir, 'Dockerfile');
    try {
        if (fs.lstatSync(candidate).isFile()) {
            return candidate;
        }
    } catch (_) {}
    return null;
}

function generateDockerfile(buildDir, config, onStep = () => {}) {
    const { build = {}, deploy = {}, networking = {} } = config || {};
    const safeRootDir = build.rootDirectory
        ? sanitizeSingleLine(build.rootDirectory, 'rootDirectory').replace(/^\/+|\/+$/g, '')
        : '';

    const subDockerfilePath = resolveSubdirDockerfile(buildDir, safeRootDir);
    if (subDockerfilePath) {
        onStep('BUILD', `Using existing Dockerfile from ${safeRootDir}/Dockerfile.`);
        return subDockerfilePath;
    }

    const dockerfilePath = path.join(buildDir, 'Dockerfile');
    if (fs.existsSync(dockerfilePath)) {
        onStep('BUILD', 'Using existing Dockerfile from repository.');
        return dockerfilePath;
    }

    const startCommand = sanitizeSingleLine(deploy.startCommand, 'startCommand');
    if (!startCommand) {
        throw new Error('deploy.startCommand is required when no Dockerfile is present in the repository.');
    }

    const runtimeKey = detectRuntime(buildDir, config);
    if (!runtimeKey) {
        throw new Error(
            'Runtime not detected. Supported runtimes: Node.js, Python, PHP, Rust, Java, Go. For other languages, add a Dockerfile to your repository.'
        );
    }

    const workDir = safeRootDir ? `/app/${safeRootDir}` : '/app';

    const buildCommand = sanitizeSingleLine(build.buildCommand, 'buildCommand');
    const preDeployCommand = sanitizeSingleLine(deploy.preDeployCommand, 'preDeployCommand');

    const buildStep = buildCommand ? `RUN ${buildCommand}` : '# No build command specified';
    const preDeploy = preDeployCommand ? `RUN ${preDeployCommand}` : '';

    let baseImage;
    let lines;

    if (runtimeKey === 'node') {
        const detectedVersion = resolveNodeVersion(buildDir, config);
        const baseImageTag = sanitizeNodeTag(detectedVersion);
        baseImage = `node:${baseImageTag}`;
        const buildDeps = buildCommand ? 'RUN apk add --no-cache python3 make g++' : '';

        lines = [
            `FROM ${baseImage}`,
            'WORKDIR /app',
            buildDeps,
            'COPY --chown=node:node . .',
            'RUN chown node:node /app',
            `WORKDIR ${workDir}`,
            'USER node',
            buildStep,
            preDeploy,
            `ENV PORT=${Number(networking.internalPort)}`,
            `EXPOSE ${Number(networking.internalPort)}`,
            `CMD ["sh", "-c", ${JSON.stringify(startCommand)}]`
        ];
    } else {
        const runtime = RUNTIMES[runtimeKey];
        baseImage = runtime.baseImage;

        lines = [
            `FROM ${baseImage}`,
            'WORKDIR /app',
            'RUN addgroup -g 1000 appuser && adduser -D -u 1000 -G appuser appuser',
            'COPY --chown=appuser:appuser . .',
            'RUN chown appuser:appuser /app',
            `WORKDIR ${workDir}`,
            'USER appuser',
            runtime.extraEnv,
            buildStep,
            preDeploy,
            `ENV PORT=${Number(networking.internalPort)}`,
            `EXPOSE ${Number(networking.internalPort)}`,
            `CMD ["sh", "-c", ${JSON.stringify(startCommand)}]`
        ];
    }

    const content = lines.filter(Boolean).join('\n') + '\n';
    fs.writeFileSync(dockerfilePath, content, 'utf8');
    onStep('BUILD', `Generated Dockerfile automatically (${runtimeKey} / ${baseImage}).`);
    return dockerfilePath;
}

function runDockerBuild(imageTag, buildDir, onRaw = () => {}, computePlan = 'standard', dockerfilePath = null) {
    return new Promise((resolve, reject) => {
        const absBuildDir = path.resolve(buildDir);
        let contextDir = absBuildDir;
        const dockerfileArgs = [];

        if (dockerfilePath) {
            const absDockerfile = path.resolve(dockerfilePath);
            if (!absDockerfile.startsWith(absBuildDir + path.sep)) {
                return reject(new Error('Invalid Dockerfile path outside build directory.'));
            }
            const dfDir = path.dirname(absDockerfile);
            if (dfDir !== absBuildDir) {
                contextDir = dfDir;
                dockerfileArgs.push('-f', absDockerfile);
            }
        }

        // Modern Docker Engine (BuildKit / buildx) rejects legacy --memory / --cpu-quota build flags;
        // container CPU/memory/PID limits are enforced on the deployed container HostConfig.
        const args = [
            'build',
            ...dockerfileArgs,
            '-t', imageTag,
            contextDir
        ];
        const child = spawn('docker', args, { env: buildDockerCliEnv() });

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
    BUILD_PLAN_LIMITS,
    RUNTIMES,
    buildDockerCliEnv,
    getBuildResourceLimits,
    detectRuntime,
    resolveNodeVersion,
    sanitizeNodeTag,
    sanitizeSingleLine,
    generateDockerfile,
    runDockerBuild
};