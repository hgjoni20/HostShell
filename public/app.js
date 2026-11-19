document.addEventListener('DOMContentLoaded', () => {
    const serviceNameInput = document.getElementById('serviceName');
    const previewUrl = document.getElementById('previewUrl');
    const subdomainUrl = document.getElementById('subdomainUrl');
    const rootDirInput = document.getElementById('rootDir');
    const prefixes = [
        document.getElementById('buildPrefix'),
        document.getElementById('preDeployPrefix'),
        document.getElementById('startPrefix')
    ];

    const engineStatusPill = document.getElementById('engineStatusPill');
    const engineStatusText = document.getElementById('engineStatusText');
    const nodeMeta = document.getElementById('nodeMeta');
    const servicesListEl = document.getElementById('servicesList');
    const logsTerminalEl = document.getElementById('logsTerminal');
    const activeLogsLabelEl = document.getElementById('activeLogsLabel');
    const deployFeedbackEl = document.getElementById('deployFeedback');
    const submitDeployBtn = document.getElementById('submitDeployBtn');

    let serverIp = '192.168.1.21';
    let selectedService = null;
    let activeLogTab = 'build'; // 'build' | 'runtime'

    function sanitizeSlug(raw) {
        return raw
            .toLowerCase()
            .trim()
            .replace(/[^a-z0-9-]/g, '-')
            .replace(/-+/g, '-')
            .replace(/^-|-$/g, '');
    }

    function updateRoutePreviews() {
        const cleanName = sanitizeSlug(serviceNameInput.value) || 'app-name';
        previewUrl.textContent = `/preview/${cleanName}/`;
        subdomainUrl.textContent = `http://${cleanName}.${serverIp}.nip.io`;
    }

    serviceNameInput.addEventListener('input', updateRoutePreviews);

    rootDirInput.addEventListener('input', (e) => {
        const dir = e.target.value.trim().replace(/^\/+|\/+$/g, '');
        const label = dir ? `${dir}/ $` : './ $';
        prefixes.forEach((el) => {
            if (el) el.textContent = label;
        });
    });

    // Environment variables
    const envList = document.getElementById('env-list');
    const addEnvBtn = document.getElementById('add-env-btn');

    addEnvBtn.addEventListener('click', () => {
        const row = document.createElement('div');
        row.className = 'env-row';
        row.innerHTML = `
            <input type="text" placeholder="KEY" class="env-key">
            <input type="text" placeholder="VALUE" class="env-val">
            <button type="button" class="btn-icon-remove" title="Remove">✕</button>
        `;
        envList.appendChild(row);
    });

    envList.addEventListener('click', (e) => {
        if (e.target.classList.contains('btn-icon-remove')) {
            e.target.closest('.env-row').remove();
        }
    });

    // Toggles
    const subdomainToggle = document.getElementById('enableSubdomain');
    const subdomainStatusText = document.getElementById('subdomainStatusText');
    subdomainToggle.addEventListener('change', () => {
        subdomainStatusText.textContent = subdomainToggle.checked ? 'Enabled' : 'Disabled';
    });

    const maintenanceToggle = document.getElementById('maintenanceMode');
    const maintenanceStatusText = document.getElementById('maintenanceStatusText');
    maintenanceToggle.addEventListener('change', () => {
        maintenanceStatusText.textContent = maintenanceToggle.checked
            ? 'Maintenance Mode Enabled'
            : 'Maintenance Mode Disabled';
    });

    // ScrollSpy
    const sections = document.querySelectorAll('section[id]');
    const navLinks = document.querySelectorAll('.nav-link');

    window.addEventListener('scroll', () => {
        let currentId = '';
        sections.forEach((section) => {
            const top = section.offsetTop - 130;
            if (window.scrollY >= top) {
                currentId = section.getAttribute('id');
            }
        });
        navLinks.forEach((link) => {
            link.classList.toggle('active', link.getAttribute('href') === `#${currentId}`);
        });
    });

    function showFeedback(message, isError = false) {
        deployFeedbackEl.textContent = message;
        deployFeedbackEl.className = `feedback-banner ${isError ? 'err' : 'ok'}`;
    }

    async function fetchSystemStatus() {
        try {
            const res = await fetch('/api/system/status');
            const data = await res.json();
            if (data.serverIp) {
                serverIp = data.serverIp;
                nodeMeta.innerHTML = `Node: <code>${serverIp}</code>`;
                updateRoutePreviews();
            }

            if (data.docker?.ok) {
                engineStatusPill.classList.remove('error');
                engineStatusText.textContent = `Docker ${data.docker.version} · ${data.caddyEnabled ? 'Caddy ON' : 'Proxy Mode'}`;
            } else {
                engineStatusPill.classList.add('error');
                engineStatusText.textContent = 'Docker Unavailable';
            }
        } catch (_) {
            engineStatusPill.classList.add('error');
            engineStatusText.textContent = 'API Offline';
        }
    }

    async function fetchServices() {
        try {
            const res = await fetch('/api/services');
            const data = await res.json();
            const services = data.services || [];

            if (services.length === 0) {
                servicesListEl.innerHTML = '<p class="muted">No deployed services yet. Fill out the form below and click Create & Deploy Web Service.</p>';
                return;
            }

            if (!selectedService || !services.some((s) => s.general?.name === selectedService)) {
                selectedService = services[0].general.name;
            }

            servicesListEl.innerHTML = services.map((srv) => {
                const name = srv.general.name;
                const isSelected = name === selectedService;
                const internalPort = srv.networking?.internalPort ?? srv.container_port;
                const previewHref = srv.previewUrl || `/preview/${name}/`;

                return `
                    <div class="service-card ${isSelected ? 'selected' : ''}" data-service="${name}">
                        <div class="service-main">
                            <div class="service-title-row">
                                <span class="service-name">${name}</span>
                                <span class="state-badge ${srv.status}">${srv.status}</span>
                            </div>
                            <div class="service-meta">
                                127.0.0.1:${srv.hostPort} -> :${internalPort} · ${srv.build?.branch || 'main'}
                                ${srv.containerId ? ` · cid:${srv.containerId}` : ''}
                            </div>
                            ${srv.lastError ? `<div class="service-error-msg">${srv.lastError}</div>` : ''}
                        </div>
                        <div class="service-actions">
                            ${srv.status === 'live' ? `<a class="preview-link" href="${previewHref}" target="_blank" rel="noopener">Open Preview ↗</a>` : ''}
                            <button type="button" class="btn-secondary" data-action="logs" data-name="${name}">Logs</button>
                            <button type="button" class="btn-secondary" data-action="restart" data-name="${name}">Restart</button>
                            <button type="button" class="btn-danger-sm" data-action="delete" data-name="${name}">Delete</button>
                        </div>
                    </div>
                `;
            }).join('');
        } catch (err) {
            servicesListEl.innerHTML = `<p class="service-error-msg">Failed to load services: ${err.message}</p>`;
        }
    }

    async function fetchLogs() {
        if (!selectedService) return;

        activeLogsLabelEl.textContent = `Logs: ${selectedService} (${activeLogTab === 'build' ? 'build & deploy' : 'container'})`;
        const endpoint = activeLogTab === 'build'
            ? `/api/services/${encodeURIComponent(selectedService)}/build-logs`
            : `/api/services/${encodeURIComponent(selectedService)}/logs`;

        try {
            const res = await fetch(endpoint);
            const data = await res.json();
            const content = data.logs && data.logs.trim().length > 0
                ? data.logs
                : 'No log lines recorded yet.';

            const nearBottom = logsTerminalEl.scrollHeight - logsTerminalEl.scrollTop <= logsTerminalEl.clientHeight + 48;
            logsTerminalEl.textContent = content;
            if (nearBottom) {
                logsTerminalEl.scrollTop = logsTerminalEl.scrollHeight;
            }
        } catch (err) {
            logsTerminalEl.textContent = `Error reading logs: ${err.message}`;
        }
    }

    servicesListEl.addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-action]');
        if (!btn) return;

        const { action, name } = btn.dataset;
        if (action === 'logs') {
            selectedService = name;
            await fetchServices();
            await fetchLogs();
        } else if (action === 'restart') {
            btn.disabled = true;
            await fetch(`/api/services/${encodeURIComponent(name)}/restart`, { method: 'POST' });
            btn.disabled = false;
            selectedService = name;
            await fetchServices();
            await fetchLogs();
        } else if (action === 'delete') {
            if (!confirm(`Delete service '${name}' and remove its container and build files?`)) return;
            await fetch(`/api/services/${encodeURIComponent(name)}`, { method: 'DELETE' });
            if (selectedService === name) {
                selectedService = null;
                activeLogsLabelEl.textContent = 'Logs: —';
                logsTerminalEl.textContent = `Service '${name}' deleted.`;
            }
            await fetchServices();
        }
    });

    document.getElementById('tabBuildLogs').addEventListener('click', () => {
        activeLogTab = 'build';
        document.getElementById('tabBuildLogs').classList.add('active');
        document.getElementById('tabContainerLogs').classList.remove('active');
        fetchLogs();
    });

    document.getElementById('tabContainerLogs').addEventListener('click', () => {
        activeLogTab = 'runtime';
        document.getElementById('tabContainerLogs').classList.add('active');
        document.getElementById('tabBuildLogs').classList.remove('active');
        fetchLogs();
    });

    document.getElementById('refreshAllBtn').addEventListener('click', async () => {
        await fetchSystemStatus();
        await fetchServices();
        await fetchLogs();
    });

    // Submit deployment to backend API
    const form = document.getElementById('paas-deploy-form');
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        submitDeployBtn.disabled = true;

        const envVars = {};
        document.querySelectorAll('.env-row').forEach((row) => {
            const key = row.querySelector('.env-key').value.trim();
            const val = row.querySelector('.env-val').value.trim();
            if (key) envVars[key] = val;
        });

        const cleanName = serviceNameInput.value.trim().toLowerCase();
        const payload = {
            general: {
                name: cleanName,
                computePlan: document.getElementById('computePlan').value
            },
            build: {
                repoUrl: document.getElementById('repoUrl').value.trim(),
                branch: document.getElementById('branch').value.trim() || 'main',
                rootDirectory: rootDirInput.value.trim() || null,
                buildCommand: document.getElementById('buildCommand').value.trim()
            },
            deploy: {
                preDeployCommand: document.getElementById('preDeployCommand').value.trim() || null,
                startCommand: document.getElementById('startCommand').value.trim(),
                autoDeploy: document.getElementById('autoDeploy').value
            },
            environment: envVars,
            networking: {
                internalPort: Number(document.getElementById('internalPort').value),
                customDomain: document.getElementById('customDomain').value.trim() || null,
                enableSubdomain: subdomainToggle.checked
            },
            operations: {
                healthCheckPath: document.getElementById('healthCheckPath').value.trim() || null,
                maintenanceMode: maintenanceToggle.checked
            }
        };

        try {
            const res = await fetch('/api/services/deploy', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await res.json();

            if (!res.ok) {
                showFeedback(data.error || 'Deployment request rejected.', true);
            } else {
                showFeedback(data.message || `Deployment started for '${cleanName}'.`, false);
                selectedService = cleanName;
                activeLogTab = 'build';
                document.getElementById('tabBuildLogs').classList.add('active');
                document.getElementById('tabContainerLogs').classList.remove('active');
                await fetchServices();
                await fetchLogs();
                document.getElementById('deployments').scrollIntoView({ behavior: 'smooth' });
            }
        } catch (err) {
            showFeedback(`Network error: ${err.message}`, true);
        } finally {
            submitDeployBtn.disabled = false;
        }
    });

    form.addEventListener('reset', () => {
        setTimeout(() => {
            updateRoutePreviews();
            prefixes.forEach((el) => {
                if (el) el.textContent = './ $';
            });
            subdomainStatusText.textContent = 'Enabled';
            maintenanceStatusText.textContent = 'Maintenance Mode Disabled';
            deployFeedbackEl.classList.add('hidden');
        }, 0);
    });

    updateRoutePreviews();
    fetchSystemStatus();
    fetchServices();
    fetchLogs();

    setInterval(async () => {
        await fetchServices();
        await fetchLogs();
    }, 2500);
});