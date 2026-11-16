function validateServicePayload(req, res, next) {
    const { general, build, deploy, networking } = req.body;

    if (!general || !build || !deploy || !networking) {
        return res.status(400).json({ error: 'Struktura e të dhënave (payload) është e paplotë.' });
    }

    // 1. Validimi strikt i emrit të shërbimit (vetëm shkronja të vogla, numra dhe viza -)
    const slugRegex = /^[a-z0-9]([a-z0-9-]{0,48}[a-z0-9])?$/;
    if (!general.name || !slugRegex.test(general.name)) {
        return res.status(400).json({
            error: 'Emri i shërbimit duhet të përmbajë vetëm shkronja të vogla (a-z), numra dhe viza (-).'
        });
    }

    // 2. Validimi i URL-së së Git Repository (vetëm HTTPS ose SSH e pastër, pa karaktere shell)
    const repoRegex = /^(https:\/\/|git@)[a-zA-Z0-9._\-:/]+(\.git)?$/;
    if (!build.repoUrl || !repoRegex.test(build.repoUrl)) {
        return res.status(400).json({ error: 'URL e Git Repository nuk është e vlefshme.' });
    }

    // 3. Validimi i Root Directory (ndalon daljen jashtë dosjes me '..')
    if (build.rootDirectory && (build.rootDirectory.includes('..') || build.rootDirectory.startsWith('/'))) {
        return res.status(400).json({ error: 'Root Directory nuk mund të përmbajë ".." ose të fillojë me "/".' });
    }

    // 4. Validimi i Portës
    const port = Number(networking.internalPort);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        return res.status(400).json({ error: 'Porta e brendshme duhet të jetë mes 1024 dhe 65535.' });
    }

    // 5. Validimi i Start Command
    if (!deploy.startCommand || deploy.startCommand.trim().length === 0) {
        return res.status(400).json({ error: 'Start Command është e detyrueshme.' });
    }

    next();
}

module.exports = { validateServicePayload };