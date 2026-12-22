const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middlewares/authMiddleware');
const { createRateLimit } = require('../middlewares/rateLimit');
const { validateServicePayload, validateServicePatchPayload, validateServiceNameParam } = require('../middlewares/validateService');
const {
    systemStatus,
    listServices,
    checkServiceNameAvailability,
    listProjectDrafts,
    saveProjectDraft,
    deleteProjectDraft,
    previewDatabaseUrl,
    uploadDatabaseSeed,
    createOrDeployService,
    downloadSqliteBackup,
    restartService,
    redeployService,
    setMaintenanceMode,
    updateServiceSettings,
    renameService,
    deleteService,
    fetchBuildLogs,
    fetchLogs,
    checkContainersEndpoint
} = require('../controllers/deployController');
const { systemVersion } = require('../controllers/systemController');

const deployRateLimit = createRateLimit(15, 5 * 60 * 1000, { keyPrefix: 'deploy' });
const draftRateLimit = createRateLimit(60, 5 * 60 * 1000, { keyPrefix: 'draft' });
const dbPreviewRateLimit = createRateLimit(20, 5 * 60 * 1000, { keyPrefix: 'db-preview' });
const dbSeedUploadRateLimit = createRateLimit(20, 5 * 60 * 1000, { keyPrefix: 'db-seed' });
const checkNameRateLimit = createRateLimit(60, 5 * 60 * 1000, { keyPrefix: 'check-name' });
const serviceActionRateLimit = createRateLimit(15, 5 * 60 * 1000, { keyPrefix: 'service-action' });
const serviceReadRateLimit = createRateLimit(120, 5 * 60 * 1000, { keyPrefix: 'service-read' });
const versionReadRateLimit = createRateLimit(60, 5 * 60 * 1000, {
    keyPrefix: 'system-version-read'
});
const versionRefreshRateLimit = createRateLimit(5, 15 * 60 * 1000, {
    keyPrefix: 'system-version-refresh',
    message: 'Too many manual update checks. Please wait a few minutes.'
});

function systemVersionRateLimit(req, res, next) {
    const wantsRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    return wantsRefresh
        ? versionRefreshRateLimit(req, res, next)
        : versionReadRateLimit(req, res, next);
}

router.use(requireAuth);

router.get('/system/status', systemStatus);
router.get('/system/version', systemVersionRateLimit, systemVersion);
router.get('/drafts', listProjectDrafts);
router.post('/drafts', draftRateLimit, saveProjectDraft);
router.delete('/drafts/:draftId', draftRateLimit, deleteProjectDraft);
router.post('/databases/preview-url', dbPreviewRateLimit, previewDatabaseUrl);
router.post(
    '/databases/drafts/:draftId/seed',
    dbSeedUploadRateLimit,
    uploadDatabaseSeed
);
router.get('/services', listServices);
router.get('/services/check', serviceReadRateLimit, checkContainersEndpoint);
router.get('/services/check-name', checkNameRateLimit, checkServiceNameAvailability);
router.post('/services/deploy', deployRateLimit, validateServicePayload, createOrDeployService);
router.post('/services/:name/restart', serviceActionRateLimit, validateServiceNameParam, restartService);
router.post('/services/:name/redeploy', deployRateLimit, validateServiceNameParam, redeployService);
router.get('/services/:name/database/backup', serviceActionRateLimit, validateServiceNameParam, downloadSqliteBackup);
router.patch('/services/:name', serviceActionRateLimit, validateServiceNameParam, validateServicePatchPayload, updateServiceSettings);
router.patch('/services/:name/rename', serviceActionRateLimit, validateServiceNameParam, renameService);
router.patch('/services/:name/maintenance', serviceActionRateLimit, validateServiceNameParam, setMaintenanceMode);
router.delete('/services/:name', serviceActionRateLimit, validateServiceNameParam, deleteService);
router.get('/services/:name/build-logs', serviceReadRateLimit, validateServiceNameParam, fetchBuildLogs);
router.get('/services/:name/logs', serviceReadRateLimit, validateServiceNameParam, fetchLogs);

module.exports = router;