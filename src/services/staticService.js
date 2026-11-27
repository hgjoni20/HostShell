const fs = require('fs');
const path = require('path');
const express = require('express');
const {
    normalizeServiceName,
    resolveSafeStaticDir
} = require('./caddyService');

const staticPreviewHandlers = new Map();

function getStaticPreviewMiddleware(serviceName) {
    const safeName = normalizeServiceName(serviceName);
    const staticDir = resolveSafeStaticDir(safeName);

    let middleware = staticPreviewHandlers.get(safeName);
    if (!middleware) {
        middleware = express.static(staticDir, {
            dotfiles: 'deny',
            index: ['index.html'],
            fallthrough: true
        });
        staticPreviewHandlers.set(safeName, middleware);
    }
    return middleware;
}

function clearStaticPreviewCache(serviceName) {
    staticPreviewHandlers.delete(normalizeServiceName(serviceName));
}

function resolveSafePublishDir(baseDir, publishDirectory) {
    const rootReal = fs.realpathSync(baseDir);
    const cleaned = String(publishDirectory || '.').trim() || '.';

    if (
        cleaned.startsWith('/') ||
        cleaned.includes('\\') ||
        cleaned.split('/').includes('..') ||
        cleaned.includes('..')
    ) {
        throw new Error('Invalid publishDirectory path.');
    }

    const candidate = path.resolve(rootReal, cleaned);
    if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) {
        throw new Error('publishDirectory escapes build directory.');
    }

    if (!fs.existsSync(candidate)) {
        throw new Error(`Publish directory "${cleaned}" does not exist.`);
    }

    const targetReal = fs.realpathSync(candidate);
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
        throw new Error('publishDirectory resolves outside build directory via symlink.');
    }

    const stat = fs.statSync(targetReal);
    if (!stat.isDirectory()) {
        throw new Error('publishDirectory is not a directory.');
    }

    return targetReal;
}

async function stageStaticFiles(sourceRoot, destRoot) {
    await fs.promises.rm(destRoot, { recursive: true, force: true });
    await fs.promises.mkdir(destRoot, { recursive: true });

    async function copyRecursive(currentSrc, currentDest) {
        const entries = await fs.promises.readdir(currentSrc, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isSymbolicLink()) {
                continue;
            }
            const srcPath = path.join(currentSrc, entry.name);
            const destPath = path.join(currentDest, entry.name);

            if (entry.isDirectory()) {
                await fs.promises.mkdir(destPath, { recursive: true });
                await copyRecursive(srcPath, destPath);
            } else if (entry.isFile()) {
                await fs.promises.copyFile(srcPath, destPath);
            }
        }
    }

    await copyRecursive(sourceRoot, destRoot);
}

module.exports = {
    getStaticPreviewMiddleware,
    clearStaticPreviewCache,
    resolveSafePublishDir,
    stageStaticFiles
};