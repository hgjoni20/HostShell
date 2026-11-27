import { state } from './state.js';
import { escapeHtml, getProjectPlan, normalizeDisplayStatus } from './utils.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';

let engineStatusPill;
let engineStatusText;
let workspaceView;
let projectsGridEl;
let refreshProjectsBtn;

let onOpenProject = () => {};
let onDetailProjectUpdated = () => {};
let onRefreshBottomLogs = async () => {};

export async function fetchSystemStatus() {
    try {
        const res = await fetch('/api/system/status', { credentials: 'same-origin' });
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);
        if (res.ok && data.docker?.ok) {
            engineStatusPill.classList.remove('error');
            engineStatusText.textContent = 'Engine Online';
        } else {
            engineStatusPill.classList.add('error');
            engineStatusText.textContent = 'Engine Offline';
        }
    } catch (_) {
        engineStatusPill.classList.add('error');
        engineStatusText.textContent = 'API Unreachable';
    }
}

export function renderProjectsGrid() {
    if (!state.cachedProjects.length) {
        projectsGridEl.innerHTML = '<p class="muted">No deployed projects yet. Complete the form below to deploy your first workload.</p>';
        return;
    }

    projectsGridEl.innerHTML = state.cachedProjects.map((srv) => {
        const name = srv.general?.name || srv.name || 'service';
        const displayStatus = normalizeDisplayStatus(srv.status, srv);
        const plan = getProjectPlan(srv);
        const branch = srv.build?.branch || srv.branch || 'main';

        return `
            <button type="button" class="project-tile" data-open-project="${escapeHtml(name)}">
                <div class="project-tile-top">
                    <span class="project-tile-name">${escapeHtml(name)}</span>
                    <span class="state-badge ${escapeHtml(displayStatus)}">${escapeHtml(displayStatus)}</span>
                </div>
                <div class="project-tile-meta">
                    <span>branch: ${escapeHtml(branch)}</span>
                    <span class="tier-chip">${escapeHtml(plan)}</span>
                </div>
            </button>
        `;
    }).join('');
}

export function clearProjectsGrid() {
    projectsGridEl.innerHTML = '';
}

export async function fetchProjects() {
    try {
        const res = await fetch('/api/services', { credentials: 'same-origin' });
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);
        if (!res.ok) {
            projectsGridEl.innerHTML = `<p class="field-error">${escapeHtml(data.error || 'Failed to load projects.')}</p>`;
            return;
        }
        state.cachedProjects = Array.isArray(data.services) ? data.services : [];
        renderProjectsGrid();

        if (state.activeDetailProject) {
            const updated = state.cachedProjects.find(
                (p) => (p.general?.name || p.name) === state.activeDetailProject
            );
            if (updated) {
                onDetailProjectUpdated(updated);
            }
        }
    } catch (err) {
        projectsGridEl.innerHTML = `<p class="field-error">${escapeHtml(`Network error loading projects: ${err.message}`)}</p>`;
    }
}

export function initProjectsModule(callbacks = {}) {
    engineStatusPill = document.getElementById('engineStatusPill');
    engineStatusText = document.getElementById('engineStatusText');
    workspaceView = document.getElementById('workspaceView');
    projectsGridEl = document.getElementById('projectsGrid');
    refreshProjectsBtn = document.getElementById('refreshProjectsBtn');

    onOpenProject = callbacks.onOpenProject || (() => {});
    onDetailProjectUpdated = callbacks.onDetailProjectUpdated || (() => {});
    onRefreshBottomLogs = callbacks.onRefreshBottomLogs || (async () => {});

    projectsGridEl.addEventListener('click', (e) => {
        const tile = e.target.closest('button[data-open-project]');
        if (!tile) return;
        onOpenProject(tile.dataset.openProject);
    });

    refreshProjectsBtn.addEventListener('click', async () => {
        await fetchSystemStatus();
        await fetchProjects();
        await onRefreshBottomLogs();
    });

    // ScrollSpy
    const navSections = document.querySelectorAll('#workspaceView section[id]');
    const navLinks = document.querySelectorAll('#section-nav .nav-link');

    window.addEventListener('scroll', () => {
        if (workspaceView.classList.contains('hidden')) return;
        let currentId = '';
        navSections.forEach((section) => {
            if (section.classList.contains('hidden')) return;
            if (window.scrollY >= section.offsetTop - 130) {
                currentId = section.getAttribute('id');
            }
        });
        navLinks.forEach((link) => {
            link.classList.toggle('active', Boolean(currentId) && link.getAttribute('href') === `#${currentId}`);
        });
    });
}