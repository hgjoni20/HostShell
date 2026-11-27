const Docker = require('dockerode');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const {
    normalizeServiceName,
    CADDY_IN_DOCKER,
    CADDY_CONTAINER
} = require('./caddyService');

const docker = new Docker({ socketPath: '/var/run/docker.sock' });
const DOCKER_BUILD_TIMEOUT_MS = Number(process.env.DOCKER_BUILD_TIMEOUT_MS || 5 * 60 * 1000);
const MAX_CONTAINER_LOG_BYTES = 256 * 1024;

const COMPUTE_PLANS = {
    micro: { memoryBytes: 256 * 1024 * 1024, nanoCpus: 500000000 },
    standard: { memoryBytes: 512 * 1024 * 1024, nanoCpus: 1000000000 },
    pro: { memoryBytes: 1024 * 1024 * 1024, nanoCpus: 2000000000 }
};

async function checkDockerHealth() {
    try {
        const version = await docker.version();
        return { ok: true, version: version.Version };
    } catch (err) {
        return {
            ok: false,
            error: `Docker Engine is unreachable (/var/run/docker.sock): ${err.message}`
        };
    }
}

async function resolveDockerNetwork(onRaw = () => {}) {
    if (process.env.DOCKER_NETWORK && process.env.DOCKER_NETWORK.trim()) {
        return process.env.DOCKER_NETWORK.trim();
    }

    if (!CADDY_IN_DOCKER) {
        return null;
    }

    try {
        const caddyInfo = await docker.getContainer(CADDY_CONTAINER).inspect();
        const networks = Object.keys(caddyInfo?.NetworkSettings?.Networks || {});
        if (networks.length > 0) {
            const preferred = networks.find((n) => n.includes('paas')) || networks[0];
            onRaw(`Detected Caddy Docker network: ${preferred}`);
            return preferred;
        }
    } catch (err) {
        onRaw(`Could not inspect '${CADDY_CONTAINER}' network (${err.message}); falling back to 'paas-net'.`);
    }

    return 'paas-net';
}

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

async function buildAndRunContainer(buildDir, config, hostPort, callbacks = {}) {
    const onStep = callbacks.onStep || (() => {});
    const onRaw = callbacks.onRaw || (() => {});
    const allowReplaceUnmanaged = Boolean(callbacks.allowReplaceUnmanaged);

    const { general, networking, environment } = config;
    const containerName = normalizeServiceName(general.name);
    const imageTag = `minipaas/${containerName}:latest`;
    const plan = COMPUTE_PLANS[general.computePlan] || COMPUTE_PLANS.standard;

    const dockerfilePath = generateDockerfile(buildDir, config, onStep);

    onStep('BUILD', 'Building container image...');
    await runDockerBuild(imageTag, buildDir, onRaw);
    onStep('BUILD', 'Container image built successfully.');

    onStep('DEPLOY', `Starting container on internal port ${networking.internalPort}...`);

    // Prevent overwriting an unrelated container running on the host
    try {
        const existing = docker.getContainer(containerName);
        const info = await existing.inspect();
        const isManaged = info?.Config?.Labels?.['minipaas.managed'] === 'true';
        if (!isManaged && !allowReplaceUnmanaged) {
            throw new Error(`Container name "${containerName}" conflicts with an unmanaged host container.`);
        }
        await existing.stop().catch(() => {});
        await existing.remove({ force: true }).catch(() => {});
    } catch (err) {
        if (err.statusCode !== 404) {
            throw err;
        }
    }

    // Keep PORT last so user env cannot break port mapping
    const mergedEnv = {
        ...(environment || {}),
        PORT: String(networking.internalPort)
    };
    const envArray = Object.entries(mergedEnv).map(([k, v]) => `${k}=${v}`);
    const internalPortStr = `${networking.internalPort}/tcp`;
    const dockerNetwork = await resolveDockerNetwork(onRaw);

    const hostConfig = {
        PortBindings: {
            [internalPortStr]: [{ HostIp: '127.0.0.1', HostPort: String(hostPort) }]
        },
        RestartPolicy: { Name: 'unless-stopped' },
        Memory: plan.memoryBytes,
        MemorySwap: plan.memoryBytes,
        NanoCpus: plan.nanoCpus,
        PidsLimit: 128,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true']
    };

    if (dockerNetwork) {
        hostConfig.NetworkMode = dockerNetwork;
    }

    const container = await docker.createContainer({
        Image: imageTag,
        name: containerName,
        Tty: true,
        Env: envArray,
        Labels: {
            'minipaas.managed': 'true',
            'minipaas.service': containerName
        },
        ExposedPorts: { [internalPortStr]: {} },
        HostConfig: hostConfig
    });

    await container.start();
    onStep('DEPLOY', `Container started (ID: ${container.id.slice(0, 12)}).`);

    return { containerId: container.id, dockerfilePath };
}

async function inspectContainerState(serviceName) {
    try {
        const container = docker.getContainer(normalizeServiceName(serviceName));
        const info = await container.inspect();
        return {
            exists: true,
            running: info.State.Running,
            exitCode: info.State.ExitCode,
            status: info.State.Status,
            containerId: info.Id.slice(0, 12)
        };
    } catch (_) {
        return { exists: false, running: false, exitCode: null, status: 'missing', containerId: null };
    }
}

async function restartContainer(serviceName) {
    const container = docker.getContainer(normalizeServiceName(serviceName));
    await container.restart();
}

async function removeContainer(serviceName) {
    const container = docker.getContainer(normalizeServiceName(serviceName));
    await container.stop().catch(() => {});
    await container.remove({ force: true }).catch(() => {});
}

function stripAnsi(text) {
    return String(text || '')
        .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\r/g, '');
}

function decodeDockerLogBuffer(raw, isTty) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
    if (isTty) {
        return buf.toString('utf8');
    }

    const chunks = [];
    let offset = 0;
    while (offset + 8 <= buf.length) {
        const streamType = buf[offset];
        const frameSize = buf.readUInt32BE(offset + 4);
        const start = offset + 8;
        const end = start + frameSize;

        if ((streamType !== 0 && streamType !== 1 && streamType !== 2) || end > buf.length) {
            return buf.toString('utf8');
        }
        chunks.push(buf.subarray(start, end).toString('utf8'));
        offset = end;
    }
    return chunks.length > 0 ? chunks.join('') : buf.toString('utf8');
}

async function getContainerLogs(serviceName, rawTail = 150) {
    const parsedTail = parseInt(rawTail, 10);
    const tail = Number.isFinite(parsedTail) ? Math.min(Math.max(parsedTail, 1), 1000) : 150;

    const container = docker.getContainer(normalizeServiceName(serviceName));
    const info = await container.inspect();
    const isTty = Boolean(info?.Config?.Tty);

    const rawLogs = await container.logs({
        follow: false,
        stdout: true,
        stderr: true,
        tail,
        timestamps: true
    });

    const decoded = decodeDockerLogBuffer(rawLogs, isTty);
    const cleaned = stripAnsi(decoded);
    const byteLen = Buffer.byteLength(cleaned, 'utf8');

    if (byteLen > MAX_CONTAINER_LOG_BYTES) {
        return Buffer.from(cleaned, 'utf8')
            .subarray(byteLen - MAX_CONTAINER_LOG_BYTES)
            .toString('utf8');
    }
    return cleaned;
}

module.exports = {
    docker,
    checkDockerHealth,
    buildAndRunContainer,
    inspectContainerState,
    restartContainer,
    removeContainer,
    getContainerLogs
};