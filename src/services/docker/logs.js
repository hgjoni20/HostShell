const { normalizeServiceName } = require('../caddyService');
const { docker } = require('./client');

const MAX_CONTAINER_LOG_BYTES = 256 * 1024;

function stripAnsi(text) {
    return String(text || '')
        .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\r/g, '');
}

function decodeDockerLogBuffer(raw, isTty) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
    if (isTty) {
        return buf.toString('utf8');
    }

    const chunks = [];
    let offset = 0;
    while (offset + 8 <= buf.length) {
        const streamType = buf[offset];
        const frameSize = buf.readUInt32BE(offset + 4);
        const start = offset + 8;
        const end = start + frameSize;

        if ((streamType !== 0 && streamType !== 1 && streamType !== 2) || end > buf.length) {
            return buf.toString('utf8');
        }
        chunks.push(buf.subarray(start, end).toString('utf8'));
        offset = end;
    }
    return chunks.length > 0 ? chunks.join('') : buf.toString('utf8');
}

async function getContainerLogs(serviceName, rawTail = 150) {
    const parsedTail = parseInt(rawTail, 10);
    const tail = Number.isFinite(parsedTail) ? Math.min(Math.max(parsedTail, 1), 1000) : 150;

    const container = docker.getContainer(normalizeServiceName(serviceName));
    const info = await container.inspect();
    const isTty = Boolean(info?.Config?.Tty);

    const rawLogs = await container.logs({
        follow: false,
        stdout: true,
        stderr: true,
        tail,
        timestamps: true
    });

    const decoded = decodeDockerLogBuffer(rawLogs, isTty);
    const cleaned = stripAnsi(decoded);
    const byteLen = Buffer.byteLength(cleaned, 'utf8');

    if (byteLen > MAX_CONTAINER_LOG_BYTES) {
        return Buffer.from(cleaned, 'utf8')
            .subarray(byteLen - MAX_CONTAINER_LOG_BYTES)
            .toString('utf8');
    }
    return cleaned;
}

module.exports = {
    stripAnsi,
    decodeDockerLogBuffer,
    getContainerLogs
};