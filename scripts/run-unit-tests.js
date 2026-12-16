// Runs every tests/unit/*.test.ts with tsx, sequentially; exits non-zero on any failure.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'tests', 'unit');
const only = process.argv.slice(2);
const files = fs.readdirSync(dir).filter(f => f.endsWith('.test.ts')).filter(f => !only.length || only.some(o => f.includes(o))).sort();
const tsx = path.join(__dirname, '..', 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
let failed = 0;
for (const f of files) {
    console.log(`\n=== ${f} ===`);
    const r = spawnSync(tsx, ['--require', path.join(__dirname, '..', 'tests', 'mocks', 'register.js'), path.join(dir, f)], { stdio: 'inherit', env: { ...process.env, WEBCURE_UNIT_TEST: '1' } });
    if (r.status !== 0) { failed++; console.error(`FAILED: ${f}`); }
}
console.log(`\n${files.length - failed}/${files.length} test files passed.`);
process.exit(failed ? 1 : 0);
