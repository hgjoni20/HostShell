const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const {
    assertPublicRepoHost,
    isBlockedIp,
    validateBranchName,
    createPinnedConnectProxy
} = require('../src/services/gitService');

test('blocks non-HTTPS repository protocols', async () => {
    const blockedUrls = [
        'http://github.com/user/repo.git',
        'file:///etc/passwd',
        'ssh://git@github.com/user/repo.git',
        'git://github.com/user/repo.git',
        'ext::sh -c touch% /tmp/pwned',
        'ftp://example.com/repo.git'
    ];

    for (const url of blockedUrls) {
        await assert.rejects(
            () => assertPublicRepoHost(url),
            /Only HTTPS|Invalid repository URL/i,
            `Expected protocol to be blocked: ${url}`
        );
    }
});

test('blocks private, loopback, link-local, metadata, CGNAT, and IPv6 ranges', async () => {
    const blockedIps = [
        '0.0.0.0',
        '10.0.0.1',
        '100.64.0.1',
        '100.115.3.14',
        '127.0.0.1',
        '169.254.169.254',
        '172.16.0.1',
        '172.31.255.254',
        '192.168.1.1',
        '224.0.0.1',
        '255.255.255.255',
        '::',
        '::1',
        'fc00::1',
        'fd12:3456::1',
        'fe80::1',
        'fe80::1%eth0',
        'ff02::1',
        '::ffff:127.0.0.1',
        '::ffff:169.254.169.254',
        '::ffff:7f00:1',
        '64:ff9b::10.0.0.1'
    ];

    for (const ip of blockedIps) {
        assert.equal(isBlockedIp(ip), true, `Expected IP to be blocked: ${ip}`);
    }

    assert.equal(isBlockedIp('93.184.216.34'), false);
    assert.equal(isBlockedIp('140.82.121.4'), false);
    assert.equal(isBlockedIp('2606:2800:220:1:248:1893:25c8:1946'), false);
});

test('blocks obfuscated and literal private/metadata URLs', async () => {
    const urls = [
        'https://127.0.0.1/org/repo.git',
        'https://2130706433/org/repo.git',       // 127.0.0.1 in decimal
        'https://0x7f000001/org/repo.git',       // 127.0.0.1 in hex
        'https://169.254.169.254/latest/meta-data/',
        'https://[::1]/org/repo.git',
        'https://[::ffff:127.0.0.1]/org/repo.git',
        'https://[fe80::1]/org/repo.git'
    ];

    for (const url of urls) {
        await assert.rejects(() => assertPublicRepoHost(url), /private|local|reserved|Blocked/i);
    }
});

test('blocks DNS rebinding / mixed DNS answers containing any private IP', async () => {
    const mixedLookup = async () => [
        { address: '140.82.121.4', family: 4 },
        { address: '169.254.169.254', family: 4 }
    ];

    await assert.rejects(
        () => assertPublicRepoHost('https://rebind.example.com/app.git', { lookup: mixedLookup }),
        /private or local IP/i
    );

    const ipv6PrivateLookup = async () => [
        { address: '::ffff:10.0.0.5', family: 6 }
    ];

    await assert.rejects(
        () => assertPublicRepoHost('https://rebind6.example.com/app.git', { lookup: ipv6PrivateLookup }),
        /private or local IP/i
    );
});

test('allows public DNS resolution and returns pinned IP for clone execution', async () => {
    const publicLookup = async () => [{ address: '140.82.121.4', family: 4 }];
    const result = await assertPublicRepoHost('https://github.com/org/repo.git', {
        lookup: publicLookup
    });

    assert.equal(result.hostname, 'github.com');
    assert.equal(result.port, 443);
    assert.equal(result.pinnedIp, '140.82.121.4');
    assert.equal(result.pinnedFamily, 4);
});

test('rejects malicious branch names that could inject git flags', () => {
    assert.equal(validateBranchName('main'), 'main');
    assert.equal(validateBranchName('release/v1.0.0'), 'release/v1.0.0');

    for (const bad of ['--upload-pack=id', '-c', 'main..other', 'a b', 'bad@{0}']) {
        assert.throws(() => validateBranchName(bad), /Invalid Git branch name/i);
    }
});

test('pinned CONNECT proxy rejects unexpected hosts, ports, and direct HTTP requests', async () => {
    const proxy = await createPinnedConnectProxy({
        expectedHost: 'github.com',
        expectedPort: 443,
        pinnedIp: '140.82.121.4',
        pinnedFamily: 4
    });

    const sendRaw = (payload) => new Promise((resolve, reject) => {
        const sock = net.connect(proxy.port, '127.0.0.1', () => sock.write(payload));
        let data = '';
        sock.on('data', (chunk) => { data += chunk.toString('utf8'); });
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
    });

    try {
        const wrongHost = await sendRaw('CONNECT 169.254.169.254:443 HTTP/1.1\r\nHost: 169.254.169.254:443\r\n\r\n');
        assert.match(wrongHost, /403 Forbidden/);

        const wrongPort = await sendRaw('CONNECT github.com:8443 HTTP/1.1\r\nHost: github.com:8443\r\n\r\n');
        assert.match(wrongPort, /403 Forbidden/);

        const directHttp = await sendRaw('GET http://github.com/ HTTP/1.1\r\nHost: github.com\r\nConnection: close\r\n\r\n');
        assert.match(directHttp, /403/);
    } finally {
        await proxy.close();
    }
});