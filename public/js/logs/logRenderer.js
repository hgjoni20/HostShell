import { escapeHtml, normalizeDisplayStatus } from '../utils.js';

export function detectBuildStage(rawLogs, statusStr) {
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

export function updateDetailMetaBuildStage(stageText) {
    const subEl = document.getElementById('detailMetaStatusSub');
    if (subEl && stageText) {
        subEl.textContent = stageText;
    }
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