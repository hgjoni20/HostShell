const { spawn } = require('child_process');
const { cloneRepository } = require('../gitService');
const {
    applyCaddyRoute,
    normalizeServiceName,
    resolveSafeStaticDir
} = require('../caddyService');
const { updateProjectDeployResult } = require('../dbService');
const { classifyError } = require('../buildLogger');
const {
    resolveSafePublishDir,
    stageStaticFiles,
    clearStaticPreviewCache
} = require('../staticService');

const STATIC_BUILD_IMAGE =
    (process.env.STATIC_BUILD_IMAGE && process.env.STATIC_BUILD_IMAGE.trim()) || 'node:22-alpine';
const parsedBuildTimeout = Number(process.env.STATIC_BUILD_TIMEOUT_MS);
const STATIC_BUILD_TIMEOUT_MS =
    Number.isFinite(parsedBuildTimeout) && parsedBuildTimeout >= 1000
        ? Math.floor(parsedBuildTimeout)
        : 5 * 60 * 1000;

function runStaticBuildCommand(buildDir, buildCommand, options = {}) {
    const onRaw = typeof options.onRaw === 'function' ? options.onRaw : () => {};
    const installCommand = typeof options.installCommand === 'string' ? options.installCommand.trim() : '';
    const envObj = options.environment && typeof options.environment === 'object' ? options.environment : {};
    const timeoutMs = Number.isFinite(Number(options.timeoutMs))
        ? Number(options.timeoutMs)
        : STATIC_BUILD_TIMEOUT_MS;

    const fullCommand = installCommand ? `${installCommand} && ${buildCommand}` : buildCommand;

    const args = [
        'run',
        '--rm',
        '--cap-drop=ALL',
        '--security-opt', 'no-new-privileges:true',
        '--pids-limit', '256',
        '--memory', '1024m',
        '--cpus', '1',
        '-v', `${buildDir}:/workspace`,
        '-w', '/workspace'
    ];

    for (const [key, val] of Object.entries(envObj)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            args.push('-e', `${key}=${String(val ?? '')}`);
        }
    }

    args.push(STATIC_BUILD_IMAGE, 'sh', '-c', fullCommand);

    return new Promise((resolve, reject) => {
        const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const tailLines = [];
        let timedOut = false;

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);

        const handleOutput = (chunk) => {
            const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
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
            const wrapped = new Error(`Failed to start static build container: ${err.message}`);
            wrapped.rawOutput = err.message;
            reject(wrapped);
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            if (timedOut) {
                const err = new Error('Static build command timed out.');
                err.rawOutput = tailLines.join('\n') || 'Static build timed out';
                return reject(err);
            }
            if (code !== 0) {
                const err = new Error(`Static build command exited with code ${code}.`);
                err.rawOutput = tailLines.join('\n');
                return reject(err);
            }
            resolve();
        });
    });
}

async function runStaticDeployPipeline(serviceName, config, logger, buildPrimaryServiceUrl, deps = {}) {
    let currentStage = 'INIT';
    const safeName = normalizeServiceName(serviceName);
    const runBuildFn = deps.runStaticBuildCommand || runStaticBuildCommand;

    try {
        logger.step('INIT', `Static deployment started for "${safeName}".`);

        currentStage = 'CLONE';
        const branch = config.build.branch || 'main';
        logger.step('CLONE', `Cloning repository (branch: ${branch})...`);
        const buildDir = await cloneRepository(
            safeName,
            config.build.repoUrl,
            branch,
            (raw) => logger.internal(raw)
        );
        logger.step('CLONE', 'Repository cloned successfully.');

        const buildCommand = typeof config.build?.buildCommand === 'string'
            ? config.build.buildCommand.trim()
            : '';

        if (buildCommand) {
            currentStage = 'BUILD';
            logger.step('BUILD', `Running static build command in ephemeral container (${STATIC_BUILD_IMAGE})...`);
            await runBuildFn(buildDir, buildCommand, {
                installCommand: config.build?.installCommand,
                environment: config.environment,
                onRaw: (raw) => logger.internal(raw)
            });
            logger.step('BUILD', 'Static build completed successfully.');
        }

        currentStage = 'STAGE';
        const publishRel = config.build?.publishDirectory || config.deploy?.publishDirectory || '.';
        const publishSource = resolveSafePublishDir(buildDir, publishRel);
        const destStaticDir = resolveSafeStaticDir(safeName);

        logger.step('STAGE', `Staging static assets from "${publishRel}"...`);
        await stageStaticFiles(publishSource, destStaticDir);
        clearStaticPreviewCache(safeName);
        logger.step('STAGE', `Static assets staged at ${destStaticDir}.`);

        currentStage = 'ROUTE';
        logger.step('ROUTE', 'Configuring static file serving route...');
        await applyCaddyRoute(config, null, (raw) => logger.internal(raw));
        const liveUrl = buildPrimaryServiceUrl(safeName, config.networking, 'static');
        logger.step('ROUTE', `Static service live at ${liveUrl}.`);

        const finalStatus = config.operations?.maintenanceMode ? 'maintenance' : 'static';
        updateProjectDeployResult(safeName, {
            status: finalStatus,
            containerId: null,
            dockerfilePath: '',
            lastError: null
        });

        logger.step('DONE', `Static deployment completed. Service is ${finalStatus.toUpperCase()}.`);
    } catch (err) {
        const rawDetail = err.rawOutput || err.message;
        const publicReason = classifyError(currentStage, rawDetail);
        logger.fail(currentStage, publicReason, rawDetail);

        updateProjectDeployResult(safeName, {
            status: 'failed',
            lastError: `[${currentStage}] ${publicReason}`
        });
    }
}

module.exports = {
    STATIC_BUILD_IMAGE,
    runStaticBuildCommand,
    runStaticDeployPipeline
};