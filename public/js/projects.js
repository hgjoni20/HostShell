import { state } from './state.js';
import { escapeHtml, getProjectPlan, normalizeDisplayStatus } from './utils.js';
import { parseJsonSafe, handleUnauthorized } from './api.js';
import { syncBuildWatch, setLogsRefreshCallback } from './logs.js';

let engineStatusPill;
let engineStatusText;
let newProjectView;
let projectsGridEl;
let refreshProjectsBtn;
let projectSearchInput;
let statTotalProjects;
let statLiveProjects;
let statMaintenanceProjects;
let statOfflineProjects;

let onOpenProject = () => {};
let onDetailProjectUpdated = () => {};
let onProjectsLoaded = () => {};

export async function fetchSystemStatus() {
    try {
        const res = await fetch('/api/system/status', {
            credentials: 'same-origin',
            cache: 'no-store'
        });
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

function updateOverviewStats() {
    const list = state.cachedProjects || [];
    let liveCount = 0;
    let maintOrBuildCount = 0;
    let offlineCount = 0;

    list.forEach((srv) => {
        const st = normalizeDisplayStatus(srv.status, srv);
        if (st === 'live' || st === 'static') {
            liveCount++;
        } else if (st === 'maintenance' || st === 'building') {
            maintOrBuildCount++;
        } else {
            offlineCount++;
        }
    });

    if (statTotalProjects) statTotalProjects.textContent = String(list.length);
    if (statLiveProjects) statLiveProjects.textContent = String(liveCount);
    if (statMaintenanceProjects) statMaintenanceProjects.textContent = String(maintOrBuildCount);
    if (statOfflineProjects) statOfflineProjects.textContent = String(offlineCount);
}

export function renderProjectsGrid() {
    updateOverviewStats();

    if (!state.cachedProjects.length) {
        projectsGridEl.innerHTML = '<p class="muted">No deployed projects yet. Click "+ New Project" to launch your first workload.</p>';
        return;
    }

    const q = (state.projectSearchQuery || '').trim().toLowerCase();
    const filtered = q
        ? state.cachedProjects.filter((srv) => {
            const name = String(srv.general?.name || srv.name || '').toLowerCase();
            const branch = String(srv.build?.branch || srv.branch || '').toLowerCase();
            const plan = getProjectPlan(srv);
            return name.includes(q) || branch.includes(q) || plan.includes(q);
        })
        : state.cachedProjects;

    if (!filtered.length) {
        projectsGridEl.innerHTML = `<p class="muted">No projects match "${escapeHtml(q)}".</p>`;
        return;
    }

    projectsGridEl.innerHTML = filtered.map((srv) => {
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
    if (projectsGridEl) projectsGridEl.innerHTML = '';
    if (projectSearchInput) projectSearchInput.value = '';
    state.projectSearchQuery = '';
    updateOverviewStats();
}

export async function fetchProjects() {
    try {
        const res = await fetch('/api/services', {
            credentials: 'same-origin',
            cache: 'no-store'
        });
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);
        if (!res.ok) {
            projectsGridEl.innerHTML = `<p class="field-error">${escapeHtml(data.error || 'Failed to load projects.')}</p>`;
            return;
        }
        state.cachedProjects = Array.isArray(data.services) ? data.services : [];
        renderProjectsGrid();
        onProjectsLoaded(state.cachedProjects);

        if (state.activeDetailProject) {
            const updated = state.cachedProjects.find(
                (p) => (p.general?.name || p.name) === state.activeDetailProject
            );
            if (updated) {
                onDetailProjectUpdated(updated);
            }
        }

        syncBuildWatch();
    } catch (err) {
        projectsGridEl.innerHTML = `<p class="field-error">${escapeHtml(`Network error loading projects: ${err.message}`)}</p>`;
    }
}

export function initProjectsModule(callbacks = {}) {
    engineStatusPill = document.getElementById('engineStatusPill');
    engineStatusText = document.getElementById('engineStatusText');
    newProjectView = document.getElementById('newProjectView');
    projectsGridEl = document.getElementById('projectsGrid');
    refreshProjectsBtn = document.getElementById('refreshProjectsBtn');
    projectSearchInput = document.getElementById('projectSearchInput');
    statTotalProjects = document.getElementById('statTotalProjects');
    statLiveProjects = document.getElementById('statLiveProjects');
    statMaintenanceProjects = document.getElementById('statMaintenanceProjects');
    statOfflineProjects = document.getElementById('statOfflineProjects');

    onOpenProject = callbacks.onOpenProject || (() => {});
    onDetailProjectUpdated = callbacks.onDetailProjectUpdated || (() => {});
    onProjectsLoaded = callbacks.onProjectsLoaded || (() => {});

    setLogsRefreshCallback(fetchProjects);

    projectsGridEl.addEventListener('click', (e) => {
        const tile = e.target.closest('button[data-open-project]');
        if (!tile) return;
        onOpenProject(tile.dataset.openProject);
    });

    if (projectSearchInput) {
        projectSearchInput.addEventListener('input', () => {
            state.projectSearchQuery = projectSearchInput.value;
            renderProjectsGrid();
        });
    }

    refreshProjectsBtn.addEventListener('click', async () => {
        await fetchSystemStatus();
        await fetchProjects();
    });

    // ScrollSpy inside New Project Form view
    const navSections = document.querySelectorAll('#newProjectView section[id]');
    const navLinks = document.querySelectorAll('#section-nav .nav-link');

    window.addEventListener('scroll', () => {
        if (!newProjectView || newProjectView.classList.contains('hidden')) return;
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