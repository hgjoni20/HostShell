import { state } from './state.js';
import { escapeHtml, isStaticService, normalizeDisplayStatus } from './utils.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';

let bottomBuildConsole;
let bottomBuildBadge;
let bottomBuildTerminal;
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
        const isFailLine = /\[FAILED\]/i.test(line);
        const isDoneLine = /\[DONE\]/i.test(line);
        const nextIsFail = /\[FAILED\]/i.test(nextLine);

        let lineState = 'success';
        if (isFailLine) {
            lineState = 'error';
        } else if (nextIsFail && /\.{3}$/.test(line.trim())) {
            lineState = 'error';
        } else if (normalizedStatus === 'building' && isLast && !isDoneLine) {
            lineState = 'running';
        } else if (normalizedStatus === 'failed' && isLast) {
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

export function resetDetailLogsUI() {
    state.containerLogsLoaded = false;
    loadContainerLogsBtn.textContent = 'Load Container Logs';
    detailLogsSubtitle.textContent = 'Live application stdout/stderr inside the container (loaded on demand)';
    delete detailLogsTerminal.dataset.renderKey;
    renderPlainLogs(
        detailLogsTerminal,
        'Click "Load Container Logs" to fetch stdout/stderr from inside the container.'
    );
}

export function clearAllLogTerminals() {
    detailLogsTerminal.textContent = '';
    bottomBuildTerminal.textContent = '';
    delete detailLogsTerminal.dataset.renderKey;
    delete detailLogsTerminal.dataset.rawLogs;
    delete bottomBuildTerminal.dataset.renderKey;
    delete bottomBuildTerminal.dataset.rawLogs;
}

export async function fetchContainerLogsOnDemand() {
    if (!state.activeDetailProject) return;
    const srv = state.cachedProjects.find(
        (p) => (p.general?.name || p.name) === state.activeDetailProject
    );
    if (srv && isStaticService(srv)) return;

    const tail = Number(detailLogsTail?.value || 200);
    loadContainerLogsBtn.disabled = true;
    loadContainerLogsBtn.textContent = 'Loading...';
    delete detailLogsTerminal.dataset.renderKey;

    try {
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
        renderPlainLogs(detailLogsTerminal, `Error loading container logs: ${err.message}`);
    } finally {
        loadContainerLogsBtn.disabled = false;
        loadContainerLogsBtn.textContent = state.containerLogsLoaded ? 'Refresh Logs' : 'Load Container Logs';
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
    detailLogsSubtitle = document.getElementById('detailLogsSubtitle');
    detailLogsTail = document.getElementById('detailLogsTail');
    loadContainerLogsBtn = document.getElementById('loadContainerLogsBtn');
    copyLogsBtn = document.getElementById('copyLogsBtn');
    detailLogsTerminal = document.getElementById('detailLogsTerminal');

    loadContainerLogsBtn.addEventListener('click', fetchContainerLogsOnDemand);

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