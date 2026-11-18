const Docker = require('dockerode');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const docker = new Docker({ socketPath: '/var/run/docker.sock' });

const COMPUTE_PLANS = {
    micro: { memoryBytes: 256 * 1024 * 1024, nanoCpus: 500000000 },     // 256MB RAM, 0.5 CPU
    standard: { memoryBytes: 512 * 1024 * 1024, nanoCpus: 1000000000 }, // 512MB RAM, 1.0 CPU
    pro: { memoryBytes: 1024 * 1024 * 1024, nanoCpus: 2000000000 }      // 1GB RAM, 2.0 CPU
};

function generateDockerfile(buildDir, config) {
    const { build, deploy, networking } = config;
    const dockerfilePath = path.join(buildDir, 'Dockerfile');

    if (fs.existsSync(dockerfilePath)) return dockerfilePath;

    const workDir = build.rootDirectory ? `/app/${build.rootDirectory}` : '/app';
    const preDeploy = deploy.preDeployCommand ? `RUN ${deploy.preDeployCommand}` : '';

    const content = `FROM node:22-alpine
WORKDIR /app
COPY . .
WORKDIR ${workDir}
RUN ${build.buildCommand}
${preDeploy}
EXPOSE ${networking.internalPort}
CMD ["sh", "-c", "${deploy.startCommand.replace(/"/g, '\\"')}"]
`;
    fs.writeFileSync(dockerfilePath, content);
    return dockerfilePath;
}

async function buildAndRunContainer(buildDir, config, hostPort) {
    const { general, networking, environment } = config;
    const serviceName = general.name;
    const imageTag = `minipaas/${serviceName}:latest`;
    const plan = COMPUTE_PLANS[general.computePlan] || COMPUTE_PLANS.standard;

    // 1. Gjenero Dockerfile dhe merr rrugën e tij për DB
    const dockerfilePath = generateDockerfile(buildDir, config);

    // 2. Ndërto imazhin Docker
    execFileSync('docker', ['build', '-t', imageTag, buildDir], { stdio: 'inherit' });

    // 3. Ndalo dhe fshi kontejnerin e vjetër nëse ekziston
    try {
        const existing = docker.getContainer(serviceName);
        await existing.stop().catch(() => {});
        await existing.remove().catch(() => {});
    } catch (_) {}

    // 4. Përgatit variablat e mjedisit (.env)
    const envArray = Object.entries(environment || {}).map(([k, v]) => `${k}=${v}`);
    const internalPortStr = `${networking.internalPort}/tcp`;

    // 5. Krijo kontejnerin: 127.0.0.1:hostPort -> container:internalPort
    const container = await docker.createContainer({
        Image: imageTag,
        name: serviceName,
        Tty: true, // E bën output-in e log-eve tekst të pastër pa 8-byte binary headers
        Env: envArray,
        ExposedPorts: { [internalPortStr]: {} },
        HostConfig: {
            PortBindings: {
                [internalPortStr]: [{ HostIp: '127.0.0.1', HostPort: String(hostPort) }]
            },
            RestartPolicy: { Name: 'unless-stopped' },
            Memory: plan.memoryBytes,
            NanoCpus: plan.nanoCpus
        }
    });

    await container.start();
    return { containerId: container.id, dockerfilePath };
}

async function inspectContainerState(serviceName) {
    try {
        const container = docker.getContainer(serviceName);
        const info = await container.inspect();
        return {
            exists: true,
            running: info.State.Running,
            status: info.State.Status,
            containerId: info.Id.slice(0, 12)
        };
    } catch (_) {
        return { exists: false, running: false, status: 'missing', containerId: null };
    }
}

async function removeContainer(serviceName) {
    const container = docker.getContainer(serviceName);
    await container.stop().catch(() => {});
    await container.remove().catch(() => {});
}

async function getContainerLogs(serviceName, tail = 100) {
    const container = docker.getContainer(serviceName);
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
    buildAndRunContainer,
    inspectContainerState,
    removeContainer,
    getContainerLogs
};