function errorHandler(err, req, res, next) {
    console.error(`[ERROR] ${new Date().toISOString()} - ${err.message}`);
    res.status(err.statusCode || 500).json({
        success: false,
        error: err.message || 'Gabim i brendshëm i serverit gjatë procesimit.'
    });
}

module.exports = { errorHandler };