const { proxyToService } = require('../services/proxyService');
const {
    listProjectDrafts,
    saveProjectDraft,
    deleteProjectDraft,
    previewDatabaseUrl,
    uploadDatabaseSeed
} = require('./deploy/draftController');
const {
    createOrDeployService,
    redeployService
} = require('./deploy/deployExecutionController');
const {
    restartService,
    setMaintenanceMode,
    updateServiceSettings,
    renameService,
    deleteService
} = require('./deploy/serviceManageController');
const {
    systemStatus,
    listServices,
    checkServiceNameAvailability,
    fetchBuildLogs,
    fetchLogs,
    checkContainersEndpoint
} = require('./deploy/serviceInspectController');

module.exports = {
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
    checkContainersEndpoint,
    proxyToService
};