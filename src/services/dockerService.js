const { docker, checkDockerHealth } = require('./docker/client');
const {
    CONTAINER_HEALTH_MAX_ATTEMPTS,
    CONTAINER_MAX_RESTARTS,
    STARTUP_STABILITY_MS,
    buildAndRunContainer,
    inspectContainerState,
    waitForContainerStability,
    stopContainer,
    restartContainer,
    renameContainer,
    renameServiceImage,
    removeContainer
} = require('./docker/container');
const { getContainerLogs } = require('./docker/logs');
const {
    pruneDockerArtifacts,
    removeServiceImage,
    startDockerCleanupScheduler
} = require('./docker/cleanup');

module.exports = {
    docker,
    checkDockerHealth,
    CONTAINER_HEALTH_MAX_ATTEMPTS,
    CONTAINER_MAX_RESTARTS,
    STARTUP_STABILITY_MS,
    buildAndRunContainer,
    inspectContainerState,
    waitForContainerStability,
    stopContainer,
    restartContainer,
    renameContainer,
    renameServiceImage,
    removeContainer,
    getContainerLogs,
    pruneDockerArtifacts,
    removeServiceImage,
    startDockerCleanupScheduler
};