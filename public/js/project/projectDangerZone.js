import { state } from '../state.js';
import { parseJsonSafe, handleUnauthorized } from '../api.js';
import {
    SERVICE_SLUG_REGEX,
    dom,
    ctx,
    showDetailAction,
    clearDetailAction,
    resetRenameControls,
    getActiveProjectObj
} from './projectContext.js';
import { syncDetailHeader } from './projectHeader.js';
import { populateSettingsForm } from './projectSettings.js';

async function checkRenameAvailability(candidate, seq) {
    try {
        const res = await fetch(
            `/api/services/check-name?name=${encodeURIComponent(candidate)}`,
            { credentials: 'same-origin' }
        );
        if (seq !== ctx.renameCheckSeq) return;
        if (handleUnauthorized(res)) return;

        const data = await parseJsonSafe(res);
        if (seq !== ctx.renameCheckSeq) return;

        if (!res.ok) {
            ctx.renameNameAvailable = false;
            if (dom.saveProjectNameBtn) dom.saveProjectNameBtn.disabled = true;
            if (dom.editProjectNameStatus) dom.editProjectNameStatus.textContent = '';
            if (dom.errEditProjectName) dom.errEditProjectName.textContent = data.error || 'Could not validate name.';
            return;
        }

        if (data.available) {
            ctx.renameNameAvailable = true;
            if (dom.saveProjectNameBtn) dom.saveProjectNameBtn.disabled = false;
            if (dom.editProjectNameStatus) dom.editProjectNameStatus.textContent = `✓ "${candidate}" is available`;
            if (dom.errEditProjectName) dom.errEditProjectName.textContent = '';
        } else {
            ctx.renameNameAvailable = false;
            if (dom.saveProjectNameBtn) dom.saveProjectNameBtn.disabled = true;
            if (dom.editProjectNameStatus) dom.editProjectNameStatus.textContent = '';
            if (dom.errEditProjectName) dom.errEditProjectName.textContent = data.reason || `"${candidate}" is already taken.`;
        }
    } catch (err) {
        if (seq !== ctx.renameCheckSeq) return;
        ctx.renameNameAvailable = false;
        if (dom.saveProjectNameBtn) dom.saveProjectNameBtn.disabled = true;
        if (dom.editProjectNameStatus) dom.editProjectNameStatus.textContent = '';
        if (dom.errEditProjectName) dom.errEditProjectName.textContent = `Validation error: ${err.message}`;
    }
}

async function handleProjectRename() {
    const oldName = state.activeDetailProject;
    const newName = String(dom.editProjectNameInput?.value || '').trim().toLowerCase();

    if (!oldName || !newName || oldName === newName || !ctx.renameNameAvailable) return;
    if (!SERVICE_SLUG_REGEX.test(newName)) {
        if (dom.errEditProjectName) dom.errEditProjectName.textContent = 'Use 2–50 lowercase letters, digits, or hyphens.';
        return;
    }

    if (dom.saveProjectNameBtn) {
        dom.saveProjectNameBtn.disabled = true;
        dom.saveProjectNameBtn.textContent = 'Renaming...';
    }
    if (dom.errEditProjectName) dom.errEditProjectName.textContent = '';
    if (dom.editProjectNameStatus) dom.editProjectNameStatus.textContent = 'Applying rename...';
    clearDetailAction();

    try {
        const res = await fetch(
            `/api/services/${encodeURIComponent(oldName)}/rename`,
            {
                method: 'PATCH',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ newName })
            }
        );
        if (handleUnauthorized(res)) return;
        const data = await parseJsonSafe(res);

        if (!res.ok) {
            const msg = data.error || `Rename failed (HTTP ${res.status}).`;
            if (dom.errEditProjectName) dom.errEditProjectName.textContent = msg;
            if (dom.editProjectNameStatus) dom.editProjectNameStatus.textContent = '';
            showDetailAction(msg, true);
            return;
        }

        const finalName = data.newName || newName;
        state.activeDetailProject = finalName;
        ctx.callbacks.navigateTo('projectDetail', `Project · ${finalName}`);

        if (dom.deleteConfirmInput) dom.deleteConfirmInput.value = '';
        if (dom.detailDeleteBtn) dom.detailDeleteBtn.disabled = true;

        showDetailAction(data.message || `Project renamed to "${finalName}".`, false);
        await ctx.callbacks.fetchProjects();

        const updatedSrv = getActiveProjectObj();
        if (updatedSrv) {
            syncDetailHeader(updatedSrv);
            populateSettingsForm(updatedSrv);
        } else {
            resetRenameControls(finalName);
        }
    } catch (err) {
        const msg = `Rename error: ${err.message}`;
        if (dom.errEditProjectName) dom.errEditProjectName.textContent = msg;
        if (dom.editProjectNameStatus) dom.editProjectNameStatus.textContent = '';
        showDetailAction(msg, true);
    } finally {
        if (dom.saveProjectNameBtn) {
            dom.saveProjectNameBtn.textContent = 'Rename';
            const currentVal = String(dom.editProjectNameInput?.value || '').trim().toLowerCase();
            dom.saveProjectNameBtn.disabled = !ctx.renameNameAvailable || currentVal === state.activeDetailProject;
        }
    }
}

async function handleDatabaseExport() {
    if (!state.activeDetailProject) return;
    dom.detailExportDbBtn.disabled = true;
    dom.detailDbFeedback.textContent = 'Checking for database backup...';
    try {
        const url = `/api/services/${encodeURIComponent(state.activeDetailProject)}/database/download`;
        const res = await fetch(url, { credentials: 'same-origin' });
        if (handleUnauthorized(res)) return;
        if (!res.ok) {
            const data = await parseJsonSafe(res);
            dom.detailDbFeedback.textContent = res.status === 404
                ? 'No downloadable database found for this project.'
                : (data.error || `Export failed (HTTP ${res.status}).`);
            return;
        }
        const blob = await res.blob();
        const downloadUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = downloadUrl;
        a.download = `${state.activeDetailProject}-backup.db`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(downloadUrl);
        dom.detailDbFeedback.textContent = 'Database backup downloaded.';
    } catch (err) {
        dom.detailDbFeedback.textContent = `Download error: ${err.message}`;
    } finally {
        dom.detailExportDbBtn.disabled = false;
    }
}

export function bindDangerZoneEvents({ onCloseDetail = () => {} } = {}) {
    // Project Rename live validation + submit
    dom.editProjectNameInput?.addEventListener('input', () => {
        if (ctx.renameCheckTimer) {
            clearTimeout(ctx.renameCheckTimer);
            ctx.renameCheckTimer = null;
        }
        const seq = ++ctx.renameCheckSeq;
        ctx.renameNameAvailable = false;
        if (dom.saveProjectNameBtn) dom.saveProjectNameBtn.disabled = true;

        const candidate = dom.editProjectNameInput.value.trim().toLowerCase();
        if (!candidate || candidate === state.activeDetailProject) {
            if (dom.editProjectNameStatus) dom.editProjectNameStatus.textContent = '';
            if (dom.errEditProjectName) dom.errEditProjectName.textContent = '';
            return;
        }

        if (!SERVICE_SLUG_REGEX.test(candidate)) {
            if (dom.editProjectNameStatus) dom.editProjectNameStatus.textContent = '';
            if (dom.errEditProjectName) dom.errEditProjectName.textContent = 'Use 2–50 lowercase letters, digits, or hyphens.';
            return;
        }

        if (dom.errEditProjectName) dom.errEditProjectName.textContent = '';
        if (dom.editProjectNameStatus) dom.editProjectNameStatus.textContent = 'Checking availability...';

        ctx.renameCheckTimer = setTimeout(() => {
            checkRenameAvailability(candidate, seq);
        }, 350);
    });

    dom.saveProjectNameBtn?.addEventListener('click', handleProjectRename);

    // Database Backup Export
    dom.detailExportDbBtn.addEventListener('click', handleDatabaseExport);

    // Delete project
    dom.deleteConfirmInput.addEventListener('input', () => {
        dom.errDeleteConfirm.textContent = '';
        dom.detailDeleteBtn.disabled = dom.deleteConfirmInput.value.trim() !== state.activeDetailProject;
    });

    dom.detailDeleteBtn.addEventListener('click', async () => {
        if (!state.activeDetailProject) return;
        if (dom.deleteConfirmInput.value.trim() !== state.activeDetailProject) {
            dom.errDeleteConfirm.textContent = `Type "${state.activeDetailProject}" exactly to confirm deletion.`;
            return;
        }

        dom.detailDeleteBtn.disabled = true;
        dom.errDeleteConfirm.textContent = '';
        try {
            const res = await fetch(`/api/services/${encodeURIComponent(state.activeDetailProject)}`, {
                method: 'DELETE',
                credentials: 'same-origin'
            });
            if (handleUnauthorized(res)) return;
            const data = await parseJsonSafe(res);
            if (!res.ok) {
                dom.errDeleteConfirm.textContent = data.error || 'Failed to delete project.';
                dom.detailDeleteBtn.disabled = false;
                return;
            }

            onCloseDetail();
            await ctx.callbacks.fetchProjects();
        } catch (err) {
            dom.errDeleteConfirm.textContent = `Network error: ${err.message}`;
            dom.detailDeleteBtn.disabled = false;
        }
    });
}