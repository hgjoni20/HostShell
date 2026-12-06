const path = require('path');

const C = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    green: '\x1b[32m',
    red: '\x1b[31m',
    yellow: '\x1b[33m',
    cyan: '\x1b[36m'
};

module.exports = async function* hostShellReporter(source) {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    const failures = [];
    const startTime = Date.now();

    for await (const event of source) {
        if (event.type === 'test:pass') {
            if (event.data.skip) {
                skipped++;
                const indent = '  '.repeat(event.data.nesting || 0);
                yield `${indent}${C.yellow}↷ ${event.data.name} (skipped)${C.reset}\n`;
            } else {
                passed++;
                const indent = '  '.repeat(event.data.nesting || 0);
                yield `${indent}${C.green}✔ ${event.data.name}${C.reset}\n`;
            }
        } else if (event.type === 'test:fail') {
            failed++;
            const indent = '  '.repeat(event.data.nesting || 0);
            const err = event.data.details?.error;
            const cause = err?.cause || err;
            const message = cause?.message || 'Test failed';
            const file = event.data.file ? path.relative(process.cwd(), event.data.file) : 'unknown';
            const line = event.data.line ? `:${event.data.line}` : '';

            yield `${indent}${C.red}✖ ${event.data.name}${C.reset}\n`;
            failures.push({
                name: event.data.name,
                location: `${file}${line}`,
                message: String(message).split('\n')[0]
            });
        }
    }

    const total = passed + failed + skipped;
    const durationMs = Date.now() - startTime;
    const summaryColor = failed > 0 ? C.red : C.green;

    yield `\n${C.dim}============================================================${C.reset}\n`;
    yield `${C.bold}${summaryColor}HOSTSHELL TEST SUMMARY: ${passed}/${total} passed${C.reset}`;
    if (failed > 0) yield ` ${C.dim}|${C.reset} ${C.bold}${C.red}${failed} failed${C.reset}`;
    if (skipped > 0) yield ` ${C.dim}|${C.reset} ${C.yellow}${skipped} skipped${C.reset}`;
    yield ` ${C.dim}(${durationMs}ms)${C.reset}\n`;
    yield `${C.dim}============================================================${C.reset}\n`;

    if (failures.length > 0) {
        yield `\n${C.bold}${C.red}FAILURES:${C.reset}\n`;
        for (let idx = 0; idx < failures.length; idx++) {
            const f = failures[idx];
            yield `  ${C.red}${idx + 1}. ${f.name}${C.reset}\n`;
            yield `     ${C.dim}Where:${C.reset}  ${C.cyan}${f.location}${C.reset}\n`;
            yield `     ${C.dim}Reason:${C.reset} ${C.yellow}${f.message}${C.reset}\n`;
        }
        yield '\n';
    } else {
        yield `\n${C.bold}${C.green}All checks passed.${C.reset}\n\n`;
    }
};