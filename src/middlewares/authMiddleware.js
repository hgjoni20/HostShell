const {
    SESSION_COOKIE_NAME,
    parseCookies,
    resolveSessionUser
} = require('../services/authService');

function requireAuth(req, res, next) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    const user = resolveSessionUser(token);

    if (!user) {
        return res.status(401).json({
            success: false,
            error: 'Authentication required.'
        });
    }

    req.user = user;
    req.sessionToken = token;
    next();
}

module.exports = { requireAuth };