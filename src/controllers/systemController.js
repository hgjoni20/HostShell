'use strict';

const { getVersionInfo } = require('../services/versionService');

async function systemVersion(req, res) {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const info = await getVersionInfo({ refresh });

    return res.status(200).json({
        success: true,
        ...info
    });
}

module.exports = {
    systemVersion
};