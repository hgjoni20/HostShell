const { proxyToService } = require('../services/proxyService');
const {
    systemStatus,
    listServices,
    checkServiceNameAvailability,
    fetchBuildLogs,
    fetchLogs,
    checkContainersEndpoint
} = require('./deploy/serviceInspectController');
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
    downloadSqliteBackup,
    restartService,
    setMaintenanceMode,
    updateServiceSettings,
    renameService,
    deleteService
} = require('./deploy/serviceManageController');

module.exports = {
    proxyToService,
    systemStatus,
    listServices,
    checkServiceNameAvailability,
    listProjectDrafts,
    saveProjectDraft,
    deleteProjectDraft,
    previewDatabaseUrl,
    uploadDatabaseSeed,
    createOrDeployService,
    redeployService,
    downloadSqliteBackup,
    restartService,
    setMaintenanceMode,
    updateServiceSettings,
    renameService,
    deleteService,
    fetchBuildLogs,
    fetchLogs,
    checkContainersEndpoint
};