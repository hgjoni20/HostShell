import { state } from './state.js';
import { escapeHtml, isStaticService, normalizeDisplayStatus } from './utils.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';

let bottomBuildConsole;
let bottomBuildBadge;
let bottomBuildTerminal;
let projectLogModeTabs;
let detailLogsSubtitle;
let detailLogsTail;
let loadContainerLogsBtn;
let copyLogsBtn;
let detailLogsTerminal;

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

    if (mode === 'app') {
        detailLogsSubtitle.textContent = 'Live application stdout/stderr inside the container (loaded on demand)';
        loadContainerLogsBtn.textContent = state.containerLogsLoaded ? 'Refresh App Logs' : 'Load App Logs';
    } else if (mode === 'runtime') {
        detailLogsSubtitle.textContent = 'Build & deployment pipeline output for this service';
        loadContainerLogsBtn.textContent = 'Refresh Build Logs';
    } else {
        detailLogsSubtitle.textContent = 'HTTP reverse proxy access logs routed through Caddy';
        loadContainerLogsBtn.textContent = 'Load Request Logs';
    }
}

export function setProjectLogMode(mode, autoFetch = true) {
    const valid = ['app', 'runtime', 'request'].includes(mode) ? mode : 'app';
    updateLogModeUI(valid);
    delete detailLogsTerminal.dataset.renderKey;

    if (autoFetch && state.activeDetailProject) {
        fetchContainerLogsOnDemand();
    }
}

export function resetDetailLogsUI(isStatic = false) {
    state.containerLogsLoaded = false;
    const defaultMode = isStatic ? 'runtime' : 'app';
    updateLogModeUI(defaultMode);
    delete detailLogsTerminal.dataset.renderKey;

    const placeholder = isStatic
        ? 'Static site — click "Refresh Build Logs" to inspect the latest build pipeline output.'
        : 'Click "Load App Logs" to fetch stdout/stderr from inside the container.';
    renderPlainLogs(detailLogsTerminal, placeholder);
}

export function clearAllLogTerminals() {
    if (detailLogsTerminal) {
        detailLogsTerminal.textContent = '';
        delete detailLogsTerminal.dataset.renderKey;
        delete detailLogsTerminal.dataset.rawLogs;
    }
    if (bottomBuildTerminal) {
        bottomBuildTerminal.textContent = '';
        delete bottomBuildTerminal.dataset.renderKey;
        delete bottomBuildTerminal.dataset.rawLogs;
    }
}

export async function fetchContainerLogsOnDemand() {
    if (!state.activeDetailProject) return;
    const srv = state.cachedProjects.find(
        (p) => (p.general?.name || p.name) === state.activeDetailProject
    );
    const isStatic = Boolean(srv && isStaticService(srv));
    const mode = state.activeLogMode;

    if (mode === 'app' && isStatic) {
        detailLogsSubtitle.textContent = 'Static websites run directly via Caddy (no runtime container stdout/stderr)';
        renderPlainLogs(
            detailLogsTerminal,
            'This is a static workload served by Caddy. Switch to "Runtime / Build Logs" to view the build output.'
        );
        return;
    }

    loadContainerLogsBtn.disabled = true;
    loadContainerLogsBtn.textContent = 'Loading...';
    delete detailLogsTerminal.dataset.renderKey;

    try {
        if (mode === 'runtime') {
            const res = await fetch(
                `/api/services/${encodeURIComponent(state.activeDetailProject)}/build-logs`,
                { credentials: 'same-origin' }
            );
            if (handleUnauthorized(res)) return;
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                renderPlainLogs(detailLogsTerminal, data.error || 'Unable to load build logs.');
                return;
            }
            state.containerLogsLoaded = true;
            const timeLabel = new Date().toLocaleTimeString();
            detailLogsSubtitle.textContent = `Pipeline status: ${data.status || 'unknown'} · Last fetched at ${timeLabel}`;
            renderPipelineLogs(detailLogsTerminal, data.logs || '', data.status || 'live');
            return;
        }

        if (mode === 'request') {
            const tail = Number(detailLogsTail?.value || 200);
            const res = await fetch(
                `/api/services/${encodeURIComponent(state.activeDetailProject)}/request-logs?tail=${encodeURIComponent(tail)}`,
                { credentials: 'same-origin' }
            );
            if (handleUnauthorized(res)) return;
            if (res.status === 404) {
                detailLogsSubtitle.textContent = 'Caddy HTTP request log streaming is scheduled for Phase 4';
                renderPlainLogs(
                    detailLogsTerminal,
                    'Request logs endpoint (/api/services/:name/request-logs) is not enabled on the backend yet.\nOnce Caddy access logging is wired in Phase 4, live HTTP requests will appear here.'
                );
                return;
            }
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                renderPlainLogs(detailLogsTerminal, data.error || 'Failed to load request logs.');
                return;
            }
            state.containerLogsLoaded = true;
            detailLogsSubtitle.textContent = `HTTP access logs · Last fetched at ${new Date().toLocaleTimeString()}`;
            renderPlainLogs(detailLogsTerminal, data.logs || 'No HTTP requests logged yet.');
            return;
        }

        // Default: mode === 'app'
        const tail = Number(detailLogsTail?.value || 200);
        const res = await fetch(
            `/api/services/${encodeURIComponent(state.activeDetailProject)}/logs?tail=${encodeURIComponent(tail)}`,
            { credentials: 'same-origin' }
        );
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);

        if (!res.ok) {
            renderPlainLogs(detailLogsTerminal, data.error || 'Failed to load container logs.');
            return;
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
    } catch (err) {
        renderPlainLogs(detailLogsTerminal, `Error loading logs: ${err.message}`);
    } finally {
        loadContainerLogsBtn.disabled = false;
        updateLogModeUI(state.activeLogMode);
    }
}

export async function fetchBottomBuildLogs() {
    if (!state.activeBottomProject || bottomBuildConsole.classList.contains('hidden')) return;
    try {
        const res = await fetch(`/api/services/${encodeURIComponent(state.activeBottomProject)}/build-logs`, {
            credentials: 'same-origin'
        });
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);
        if (!res.ok) {
            renderPlainLogs(bottomBuildTerminal, data.error || 'Unable to read build logs.');
            return;
        }

        const srv = state.cachedProjects.find(
            (p) => (p.general?.name || p.name) === state.activeBottomProject
        );
        const displayStatus = normalizeDisplayStatus(data.status || 'building', srv);
        bottomBuildBadge.textContent = displayStatus;
        bottomBuildBadge.className = `state-badge ${displayStatus}`;

        renderPipelineLogs(bottomBuildTerminal, data.logs || '', data.status || 'building');
    } catch (err) {
        renderPlainLogs(bottomBuildTerminal, `Connection error while reading build logs: ${err.message}`);
    }
}

export function initLogsModule() {
    bottomBuildConsole = document.getElementById('bottomBuildConsole');
    bottomBuildBadge = document.getElementById('bottomBuildBadge');
    bottomBuildTerminal = document.getElementById('bottomBuildTerminal');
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

    loadContainerLogsBtn.addEventListener('click', fetchContainerLogsOnDemand);

    if (detailLogsTail) {
        detailLogsTail.addEventListener('change', () => {
            if (state.containerLogsLoaded && state.activeLogMode !== 'runtime') {
                fetchContainerLogsOnDemand();
            }
        });
    }

    copyLogsBtn.addEventListener('click', async () => {
        try {
            const raw = detailLogsTerminal.dataset.rawLogs ?? detailLogsTerminal.textContent ?? '';
            await navigator.clipboard.writeText(raw);
            copyLogsBtn.textContent = 'Copied';
            setTimeout(() => { copyLogsBtn.textContent = 'Copy'; }, 1500);
        } catch (_) {
            copyLogsBtn.textContent = 'Failed';
            setTimeout(() => { copyLogsBtn.textContent = 'Copy'; }, 1500);
        }
    });
}