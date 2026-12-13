import { state } from '../state.js';
import { escapeHtml, isStaticService } from '../utils.js';
import { parseJsonSafe, handleUnauthorized } from '../api.js';
import {
    dom,
    ctx,
    showDetailAction,
    clearDetailAction,
    resetRenameControls,
    getActiveProjectObj
} from './projectContext.js';

function createEditEnvRow(key = '', val = '') {
    const row = document.createElement('div');
    row.className = 'env-row';
    row.innerHTML = `
        <input type="text" placeholder="KEY" class="env-key" value="${escapeHtml(key)}" maxlength="128" autocomplete="off">
        <input type="text" placeholder="VALUE (leave blank to keep masked)" class="env-val" value="${escapeHtml(val)}" autocomplete="off">
        <button type="button" class="btn-icon-remove" title="Remove">✕</button>
    `;
    return row;
}

function hasSqliteDatabase(srv) {
    if (!srv) return false;
    const engine = srv.database?.engine || srv.db_engine || '';
    return engine === 'sqlite';
}

function syncSqliteBackupControls(srv) {
    const exportBtn = dom.detailExportDbBtn || document.getElementById('detailExportDbBtn');
    const feedbackEl = dom.detailDbFeedback || document.getElementById('detailDbFeedback');
    if (!exportBtn) return;

    const supported = hasSqliteDatabase(srv);
    exportBtn.disabled = !supported;
    if (feedbackEl) {
        feedbackEl.textContent = supported
            ? ''
            : 'No embedded SQLite database configured for this project.';
    }
}

export function populateSettingsForm(srv) {
    if (!srv) return;
    const name = srv.general?.name || srv.name || '';
    const isStatic = isStaticService(srv);

    resetRenameControls(name);
    syncSqliteBackupControls(srv);

    if (dom.editRepoUrl) dom.editRepoUrl.value = srv.build?.repoUrl || srv.repo_url || '';
    if (dom.editBranch) dom.editBranch.value = srv.build?.branch || srv.branch || 'main';
    if (dom.editRootDir) dom.editRootDir.value = srv.build?.rootDirectory || srv.root_directory || '';
    if (dom.editBuildCommand) dom.editBuildCommand.value = srv.build?.buildCommand || srv.build_command || '';
    if (dom.editPublishDir) dom.editPublishDir.value = srv.build?.publishDirectory || srv.publish_directory || '.';
    if (dom.editPublishDirRow) dom.editPublishDirRow.classList.toggle('hidden', !isStatic);

    if (dom.editPreDeployCommand) dom.editPreDeployCommand.value = srv.deploy?.preDeployCommand || srv.pre_deploy_command || '';
    if (dom.editStartCommand) dom.editStartCommand.value = srv.deploy?.startCommand || srv.start_command || '';
    const healthCheckInput = dom.editHealthCheckPath || document.getElementById('editHealthCheckPath');
    if (healthCheckInput) {
        healthCheckInput.value = srv.deploy?.healthCheckPath || srv.health_check_path || '/';
    }
    if (dom.editInternalPort) dom.editInternalPort.value = srv.networking?.internalPort || srv.internal_port || 3000;
    if (dom.editCustomDomain) dom.editCustomDomain.value = srv.networking?.customDomain || srv.custom_domain || '';

    if (dom.editEnvList) {
        dom.editEnvList.innerHTML = '';
        const envObj = srv.environment && typeof srv.environment === 'object' ? srv.environment : {};
        const entries = Object.entries(envObj);
        if (entries.length === 0) {
            dom.editEnvList.appendChild(createEditEnvRow('NODE_ENV', 'production'));
        } else {
            entries.forEach(([k, v]) => dom.editEnvList.appendChild(createEditEnvRow(k, v)));
        }
        if (dom.editEnvRawTextarea) {
            dom.editEnvRawTextarea.value = entries.map(([k, v]) => `${k}=${v}`).join('\n');
        }
    }
}

async function handleDownloadSqliteBackup() {
    const projectName = state.activeDetailProject;
    const exportBtn = dom.detailExportDbBtn || document.getElementById('detailExportDbBtn');
    const feedbackEl = dom.detailDbFeedback || document.getElementById('detailDbFeedback');
    if (!projectName) return;

    const origText = exportBtn?.textContent || 'Download Database Backup';
    if (exportBtn) {
        exportBtn.disabled = true;
        exportBtn.textContent = 'Downloading...';
    }
    if (feedbackEl) feedbackEl.textContent = '';
    clearDetailAction();

    try {
        const res = await fetch(
            `/api/services/${encodeURIComponent(projectName)}/database/backup`,
            {
                method: 'GET',
                credentials: 'same-origin'
            }
        );
        if (handleUnauthorized(res)) return;

        if (!res.ok) {
            const errData = await parseJsonSafe(res);
            const msg = errData.error || `Failed to download backup (HTTP ${res.status}).`;
            if (feedbackEl) feedbackEl.textContent = msg;
            showDetailAction(msg, true);
            return;
        }

        const blob = await res.blob();
        const disposition = res.headers.get('Content-Disposition') || '';
        const match = disposition.match(/filename="?([^";]+)"?/i);
        const fileName = match?.[1] || `${projectName}.sqlite`;

        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);

        const msg = `Downloaded SQLite backup "${fileName}".`;
        if (feedbackEl) feedbackEl.textContent = msg;
        showDetailAction(msg, false);
    } catch (err) {
        const msg = `Backup download failed: ${err.message}`;
        if (feedbackEl) feedbackEl.textContent = msg;
        showDetailAction(msg, true);
    } finally {
        if (exportBtn) {
            exportBtn.disabled = !hasSqliteDatabase(getActiveProjectObj());
            exportBtn.textContent = origText;
        }
    }
}

async function saveProjectPatch(payload, feedbackEl, btnEl) {
    if (!state.activeDetailProject) return;
    if (btnEl) btnEl.disabled = true;
    if (feedbackEl) feedbackEl.textContent = 'Saving changes...';
    clearDetailAction();

    try {
        const res = await fetch(
            `/api/services/${encodeURIComponent(state.activeDetailProject)}`,
            {
                method: 'PATCH',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            }
        );
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);
        if (!res.ok) {
            const msg = data.error || `Save failed (HTTP ${res.status}).`;
            if (feedbackEl) feedbackEl.textContent = msg;
            showDetailAction(msg, true);
            return;
        }
        const msg = data.message || 'Settings saved. Run Manual Deploy to apply changes.';
        if (feedbackEl) feedbackEl.textContent = msg;
        showDetailAction(msg, false);
        await ctx.callbacks.fetchProjects();
    } catch (err) {
        const msg = `Save error: ${err.message}`;
        if (feedbackEl) feedbackEl.textContent = msg;
        showDetailAction(msg, true);
    } finally {
        if (btnEl) btnEl.disabled = false;
    }
}

function setEnvEditorMode(mode) {
    ctx.envEditorMode = mode;
    const isKv = mode === 'kv';
    dom.envModeKvBtn?.classList.toggle('active', isKv);
    dom.envModeRawBtn?.classList.toggle('active', !isKv);
    dom.editEnvKvWrap?.classList.toggle('hidden', !isKv);
    dom.editEnvRawWrap?.classList.toggle('hidden', isKv);

    if (!isKv && dom.editEnvList && dom.editEnvRawTextarea) {
        const lines = [];
        dom.editEnvList.querySelectorAll('.env-row').forEach((row) => {
            const k = row.querySelector('.env-key').value.trim();
            const v = row.querySelector('.env-val').value.trim();
            if (k) lines.push(`${k}=${v}`);
        });
        dom.editEnvRawTextarea.value = lines.join('\n');
    } else if (isKv && dom.editEnvList && dom.editEnvRawTextarea) {
        const lines = dom.editEnvRawTextarea.value.split(/\r?\n/);
        dom.editEnvList.innerHTML = '';
        let added = 0;
        lines.forEach((line) => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) return;
            const eq = trimmed.indexOf('=');
            if (eq === -1) return;
            const k = trimmed.slice(0, eq).trim();
            const v = trimmed.slice(eq + 1).trim();
            if (k) {
                dom.editEnvList.appendChild(createEditEnvRow(k, v));
                added++;
            }
        });
        if (!added) dom.editEnvList.appendChild(createEditEnvRow('', ''));
    }
}

function collectEditedEnvVars() {
    const envVars = {};
    if (ctx.envEditorMode === 'raw' && dom.editEnvRawTextarea) {
        dom.editEnvRawTextarea.value.split(/\r?\n/).forEach((line) => {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) return;
            const eq = trimmed.indexOf('=');
            if (eq === -1) return;
            const k = trimmed.slice(0, eq).trim();
            const v = trimmed.slice(eq + 1).trim();
            if (k) envVars[k] = v;
        });
    } else if (dom.editEnvList) {
        dom.editEnvList.querySelectorAll('.env-row').forEach((row) => {
            const k = row.querySelector('.env-key').value.trim();
            const v = row.querySelector('.env-val').value.trim();
            if (k) envVars[k] = v;
        });
    }
    return envVars;
}

export function bindSettingsEvents() {
    (dom.detailExportDbBtn || document.getElementById('detailExportDbBtn'))
        ?.addEventListener('click', handleDownloadSqliteBackup);

    dom.saveBuildSettingsBtn?.addEventListener('click', () => {
        saveProjectPatch({
            build: {
                repoUrl: dom.editRepoUrl.value.trim(),
                branch: dom.editBranch.value.trim() || 'main',
                rootDirectory: dom.editRootDir.value.trim(),
                buildCommand: dom.editBuildCommand.value.trim(),
                publishDirectory: dom.editPublishDir.value.trim() || '.'
            }
        }, dom.editBuildFeedback, dom.saveBuildSettingsBtn);
    });

    dom.saveDeploySettingsBtn?.addEventListener('click', () => {
        const healthCheckVal = (
            dom.editHealthCheckPath?.value ||
            document.getElementById('editHealthCheckPath')?.value ||
            '/'
        ).trim() || '/';

        saveProjectPatch({
            deploy: {
                preDeployCommand: dom.editPreDeployCommand.value.trim(),
                startCommand: dom.editStartCommand.value.trim(),
                healthCheckPath: healthCheckVal
            },
            networking: {
                internalPort: Number(dom.editInternalPort.value) || 3000,
                customDomain: dom.editCustomDomain.value.trim().toLowerCase()
            }
        }, dom.editDeployFeedback, dom.saveDeploySettingsBtn);
    });

    dom.envModeKvBtn?.addEventListener('click', () => setEnvEditorMode('kv'));
    dom.envModeRawBtn?.addEventListener('click', () => setEnvEditorMode('raw'));

    dom.editAddEnvBtn?.addEventListener('click', () => {
        dom.editEnvList.appendChild(createEditEnvRow('', ''));
    });

    dom.editEnvList?.addEventListener('click', (e) => {
        if (e.target.classList.contains('btn-icon-remove')) {
            e.target.closest('.env-row')?.remove();
        }
    });

    dom.saveEnvSettingsBtn?.addEventListener('click', () => {
        saveProjectPatch(
            { environment: collectEditedEnvVars() },
            dom.editEnvFeedback,
            dom.saveEnvSettingsBtn
        );
    });
}