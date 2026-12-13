const test = require('node:test');
const assert = require('node:assert/strict');

const {
    escapePgPassField,
    escapeMysqlCnfValue
} = require('../src/services/dbProvision/provisioner');

test('escapePgPassField escapes backslashes and colons without stripping them', () => {
    assert.equal(escapePgPassField('p@ss:word\\123'), 'p@ss\\:word\\\\123');
    assert.equal(escapePgPassField('a\\:b'), 'a\\\\\\:b');
    assert.equal(escapePgPassField('line1\r\nline2'), 'line1line2');
});

test('escapeMysqlCnfValue escapes backslashes and double quotes without stripping them', () => {
    assert.equal(escapeMysqlCnfValue('p@ss"word\\123'), 'p@ss\\"word\\\\123');
    assert.equal(escapeMysqlCnfValue('a\\"b'), 'a\\\\\\"b');
    assert.equal(escapeMysqlCnfValue('line1\r\nline2'), 'line1line2');
});