const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middlewares/authMiddleware');
const { validateServicePayload, validateServiceNameParam } = require('../middlewares/validateService');
const {
    systemStatus,
    listServices,
    createOrDeployService,
    restartService,
    setMaintenanceMode,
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

router.use(requireAuth);

router.get('/system/status', systemStatus);
router.get('/services', listServices);
router.get('/services/check', checkContainersEndpoint);
router.post('/services/deploy', deployRateLimit, validateServicePayload, createOrDeployService);
router.post('/services/:name/restart', validateServiceNameParam, restartService);
router.patch('/services/:name/maintenance', validateServiceNameParam, setMaintenanceMode);
router.delete('/services/:name', validateServiceNameParam, deleteService);
router.get('/services/:name/build-logs', validateServiceNameParam, fetchBuildLogs);
router.get('/services/:name/logs', validateServiceNameParam, fetchLogs);

module.exports = router;