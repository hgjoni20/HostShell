const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const deployControllerPath = path.resolve(__dirname, '../src/controllers/deployController.js');

test('[SECURITY #78] deleteService drops provisioned Postgres/MySQL database before removing project row', async (t) => {
    const src = fs.readFileSync(deployControllerPath, 'utf8');

    await t.test('Imports dropProvisionedDatabase from dbProvisionService', () => {
        assert.match(
            src,
            /dropProvisionedDatabase/,
            'Expected deployController.js to import and use dropProvisionedDatabase'
        );
    });

    await t.test('Calls dropProvisionedDatabase for postgres/mysql before deleteProjectByNameForUser inside deleteService', () => {
        const fnStart = src.indexOf('async function deleteService');
        assert.notEqual(fnStart, -1, 'Could not find async function deleteService in deployController.js');

        const deleteSection = src.slice(fnStart);
        const dropIdx = deleteSection.indexOf('dropProvisionedDatabase');
        const deleteRowIdx = deleteSection.indexOf('deleteProjectByNameForUser');

        assert.notEqual(dropIdx, -1, 'Expected dropProvisionedDatabase call inside deleteService');
        assert.notEqual(deleteRowIdx, -1, 'Expected deleteProjectByNameForUser call inside deleteService');
        assert.ok(
            dropIdx < deleteRowIdx,
            'dropProvisionedDatabase must be called before deleteProjectByNameForUser'
        );
        assert.match(
            deleteSection,
            /postgres[\s\S]*mysql|mysql[\s\S]*postgres/,
            'Expected handling for both postgres and mysql db_engine'
        );
    });
});