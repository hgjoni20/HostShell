import { state } from './state.js';
import { escapeHtml, isStaticService, normalizeDisplayStatus } from './utils.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';

const BUILD_POLL_INTERVAL_MS = 1500;

let projectLogModeTabs;
let detailLogsSubtitle;
let detailLogsTail;
let loadContainerLogsBtn;
let copyLogsBtn;
let detailLogsTerminal;

let refreshProjectsCallback = async () => {};
let buildWatchTimeout = null;
let watchedBuildProject = null;
let buildWatchToken = 0;

function findProjectByName(name) {
    if (!name) return null;
    return state.cachedProjects.find((p) => (p.general?.name || p.name) === name) || null;
}

function isProjectBuilding(name) {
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

function detectBuildStage(rawLogs, statusStr) {
    if (statusStr !== 'building') return null;
    const text = String(rawLogs || '').toUpperCase();
    if (text.includes('[HEALTH]') || text.includes('HEALTH CHECK') || text.includes('VERIFYING')) {
        return 'Running startup health check — verifying container readiness...';
    }
    if (text.includes('[CADDY]') || text.includes('ROUTING')) {
        return 'Configuring reverse proxy route...';
    }
    if (text.includes('[DEPLOY]') || text.includes('STARTING CONTAINER')) {
        return 'Starting container instance...';
    }
    if (text.includes('[BUILD]')) {
        return 'Building workload artifacts...';
    }
    if (text.includes('[CLONE]')) {
        return 'Cloning repository...';
    }
    return 'Deployment pipeline in progress...';
}

function updateDetailMetaBuildStage(stageText) {
    const subEl = document.getElementById('detailMetaStatusSub');
    if (subEl && stageText) {
        subEl.textContent = stageText;
    }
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
                const logResult = await fetchContainerLogsOnDemand({ silent: true });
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

export function clearDetailLogsForNewBuild() {
    if (!detailLogsTerminal) return;
    delete detailLogsTerminal.dataset.renderKey;
    delete detailLogsTerminal.dataset.rawLogs;
    if (detailLogsSubtitle) {
        detailLogsSubtitle.textContent = 'Deployment pipeline in progress... · Auto-refreshing every 1.5s';
    }
    renderPipelineLogs(detailLogsTerminal, '', 'building');
}

export function renderPipelineLogs(terminalEl, rawLogs, status) {
    const cleanRaw = typeof rawLogs === 'string' ? rawLogs : '';
    const normalizedStatus = normalizeDisplayStatus(status || 'building');
    const cacheKey = `${normalizedStatus}::${cleanRaw}`;

    if (terminalEl.dataset.renderKey === cacheKey) {
        return;
    }
    terminalEl.dataset.renderKey = cacheKey;
    terminalEl.dataset.rawLogs = cleanRaw;

    const nearBottom = terminalEl.scrollHeight - terminalEl.scrollTop <= terminalEl.clientHeight + 48;
    const lines = cleanRaw
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => line.trim().length > 0);

    terminalEl.classList.add('terminal-pipeline');

    if (lines.length === 0) {
        const isBuilding = normalizedStatus === 'building';
        const fallback = isBuilding
            ? 'Initializing deployment pipeline...'
            : 'No console output recorded yet.';
        const icon = isBuilding ? '<span class="log-spinner" aria-label="In progress"></span>' : '';
        terminalEl.innerHTML = `<span class="log-line ${isBuilding ? 'is-running' : 'is-neutral'}">${escapeHtml(fallback)}${icon}</span>`;
        return;
    }

    const html = lines.map((line, idx) => {
        const isLast = idx === lines.length - 1;
        const nextLine = lines[idx + 1] || '';
        const upperLine = line.toUpperCase();
        const upperNext = nextLine.toUpperCase();

        const isFailLine = upperLine.includes('[FAILED]');
        const isDoneLine = upperLine.includes('[DONE]');
        const nextIsFail = upperNext.includes('[FAILED]');

        let lineState = 'success';
        if (isFailLine) {
            lineState = 'error';
        } else if (nextIsFail && line.trim().endsWith('...')) {
            lineState = 'error';
        } else if (normalizedStatus === 'building' && isLast && !isDoneLine) {
            lineState = 'running';
        } else if (normalizedStatus === 'failed' && isLast && !isDoneLine) {
            lineState = 'error';
        }

        const timeMatch = line.match(/^(\[\d{2}:\d{2}:\d{2}\])\s*(.*)$/);
        const formattedBody = timeMatch
            ? `<span class="log-time">${escapeHtml(timeMatch[1])}</span> ${escapeHtml(timeMatch[2])}`
            : escapeHtml(line);

        let indicator = '';
        if (lineState === 'running') {
            indicator = '<span class="log-spinner" aria-label="In progress"></span>';
        } else if (lineState === 'success') {
            indicator = '<span class="log-icon" aria-label="Completed">✓</span>';
        } else if (lineState === 'error') {
            indicator = '<span class="log-icon" aria-label="Failed">✕</span>';
        }

        return `<span class="log-line is-${lineState}">${formattedBody}${indicator}</span>`;
    }).join('');

    terminalEl.innerHTML = html;
    if (nearBottom) {
        terminalEl.scrollTop = terminalEl.scrollHeight;
    }
}

export function renderPlainLogs(terminalEl, rawLogs) {
    const content = rawLogs && rawLogs.trim().length > 0
        ? rawLogs
        : 'No console output recorded yet.';
    const cacheKey = `plain::${content}`;

    if (terminalEl.dataset.renderKey === cacheKey) {
        return;
    }
    terminalEl.dataset.renderKey = cacheKey;
    terminalEl.dataset.rawLogs = content;

    const nearBottom = terminalEl.scrollHeight - terminalEl.scrollTop <= terminalEl.clientHeight + 48;
    terminalEl.classList.remove('terminal-pipeline');
    terminalEl.textContent = content;
    if (nearBottom) {
        terminalEl.scrollTop = terminalEl.scrollHeight;
    }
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