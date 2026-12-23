const fs = require('fs');
const path = require('path');
const {
    SERVICE_SLUG_REGEX,
    DEFAULT_CONTAINER_UID,
    DEFAULT_CONTAINER_GID,
    SQLITE_DATA_DIR,
    SQLITE_CONTAINER_DIR
} = require('./config');

const IGNORED_SCAN_DIRS = new Set([
    'node_modules',
    '.git',
    'dist',
    'build',
    'coverage',
    '.next',
    '.nuxt',
    'vendor',
    '__pycache__'
]);

const CODE_FILE_EXTS = new Set([
    '.js', '.cjs', '.mjs', '.ts', '.jsx', '.tsx',
    '.py', '.json', '.html', '.css', '.ejs', '.pug', '.hbs', '.sh'
]);

const SOURCE_SCAN_EXTS = new Set(['.js', '.cjs', '.mjs', '.ts', '.py']);
const SQLITE_FILE_EXTS = new Set(['.db', '.sqlite', '.sqlite3']);
const MAX_SCAN_FILE_BYTES = 256 * 1024;

function resolveContainerOwnerIds() {
    const rawUid = process.env.SQLITE_UID;
    const rawGid = process.env.SQLITE_GID;
    const uid = rawUid !== undefined && String(rawUid).trim() !== ''
        ? Number(rawUid)
        : DEFAULT_CONTAINER_UID;
    const gid = rawGid !== undefined && String(rawGid).trim() !== ''
        ? Number(rawGid)
        : DEFAULT_CONTAINER_GID;

    return {
        uid: Number.isInteger(uid) && uid >= 0 ? uid : DEFAULT_CONTAINER_UID,
        gid: Number.isInteger(gid) && gid >= 0 ? gid : DEFAULT_CONTAINER_GID
    };
}

function ensureModeIfNeeded(targetPath, expectedMode) {
    const stat = fs.statSync(targetPath);
    if ((stat.mode & 0o7777) !== expectedMode) {
        fs.chmodSync(targetPath, expectedMode);
    }
}

function ensureOwnerIfNeeded(targetPath, uid, gid) {
    const stat = fs.statSync(targetPath);
    if (stat.uid !== uid || stat.gid !== gid) {
        fs.chownSync(targetPath, uid, gid);
    }
}

function applySqliteOwnershipAndModes(hostDir, hostFilePath) {
    if (!hostDir || !fs.existsSync(hostDir)) {
        return;
    }

    const candidateFiles = [];
    if (hostFilePath) {
        candidateFiles.push(
            hostFilePath,
            `${hostFilePath}-wal`,
            `${hostFilePath}-shm`,
            `${hostFilePath}-journal`
        );
    }

    const { uid, gid } = resolveContainerOwnerIds();
    // When container UID (e.g. 1000) differs from HostShell service GID (e.g. 987),
    // grant group rwx + setgid (02770) so both the container and HostShell backups/cleanup work seamlessly.
    const dirMode = uid !== gid ? 0o2770 : 0o750;

    try {
        ensureOwnerIfNeeded(hostDir, uid, gid);
        for (const filePath of candidateFiles) {
            if (fs.existsSync(filePath)) {
                ensureOwnerIfNeeded(filePath, uid, gid);
            }
        }
    } catch (err) {
        const currentUid = typeof process.getuid === 'function' ? process.getuid() : -1;
        if (currentUid !== uid) {
            throw new Error(
                `Unable to assign SQLite storage ownership (${uid}:${gid}) on "${hostDir}": ${err.message}. Run HostShell with CAP_CHOWN/root or match SQLITE_UID=${currentUid}.`
            );
        }
    }

    // Apply modes after chown so setgid bit (02770) is preserved
    ensureModeIfNeeded(hostDir, dirMode);
    for (const filePath of candidateFiles) {
        if (fs.existsSync(filePath)) {
            ensureModeIfNeeded(filePath, 0o660);
        }
    }
}

function resolveSafeSqliteServiceDir(serviceName) {
    if (!SERVICE_SLUG_REGEX.test(String(serviceName || ''))) {
        throw new Error(`Invalid service name for SQLite storage: "${serviceName}".`);
    }

    const targetDir = path.resolve(SQLITE_DATA_DIR, serviceName);
    const relative = path.relative(SQLITE_DATA_DIR, targetDir);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error('Unsafe SQLite directory path detected.');
    }

    return targetDir;
}

function ensureServicePersistentStorageDir(serviceName, baseDir = SQLITE_DATA_DIR) {
    if (!SERVICE_SLUG_REGEX.test(String(serviceName || ''))) {
        throw new Error(`Invalid service name for persistent storage: "${serviceName}".`);
    }

    const resolvedBase = path.resolve(baseDir);
    if (!fs.existsSync(resolvedBase)) {
        fs.mkdirSync(resolvedBase, { recursive: true, mode: 0o700 });
        fs.chmodSync(resolvedBase, 0o700);
    }

    const hostDir = path.resolve(resolvedBase, serviceName);
    const rel = path.relative(resolvedBase, hostDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error('Unsafe persistent storage directory path detected.');
    }

    fs.mkdirSync(hostDir, { recursive: true, mode: 0o750 });
    applySqliteOwnershipAndModes(hostDir, null);

    return {
        hostDir,
        containerDir: SQLITE_CONTAINER_DIR
    };
}

function normalizeHardcodedAppRelativePath(rawCandidate, buildDir, sourceFileDir) {
    if (!rawCandidate || typeof rawCandidate !== 'string') return null;
    const trimmed = rawCandidate.trim();
    if (!trimmed || trimmed.includes('\0') || trimmed === ':memory:') return null;
    if (/^(https?|postgresql|postgres|mysql|file):\/\//i.test(trimmed)) return null;

    const ext = path.extname(trimmed).toLowerCase();
    if (!SQLITE_FILE_EXTS.has(ext)) return null;

    // Already targeting the persistent /data volume
    if (trimmed === SQLITE_CONTAINER_DIR || trimmed.startsWith(`${SQLITE_CONTAINER_DIR}/`)) {
        return null;
    }

    const absBuildDir = path.resolve(buildDir);
    let resolvedTarget;

    if (trimmed.startsWith('/app/')) {
        resolvedTarget = path.resolve(absBuildDir, trimmed.slice('/app/'.length));
    } else if (path.isAbsolute(trimmed)) {
        // Reject absolute paths outside /app and /data (preserves SQLITE_CANTOPEN sandbox)
        return null;
    } else {
        const baseForRelative = sourceFileDir || absBuildDir;
        resolvedTarget = path.resolve(baseForRelative, trimmed);
    }

    const rel = path.relative(absBuildDir, resolvedTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return null;
    }

    return rel.split(path.sep).join('/');
}

function detectHardcodedSqlitePaths(buildDir) {
    const absBuildDir = path.resolve(buildDir);
    if (!fs.existsSync(absBuildDir)) return [];

    const found = new Set();

    function walk(currentDir, depth) {
        if (depth > 6) return;
        let entries;
        try {
            entries = fs.readdirSync(currentDir, { withFileTypes: true });
        } catch (_) {
            return;
        }

        for (const entry of entries) {
            if (IGNORED_SCAN_DIRS.has(entry.name)) continue;
            const fullPath = path.join(currentDir, entry.name);

            if (entry.isDirectory()) {
                walk(fullPath, depth + 1);
                continue;
            }

            if (!entry.isFile()) continue;

            const ext = path.extname(entry.name).toLowerCase();
            if (SQLITE_FILE_EXTS.has(ext)) {
                const rel = path.relative(absBuildDir, fullPath).split(path.sep).join('/');
                if (rel && !rel.startsWith('..')) {
                    found.add(rel);
                }
                continue;
            }

            if (!SOURCE_SCAN_EXTS.has(ext)) continue;

            let stat;
            try {
                stat = fs.statSync(fullPath);
            } catch (_) {
                continue;
            }
            if (stat.size > MAX_SCAN_FILE_BYTES) continue;

            let content;
            try {
                content = fs.readFileSync(fullPath, 'utf8');
            } catch (_) {
                continue;
            }

            // Strip JS/C-style comments before scanning
            const stripped = content
                .replace(/\/\*[\s\S]*?\*\//g, ' ')
                .replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1 ');

            // 1. Detect path.join(__dirname, ...) / path.resolve(__dirname, ...)
            const pathCallRegex = /path\.(?:join|resolve)\s*\(\s*__dirname\s*,([^)]+)\)/g;
            const masked = stripped.replace(pathCallRegex, (match, argsStr) => {
                const segments = [];
                const litRegex = /['"`]([^'"`\r\n${}]+)['"`]/g;
                let lit;
                while ((lit = litRegex.exec(argsStr)) !== null) {
                    segments.push(lit[1]);
                }
                if (segments.length > 0) {
                    const combined = segments.join('/');
                    const normalized = normalizeHardcodedAppRelativePath(
                        combined,
                        absBuildDir,
                        path.dirname(fullPath)
                    );
                    if (normalized) found.add(normalized);
                }
                return ' ';
            });

            // 2. Detect standalone string literals ending in .db / .sqlite / .sqlite3
            const literalRegex = /['"`]([^'"`\r\n${}*?<>|]+\.(?:db|sqlite|sqlite3))['"`]/gi;
            let litMatch;
            while ((litMatch = literalRegex.exec(masked)) !== null) {
                const candidate = litMatch[1];
                const normalized = normalizeHardcodedAppRelativePath(
                    candidate,
                    absBuildDir,
                    absBuildDir
                );
                if (normalized) found.add(normalized);
            }
        }
    }

    walk(absBuildDir, 0);
    return Array.from(found).sort();
}

function isPureDataDirectory(absDir) {
    if (!fs.existsSync(absDir)) {
        return true;
    }

    let entries;
    try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (_) {
        return false;
    }

    for (const entry of entries) {
        if (entry.isDirectory()) {
            if (!isPureDataDirectory(path.join(absDir, entry.name))) {
                return false;
            }
            continue;
        }
        const ext = path.extname(entry.name).toLowerCase();
        if (CODE_FILE_EXTS.has(ext)) {
            return false;
        }
    }

    return true;
}

function prepareHardcodedSqlitePersistence(serviceName, buildDir, options = {}) {
    const baseDir = options.baseDir || SQLITE_DATA_DIR;
    const baseMount = ensureServicePersistentStorageDir(serviceName, baseDir);
    const absBuildDir = path.resolve(buildDir);

    const detected = detectHardcodedSqlitePaths(absBuildDir);
    const explicit = Array.isArray(options.explicitPaths)
        ? options.explicitPaths
              .map((p) => normalizeHardcodedAppRelativePath(p, absBuildDir, absBuildDir))
              .filter(Boolean)
        : [];

    const allRelPaths = Array.from(new Set([...detected, ...explicit])).sort();
    const managedSqliteContainerPath = options.managedSqliteContainerPath || null;
    const extraBindsMap = new Map();
    const symlinks = [];

    for (const relFilePath of allRelPaths) {
        const relDir = path.posix.dirname(relFilePath);
        const fileName = path.posix.basename(relFilePath);
        const buildFilePath = path.join(absBuildDir, ...relFilePath.split('/'));

        // If the service has a managed/imported SQLite file, link the hardcoded path directly to it
        if (managedSqliteContainerPath) {
            if (fs.existsSync(buildFilePath)) {
                fs.rmSync(buildFilePath, { force: true });
            }
            fs.mkdirSync(path.dirname(buildFilePath), { recursive: true });
            fs.symlinkSync(managedSqliteContainerPath, buildFilePath);

            symlinks.push({
                hostFilePath: path.join(baseMount.hostDir, path.basename(managedSqliteContainerPath)),
                containerLinkPath: `/app/${relFilePath}`,
                containerTargetPath: managedSqliteContainerPath,
                mode: 'symlink-managed',
                relativeFilePath: relFilePath
            });
            continue;
        }

        const canMountDirDirectly =
            relDir !== '.' &&
            !relDir.startsWith('..') &&
            isPureDataDirectory(path.join(absBuildDir, ...relDir.split('/')));

        if (canMountDirDirectly) {
            const hostMountDir = path.join(baseMount.hostDir, 'mounts', ...relDir.split('/'));
            fs.mkdirSync(hostMountDir, { recursive: true, mode: 0o750 });

            const hostFilePath = path.join(hostMountDir, fileName);
            if (fs.existsSync(buildFilePath) && !fs.lstatSync(buildFilePath).isSymbolicLink()) {
                if (!fs.existsSync(hostFilePath)) {
                    fs.copyFileSync(buildFilePath, hostFilePath);
                }
                fs.rmSync(buildFilePath, { force: true });
            }

            applySqliteOwnershipAndModes(hostMountDir, fs.existsSync(hostFilePath) ? hostFilePath : null);

            const containerDir = `/app/${relDir}`;
            if (!extraBindsMap.has(containerDir)) {
                extraBindsMap.set(containerDir, {
                    hostDir: hostMountDir,
                    containerDir,
                    mode: 'bind',
                    relativeFilePath: relFilePath
                });
            }
        } else {
            const safeSub = relDir === '.' ? 'root' : relDir.replace(/[^a-zA-Z0-9._/-]/g, '_');
            const hostAutoDir = path.join(baseMount.hostDir, 'auto', ...safeSub.split('/'));
            fs.mkdirSync(hostAutoDir, { recursive: true, mode: 0o750 });

            const hostTargetFile = path.join(hostAutoDir, fileName);
            const containerTargetFile = `${SQLITE_CONTAINER_DIR}/auto/${safeSub}/${fileName}`;

            if (fs.existsSync(buildFilePath)) {
                const stat = fs.lstatSync(buildFilePath);
                if (!stat.isSymbolicLink() && !fs.existsSync(hostTargetFile)) {
                    fs.copyFileSync(buildFilePath, hostTargetFile);
                }
                fs.rmSync(buildFilePath, { force: true });
            }

            applySqliteOwnershipAndModes(
                hostAutoDir,
                fs.existsSync(hostTargetFile) ? hostTargetFile : null
            );

            fs.mkdirSync(path.dirname(buildFilePath), { recursive: true });
            fs.symlinkSync(containerTargetFile, buildFilePath);

            symlinks.push({
                hostFilePath: hostTargetFile,
                containerLinkPath: `/app/${relFilePath}`,
                containerTargetPath: containerTargetFile,
                mode: 'symlink',
                relativeFilePath: relFilePath
            });
        }
    }

    return {
        baseMount,
        extraBinds: Array.from(extraBindsMap.values()),
        symlinks,
        detectedPaths: allRelPaths
    };
}

async function removeSqliteServiceDir(serviceName) {
    try {
        const hostDir = resolveSafeSqliteServiceDir(serviceName);
        await fs.promises.rm(hostDir, { recursive: true, force: true });
    } catch (_) {
        // Ignore if service had no valid SQLite directory
    }
}

module.exports = {
    resolveContainerOwnerIds,
    applySqliteOwnershipAndModes,
    resolveSafeSqliteServiceDir,
    ensureServicePersistentStorageDir,
    detectHardcodedSqlitePaths,
    prepareHardcodedSqlitePersistence,
    removeSqliteServiceDir
};