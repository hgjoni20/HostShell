const express = require('express');
const router = express.Router();
const { validateServicePayload } = require('../middlewares/validateService');
const {
    listServices,
    createOrDeployService,
    deleteService,
    fetchLogs,
    checkContainersEndpoint
} = require('../controllers/deployController');

router.get('/services', listServices);
router.get('/services/check', checkContainersEndpoint);
router.post('/services/deploy', validateServicePayload, createOrDeployService);
router.delete('/services/:name', deleteService);
router.get('/services/:name/logs', fetchLogs);

module.exports = router;