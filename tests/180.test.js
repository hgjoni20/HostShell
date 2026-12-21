const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
    COMPUTE_PLANS,
    DEFAULT_CAP_ADD,
    DEFAULT_SECURITY_OPT,
    buildContainerHostConfig,
    captureContainerSnapshot
} = require('../src/services/dockerService');

describe('Docker Container HostConfig Security Hardening', () => {
    const baseConfig = (computePlan = 'standard') => ({
        general: { name: 'demo-app', computePlan },
        networking: { internalPort: 3000 }
    });

    it('sets PidsLimit per compute plan (micro=128, standard=256, pro=512)', () => {
        const micro = buildContainerHostConfig({ config: baseConfig('micro'), hostPort: 41001 });
        const standard = buildContainerHostConfig({ config: baseConfig('standard'), hostPort: 41002 });
        const pro = buildContainerHostConfig({ config: baseConfig('pro'), hostPort: 41003 });

        assert.equal(micro.PidsLimit, 128);
        assert.equal(standard.PidsLimit, 256);
        assert.equal(pro.PidsLimit, 512);
        assert.equal(micro.Memory, COMPUTE_PLANS.micro.memoryBytes);
        assert.equal(standard.NanoCpus, COMPUTE_PLANS.standard.nanoCpus);
    });

    it('falls back to standard plan limits when computePlan is unknown or missing', () => {
        const fallback = buildContainerHostConfig({ config: baseConfig('unknown-tier'), hostPort: 41004 });
        assert.equal(fallback.PidsLimit, 256);
        assert.equal(fallback.Memory, COMPUTE_PLANS.standard.memoryBytes);
    });

    it('enforces no-new-privileges, CapDrop ALL, and minimal CapAdd', () => {
        const hostConfig = buildContainerHostConfig({
            config: baseConfig('micro'),
            hostPort: 41005,
            dockerNetwork: 'hostshell-net'
        });

        assert.deepEqual(hostConfig.SecurityOpt, ['no-new-privileges:true']);
        assert.deepEqual(hostConfig.CapDrop, ['ALL']);
        assert.deepEqual(hostConfig.CapAdd, [
            'NET_BIND_SERVICE',
            'CHOWN',
            'SETUID',
            'SETGID',
            'DAC_OVERRIDE'
        ]);
        assert.equal(hostConfig.NetworkMode, 'hostshell-net');
        assert.deepEqual(hostConfig.PortBindings, {
            '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '41005' }]
        });
    });

    it('returns cloned security arrays so mutations do not affect defaults', () => {
        const first = buildContainerHostConfig({ config: baseConfig('standard'), hostPort: 41006 });
        first.CapAdd.push('SYS_ADMIN');
        first.SecurityOpt.push('apparmor=unconfined');

        const second = buildContainerHostConfig({ config: baseConfig('standard'), hostPort: 41007 });
        assert.deepEqual(second.CapAdd, [...DEFAULT_CAP_ADD]);
        assert.deepEqual(second.SecurityOpt, [...DEFAULT_SECURITY_OPT]);
    });

    it('preserves CapDrop, CapAdd, PidsLimit, and SecurityOpt in rollback snapshots', () => {
        const snapshot = captureContainerSnapshot(
            {
                Config: { Tty: true, Env: ['PORT=3000'], Labels: {} },
                HostConfig: {
                    PidsLimit: 256,
                    CapDrop: ['ALL'],
                    CapAdd: ['NET_BIND_SERVICE', 'CHOWN'],
                    SecurityOpt: ['no-new-privileges:true'],
                    NetworkMode: 'hs-s-demo-app'
                }
            },
            'demo-app',
            'minipaas/demo-app:previous'
        );

        assert.equal(snapshot.HostConfig.PidsLimit, 256);
        assert.deepEqual(snapshot.HostConfig.CapDrop, ['ALL']);
        assert.deepEqual(snapshot.HostConfig.CapAdd, ['NET_BIND_SERVICE', 'CHOWN']);
        assert.deepEqual(snapshot.HostConfig.SecurityOpt, ['no-new-privileges:true']);
    });
});