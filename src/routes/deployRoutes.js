const express = require('express');
const router = express.Router();
const { validateServicePayload } = require('../middlewares/validateService');
const {
    systemStatus,
    listServices,
    createOrDeployService,
    restartService,
    deleteService,
    fetchBuildLogs,
    fetchLogs,
    checkContainersEndpoint
} = require('../controllers/deployController');

router.get('/system/status', systemStatus);
router.get('/services', listServices);
router.get('/services/check', checkContainersEndpoint);
router.post('/services/deploy', validateServicePayload, createOrDeployService);
router.post('/services/:name/restart', restartService);
router.delete('/services/:name', deleteService);
router.get('/services/:name/build-logs', fetchBuildLogs);
router.get('/services/:name/logs', fetchLogs);

module.exports = router;