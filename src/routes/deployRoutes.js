const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middlewares/authMiddleware');
const { createRateLimit } = require('../middlewares/rateLimit');
const { validateServicePayload, validateServicePatchPayload, validateServiceNameParam } = require('../middlewares/validateService');
const { MAX_DB_SEED_BYTES } = require('../services/dbProvisionService');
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

const deployRateLimit = createRateLimit(15, 5 * 60 * 1000);
const draftRateLimit = createRateLimit(60, 5 * 60 * 1000);
const dbPreviewRateLimit = createRateLimit(20, 5 * 60 * 1000);
const dbSeedUploadRateLimit = createRateLimit(20, 5 * 60 * 1000);
const checkNameRateLimit = createRateLimit(60, 5 * 60 * 1000);
const serviceActionRateLimit = createRateLimit(15, 5 * 60 * 1000);

const rawSeedParser = express.raw({
    type: 'application/octet-stream',
    limit: MAX_DB_SEED_BYTES
});

function handleRawUploadErrors(err, req, res, next) {
    if (err && err.type === 'entity.too.large') {
        const maxMb = Math.round(MAX_DB_SEED_BYTES / (1024 * 1024));
        return res.status(413).json({
            success: false,
            error: `Database file exceeds the ${maxMb} MB maximum limit.`
        });
    }
    next(err);
}

router.use(requireAuth);

router.get('/system/status', systemStatus);
router.get('/drafts', listProjectDrafts);
router.post('/drafts', draftRateLimit, saveProjectDraft);
router.delete('/drafts/:draftId', draftRateLimit, deleteProjectDraft);
router.post('/databases/preview-url', dbPreviewRateLimit, previewDatabaseUrl);
router.post(
    '/databases/drafts/:draftId/seed',
    dbSeedUploadRateLimit,
    rawSeedParser,
    handleRawUploadErrors,
    uploadDatabaseSeed
);
router.get('/services', listServices);
router.get('/services/check', checkContainersEndpoint);
router.get('/services/check-name', checkNameRateLimit, checkServiceNameAvailability);
router.post('/services/deploy', deployRateLimit, validateServicePayload, createOrDeployService);
router.post('/services/:name/restart', serviceActionRateLimit, validateServiceNameParam, restartService);
router.post('/services/:name/redeploy', deployRateLimit, validateServiceNameParam, redeployService);
router.patch('/services/:name', validateServiceNameParam, validateServicePatchPayload, updateServiceSettings);
router.patch('/services/:name/rename', serviceActionRateLimit, validateServiceNameParam, renameService);
router.patch('/services/:name/maintenance', validateServiceNameParam, setMaintenanceMode);
router.delete('/services/:name', validateServiceNameParam, deleteService);
router.get('/services/:name/build-logs', validateServiceNameParam, fetchBuildLogs);
router.get('/services/:name/logs', validateServiceNameParam, fetchLogs);

module.exports = router;