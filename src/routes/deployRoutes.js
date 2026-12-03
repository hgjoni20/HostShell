const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middlewares/authMiddleware');
const { validateServicePayload, validateServicePatchPayload, validateServiceNameParam } = require('../middlewares/validateService');
const { MAX_DB_SEED_BYTES } = require('../services/dbProvisionService');
const {
    systemStatus,
    listServices,
    checkServiceNameAvailability,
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

function createSimpleRateLimit(maxRequests, windowMs) {
    const hits = new Map();
    return (req, res, next) => {
        const key = req.ip || 'unknown';
        const now = Date.now();
        const record = hits.get(key);

        if (!record || now > record.resetAt) {
            hits.set(key, { count: 1, resetAt: now + windowMs });
            return next();
        }

        if (record.count >= maxRequests) {
            return res.status(429).json({
                success: false,
                error: 'Too many requests. Please wait before trying again.'
            });
        }

        record.count++;
        next();
    };
}

const deployRateLimit = createSimpleRateLimit(15, 5 * 60 * 1000);
const dbPreviewRateLimit = createSimpleRateLimit(20, 5 * 60 * 1000);
const dbSeedUploadRateLimit = createSimpleRateLimit(20, 5 * 60 * 1000);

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
router.get('/services/check-name', checkServiceNameAvailability);
router.post('/services/deploy', deployRateLimit, validateServicePayload, createOrDeployService);
router.post('/services/:name/restart', validateServiceNameParam, restartService);
router.post('/services/:name/redeploy', deployRateLimit, validateServiceNameParam, redeployService);
router.patch('/services/:name', validateServiceNameParam, validateServicePatchPayload, updateServiceSettings);
router.patch('/services/:name/rename', validateServiceNameParam, renameService);
router.patch('/services/:name/maintenance', validateServiceNameParam, setMaintenanceMode);
router.delete('/services/:name', validateServiceNameParam, deleteService);
router.get('/services/:name/build-logs', validateServiceNameParam, fetchBuildLogs);
router.get('/services/:name/logs', validateServiceNameParam, fetchLogs);

module.exports = router;