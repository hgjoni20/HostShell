document.addEventListener('DOMContentLoaded', () => {
    const serviceNameInput = document.getElementById('serviceName');
    const previewUrl = document.getElementById('previewUrl');
    const rootDirInput = document.getElementById('rootDir');
    const prefixes = [
        document.getElementById('buildPrefix'),
        document.getElementById('preDeployPrefix'),
        document.getElementById('startPrefix')
    ];

    // 1. Përditësimi dinamik i URL-së së nëndomenit ndërsa shkruan emrin e shërbimit
    serviceNameInput.addEventListener('input', (e) => {
        const cleanSlug = e.target.value
            .toLowerCase()
            .trim()
            .replace(/[^a-z0-9-]/g, '-')
            .replace(/-+/g, '-');
        
        const finalName = cleanSlug || 'app-name';
        previewUrl.textContent = `http://${finalName}.192.168.1.21.nip.io`;
    });

    // 2. Përditësimi dinamik i prefiksit të terminalit (p.sh. "backend/ $") kur vendoset Root Directory
    rootDirInput.addEventListener('input', (e) => {
        const dir = e.target.value.trim().replace(/^\/+|\/+$/g, '');
        const label = dir ? `${dir}/ $` : './ $';
        prefixes.forEach(el => {
            if (el) el.textContent = label;
        });
    });

    // 3. Menaxhimi dinamik i Environment Variables (.env)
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

    // 4. Ndryshimi i tekstit te Toggle Switches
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

    // 5. ScrollSpy për menunë e djathtë (Navigimi aktiv)
    const sections = document.querySelectorAll('section.panel[id]');
    const navLinks = document.querySelectorAll('.nav-link');

    window.addEventListener('scroll', () => {
        let currentId = '';
        sections.forEach(section => {
            const sectionTop = section.offsetTop - 120;
            if (window.scrollY >= sectionTop) {
                currentId = section.getAttribute('id');
            }
        });

        navLinks.forEach(link => {
            link.classList.remove('active');
            if (link.getAttribute('href') === `#${currentId}`) {
                link.classList.add('active');
            }
        });
    });

    // 6. Mbledhja e të gjitha të dhënave të formës (Frontend Preview pa Backend)
    const form = document.getElementById('paas-deploy-form');
    const payloadBox = document.getElementById('payload-preview-box');
    const payloadJson = document.getElementById('payload-json');

    form.addEventListener('submit', (e) => {
        e.preventDefault();

        // Mblidh variablat e mjedisit
        const envVars = {};
        document.querySelectorAll('.env-row').forEach(row => {
            const key = row.querySelector('.env-key').value.trim();
            const val = row.querySelector('.env-val').value.trim();
            if (key) envVars[key] = val;
        });

        const deploymentConfig = {
            general: {
                name: serviceNameInput.value.trim(),
                computePlan: document.getElementById('computePlan').value
            },
            build: {
                repoUrl: document.getElementById('repoUrl').value.trim(),
                branch: document.getElementById('branch').value.trim(),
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

        payloadJson.textContent = JSON.stringify(deploymentConfig, null, 2);
        payloadBox.classList.remove('hidden');
        payloadBox.scrollIntoView({ behavior: 'smooth' });
    });
});