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

async function runStaticDeployPipeline(serviceName, config, logger, buildPrimaryServiceUrl) {
    let currentStage = 'INIT';
    const safeName = normalizeServiceName(serviceName);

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
    runStaticDeployPipeline
};