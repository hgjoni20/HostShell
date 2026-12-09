import { escapeHtml } from '../utils.js';
import { dom, setFieldError } from './wizardContext.js';

export function createEnvRowElement(key = '', val = '') {
    const row = document.createElement('div');
    row.className = 'env-row';
    row.innerHTML = `
        <input type="text" placeholder="KEY (e.g. DATABASE_URL)" class="env-key" value="${escapeHtml(key)}" maxlength="128" autocomplete="off">
        <input type="text" placeholder="VALUE" class="env-val" value="${escapeHtml(val)}" autocomplete="off">
        <button type="button" class="btn-icon-remove" title="Remove">✕</button>
    `;
    return row;
}

export function getEnvRowsArray() {
    if (!dom.envListEl) return [];
    const list = [];
    dom.envListEl.querySelectorAll('.env-row').forEach((row) => {
        const key = row.querySelector('.env-key')?.value.trim() || '';
        const val = row.querySelector('.env-val')?.value.trim() || '';
        if (key || val) {
            list.push({ key, val });
        }
    });
    return list;
}

export function setEnvRowsArray(entries = []) {
    if (!dom.envListEl) return;
    dom.envListEl.innerHTML = '';
    if (!Array.isArray(entries) || entries.length === 0) {
        dom.envListEl.appendChild(createEnvRowElement('NODE_ENV', 'production'));
        return;
    }
    entries.forEach(({ key, val }) => {
        dom.envListEl.appendChild(createEnvRowElement(key || '', val || ''));
    });
}

export function parseBulkEnvText(rawText) {
    const parsed = [];
    String(rawText || '').split(/\r?\n/).forEach((line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return;
        const cleanLine = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
        const eqIdx = cleanLine.indexOf('=');
        if (eqIdx === -1) return;
        const key = cleanLine.slice(0, eqIdx).trim();
        let val = cleanLine.slice(eqIdx + 1).trim();
        if (
            (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
            (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
        ) {
            val = val.slice(1, -1);
        }
        if (key) parsed.push({ key, val });
    });
    return parsed;
}

export function bindEnvEvents({ onDirty = () => {} } = {}) {
    dom.addEnvBtn?.addEventListener('click', () => {
        dom.envListEl.appendChild(createEnvRowElement('', ''));
        onDirty();
    });

    dom.envListEl?.addEventListener('click', (e) => {
        if (e.target.classList.contains('btn-icon-remove')) {
            e.target.closest('.env-row')?.remove();
            setFieldError('environment', '');
            onDirty();
        }
    });

    dom.envListEl?.addEventListener('input', () => {
        setFieldError('environment', '');
        onDirty();
    });

    dom.toggleBulkEnvBtn?.addEventListener('click', () => {
        dom.bulkEnvPanel?.classList.toggle('hidden');
        if (!dom.bulkEnvPanel?.classList.contains('hidden')) {
            dom.bulkEnvTextarea?.focus();
        }
    });

    dom.cancelBulkEnvBtn?.addEventListener('click', () => {
        dom.bulkEnvPanel?.classList.add('hidden');
        if (dom.bulkEnvTextarea) dom.bulkEnvTextarea.value = '';
    });

    dom.applyBulkEnvBtn?.addEventListener('click', () => {
        const imported = parseBulkEnvText(dom.bulkEnvTextarea?.value || '');
        if (!imported.length) {
            dom.bulkEnvPanel?.classList.add('hidden');
            return;
        }

        dom.envListEl.querySelectorAll('.env-row').forEach((row) => {
            const k = row.querySelector('.env-key')?.value.trim();
            const v = row.querySelector('.env-val')?.value.trim();
            if (!k && !v) row.remove();
        });

        imported.forEach(({ key, val }) => {
            dom.envListEl.appendChild(createEnvRowElement(key, val));
        });

        if (dom.bulkEnvTextarea) dom.bulkEnvTextarea.value = '';
        dom.bulkEnvPanel?.classList.add('hidden');
        setFieldError('environment', '');
        onDirty();
    });
}