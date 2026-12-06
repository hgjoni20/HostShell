const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const http = require('node:http');

const proxyServicePath = path.resolve(__dirname, '../src/services/proxyService.js');

function loadProxyServiceWithMockDb(mockProjectRow) {
    delete require.cache[proxyServicePath];
    const originalLoad = Module._load;

    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === './dbService' || request.endsWith('/dbService')) {
            return {
                getProjectByName: () => mockProjectRow
            };
        }
        return originalLoad.apply(this, arguments);
    };

    try {
        return require(proxyServicePath);
    } finally {
        Module._load = originalLoad;
    }
}

test('[SECURITY #75] proxyToService blocks /preview/:name/ with 503 and Retry-After: 60 when maintenance_mode is enabled', () => {
    const { proxyToService } = loadProxyServiceWithMockDb({
        name: 'demo-app',
        maintenance_mode: 1,
        compute_plan: 'static',
        host_port: 18080,
        container_port: 3000,
        status: 'running'
    });

    let httpRequestCalled = false;
    const origRequest = http.request;
    http.request = function mockRequest() {
        httpRequestCalled = true;
        throw new Error('http.request must not be called when maintenance_mode is active');
    };

    let statusCode = null;
    const headers = {};
    let body = '';

    const mockReq = {
        method: 'GET',
        url: '/preview/demo-app/',
        originalUrl: '/preview/demo-app/',
        params: { name: 'demo-app' },
        headers: {}
    };

    const mockRes = {
        headersSent: false,
        setHeader(k, v) {
            headers[String(k).toLowerCase()] = String(v);
        },
        status(code) {
            statusCode = code;
            return this;
        },
        type() {
            return this;
        },
        send(chunk = '') {
            body += String(chunk || '');
            return this;
        },
        writeHead(code, hdrs = {}) {
            statusCode = code;
            for (const [k, v] of Object.entries(hdrs)) {
                headers[String(k).toLowerCase()] = String(v);
            }
            return this;
        },
        end(chunk = '') {
            body += String(chunk || '');
            return this;
        }
    };

    try {
        proxyToService(mockReq, mockRes, () => {});
    } finally {
        http.request = origRequest;
    }

    assert.equal(statusCode, 503, 'Expected HTTP 503 when maintenance_mode is enabled');
    assert.equal(headers['retry-after'], '60', 'Expected Retry-After: 60 header');
    assert.equal(httpRequestCalled, false, 'Expected http.request to be bypassed in maintenance mode');
    assert.match(body.toLowerCase(), /maintenance|503/, 'Expected maintenance response body');
});