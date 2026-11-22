function errorHandler(err, req, res, next) {
    console.error(`[ERROR] ${new Date().toISOString()} ${req.method} ${req.originalUrl} - ${err.message}`);

    if (err.type === 'entity.parse.failed') {
        return res.status(400).json({
            success: false,
            error: 'Invalid JSON request body.'
        });
    }

    const statusCode = Number(err.statusCode || err.status) || 500;
    const isClientError = statusCode >= 400 && statusCode < 500;

    res.status(statusCode).json({
        success: false,
        error: isClientError && err.message ? err.message : 'Internal server error.'
    });
}

module.exports = { errorHandler };