document.addEventListener('DOMContentLoaded', () => {
    const SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
    const BRANCH_REGEX = /^[a-zA-Z0-9._/-]{1,100}$/;
    const REL_PATH_REGEX = /^[a-zA-Z0-9._/-]{1,200}$/;
    const DOMAIN_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
    const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
    const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

    // Header & Views
    const headerTitle = document.getElementById('headerTitle');
    const engineStatusPill = document.getElementById('engineStatusPill');
    const engineStatusText = document.getElementById('engineStatusText');
    const userAccountBar = document.getElementById('userAccountBar');
    const userEmailLabel = document.getElementById('userEmailLabel');
    const logoutBtn = document.getElementById('logoutBtn');
    const authView = document.getElementById('authView');
    const workspaceView = document.getElementById('workspaceView');
    const projectDetailView = document.getElementById('projectDetailView');

    // Auth & OTP Elements
    const authTabs = document.getElementById('authTabs');
    const tabSignIn = document.getElementById('tabSignIn');
    const tabRegister = document.getElementById('tabRegister');
    const authForm = document.getElementById('authForm');
    const authEmailInput = document.getElementById('authEmail');
    const authPasswordInput = document.getElementById('authPassword');
    const confirmPasswordGroup = document.getElementById('confirmPasswordGroup');
    const authPasswordConfirmInput = document.getElementById('authPasswordConfirm');
    const authFeedback = document.getElementById('authFeedback');
    const authSubmitBtn = document.getElementById('authSubmitBtn');

    const otpBox = document.getElementById('otpBox');
    const otpEmailDisplay = document.getElementById('otpEmailDisplay');
    const otpForm = document.getElementById('otpForm');
    const otpCodeInput = document.getElementById('otpCodeInput');
    const errOtpCode = document.getElementById('err-otpCode');
    const otpFeedback = document.getElementById('otpFeedback');
    const otpVerifyBtn = document.getElementById('otpVerifyBtn');
    const resendOtpBtn = document.getElementById('resendOtpBtn');
    const backToLoginBtn = document.getElementById('backToLoginBtn');

    // Workspace Projects
    const projectsGridEl = document.getElementById('projectsGrid');
    const refreshProjectsBtn = document.getElementById('refreshProjectsBtn');

    // Form Elements
    const form = document.getElementById('paas-deploy-form');
    const serviceNameInput = document.getElementById('serviceName');
    const previewUrlEl = document.getElementById('previewUrl');
    const computePlanSelect = document.getElementById('computePlan');
    const repoUrlInput = document.getElementById('repoUrl');
    const branchInput = document.getElementById('branch');
    const rootDirInput = document.getElementById('rootDir');
    const buildCommandInput = document.getElementById('buildCommand');
    const buildCommandHelp = document.getElementById('buildCommandHelp');
    const publishDirRow = document.getElementById('publishDirRow');
    const publishDirInput = document.getElementById('publishDir');
    const runtimeSection = document.getElementById('runtime');
    const environmentSection = document.getElementById('environment');
    const navRuntimeLink = document.getElementById('nav-runtime');
    const navEnvironmentLink = document.getElementById('nav-environment');
    const preDeployCommandInput = document.getElementById('preDeployCommand');
    const startCommandInput = document.getElementById('startCommand');
    const internalPortInput = document.getElementById('internalPort');
    const envListEl = document.getElementById('env-list');
    const addEnvBtn = document.getElementById('add-env-btn');
    const customDomainInput = document.getElementById('customDomain');
    const maintenanceToggle = document.getElementById('maintenanceMode');
    const maintenanceStatusText = document.getElementById('maintenanceStatusText');
    const deployFeedbackEl = document.getElementById('deployFeedback');
    const submitDeployBtn = document.getElementById('submitDeployBtn');

    const prefixes = [
        document.getElementById('buildPrefix'),
        document.getElementById('preDeployPrefix'),
        document.getElementById('startPrefix')
    ];

    // Bottom Live Build Console
    const bottomBuildConsole = document.getElementById('bottomBuildConsole');
    const bottomBuildTitle = document.getElementById('bottomBuildTitle');
    const bottomBuildBadge = document.getElementById('bottomBuildBadge');
    const bottomBuildTerminal = document.getElementById('bottomBuildTerminal');
    const openDeployedProjectBtn = document.getElementById('openDeployedProjectBtn');
    const closeBottomConsoleBtn = document.getElementById('closeBottomConsoleBtn');

    // Dedicated Project Detail View
    const backToWorkspaceBtn = document.getElementById('backToWorkspaceBtn');
    const detailNameEl = document.getElementById('detailName');
    const detailStatusBadge = document.getElementById('detailStatusBadge');
    const detailTierBadge = document.getElementById('detailTierBadge');
    const detailBranchMeta = document.getElementById('detailBranchMeta');
    const detailPreviewLink = document.getElementById('detailPreviewLink');
    const detailRefreshBtn = document.getElementById('detailRefreshBtn');
    const detailErrorBanner = document.getElementById('detailErrorBanner');
    const detailLogsPanel = document.getElementById('detailLogsPanel');
    const detailLogsSubtitle = document.getElementById('detailLogsSubtitle');
    const detailLogsTail = document.getElementById('detailLogsTail');
    const loadContainerLogsBtn = document.getElementById('loadContainerLogsBtn');
    const copyLogsBtn = document.getElementById('copyLogsBtn');
    const detailLogsTerminal = document.getElementById('detailLogsTerminal');
    const detailRestartBtn = document.getElementById('detailRestartBtn');
    const detailRestartFeedback = document.getElementById('detailRestartFeedback');
    const detailExportDbBtn = document.getElementById('detailExportDbBtn');
    const detailDbFeedback = document.getElementById('detailDbFeedback');
    const deleteConfirmSlug = document.getElementById('deleteConfirmSlug');
    const deleteConfirmInput = document.getElementById('deleteConfirmInput');
    const detailDeleteBtn = document.getElementById('detailDeleteBtn');
    const errDeleteConfirm = document.getElementById('err-deleteConfirm');

    // Application State
    let currentUser = null;
    let authMode = 'login'; // 'login' | 'register'
    let pendingVerificationEmail = '';
    let pollTimer = null;
    let cachedProjects = [];
    let activeBottomProject = null;
    let activeDetailProject = null;
    let containerLogsLoaded = false;

    // Helpers for workload type & status
    function getProjectPlan(srv) {
        return String(srv?.general?.computePlan || srv?.compute_plan || 'standard').toLowerCase();
    }

    function isStaticService(srv) {
        return getProjectPlan(srv) === 'static';
    }

    function normalizeDisplayStatus(rawStatus, srv = null) {
        const s = String(rawStatus || '').toLowerCase();
        if (srv && isStaticService(srv) && (s === 'live' || s === 'static')) {
            return 'static';
        }
        if (s === 'static') return 'static';
        if (s === 'stopped' || s === 'missing' || s === 'exited') return 'offline';
        return s || 'offline';
    }

    // Utilities
    function escapeHtml(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function sanitizeSlugPreview(raw) {
        return String(raw || '')
            .toLowerCase()
            .trim()
            .replace(/[^a-z0-9-]/g, '-')
            .replace(/-+/g, '-')
            .replace(/^-|-$/g, '');
    }

    async function parseJsonSafe(res) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
            try {
                return await res.json();
            } catch (_) {
                return { error: `Invalid server JSON response (HTTP ${res.status}).` };
            }
        }
        const text = await res.text().catch(() => '');
        return { error: text.trim() || `Request failed with HTTP ${res.status}.` };
    }

    function handleUnauthorized(res) {
        if (res.status === 401) {
            showAuthGate('Session expired. Please sign in again.');
            return true;
        }
        return false;
    }

    function renderPipelineLogs(terminalEl, rawLogs, status) {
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

            let state = 'success';
            if (isFailLine) {
                state = 'error';
            } else if (nextIsFail && /\.{3}$/.test(line.trim())) {
                state = 'error';
            } else if (normalizedStatus === 'building' && isLast && !isDoneLine) {
                state = 'running';
            } else if (normalizedStatus === 'failed' && isLast) {
                state = 'error';
            }

            const timeMatch = line.match(/^(\[\d{2}:\d{2}:\d{2}\])\s*(.*)$/);
            const formattedBody = timeMatch
                ? `<span class="log-time">${escapeHtml(timeMatch[1])}</span> ${escapeHtml(timeMatch[2])}`
                : escapeHtml(line);

            let indicator = '';
            if (state === 'running') {
                indicator = '<span class="log-spinner" aria-label="In progress"></span>';
            } else if (state === 'success') {
                indicator = '<span class="log-icon" aria-label="Completed">✓</span>';
            } else if (state === 'error') {
                indicator = '<span class="log-icon" aria-label="Failed">✕</span>';
            }

            return `<span class="log-line is-${state}">${formattedBody}${indicator}</span>`;
        }).join('');

        terminalEl.innerHTML = html;
        if (nearBottom) {
            terminalEl.scrollTop = terminalEl.scrollHeight;
        }
    }

    function renderPlainLogs(terminalEl, rawLogs) {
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

    function setFieldError(fieldId, message) {
        const wrapEl = document.getElementById(`wrap-${fieldId}`);
        const inputEl = document.getElementById(fieldId);
        const errEl = document.getElementById(`err-${fieldId}`);
        const hasErr = Boolean(message);

        if (wrapEl) {
            wrapEl.classList.toggle('input-invalid', hasErr);
        } else if (inputEl) {
            inputEl.classList.toggle('input-invalid', hasErr);
        }

        if (errEl) {
            errEl.textContent = message || '';
        }
    }

    function clearAllFieldErrors() {
        [
            'serviceName', 'computePlan', 'repoUrl', 'branch', 'rootDir',
            'buildCommand', 'publishDir', 'preDeployCommand', 'startCommand',
            'internalPort', 'environment', 'customDomain'
        ].forEach((id) => setFieldError(id, ''));
    }

    function showFeedback(message, isError = false) {
        deployFeedbackEl.textContent = message;
        deployFeedbackEl.className = `feedback-banner ${isError ? 'err' : 'ok'}`;
    }

    function hideFeedback() {
        deployFeedbackEl.textContent = '';
        deployFeedbackEl.className = 'feedback-banner hidden';
    }

    function isBlockedHost(hostname) {
        const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
        if (!host || host === 'localhost' || host === '0.0.0.0' || host === '::1') return true;
        if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;

        const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
        if (ipv4) {
            const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
            if (a === 0 || a === 10 || a === 127) return true;
            if (a === 169 && b === 254) return true;
            if (a === 192 && b === 168) return true;
            if (a === 172 && b >= 16 && b <= 31) return true;
        }
        return false;
    }

    function isValidRelPath(val, allowDot = false) {
        if (!val) return true;
        if (val.includes('..') || val.startsWith('/') || val.includes('\\') || /[\r\n\0]/.test(val)) {
            return false;
        }
        if (allowDot && val === '.') return true;
        return REL_PATH_REGEX.test(val);
    }

    function updateRoutePreview() {
        const slug = sanitizeSlugPreview(serviceNameInput.value) || 'project-slug';
        previewUrlEl.textContent = `/preview/${slug}/`;
    }

    function syncWorkloadModeUI() {
        const isStatic = computePlanSelect.value === 'static';
        publishDirRow.classList.toggle('hidden', !isStatic);
        runtimeSection.classList.toggle('hidden', isStatic);
        environmentSection.classList.toggle('hidden', isStatic);
        navRuntimeLink.classList.toggle('hidden', isStatic);
        navEnvironmentLink.classList.toggle('hidden', isStatic);

        if (isStatic) {
            buildCommandHelp.innerHTML = 'Optional static build step (e.g. <code>npm install && npm run build</code>). Leave blank for plain HTML/CSS/JS.';
            if (buildCommandInput.value.trim() === 'npm install') {
                buildCommandInput.value = '';
            }
        } else {
            buildCommandHelp.innerHTML = 'Executed during image build (e.g. <code>npm install</code> or <code>npm run build</code>).';
            if (buildCommandInput.value.trim() === '') {
                buildCommandInput.value = 'npm install';
            }
        }
    }

    // Live Input Handlers
    serviceNameInput.addEventListener('input', () => {
        updateRoutePreview();
        setFieldError('serviceName', '');
    });

    computePlanSelect.addEventListener('change', () => {
        syncWorkloadModeUI();
        setFieldError('computePlan', '');
    });

    repoUrlInput.addEventListener('input', () => setFieldError('repoUrl', ''));
    branchInput.addEventListener('input', () => setFieldError('branch', ''));
    buildCommandInput.addEventListener('input', () => setFieldError('buildCommand', ''));
    publishDirInput.addEventListener('input', () => setFieldError('publishDir', ''));
    preDeployCommandInput.addEventListener('input', () => setFieldError('preDeployCommand', ''));
    startCommandInput.addEventListener('input', () => setFieldError('startCommand', ''));
    internalPortInput.addEventListener('input', () => setFieldError('internalPort', ''));
    customDomainInput.addEventListener('input', () => setFieldError('customDomain', ''));

    rootDirInput.addEventListener('input', (e) => {
        const dir = e.target.value.trim().replace(/^\/+|\/+$/g, '');
        const label = dir ? `${dir}/ $` : './ $';
        prefixes.forEach((el) => {
            if (el) el.textContent = label;
        });
        setFieldError('rootDir', '');
    });

    // Environment Variables
    addEnvBtn.addEventListener('click', () => {
        const row = document.createElement('div');
        row.className = 'env-row';
        row.innerHTML = `
            <input type="text" placeholder="KEY" class="env-key" maxlength="128" autocomplete="off">
            <input type="text" placeholder="VALUE" class="env-val" autocomplete="off">
            <button type="button" class="btn-icon-remove" title="Remove">✕</button>
        `;
        envListEl.appendChild(row);
    });

    envListEl.addEventListener('click', (e) => {
        if (e.target.classList.contains('btn-icon-remove')) {
            e.target.closest('.env-row').remove();
            setFieldError('environment', '');
        }
    });

    envListEl.addEventListener('input', () => setFieldError('environment', ''));

    // Maintenance Toggle
    maintenanceToggle.addEventListener('change', () => {
        maintenanceStatusText.textContent = maintenanceToggle.checked ? 'Enabled' : 'Disabled';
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

    // System Status
    async function fetchSystemStatus() {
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

    // Projects Grid Rendering
    function renderProjectsGrid() {
        if (!cachedProjects.length) {
            projectsGridEl.innerHTML = '<p class="muted">No deployed projects yet. Complete the form below to deploy your first workload.</p>';
            return;
        }

        projectsGridEl.innerHTML = cachedProjects.map((srv) => {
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

    async function fetchProjects() {
        try {
            const res = await fetch('/api/services', { credentials: 'same-origin' });
            if (handleUnauthorized(res)) return;
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                projectsGridEl.innerHTML = `<p class="field-error">${escapeHtml(data.error || 'Failed to load projects.')}</p>`;
                return;
            }
            cachedProjects = Array.isArray(data.services) ? data.services : [];
            renderProjectsGrid();

            if (activeDetailProject) {
                const updated = cachedProjects.find((p) => (p.general?.name || p.name) === activeDetailProject);
                if (updated) {
                    syncDetailHeader(updated);
                }
            }
        } catch (err) {
            projectsGridEl.innerHTML = `<p class="field-error">${escapeHtml(`Network error loading projects: ${err.message}`)}</p>`;
        }
    }

    // View Switching: Workspace <-> Dedicated Project View
    function syncDetailHeader(srv) {
        const name = srv.general?.name || srv.name;
        const isStatic = isStaticService(srv);
        const displayStatus = normalizeDisplayStatus(srv.status, srv);
        const plan = getProjectPlan(srv);
        const branch = srv.build?.branch || srv.branch || 'main';

        detailNameEl.textContent = name;
        detailStatusBadge.textContent = displayStatus;
        detailStatusBadge.className = `state-badge ${displayStatus}`;
        detailTierBadge.textContent = plan;
        detailBranchMeta.textContent = `branch: ${branch}`;

        if (srv.status === 'live' || srv.status === 'static') {
            detailPreviewLink.href = srv.previewUrl || `/preview/${encodeURIComponent(name)}/`;
            detailPreviewLink.classList.remove('hidden');
        } else {
            detailPreviewLink.classList.add('hidden');
        }

        if (srv.lastError) {
            detailErrorBanner.textContent = srv.lastError;
            detailErrorBanner.classList.remove('hidden');
        } else {
            detailErrorBanner.textContent = '';
            detailErrorBanner.classList.add('hidden');
        }

        // Static sites have no post-deploy logs panel or runtime container restart
        detailLogsPanel.classList.toggle('hidden', isStatic);
        detailRestartBtn.disabled = isStatic;

        deleteConfirmSlug.textContent = name;
    }

    async function openProjectDetail(name) {
        const srv = cachedProjects.find((p) => (p.general?.name || p.name) === name);
        activeDetailProject = name;
        containerLogsLoaded = false;

        loadContainerLogsBtn.textContent = 'Load Container Logs';
        detailLogsSubtitle.textContent = 'Live application stdout/stderr inside the container (loaded on demand)';
        delete detailLogsTerminal.dataset.renderKey;
        renderPlainLogs(
            detailLogsTerminal,
            'Click "Load Container Logs" to fetch stdout/stderr from inside the container.'
        );

        headerTitle.textContent = `Project · ${name}`;
        workspaceView.classList.add('hidden');
        projectDetailView.classList.remove('hidden');

        detailRestartFeedback.textContent = '';
        detailDbFeedback.textContent = '';
        errDeleteConfirm.textContent = '';
        deleteConfirmInput.value = '';
        detailDeleteBtn.disabled = true;

        if (srv) {
            syncDetailHeader(srv);
        } else {
            detailNameEl.textContent = name;
            deleteConfirmSlug.textContent = name;
            await fetchProjects();
        }

        // Do not auto-fetch container logs on open; wait for explicit button press
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    function closeProjectDetail() {
        activeDetailProject = null;
        containerLogsLoaded = false;
        headerTitle.textContent = 'Deployment Workspace';
        projectDetailView.classList.add('hidden');
        workspaceView.classList.remove('hidden');
        window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    async function fetchContainerLogsOnDemand() {
        if (!activeDetailProject) return;
        const srv = cachedProjects.find((p) => (p.general?.name || p.name) === activeDetailProject);
        if (srv && isStaticService(srv)) return;

        const tail = Number(detailLogsTail?.value || 200);
        loadContainerLogsBtn.disabled = true;
        loadContainerLogsBtn.textContent = 'Loading...';
        delete detailLogsTerminal.dataset.renderKey;

        try {
            const res = await fetch(
                `/api/services/${encodeURIComponent(activeDetailProject)}/logs?tail=${encodeURIComponent(tail)}`,
                { credentials: 'same-origin' }
            );
            if (handleUnauthorized(res)) return;
            const data = await parseJsonSafe(res);

            if (!res.ok) {
                renderPlainLogs(detailLogsTerminal, data.error || 'Failed to load container logs.');
                return;
            }

            containerLogsLoaded = true;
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
            loadContainerLogsBtn.textContent = containerLogsLoaded ? 'Refresh Logs' : 'Load Container Logs';
        }
    }

    // Bottom Live Build Console (opens on form submit)
    async function fetchBottomBuildLogs() {
        if (!activeBottomProject || bottomBuildConsole.classList.contains('hidden')) return;
        try {
            const res = await fetch(`/api/services/${encodeURIComponent(activeBottomProject)}/build-logs`, {
                credentials: 'same-origin'
            });
            if (handleUnauthorized(res)) return;
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                renderPlainLogs(bottomBuildTerminal, data.error || 'Unable to read build logs.');
                return;
            }

            const srv = cachedProjects.find((p) => (p.general?.name || p.name) === activeBottomProject);
            const displayStatus = normalizeDisplayStatus(data.status || 'building', srv);
            bottomBuildBadge.textContent = displayStatus;
            bottomBuildBadge.className = `state-badge ${displayStatus}`;

            renderPipelineLogs(bottomBuildTerminal, data.logs || '', data.status || 'building');
        } catch (err) {
            renderPlainLogs(bottomBuildTerminal, `Connection error while reading build logs: ${err.message}`);
        }
    }

    // Click & Action Listeners
    projectsGridEl.addEventListener('click', (e) => {
        const tile = e.target.closest('button[data-open-project]');
        if (!tile) return;
        openProjectDetail(tile.dataset.openProject);
    });

    refreshProjectsBtn.addEventListener('click', async () => {
        await fetchSystemStatus();
        await fetchProjects();
        await fetchBottomBuildLogs();
    });

    openDeployedProjectBtn.addEventListener('click', () => {
        if (activeBottomProject) {
            openProjectDetail(activeBottomProject);
        }
    });

    closeBottomConsoleBtn.addEventListener('click', () => {
        bottomBuildConsole.classList.add('hidden');
    });

    backToWorkspaceBtn.addEventListener('click', closeProjectDetail);

    loadContainerLogsBtn.addEventListener('click', fetchContainerLogsOnDemand);

    detailRefreshBtn.addEventListener('click', async () => {
        await fetchProjects();
        if (containerLogsLoaded) {
            await fetchContainerLogsOnDemand();
        }
    });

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

    detailRestartBtn.addEventListener('click', async () => {
        if (!activeDetailProject) return;
        detailRestartBtn.disabled = true;
        detailRestartFeedback.textContent = 'Restarting instance...';
        try {
            const res = await fetch(`/api/services/${encodeURIComponent(activeDetailProject)}/restart`, {
                method: 'POST',
                credentials: 'same-origin'
            });
            if (handleUnauthorized(res)) return;
            const data = await parseJsonSafe(res);
            detailRestartFeedback.textContent = res.ok
                ? (data.message || 'Instance restarted successfully.')
                : (data.error || 'Failed to restart instance.');
            await fetchProjects();
            if (containerLogsLoaded) {
                await fetchContainerLogsOnDemand();
            }
        } catch (err) {
            detailRestartFeedback.textContent = `Restart failed: ${err.message}`;
        } finally {
            const srv = cachedProjects.find((p) => (p.general?.name || p.name) === activeDetailProject);
            detailRestartBtn.disabled = Boolean(srv && isStaticService(srv));
        }
    });

    detailExportDbBtn.addEventListener('click', async () => {
        if (!activeDetailProject) return;
        detailExportDbBtn.disabled = true;
        detailDbFeedback.textContent = 'Checking for database backup...';
        try {
            const url = `/api/services/${encodeURIComponent(activeDetailProject)}/database/download`;
            const res = await fetch(url, { credentials: 'same-origin' });
            if (handleUnauthorized(res)) return;
            if (!res.ok) {
                const data = await parseJsonSafe(res);
                detailDbFeedback.textContent = res.status === 404
                    ? 'No downloadable database found for this project.'
                    : (data.error || `Export failed (HTTP ${res.status}).`);
                return;
            }
            const blob = await res.blob();
            const downloadUrl = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = downloadUrl;
            a.download = `${activeDetailProject}-backup.db`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(downloadUrl);
            detailDbFeedback.textContent = 'Database backup downloaded.';
        } catch (err) {
            detailDbFeedback.textContent = `Download error: ${err.message}`;
        } finally {
            detailExportDbBtn.disabled = false;
        }
    });

    deleteConfirmInput.addEventListener('input', () => {
        errDeleteConfirm.textContent = '';
        detailDeleteBtn.disabled = deleteConfirmInput.value.trim() !== activeDetailProject;
    });

    detailDeleteBtn.addEventListener('click', async () => {
        if (!activeDetailProject) return;
        if (deleteConfirmInput.value.trim() !== activeDetailProject) {
            errDeleteConfirm.textContent = `Type "${activeDetailProject}" exactly to confirm deletion.`;
            return;
        }

        detailDeleteBtn.disabled = true;
        errDeleteConfirm.textContent = '';
        try {
            const res = await fetch(`/api/services/${encodeURIComponent(activeDetailProject)}`, {
                method: 'DELETE',
                credentials: 'same-origin'
            });
            if (handleUnauthorized(res)) return;
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                errDeleteConfirm.textContent = data.error || 'Failed to delete project.';
                detailDeleteBtn.disabled = false;
                return;
            }

            if (activeBottomProject === activeDetailProject) {
                activeBottomProject = null;
                bottomBuildConsole.classList.add('hidden');
            }
            closeProjectDetail();
            await fetchProjects();
        } catch (err) {
            errDeleteConfirm.textContent = `Network error: ${err.message}`;
            detailDeleteBtn.disabled = false;
        }
    });

    // Client-Side Validation & Payload Builder
    function validateAndBuildPayload() {
        clearAllFieldErrors();
        let firstInvalidId = null;
        const fail = (fieldId, msg) => {
            setFieldError(fieldId, msg);
            if (!firstInvalidId) firstInvalidId = fieldId;
        };

        const rawName = serviceNameInput.value.trim();
        if (!SLUG_REGEX.test(rawName)) {
            fail('serviceName', 'Use 1–50 lowercase letters (a-z), numbers, and hyphens only (no spaces or leading/trailing "-").');
        }

        const plan = computePlanSelect.value;
        const isStatic = plan === 'static';

        const repoUrl = repoUrlInput.value.trim();
        let parsedUrl = null;
        try {
            parsedUrl = new URL(repoUrl);
        } catch (_) {
            parsedUrl = null;
        }
        if (
            !parsedUrl ||
            parsedUrl.protocol !== 'https:' ||
            repoUrl.length > 500 ||
            /[\r\n\0]/.test(repoUrl) ||
            repoUrl.startsWith('-') ||
            isBlockedHost(parsedUrl.hostname)
        ) {
            fail('repoUrl', 'Enter a valid public HTTPS repository URL (localhost and private IPs are blocked).');
        }

        const branch = branchInput.value.trim() || 'main';
        if (
            !BRANCH_REGEX.test(branch) ||
            branch.startsWith('-') ||
            branch.startsWith('/') ||
            branch.endsWith('/') ||
            branch.endsWith('.lock') ||
            branch.includes('..') ||
            branch.includes('//')
        ) {
            fail('branch', 'Invalid Git branch name.');
        }

        const rootDir = rootDirInput.value.trim();
        if (!isValidRelPath(rootDir, false)) {
            fail('rootDir', 'Must be a safe relative path without "..", "\\", or leading "/".');
        }

        const buildCommand = buildCommandInput.value.trim();
        if (buildCommand.length > 500 || /[\r\n\0]/.test(buildCommand)) {
            fail('buildCommand', 'Build command must be a single line (max 500 characters).');
        }

        const publishDir = publishDirInput.value.trim() || '.';
        if (isStatic && !isValidRelPath(publishDir, true)) {
            fail('publishDir', 'Enter a valid relative directory (e.g. ".", "dist", or "public").');
        }

        const preDeployCommand = preDeployCommandInput.value.trim();
        if (!isStatic && (preDeployCommand.length > 500 || /[\r\n\0]/.test(preDeployCommand))) {
            fail('preDeployCommand', 'Pre-launch hook must be a single line (max 500 characters).');
        }

        const startCommand = isStatic ? '' : startCommandInput.value.trim();
        if (!isStatic && (!startCommand || startCommand.length > 500 || /[\r\n\0]/.test(startCommand))) {
            fail('startCommand', 'Entrypoint command is required and must be a single line.');
        }

        const internalPort = isStatic ? 80 : Number(internalPortInput.value);
        if (!isStatic && (!Number.isInteger(internalPort) || internalPort < 80 || internalPort > 65535)) {
            fail('internalPort', 'Application listen port must be an integer between 80 and 65535.');
        }

        const envVars = {};
        if (!isStatic) {
            const rows = envListEl.querySelectorAll('.env-row');
            for (const row of rows) {
                const key = row.querySelector('.env-key').value.trim();
                const val = row.querySelector('.env-val').value.trim();
                if (!key && !val) continue;
                if (!ENV_KEY_REGEX.test(key)) {
                    fail('environment', `Invalid environment key "${key}". Use letters, numbers, and underscores only.`);
                    break;
                }
                if (val.length > 4096 || val.includes('\0')) {
                    fail('environment', `Invalid value for environment variable "${key}".`);
                    break;
                }
                envVars[key] = val;
            }
        }

        const customDomain = customDomainInput.value.trim().toLowerCase();
        if (customDomain && !DOMAIN_REGEX.test(customDomain)) {
            fail('customDomain', 'Enter a valid domain hostname (e.g. app.example.com) or leave empty.');
        }

        if (firstInvalidId) {
            const target = document.getElementById(firstInvalidId) || document.getElementById(`err-${firstInvalidId}`);
            target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            return null;
        }

        return {
            serviceName: rawName,
            payload: {
                general: {
                    name: rawName,
                    computePlan: plan
                },
                build: {
                    repoUrl,
                    branch,
                    rootDirectory: rootDir,
                    buildCommand,
                    ...(isStatic ? { publishDirectory: publishDir } : {})
                },
                deploy: {
                    preDeployCommand: isStatic ? '' : preDeployCommand,
                    startCommand
                },
                environment: envVars,
                networking: {
                    internalPort,
                    customDomain
                },
                operations: {
                    maintenanceMode: maintenanceToggle.checked
                }
            }
        };
    }

    // Form Submit
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        hideFeedback();

        const result = validateAndBuildPayload();
        if (!result) {
            showFeedback('Please fix the highlighted validation errors before deploying.', true);
            return;
        }

        submitDeployBtn.disabled = true;
        submitDeployBtn.textContent = 'Deploying...';

        try {
            const res = await fetch('/api/services/deploy', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(result.payload)
            });
            if (handleUnauthorized(res)) return;
            const data = await parseJsonSafe(res);

            if (!res.ok) {
                showFeedback(data.error || `Deployment rejected (HTTP ${res.status}).`, true);
                deployFeedbackEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
                return;
            }

            showFeedback(data.message || `Deployment started for "${result.serviceName}".`, false);
            activeBottomProject = result.serviceName;
            bottomBuildTitle.textContent = `Deployment Pipeline — ${result.serviceName}`;
            bottomBuildBadge.textContent = 'building';
            bottomBuildBadge.className = 'state-badge building';
            delete bottomBuildTerminal.dataset.renderKey;
            renderPipelineLogs(bottomBuildTerminal, '', 'building');
            bottomBuildConsole.classList.remove('hidden');

            await fetchProjects();
            await fetchBottomBuildLogs();
            bottomBuildConsole.scrollIntoView({ behavior: 'smooth' });
        } catch (err) {
            showFeedback(`Network error: ${err.message}`, true);
        } finally {
            submitDeployBtn.disabled = false;
            submitDeployBtn.textContent = 'Deploy Workload';
        }
    });

    form.addEventListener('reset', () => {
        setTimeout(() => {
            clearAllFieldErrors();
            hideFeedback();
            updateRoutePreview();
            syncWorkloadModeUI();
            prefixes.forEach((el) => {
                if (el) el.textContent = './ $';
            });
            maintenanceStatusText.textContent = 'Disabled';
        }, 0);
    });

    // --- Authentication & 6-Digit Email Verification Flow ---
    function setAuthFieldError(fieldId, msg) {
        const wrapEl = document.getElementById(`wrap-${fieldId}`);
        const inputEl = document.getElementById(fieldId);
        const errEl = document.getElementById(`err-${fieldId}`);
        const hasErr = Boolean(msg);

        if (wrapEl) {
            wrapEl.classList.toggle('input-invalid', hasErr);
        } else if (inputEl) {
            inputEl.classList.toggle('input-invalid', hasErr);
        }
        if (errEl) {
            errEl.textContent = msg || '';
        }
    }

    function clearAuthFieldErrors() {
        setAuthFieldError('authEmail', '');
        setAuthFieldError('authPassword', '');
        setAuthFieldError('authPasswordConfirm', '');
    }

    function showAuthError(msg) {
        authFeedback.textContent = msg;
        authFeedback.classList.remove('hidden');
    }

    function clearAuthError() {
        authFeedback.textContent = '';
        authFeedback.classList.add('hidden');
    }

    function showOtpNotice(msg, isError = true) {
        otpFeedback.textContent = msg;
        otpFeedback.className = `feedback-banner ${isError ? 'err' : 'ok'}`;
    }

    function clearOtpNotice() {
        otpFeedback.textContent = '';
        otpFeedback.className = 'feedback-banner hidden';
    }

    function resetPasswordVisibility() {
        document.querySelectorAll('.btn-toggle-secret[data-target-password]').forEach((btn) => {
            const targetId = btn.dataset.targetPassword;
            const input = document.getElementById(targetId);
            if (input) input.type = 'password';
            btn.textContent = 'Show';
            btn.setAttribute('aria-label', 'Show password');
        });
    }

    function setAuthMode(mode) {
        authMode = mode;
        const isLogin = mode === 'login';
        tabSignIn.classList.toggle('active', isLogin);
        tabRegister.classList.toggle('active', !isLogin);
        confirmPasswordGroup.classList.toggle('hidden', isLogin);
        authPasswordConfirmInput.required = !isLogin;
        authPasswordConfirmInput.value = '';
        authSubmitBtn.textContent = isLogin ? 'Sign In' : 'Create Account';
        authPasswordInput.setAttribute('autocomplete', isLogin ? 'current-password' : 'new-password');
        clearAuthFieldErrors();
        clearAuthError();
    }

    function openOtpStep(email, notice = '') {
        pendingVerificationEmail = email;
        otpEmailDisplay.textContent = email;
        otpCodeInput.value = '';
        errOtpCode.textContent = '';
        clearOtpNotice();

        authTabs.classList.add('hidden');
        authForm.classList.add('hidden');
        otpBox.classList.remove('hidden');
        if (notice) {
            showOtpNotice(notice, false);
        }
        otpCodeInput.focus();
    }

    function closeOtpStepToLogin() {
        pendingVerificationEmail = '';
        otpCodeInput.value = '';
        errOtpCode.textContent = '';
        clearOtpNotice();
        otpBox.classList.add('hidden');
        authTabs.classList.remove('hidden');
        authForm.classList.remove('hidden');
        setAuthMode('login');
    }

    function showAuthGate(message = '') {
        currentUser = null;
        pendingVerificationEmail = '';
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
        activeDetailProject = null;
        activeBottomProject = null;
        containerLogsLoaded = false;
        cachedProjects = [];

        projectsGridEl.innerHTML = '';
        detailLogsTerminal.textContent = '';
        bottomBuildTerminal.textContent = '';
        delete detailLogsTerminal.dataset.renderKey;
        delete detailLogsTerminal.dataset.rawLogs;
        delete bottomBuildTerminal.dataset.renderKey;
        delete bottomBuildTerminal.dataset.rawLogs;
        authPasswordInput.value = '';
        authPasswordConfirmInput.value = '';
        otpCodeInput.value = '';
        resetPasswordVisibility();
        hideFeedback();
        clearOtpNotice();

        headerTitle.textContent = 'Sign In';
        userEmailLabel.textContent = '';
        userAccountBar.classList.add('hidden');
        engineStatusPill.classList.add('hidden');
        workspaceView.classList.add('hidden');
        projectDetailView.classList.add('hidden');
        bottomBuildConsole.classList.add('hidden');
        otpBox.classList.add('hidden');
        authTabs.classList.remove('hidden');
        authForm.classList.remove('hidden');
        authView.classList.remove('hidden');

        if (message) {
            showAuthError(message);
        } else {
            clearAuthError();
        }
    }

    async function enterWorkspace(user) {
        currentUser = user;
        userEmailLabel.textContent = user.email;
        headerTitle.textContent = 'Deployment Workspace';

        authView.classList.add('hidden');
        projectDetailView.classList.add('hidden');
        workspaceView.classList.remove('hidden');
        userAccountBar.classList.remove('hidden');
        engineStatusPill.classList.remove('hidden');

        updateRoutePreview();
        syncWorkloadModeUI();
        await fetchSystemStatus();
        await fetchProjects();

        if (pollTimer) clearInterval(pollTimer);
        pollTimer = setInterval(async () => {
            if (!currentUser) return;
            await fetchProjects();
            if (!activeDetailProject) {
                await fetchBottomBuildLogs();
            }
        }, 2500);
    }

    async function checkAuthOnLoad() {
        try {
            const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
            if (!res.ok) {
                showAuthGate();
                return;
            }
            const data = await parseJsonSafe(res);
            if (data.authenticated && data.user) {
                await enterWorkspace(data.user);
            } else {
                showAuthGate();
            }
        } catch (_) {
            showAuthGate('Unable to reach server.');
        }
    }

    authForm.addEventListener('click', (e) => {
        const btn = e.target.closest('.btn-toggle-secret[data-target-password]');
        if (!btn) return;
        const input = document.getElementById(btn.dataset.targetPassword);
        if (!input) return;

        const reveal = input.type === 'password';
        input.type = reveal ? 'text' : 'password';
        btn.textContent = reveal ? 'Hide' : 'Show';
        btn.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
    });

    tabSignIn.addEventListener('click', () => setAuthMode('login'));
    tabRegister.addEventListener('click', () => setAuthMode('register'));

    authEmailInput.addEventListener('input', () => {
        setAuthFieldError('authEmail', '');
        clearAuthError();
    });

    authPasswordInput.addEventListener('input', () => {
        setAuthFieldError('authPassword', '');
        if (authMode === 'register' && authPasswordConfirmInput.value) {
            if (authPasswordInput.value !== authPasswordConfirmInput.value) {
                setAuthFieldError('authPasswordConfirm', 'Passwords do not match.');
            } else {
                setAuthFieldError('authPasswordConfirm', '');
            }
        }
        clearAuthError();
    });

    authPasswordConfirmInput.addEventListener('input', () => {
        if (authPasswordConfirmInput.value && authPasswordInput.value !== authPasswordConfirmInput.value) {
            setAuthFieldError('authPasswordConfirm', 'Passwords do not match.');
        } else {
            setAuthFieldError('authPasswordConfirm', '');
        }
        clearAuthError();
    });

    authForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        clearAuthFieldErrors();
        clearAuthError();

        const email = authEmailInput.value.trim().toLowerCase();
        const password = authPasswordInput.value;
        const confirmPassword = authPasswordConfirmInput.value;
        let hasError = false;

        if (!email || !EMAIL_REGEX.test(email)) {
            setAuthFieldError('authEmail', 'Please enter a valid email address.');
            hasError = true;
        }

        if (!password) {
            setAuthFieldError('authPassword', 'Password is required.');
            hasError = true;
        } else if (authMode === 'register' && (password.length < 8 || password.length > 128)) {
            setAuthFieldError('authPassword', 'Password must be between 8 and 128 characters.');
            hasError = true;
        }

        if (authMode === 'register') {
            if (!confirmPassword) {
                setAuthFieldError('authPasswordConfirm', 'Please confirm your password.');
                hasError = true;
            } else if (password !== confirmPassword) {
                setAuthFieldError('authPasswordConfirm', 'Passwords do not match.');
                hasError = true;
            }
        }

        if (hasError) {
            return;
        }

        authSubmitBtn.disabled = true;
        authSubmitBtn.textContent = authMode === 'login' ? 'Signing in...' : 'Creating account...';

        try {
            const endpoint = authMode === 'login' ? '/api/auth/login' : '/api/auth/register';
            const res = await fetch(endpoint, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password })
            });
            const data = await parseJsonSafe(res);

            if ((res.status === 202 || res.status === 403) && data.requiresVerification) {
                authPasswordInput.value = '';
                authPasswordConfirmInput.value = '';
                resetPasswordVisibility();
                openOtpStep(
                    data.email || email,
                    data.message || data.error || 'Enter the 6-digit verification code sent to your email.'
                );
                return;
            }

            if (!res.ok || !data.user) {
                showAuthError(data.error || 'Authentication failed.');
                return;
            }

            authPasswordInput.value = '';
            authPasswordConfirmInput.value = '';
            resetPasswordVisibility();
            await enterWorkspace(data.user);
        } catch (err) {
            showAuthError(`Network error: ${err.message}`);
        } finally {
            authSubmitBtn.disabled = false;
            authSubmitBtn.textContent = authMode === 'login' ? 'Sign In' : 'Create Account';
        }
    });

    otpCodeInput.addEventListener('input', () => {
        otpCodeInput.value = otpCodeInput.value.replace(/\D/g, '').slice(0, 6);
        errOtpCode.textContent = '';
        clearOtpNotice();
    });

    otpForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        errOtpCode.textContent = '';
        clearOtpNotice();

        const code = otpCodeInput.value.trim();
        if (!/^\d{6}$/.test(code)) {
            errOtpCode.textContent = 'Enter the 6-digit numeric code.';
            return;
        }

        otpVerifyBtn.disabled = true;
        otpVerifyBtn.textContent = 'Verifying...';

        try {
            const res = await fetch('/api/auth/verify-email', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: pendingVerificationEmail, code })
            });
            const data = await parseJsonSafe(res);

            if (!res.ok || !data.user) {
                showOtpNotice(data.error || 'Verification failed.', true);
                return;
            }

            pendingVerificationEmail = '';
            otpCodeInput.value = '';
            otpBox.classList.add('hidden');
            authTabs.classList.remove('hidden');
            authForm.classList.remove('hidden');
            resetPasswordVisibility();
            await enterWorkspace(data.user);
        } catch (err) {
            showOtpNotice(`Network error: ${err.message}`, true);
        } finally {
            otpVerifyBtn.disabled = false;
            otpVerifyBtn.textContent = 'Verify & Continue';
        }
    });

    resendOtpBtn.addEventListener('click', async () => {
        if (!pendingVerificationEmail) return;
        resendOtpBtn.disabled = true;
        clearOtpNotice();

        try {
            const res = await fetch('/api/auth/resend-code', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: pendingVerificationEmail })
            });
            const data = await parseJsonSafe(res);
            showOtpNotice(
                res.ok ? (data.message || 'New code sent.') : (data.error || 'Could not resend code.'),
                !res.ok
            );
        } catch (err) {
            showOtpNotice(`Network error: ${err.message}`, true);
        } finally {
            setTimeout(() => { resendOtpBtn.disabled = false; }, 1500);
        }
    });

    backToLoginBtn.addEventListener('click', closeOtpStepToLogin);

    logoutBtn.addEventListener('click', async () => {
        logoutBtn.disabled = true;
        try {
            await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
        } finally {
            logoutBtn.disabled = false;
            showAuthGate();
        }
    });

    setAuthMode('login');
    checkAuthOnLoad();
});