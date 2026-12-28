const accountBar = document.getElementById('userAccountBar');
const accountBtn = document.getElementById('openUserSettingsBtn');
const accountDropdown = document.getElementById('userAccountDropdown');

const engineWrap = document.querySelector('.engine-indicator-wrap');
const engineBtn = document.getElementById('engineStatusPill');
const enginePopover = document.getElementById('engineStatusPopover');
const engineText = document.getElementById('engineStatusText');

export function closeHeaderMenus() {
    accountDropdown?.classList.add('hidden');
    accountBtn?.setAttribute('aria-expanded', 'false');
    enginePopover?.classList.add('hidden');
    engineBtn?.setAttribute('aria-expanded', 'false');
}

export function setEngineIndicator(isOnline) {
    if (!engineBtn || !engineText) return;
    const online = Boolean(isOnline);
    const label = online ? 'Engine Online' : 'Engine Failed';
    engineBtn.classList.toggle('is-online', online);
    engineBtn.setAttribute('aria-label', label);
    engineBtn.setAttribute('title', label);
    engineText.textContent = label;
}

export function initHeaderControls() {
    accountBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = accountDropdown && !accountDropdown.classList.contains('hidden');
        closeHeaderMenus();
        if (!isOpen && accountDropdown) {
            accountDropdown.classList.remove('hidden');
            accountBtn.setAttribute('aria-expanded', 'true');
        }
    });

    engineBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = enginePopover && !enginePopover.classList.contains('hidden');
        closeHeaderMenus();
        if (!isOpen && enginePopover) {
            enginePopover.classList.remove('hidden');
            engineBtn.setAttribute('aria-expanded', 'true');
        }
    });

    document.addEventListener('pointerdown', (e) => {
        const insideAccount = accountBar?.contains(e.target);
        const insideEngine = engineWrap?.contains(e.target);
        if (!insideAccount && !insideEngine) {
            closeHeaderMenus();
        }
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeHeaderMenus();
        }
    });
}