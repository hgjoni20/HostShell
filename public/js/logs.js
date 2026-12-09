import { state } from './state.js';
import { isStaticService } from './utils.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';
import {
    detectBuildStage,
    updateDetailMetaBuildStage,
    renderPipelineLogs,
    renderPlainLogs
} from './logs/logRenderer.js';
import {
    findProjectByName,
    isBuildWatchActive,
    stopBuildWatch,
    startBuildWatch,
    syncBuildWatch,
    setLogsRefreshCallback,
    setBuildWatchLogFetcher
} from './logs/buildWatcher.js';

export {
    isBuildWatchActive,
    stopBuildWatch,
    startBuildWatch,
    syncBuildWatch,
    setLogsRefreshCallback,
    renderPipelineLogs,
    renderPlainLogs
};

let projectLogModeTabs;
let detailLogsSubtitle;
let detailLogsTail;
let loadContainerLogsBtn;
let copyLogsBtn;
let detailLogsTerminal;

export function clearDetailLogsForNewBuild() {
    if (!detailLogsTerminal) return;
    delete detailLogsTerminal.dataset.renderKey;
    delete detailLogsTerminal.dataset.rawLogs;
    if (detailLogsSubtitle) {
        detailLogsSubtitle.textContent = 'Deployment pipeline in progress... · Auto-refreshing every 1.5s';
    }
    renderPipelineLogs(detailLogsTerminal, '', 'building');
}

function updateLogModeButtonLabel(mode) {
    if (!loadContainerLogsBtn) return;
    if (mode === 'app') {
        loadContainerLogsBtn.textContent = state.containerLogsLoaded ? 'Refresh App Logs' : 'Load App Logs';
    } else if (mode === 'runtime') {
        loadContainerLogsBtn.textContent = 'Refresh Build Logs';
    } else {
        loadContainerLogsBtn.textContent = 'Load Request Logs';
    }
}

function updateLogModeUI(mode) {
    state.activeLogMode = mode;

    if (projectLogModeTabs) {
        projectLogModeTabs.querySelectorAll('.log-tab[data-log-mode]').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.logMode === mode);
        });
    }

    if (detailLogsTail) {
        detailLogsTail.classList.toggle('hidden', mode === 'runtime');
    }

    updateLogModeButtonLabel(mode);

    if (!detailLogsSubtitle) return;
    if (mode === 'app') {
        detailLogsSubtitle.textContent = 'Live application stdout/stderr inside the container (loaded on demand)';
    } else if (mode === 'runtime') {
        detailLogsSubtitle.textContent = 'Build & deployment pipeline output for this service';
    } else {
        detailLogsSubtitle.textContent = 'HTTP reverse proxy access logs routed through Caddy';
    }
}

export function setProjectLogMode(mode, autoFetch = true) {
    const valid = ['app', 'runtime', 'request'].includes(mode) ? mode : 'app';
    updateLogModeUI(valid);
    if (detailLogsTerminal) {
        delete detailLogsTerminal.dataset.renderKey;
    }

    if (autoFetch && state.activeDetailProject) {
        fetchContainerLogsOnDemand();
    }
}

export function resetDetailLogsUI(isStatic = false) {
    state.containerLogsLoaded = false;
    const defaultMode = isStatic ? 'runtime' : 'app';
    updateLogModeUI(defaultMode);
    if (detailLogsTerminal) {
        delete detailLogsTerminal.dataset.renderKey;
    }

    const placeholder = isStatic
        ? 'Static site — click "Refresh Build Logs" to inspect the latest build pipeline output.'
        : 'Click "Load App Logs" to fetch stdout/stderr from inside the container.';
    if (detailLogsTerminal) {
        renderPlainLogs(detailLogsTerminal, placeholder);
    }
}

export function clearAllLogTerminals() {
    stopBuildWatch();
    if (detailLogsTerminal) {
        detailLogsTerminal.textContent = '';
        delete detailLogsTerminal.dataset.renderKey;
        delete detailLogsTerminal.dataset.rawLogs;
    }
}

export async function fetchContainerLogsOnDemand(options = {}) {
    const silent = Boolean(options?.silent);
    const projectName = state.activeDetailProject;
    if (!projectName || !detailLogsTerminal) return null;

    const srv = findProjectByName(projectName);
    const isStatic = Boolean(srv && isStaticService(srv));
    const mode = state.activeLogMode;

    if (mode === 'app' && isStatic) {
        detailLogsSubtitle.textContent = 'Static websites run directly via Caddy (no runtime container stdout/stderr)';
        renderPlainLogs(
            detailLogsTerminal,
            'This is a static workload served by Caddy. Switch to "Runtime / Build Logs" to view the build output.'
        );
        return null;
    }

    if (!silent && loadContainerLogsBtn) {
        loadContainerLogsBtn.disabled = true;
        loadContainerLogsBtn.textContent = 'Loading...';
    }

    try {
        if (mode === 'runtime') {
            const res = await fetch(
                `/api/services/${encodeURIComponent(projectName)}/build-logs`,
                { credentials: 'same-origin', cache: 'no-store' }
            );
            if (handleUnauthorized(res)) return null;
            if (state.activeDetailProject !== projectName || state.activeLogMode !== 'runtime') {
                return null;
            }
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                renderPlainLogs(detailLogsTerminal, data.error || 'Unable to load build logs.');
                return null;
            }
            state.containerLogsLoaded = true;
            const timeLabel = new Date().toLocaleTimeString();
            const statusStr = String(data.status || 'unknown').toLowerCase();
            const stageText = detectBuildStage(data.logs, statusStr);

            if (stageText) {
                detailLogsSubtitle.textContent = `${stageText} · Live sync (${timeLabel})`;
                updateDetailMetaBuildStage(stageText);
            } else {
                detailLogsSubtitle.textContent = `Pipeline status: ${statusStr} · Last updated at ${timeLabel}`;
            }

            renderPipelineLogs(detailLogsTerminal, data.logs || '', statusStr);
            return { status: statusStr, logs: data.logs || '' };
        }

        if (mode === 'request') {
            const tail = Number(detailLogsTail?.value || 200);
            const res = await fetch(
                `/api/services/${encodeURIComponent(projectName)}/request-logs?tail=${encodeURIComponent(tail)}`,
                { credentials: 'same-origin', cache: 'no-store' }
            );
            if (handleUnauthorized(res)) return null;
            if (state.activeDetailProject !== projectName || state.activeLogMode !== 'request') {
                return null;
            }
            if (res.status === 404) {
                detailLogsSubtitle.textContent = 'Caddy HTTP request log streaming is scheduled for Phase 4';
                renderPlainLogs(
                    detailLogsTerminal,
                    'Request logs endpoint (/api/services/:name/request-logs) is not enabled on the backend yet.\nOnce Caddy access logging is wired in Phase 4, live HTTP requests will appear here.'
                );
                return null;
            }
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                renderPlainLogs(detailLogsTerminal, data.error || 'Failed to load request logs.');
                return null;
            }
            state.containerLogsLoaded = true;
            detailLogsSubtitle.textContent = `HTTP access logs · Last fetched at ${new Date().toLocaleTimeString()}`;
            renderPlainLogs(detailLogsTerminal, data.logs || 'No HTTP requests logged yet.');
            return data;
        }

        // Default: mode === 'app'
        const tail = Number(detailLogsTail?.value || 200);
        const res = await fetch(
            `/api/services/${encodeURIComponent(projectName)}/logs?tail=${encodeURIComponent(tail)}`,
            { credentials: 'same-origin', cache: 'no-store' }
        );
        if (handleUnauthorized(res)) return null;
        if (state.activeDetailProject !== projectName || state.activeLogMode !== 'app') {
            return null;
        }
        const data = await parseJsonSafe(res);

        if (!res.ok) {
            renderPlainLogs(detailLogsTerminal, data.error || 'Failed to load container logs.');
            return null;
        }

        state.containerLogsLoaded = true;
        const timeLabel = data.fetchedAt
            ? new Date(data.fetchedAt).toLocaleTimeString()
            : new Date().toLocaleTimeString();
        const stateLabel = data.containerStatus || (data.running ? 'running' : 'stopped');

        detailLogsSubtitle.textContent = `Container state: ${stateLabel} · Last fetched at ${timeLabel}`;
        renderPlainLogs(
            detailLogsTerminal,
            data.logs && data.logs.trim().length > 0
                ? data.logs
                : (data.message || 'Container is running, but no stdout/stderr output has been written yet.')
        );
        return data;
    } catch (err) {
        if (!silent) {
            renderPlainLogs(detailLogsTerminal, `Error loading logs: ${err.message}`);
        }
        return null;
    } finally {
        if (!silent && loadContainerLogsBtn) {
            loadContainerLogsBtn.disabled = false;
            updateLogModeButtonLabel(state.activeLogMode);
        }
    }
}

setBuildWatchLogFetcher(fetchContainerLogsOnDemand);

export function initLogsModule() {
    projectLogModeTabs = document.getElementById('projectLogModeTabs');
    detailLogsSubtitle = document.getElementById('detailLogsSubtitle');
    detailLogsTail = document.getElementById('detailLogsTail');
    loadContainerLogsBtn = document.getElementById('loadContainerLogsBtn');
    copyLogsBtn = document.getElementById('copyLogsBtn');
    detailLogsTerminal = document.getElementById('detailLogsTerminal');

    if (projectLogModeTabs) {
        projectLogModeTabs.addEventListener('click', (e) => {
            const btn = e.target.closest('.log-tab[data-log-mode]');
            if (!btn) return;
            setProjectLogMode(btn.dataset.logMode, true);
        });
    }

    loadContainerLogsBtn?.addEventListener('click', () => fetchContainerLogsOnDemand());

    if (detailLogsTail) {
        detailLogsTail.addEventListener('change', () => {
            if (state.containerLogsLoaded && state.activeLogMode !== 'runtime') {
                fetchContainerLogsOnDemand();
            }
        });
    }

    copyLogsBtn?.addEventListener('click', async () => {
        try {
            const raw = detailLogsTerminal?.dataset.rawLogs ?? detailLogsTerminal?.textContent ?? '';
            await navigator.clipboard.writeText(raw);
            copyLogsBtn.textContent = 'Copied';
            setTimeout(() => { copyLogsBtn.textContent = 'Copy'; }, 1500);
        } catch (_) {
            copyLogsBtn.textContent = 'Failed';
            setTimeout(() => { copyLogsBtn.textContent = 'Copy'; }, 1500);
        }
    });
}