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
            error: `Docker Engine nuk u arrit (/var/run/docker.sock): ${err.message}`
        };
    }
}

async function resolveDockerNetwork(onLog = () => {}) {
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
            onLog(`U zbulua rrjeti Docker i Caddy-t: ${preferred}`);
            return preferred;
        }
    } catch (err) {
        onLog(`⚠️ Nuk u lexua dot rrjeti i '${CADDY_CONTAINER}' (${err.message}), po provohet 'paas-net'.`);
    }

    return 'paas-net';
}

function resolveNodeVersion(buildDir, config) {
    const explicitVersion =
        config?.build?.nodeVersion ||
        config?.environment?.NODE_VERSION ||
        '';

    const candidateDirs = [
        config?.build?.rootDirectory ? path.join(buildDir, config.build.rootDirectory) : null,
        buildDir
    ].filter(Boolean);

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
            } catch (_) {
            }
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

function generateDockerfile(buildDir, config, onLog = () => {}) {
    const { build, deploy, networking } = config;
    const dockerfilePath = path.join(buildDir, 'Dockerfile');

    if (fs.existsSync(dockerfilePath)) {
        onLog('U gjet Dockerfile ekzistues në repository — po përdoret ai.');
        return dockerfilePath;
    }

    const detectedVersion = resolveNodeVersion(buildDir, config);
    const baseImageTag = sanitizeNodeTag(detectedVersion);

    const workDir = build.rootDirectory
        ? `/app/${String(build.rootDirectory).replace(/^\/+|\/+$/g, '')}`
        : '/app';

    const hasBuildCmd = Boolean(build.buildCommand && build.buildCommand.trim());
    const buildDeps = hasBuildCmd
        ? 'RUN apk add --no-cache python3 make g++'
        : '';
    const buildStep = hasBuildCmd
        ? `RUN ${build.buildCommand.trim()}`
        : '# No build command specified';
    const preDeploy = deploy.preDeployCommand && deploy.preDeployCommand.trim()
        ? `RUN ${deploy.preDeployCommand.trim()}`
        : '';

    const content = `FROM node:${baseImageTag}
WORKDIR /app
COPY . .
WORKDIR ${workDir}
${buildDeps}
${buildStep}
${preDeploy}
ENV PORT=${networking.internalPort}
EXPOSE ${networking.internalPort}
CMD ["sh", "-c", "${deploy.startCommand.replace(/"/g, '\\"')}"]
`;
    fs.writeFileSync(dockerfilePath, content);
    onLog(`U gjenerua Dockerfile automatikisht me imazhin bazë node:${baseImageTag}.`);
    return dockerfilePath;
}

function runDockerBuild(imageTag, buildDir, onLog = () => {}) {
    return new Promise((resolve, reject) => {
        const args = ['build', '-t', imageTag, buildDir];
        onLog(`$ docker ${args.join(' ')}`);

        const child = spawn('docker', args);

        const handleOutput = (data) => {
            const lines = data.toString('utf8').split(/\r?\n/).filter(Boolean);
            for (const line of lines) onLog(line);
        };

        child.stdout.on('data', handleOutput);
        child.stderr.on('data', handleOutput);

        child.on('error', (err) => reject(new Error(`Docker CLI nuk u ekzekutua: ${err.message}`)));
        child.on('close', (code) => {
            if (code !== 0) {
                return reject(new Error(`Docker build dështoi me kodin ${code}. Shiko log-et sipër.`));
            }
            resolve();
        });
    });
}

async function buildAndRunContainer(buildDir, config, hostPort, onLog = () => {}) {
    const { general, networking, environment } = config;
    const containerName = normalizeServiceName(general.name);
    const imageTag = `minipaas/${containerName}:latest`;
    const plan = COMPUTE_PLANS[general.computePlan] || COMPUTE_PLANS.standard;

    const dockerfilePath = generateDockerfile(buildDir, config, onLog);

    onLog(`Duke ndërtuar imazhin ${imageTag}...`);
    await runDockerBuild(imageTag, buildDir, onLog);

    onLog('Duke pastruar kontejnerin e vjetër (nëse ekziston)...');
    try {
        const existing = docker.getContainer(containerName);
        await existing.stop().catch(() => {});
        await existing.remove({ force: true }).catch(() => {});
    } catch (_) {}

    const mergedEnv = {
        PORT: String(networking.internalPort),
        ...(environment || {})
    };
    const envArray = Object.entries(mergedEnv).map(([k, v]) => `${k}=${v}`);
    const internalPortStr = `${networking.internalPort}/tcp`;
    const dockerNetwork = await resolveDockerNetwork(onLog);

    const hostConfig = {
        PortBindings: {
            [internalPortStr]: [{ HostIp: '127.0.0.1', HostPort: String(hostPort) }]
        },
        RestartPolicy: { Name: 'unless-stopped' },
        Memory: plan.memoryBytes,
        NanoCpus: plan.nanoCpus
    };

    if (dockerNetwork) {
        hostConfig.NetworkMode = dockerNetwork;
    }

    onLog(
        `Duke krijuar kontejnerin '${containerName}' ` +
        `(127.0.0.1:${hostPort} -> ${networking.internalPort}` +
        `${dockerNetwork ? `, network: ${dockerNetwork}` : ''})...`
    );

    const container = await docker.createContainer({
        Image: imageTag,
        name: containerName,
        Tty: true,
        Env: envArray,
        ExposedPorts: { [internalPortStr]: {} },
        HostConfig: hostConfig
    });

    await container.start();
    onLog(`Kontejneri u nis me ID: ${container.id.slice(0, 12)}`);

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

async function getContainerLogs(serviceName, tail = 150) {
    const container = docker.getContainer(normalizeServiceName(serviceName));
    const logsBuffer = await container.logs({
        stdout: true,
        stderr: true,
        tail: Number(tail),
        timestamps: true
    });
    return logsBuffer.toString('utf8');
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