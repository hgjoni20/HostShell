import { state } from '../state.js';
import { normalizeDisplayStatus } from '../utils.js';

const BUILD_POLL_INTERVAL_MS = 1500;

let refreshProjectsCallback = async () => {};
let fetchLogsCallback = async () => null;
let buildWatchTimeout = null;
let watchedBuildProject = null;
let buildWatchToken = 0;

export function findProjectByName(name) {
    if (!name) return null;
    return state.cachedProjects.find((p) => (p.general?.name || p.name) === name) || null;
}

export function isProjectBuilding(name) {
    const srv = findProjectByName(name);
    if (!srv) return false;
    return normalizeDisplayStatus(srv.status, srv) === 'building' || srv.status === 'building';
}

function findAnyBuildingProjectName() {
    if (state.activeDetailProject && isProjectBuilding(state.activeDetailProject)) {
        return state.activeDetailProject;
    }
    const found = state.cachedProjects.find(
        (p) => normalizeDisplayStatus(p.status, p) === 'building' || p.status === 'building'
    );
    return found ? (found.general?.name || found.name) : null;
}

export function isBuildWatchActive() {
    return watchedBuildProject !== null;
}

export function stopBuildWatch() {
    buildWatchToken++;
    watchedBuildProject = null;
    if (buildWatchTimeout) {
        clearTimeout(buildWatchTimeout);
        buildWatchTimeout = null;
    }
}

export function startBuildWatch(projectName) {
    const targetName = projectName || state.activeDetailProject || findAnyBuildingProjectName();
    if (!targetName) return;

    if (watchedBuildProject === targetName && buildWatchTimeout) {
        return;
    }

    stopBuildWatch();
    watchedBuildProject = targetName;
    const myToken = ++buildWatchToken;

    const runTick = async () => {
        if (myToken !== buildWatchToken || !watchedBuildProject) return;

        let latestLogStatus = null;

        try {
            // 1. Fetch build logs first when user is viewing this project's Runtime / Build Logs
            if (state.activeDetailProject === watchedBuildProject && state.activeLogMode === 'runtime') {
                const logResult = await fetchLogsCallback({ silent: true });
                if (myToken !== buildWatchToken) return;
                if (logResult && logResult.status) {
                    latestLogStatus = String(logResult.status).toLowerCase();
                }
            }

            // 2. Always sync /api/services AFTER reading build logs so header & dashboard flip to live immediately
            await refreshProjectsCallback();
            if (myToken !== buildWatchToken) return;

            const watchedStillBuilding = isProjectBuilding(watchedBuildProject);
            const logsSayBuilding = latestLogStatus === 'building';

            if (!watchedStillBuilding && !logsSayBuilding) {
                const nextBuilding = findAnyBuildingProjectName();
                if (nextBuilding && nextBuilding !== watchedBuildProject) {
                    watchedBuildProject = nextBuilding;
                } else {
                    stopBuildWatch();
                    return;
                }
            }
        } catch (_) {
            // Keep watch alive across transient network hiccups until terminal status or manual exit
        }

        if (myToken === buildWatchToken && watchedBuildProject) {
            buildWatchTimeout = setTimeout(runTick, BUILD_POLL_INTERVAL_MS);
        }
    };

    runTick();
}

export function syncBuildWatch() {
    const buildingName = findAnyBuildingProjectName();
    if (buildingName) {
        if (!watchedBuildProject) {
            startBuildWatch(buildingName);
        }
    } else if (watchedBuildProject && !isProjectBuilding(watchedBuildProject)) {
        stopBuildWatch();
    }
}

export function setLogsRefreshCallback(fn) {
    refreshProjectsCallback = typeof fn === 'function' ? fn : async () => {};
}

export function setBuildWatchLogFetcher(fn) {
    fetchLogsCallback = typeof fn === 'function' ? fn : async () => null;
}