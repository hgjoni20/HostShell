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

    // Nëse projekti ka Dockerfile-in e vet, mos e mbishkruaj
    if (fs.existsSync(dockerfilePath)) return;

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
}

async function buildAndRunContainer(buildDir, config) {
    const { general, networking, environment } = config;
    const serviceName = general.name;
    const imageTag = `minipaas/${serviceName}:latest`;
    const plan = COMPUTE_PLANS[general.computePlan] || COMPUTE_PLANS.standard;

    // 1. Gjenero Dockerfile nëse mungon
    generateDockerfile(buildDir, config);

    // 2. Ndërto imazhin Docker (pa shell injection përmes execFileSync)
    execFileSync('docker', ['build', '-t', imageTag, buildDir], { stdio: 'inherit' });

    // 3. Ndalo dhe fshi kontejnerin e vjetër nëse ekziston
    try {
        const existing = docker.getContainer(serviceName);
        await existing.stop();
        await existing.remove();
    } catch (_) {
        // Kontejneri nuk ekzistonte
    }

    // 4. Përgatit variablat e mjedisit (.env)
    const envArray = Object.entries(environment || {}).map(([k, v]) => `${k}=${v}`);
    const internalPortStr = `${networking.internalPort}/tcp`;

    // 5. Krijo dhe nis kontejnerin e izoluar në 127.0.0.1
    const container = await docker.createContainer({
        Image: imageTag,
        name: serviceName,
        Env: envArray,
        ExposedPorts: { [internalPortStr]: {} },
        HostConfig: {
            PortBindings: {
                [internalPortStr]: [{ HostIp: '127.0.0.1', HostPort: String(networking.internalPort) }]
            },
            RestartPolicy: { Name: 'unless-stopped' },
            Memory: plan.memoryBytes,
            NanoCpus: plan.nanoCpus
        }
    });

    await container.start();
    return container.id;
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

module.exports = { buildAndRunContainer, removeContainer, getContainerLogs };