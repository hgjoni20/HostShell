const { spawn } = require('child_process');
const dns = require('dns').promises;
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { isPrivateOrLocalHostname } = require('../middlewares/validateService');

const BUILDS_ROOT = path.resolve(
    (process.env.BUILDS_DIR && process.env.BUILDS_DIR.trim()) ||
    (process.env.BUILDS_ROOT && process.env.BUILDS_ROOT.trim()) ||
    path.join(os.homedir(), 'minipaas/builds')
);
const GIT_CLONE_TIMEOUT_MS = Number(process.env.GIT_CLONE_TIMEOUT_MS || 90000);

function resolveSafeBuildDir(serviceName) {
    const resolved = path.resolve(BUILDS_ROOT, serviceName);
    if (!resolved.startsWith(BUILDS_ROOT + path.sep)) {
        throw new Error('Invalid build target directory.');
    }
    return resolved;
}

function stripBrackets(hostname) {
    return String(hostname || '').trim().replace(/^\[|\]$/g, '');
}

function isBlockedIpv4Octets(a, b, c, d) {
    if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        return true;
    }
    if (a === 0) return true;                                  // 0.0.0.0/8 (current network)
    if (a === 10) return true;                                 // 10.0.0.0/8 (RFC1918)
    if (a === 100 && b >= 64 && b <= 127) return true;         // 100.64.0.0/10 (CGNAT / Tailscale)
    if (a === 127) return true;                                // 127.0.0.0/8 (loopback)
    if (a === 169 && b === 254) return true;                   // 169.254.0.0/16 (link-local & cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true;          // 172.16.0.0/12 (RFC1918)
    if (a === 192 && b === 0 && c === 0) return true;          // 192.0.0.0/24 (IETF protocol)
    if (a === 192 && b === 0 && c === 2) return true;          // 192.0.2.0/24 (TEST-NET-1)
    if (a === 192 && b === 88 && c === 99) return true;        // 192.88.99.0/24 (6to4 relay)
    if (a === 192 && b === 168) return true;                   // 192.168.0.0/16 (RFC1918)
    if (a === 198 && (b === 18 || b === 19)) return true;      // 198.18.0.0/15 (benchmark)
    if (a === 198 && b === 51 && c === 100) return true;       // 198.51.100.0/24 (TEST-NET-2)
    if (a === 203 && b === 0 && c === 113) return true;        // 203.0.113.0/24 (TEST-NET-3)
    if (a >= 224) return true;                                 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
    return false;
}

function expandIpv6Groups(rawIp) {
    const ip = String(rawIp || '').split('%')[0].toLowerCase();
    const doubleColonParts = ip.split('::');
    if (doubleColonParts.length > 2) return null;

    const expandSide = (side) => {
        if (!side) return [];
        const parts = side.split(':');
        const out = [];
        for (let i = 0; i < parts.length; i++) {
            const token = parts[i];
            if (token.includes('.')) {
                if (i !== parts.length - 1) return null;
                const octets = token.split('.').map(Number);
                if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
                    return null;
                }
                out.push((octets[0] << 8) | octets[1]);
                out.push((octets[2] << 8) | octets[3]);
            } else {
                if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
                out.push(parseInt(token, 16));
            }
        }
        return out;
    };

    const left = expandSide(doubleColonParts[0]);
    const right = doubleColonParts.length === 2 ? expandSide(doubleColonParts[1]) : [];
    if (!left || !right) return null;

    if (doubleColonParts.length === 1) {
        return left.length === 8 ? left : null;
    }

    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;

    return [...left, ...new Array(missing).fill(0), ...right];
}

function isBlockedIp(rawIp) {
    const cleaned = stripBrackets(rawIp).split('%')[0];
    const family = net.isIP(cleaned);

    if (family === 4) {
        const octets = cleaned.split('.').map(Number);
        return isBlockedIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
    }

    if (family === 6) {
        const g = expandIpv6Groups(cleaned);
        if (!g) return true; // Fail closed on unparseable IPv6

        // ::/96 (covers ::, ::1, and deprecated IPv4-compatible ::a.b.c.d)
        if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
            return true;
        }
        // ::ffff:0:0/96 (IPv4-mapped IPv6, e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
        if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
            return isBlockedIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
        }
        // ::ffff:0:0:0/96 (IPv4-translated)
        if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
            return isBlockedIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
        }
        // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
        if (g[0] === 0x0064 && g[1] === 0xff9b) {
            if (g[2] === 0x0001) return true;
            if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
                return isBlockedIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
            }
        }
        if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard
        if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8)) return true;  // Teredo & docs
        if (g[0] === 0x2002) return true;                                          // 2002::/16 6to4
        if ((g[0] & 0xfe00) === 0xfc00) return true;                               // fc00::/7 ULA
        if ((g[0] & 0xffc0) === 0xfe80) return true;                               // fe80::/10 link-local
        if ((g[0] & 0xffc0) === 0xfec0) return true;                               // fec0::/10 site-local
        if ((g[0] & 0xff00) === 0xff00) return true;                               // ff00::/8 multicast
        return false;
    }

    return true; // Fail closed if not a valid IP
}

function validateBranchName(branch) {
    const safeBranch = String(branch || 'main').trim();
    if (
        !safeBranch ||
        safeBranch.length > 255 ||
        safeBranch.startsWith('-') ||
        safeBranch.startsWith('/') ||
        safeBranch.endsWith('/') ||
        safeBranch.endsWith('.') ||
        safeBranch.includes('..') ||
        safeBranch.includes('@{') ||
        /[\x00-\x1f\x7f\s~^:?*[\]\\]/.test(safeBranch)
    ) {
        throw new Error('Invalid Git branch name.');
    }
    return safeBranch;
}

async function assertPublicRepoHost(repoUrl, { lookup = dns.lookup } = {}) {
    let parsed;
    try {
        parsed = new URL(String(repoUrl || '').trim());
    } catch (_) {
        throw new Error('Invalid repository URL.');
    }

    if (parsed.protocol !== 'https:') {
        throw new Error('Only HTTPS Git repository URLs are allowed.');
    }

    const hostname = stripBrackets(parsed.hostname).toLowerCase();
    if (!hostname) {
        throw new Error('Invalid repository URL.');
    }

    const port = parsed.port ? Number(parsed.port) : 443;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Invalid repository port.');
    }

    if (isPrivateOrLocalHostname(hostname)) {
        throw new Error('Repository host cannot point to a private or local network address.');
    }

    const literalFamily = net.isIP(hostname);
    if (literalFamily) {
        if (isBlockedIp(hostname)) {
            throw new Error(
                `Blocked repository clone: "${hostname}" is a private, local, or reserved IP address.`
            );
        }
        return {
            url: parsed.toString(),
            hostname,
            port,
            pinnedIp: hostname,
            pinnedFamily: literalFamily
        };
    }

    let records;
    try {
        records = await lookup(hostname, { all: true, verbatim: true });
    } catch (err) {
        throw new Error(`Failed to resolve repository hostname "${hostname}": ${err.message}`);
    }

    if (!Array.isArray(records) || records.length === 0) {
        throw new Error(`Repository hostname "${hostname}" did not resolve to any IP address.`);
    }

    for (const record of records) {
        const addr = stripBrackets(record.address);
        if (isPrivateOrLocalHostname(addr) || isBlockedIp(addr)) {
            throw new Error(
                `Blocked repository clone: "${hostname}" resolved to private or local IP (${addr}).`
            );
        }
    }

    // Prefer IPv4 when dual-stack is returned (all records are already validated above)
    const chosen = records.find((r) => r.family === 4) || records[0];
    const pinnedIp = stripBrackets(chosen.address);
    const pinnedFamily = chosen.family || net.isIP(pinnedIp);

    return {
        url: parsed.toString(),
        hostname,
        port,
        pinnedIp,
        pinnedFamily
    };
}

function createPinnedConnectProxy({ expectedHost, expectedPort, pinnedIp, pinnedFamily }) {
    const sockets = new Set();
    const normalizedExpectedHost = stripBrackets(expectedHost).toLowerCase();

    const server = http.createServer((_req, res) => {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Direct HTTP requests are not allowed.');
    });

    server.on('connect', (req, clientSocket, head) => {
        sockets.add(clientSocket);
        clientSocket.on('close', () => sockets.delete(clientSocket));

        const rawTarget = String(req.url || '');
        let reqHost = '';
        let reqPort = 443;

        if (rawTarget.startsWith('[')) {
            const closing = rawTarget.indexOf(']');
            if (closing !== -1) {
                reqHost = rawTarget.slice(1, closing).toLowerCase();
                const portPart = rawTarget.slice(closing + 1);
                reqPort = portPart.startsWith(':') ? Number(portPart.slice(1)) : 443;
            }
        } else {
            const lastColon = rawTarget.lastIndexOf(':');
            if (lastColon !== -1) {
                reqHost = rawTarget.slice(0, lastColon).toLowerCase();
                reqPort = Number(rawTarget.slice(lastColon + 1));
            } else {
                reqHost = rawTarget.toLowerCase();
            }
        }

        if (reqHost !== normalizedExpectedHost || reqPort !== expectedPort || isBlockedIp(pinnedIp)) {
            clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            return;
        }

        let established = false;
        const upstream = net.connect({
            host: pinnedIp,
            port: expectedPort,
            family: pinnedFamily
        });
        sockets.add(upstream);
        upstream.on('close', () => sockets.delete(upstream));

        upstream.once('connect', () => {
            established = true;
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head && head.length > 0) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });

        upstream.on('error', () => {
            if (!clientSocket.destroyed) {
                if (!established) {
                    try {
                        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
                    } catch (_) {
                        clientSocket.destroy();
                    }
                } else {
                    clientSocket.destroy();
                }
            }
            if (!upstream.destroyed) upstream.destroy();
        });

        clientSocket.on('error', () => {
            if (!upstream.destroyed) upstream.destroy();
        });
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject);
            const { port } = server.address();
            const close = () => new Promise((res) => {
                for (const s of sockets) {
                    try { s.destroy(); } catch (_) {}
                }
                sockets.clear();
                server.close(() => res());
            });
            resolve({ proxyUrl: `http://127.0.0.1:${port}`, port, close });
        });
    });
}

async function cloneRepository(serviceName, repoUrl, branch = 'main', onRaw = () => {}) {
    const resolvedHost = await assertPublicRepoHost(repoUrl);
    const safeBranch = validateBranchName(branch);
    const targetDir = resolveSafeBuildDir(serviceName);

    await fs.promises.rm(targetDir, { recursive: true, force: true });
    await fs.promises.mkdir(targetDir, { recursive: true });

    const proxy = await createPinnedConnectProxy({
        expectedHost: resolvedHost.hostname,
        expectedPort: resolvedHost.port,
        pinnedIp: resolvedHost.pinnedIp,
        pinnedFamily: resolvedHost.pinnedFamily
    });

    try {
        return await new Promise((resolve, reject) => {
            const args = [
                '-c', 'core.hooksPath=/dev/null',
                '-c', 'core.symlinks=false',
                '-c', 'core.fsmonitor=false',
                '-c', 'core.sshCommand=/bin/false',
                '-c', 'credential.helper=',
                '-c', 'submodule.recurse=false',
                '-c', 'filter.lfs.smudge=',
                '-c', 'filter.lfs.process=',
                '-c', 'filter.lfs.clean=',
                '-c', 'protocol.allow=never',
                '-c', 'protocol.https.allow=always',
                '-c', 'http.followRedirects=false',
                '-c', `http.proxy=${proxy.proxyUrl}`,
                'clone',
                '--branch', safeBranch,
                '--single-branch',
                '--depth', '1',
                '--',
                resolvedHost.url,
                targetDir
            ];

            const child = spawn('git', args, {
                env: {
                    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
                    HOME: process.env.HOME || os.homedir(),
                    LANG: process.env.LANG || 'C.UTF-8',
                    GIT_TERMINAL_PROMPT: '0',
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_LFS_SKIP_SMUDGE: '1'
                }
            });

            const tailLines = [];
            let timedOut = false;

            const timer = setTimeout(() => {
                timedOut = true;
                child.kill('SIGKILL');
            }, GIT_CLONE_TIMEOUT_MS);

            const handleOutput = (data) => {
                const lines = data.toString('utf8').split(/\r?\n/).filter(Boolean);
                for (const line of lines) {
                    onRaw(line);
                    tailLines.push(line);
                    if (tailLines.length > 40) tailLines.shift();
                }
            };

            child.stdout.on('data', handleOutput);
            child.stderr.on('data', handleOutput);

            child.on('error', (err) => {
                clearTimeout(timer);
                const wrapped = new Error(`Failed to execute git: ${err.message}`);
                wrapped.rawOutput = err.message;
                reject(wrapped);
            });

            child.on('close', (code) => {
                clearTimeout(timer);
                if (timedOut) {
                    const err = new Error('Git clone timed out.');
                    err.rawOutput = 'timed out';
                    return reject(err);
                }
                if (code !== 0) {
                    const err = new Error(`Git clone exited with code ${code}.`);
                    err.rawOutput = tailLines.join('\n');
                    return reject(err);
                }
                resolve(targetDir);
            });
        });
    } finally {
        await proxy.close();
    }
}

module.exports = {
    cloneRepository,
    resolveSafeBuildDir,
    assertPublicRepoHost,
    isBlockedIp,
    validateBranchName,
    createPinnedConnectProxy,
    BUILDS_ROOT
};