/**
 * WebCure v1.1 — end-to-end tool tests against a real headless Chromium through `dispatch`
 * (the same path the bridge, API and batch use), using the compiled out/ build.
 * Skips itself if no browser can be launched.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { spawn } from 'child_process';
import { describe, it, run } from './helpers/harness';
import type { DispatchResult } from '../../src/tools/registry';

// Load the tsc output (what ships): tsx/esbuild adds __name() helpers to functions, which
// breaks code serialised into the page by page.evaluate().
const OUT = path.join(__dirname, '..', '..', 'out', 'src');
if (!fs.existsSync(path.join(OUT, 'tools', 'registry.js'))) {
    console.error('  out/ is missing: run `npm run compile` first.');
    process.exit(1);
}
const { dispatch } = require(path.join(OUT, 'tools', 'registry')) as typeof import('../../src/tools/registry');
const { BrowserManager } = require(path.join(OUT, 'browserManager')) as typeof import('../../src/browserManager');
const { generateStepsPythonScript } = require(path.join(OUT, 'recorder', 'step-recorder')) as typeof import('../../src/recorder/step-recorder');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webcure-e2e-'));
Object.assign((globalThis as any).__webcureConfig, {
    'bridge.folder': path.join(tmp, '.webcure'),
    'browser.channel': process.env.WEBCURE_BROWSER || 'chromium',
    'browser.headless': true,
    'downloads.dir': path.join(tmp, 'downloads'),
});
BrowserManager.setArtifactsDir(path.join(tmp, '.webcure', 'artifacts'));

const fixture = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'app.html'), 'utf8');
const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/data')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ message: 'hello api' })); }
    if (req.url === '/frame') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<!doctype html><title>Inner</title><button onclick="this.textContent=\'Inner done\'">Inner action</button>'); }
    if (req.url === '/download') { res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="report.csv"' }); return res.end('a,b\n1,2\n'); }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(fixture);
});
let base = '';

async function call(command: string, args: Record<string, unknown> = {}): Promise<DispatchResult> {
    return dispatch(command, args, { source: 'user' });
}
async function ok(command: string, args: Record<string, unknown> = {}): Promise<DispatchResult> {
    const r = await call(command, args);
    assert.ok(r.ok, `${command} failed: ${r.text}`);
    return r;
}

describe('navigation & reading', () => {
    it('navigate opens the page', async () => {
        const r = await ok('navigate', { url: `${base}/` });
        assert.ok(r.text.includes('WebCure Fixture'), r.text);
    });
    it('pageInfo reports state without launching', async () => {
        const r = await ok('pageInfo');
        assert.ok(r.text.includes('Title: WebCure Fixture'), r.text);
    });
    it('snapshot returns refs and within= narrows it', async () => {
        const full = await ok('snapshot');
        assert.ok(/\[ref=e\d+\]/.test(full.text), full.text.slice(0, 400));
        const part = await ok('snapshot', { within: 'Sign in', interactiveOnly: true });
        assert.ok(part.text.length < full.text.length);
    });
    it('click by snapshot ref works', async () => {
        const snap = await ok('snapshot');
        const ref = snap.text.match(/button "Admin"[^\n]*\[ref=(e\d+)\]/)?.[1];
        assert.ok(ref, 'Admin ref');
        await ok('click', { ref });
        await ok('assert', { kind: 'visible', role: 'link', name: 'Users' });
        await ok('click', { role: 'button', name: 'Admin' }); // collapse again
    });
    it('find lists matches and get reads properties', async () => {
        const f = await ok('find', { role: 'button' });
        assert.ok(/Found \d+/.test(f.text) && f.text.includes('Sign in'), f.text);
        const g = await ok('get', { property: 'attribute', attribute: 'type', label: 'Password' });
        assert.ok(g.text.includes('password'), g.text);
    });
});

describe('forms', () => {
    it('fillForm infers checkbox and combobox types', async () => {
        await ok('fillForm', { fields: [
            { name: 'Username', value: 'alice' },
            { name: 'Password', value: 's3cret' },
            { name: 'Country', value: 'Pakistan' },
            { name: 'Remember me', value: true },
        ] });
        await ok('assert', { kind: 'value', label: 'Username', expected: 'alice' });
        await ok('assert', { kind: 'value', label: 'Country', expected: 'PK' });
        await ok('assert', { kind: 'checked', label: 'Remember me' });
    });
    it('type with submit and assert text', async () => {
        await ok('type', { label: 'Username', value: 'bob', submit: true });
        await ok('assert', { kind: 'text', testId: 'status', expected: 'Welcome bob' });
    });
    it('failed assertion returns ASSERTION_FAILED with actual value', async () => {
        const r = await call('assert', { kind: 'text', testId: 'status', expected: 'nope' });
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.error?.code, 'ASSERTION_FAILED');
        assert.ok(r.text.includes('Welcome bob'), r.text);
    });
    it('missing elements fail fast with NOT_FOUND and a hint', async () => {
        const r = await call('click', { text: 'No such button', timeout: 1500 });
        assert.strictEqual(r.ok, false);
        assert.ok(['NOT_FOUND', 'TIMEOUT'].includes(r.error!.code), r.error!.code);
    });
    it('disabled elements assert as disabled', async () => {
        await ok('assert', { kind: 'disabled', role: 'button', name: 'Locked' });
    });
    it('handleDialog pre-arms the next confirm()', async () => {
        await ok('handleDialog', { accept: false });
        await ok('click', { text: 'Delete' });
        await ok('assert', { kind: 'text', selector: '#confirm-result', expected: 'cancelled' });
    });
    it('legacy bridge names still work (typeText/selectOption)', async () => {
        await ok('typeText', { text: 'carol', into: 'Username' });
        await ok('selectOption', { comboBox: '#country', value: 'US' });
        await ok('assert', { kind: 'value', selector: '#country', expected: 'US' });
    });
});

describe('Saviynt-style app helpers', () => {
    it('openMenu walks a menu path', async () => {
        const r = await ok('openMenu', { path: 'Admin > Users' });
        assert.ok(r.text.includes('Users'), r.text);
        await ok('waitFor', { text: 'alice@x.test' });
    });
    it('extractTable returns rows as CSV and JSON data', async () => {
        const r = await ok('extractTable', { format: 'csv' });
        assert.ok(r.text.includes('Name,Email,Status') && r.text.includes('Carol'), r.text);
        const j = await ok('extractTable', { format: 'json', columns: ['name'] });
        assert.deepStrictEqual((j.data as any).headers, ['Name']);
    });
    it('search types, submits and waits for the spinner', async () => {
        await ok('search', { query: 'bob' });
        const r = await ok('extractTable', { format: 'markdown' });
        assert.ok(r.text.includes('Bob') && !r.text.includes('Alice'), r.text);
    });
    it('waitIdle returns once nothing is busy', async () => {
        const r = await ok('waitIdle', { timeout: 5000 });
        assert.ok(/idle/i.test(r.text), r.text);
    });
});

describe('network, console, storage, emulation', () => {
    it('waitForResponse + networkRequests + consoleMessages', async () => {
        const [resp] = await Promise.all([
            ok('waitForResponse', { url: '/api/data', timeout: 10000 }),
            (async () => { await new Promise(r => setTimeout(r, 300)); await ok('click', { text: 'Load data' }); })(),
        ]);
        assert.ok(resp.text.includes('200'), resp.text);
        const net = await ok('networkRequests', { filter: '/api/data' });
        const id = Number(net.text.match(/#(\d+)/)?.[1]);
        assert.ok(id > 0, net.text);
        const one = await ok('networkRequest', { id, includeBody: true });
        assert.ok(one.text.includes('hello api'), one.text);
        const con = await ok('consoleMessages', { onlyErrors: true });
        assert.ok(con.text.includes('boom from fixture'), con.text);
    });
    it('storage set/get local storage', async () => {
        await ok('storage', { action: 'set', type: 'local', key: 'k1', value: 'v1' });
        const r = await ok('storage', { action: 'get', type: 'local', key: 'k1' });
        assert.ok(r.text.includes('v1'), r.text);
    });
    it('emulate dark mode and reset', async () => {
        await ok('emulate', { colorScheme: 'dark' });
        const r = await ok('evaluate', { function: '() => matchMedia("(prefers-color-scheme: dark)").matches' });
        assert.ok(r.text.includes('true'), r.text);
        await ok('emulate', { colorScheme: 'reset', geolocation: {} });
    });
    it('downloads are captured', async () => {
        const [d] = await Promise.all([ok('downloads', { action: 'wait', timeout: 10000 }), ok('click', { text: 'Download report' })]);
        assert.ok(d.text.includes('report.csv'), d.text);
    });
});

describe('screenshots, tabs, scroll, batch, trace, session', () => {
    it('screenshot and pdf write files', async () => {
        const s = await ok('screenshot', { outputPath: path.join(tmp, 'shot.png') });
        assert.ok(fs.existsSync(path.join(tmp, 'shot.png')), s.text);
        await ok('pdf', { outputPath: path.join(tmp, 'page.pdf') });
        assert.ok(fs.statSync(path.join(tmp, 'page.pdf')).size > 500);
    });
    it('scroll and highlight', async () => {
        await ok('scroll', { direction: 'down', amount: 200 });
        await ok('highlight', { text: 'Sign in', durationMs: 100 });
    });
    it('tabs new/list/select/close', async () => {
        await ok('tabs', { action: 'new', url: `${base}/?second` });
        const l = await ok('tabs', { action: 'list' });
        assert.ok(l.text.includes('second'), l.text);
        await ok('tabs', { action: 'close' });
        await ok('tabs', { action: 'select', index: 1 });
    });
    it('fileUpload sets a file on the first file input', async () => {
        const f = path.join(tmp, 'upload.txt');
        fs.writeFileSync(f, 'hi');
        await ok('fileUpload', { paths: f });
        await ok('assert', { kind: 'text', selector: '#upload-name', expected: 'upload.txt' });
    });
    it('frames lists the iframe and frame= targets inside it', async () => {
        const fr = await ok('frames');
        assert.ok(fr.text.includes('/frame'), fr.text);
        await ok('click', { role: 'button', name: 'Inner action', frame: 'inner' });
        await ok('assert', { kind: 'visible', role: 'button', name: 'Inner done', frame: 'inner' });
    });
    it('popups opened by the page show up in tabs', async () => {
        await ok('click', { role: 'button', name: 'Open popup' });
        await new Promise(r => setTimeout(r, 500));
        const l = await ok('tabs', { action: 'list' });
        assert.ok(l.text.includes('?popup'), l.text);
        await ok('tabs', { action: 'select', index: 1 });
        const l2 = await ok('tabs', { action: 'list' });
        if (/\b2[.:)]/.test(l2.text)) await ok('tabs', { action: 'close', index: 2 });
    });
    it('batch runs steps and stops at the first failure', async () => {
        const r = await call('batch', { steps: [
            { tool: 'navigate', input: { url: `${base}/` } },
            { tool: 'explorer_type', input: { label: 'Username', value: 'dave' } },
            { tool: 'assert', input: { kind: 'value', label: 'Username', expected: 'nobody' } },
            { tool: 'click', input: { text: 'Sign in' } },
        ] });
        assert.strictEqual(r.ok, false);
        const steps = (r.data as any).results;
        assert.strictEqual(steps.length, 3, JSON.stringify(steps));
        assert.ok(steps[0].ok && steps[1].ok && !steps[2].ok);
    });
    it('trace records tool calls (redacted) and exports Python', async () => {
        await ok('trace', { action: 'start' });
        await ok('navigate', { url: `${base}/` });
        await ok('type', { label: 'Password', value: 'topsecret' });
        await ok('click', { role: 'button', name: 'Sign in' });
        await ok('trace', { action: 'stop' });
        const out = path.join(tmp, 'trace.py');
        await ok('trace', { action: 'export', format: 'python', outputPath: out });
        const py = fs.readFileSync(out, 'utf8');
        assert.ok(py.includes('page.goto(') && py.includes('get_by_role("button", name="Sign in")'), py);
        assert.ok(!py.includes('topsecret'));
    });
    it('session save → load restores storage', async () => {
        await ok('storage', { action: 'set', type: 'local', key: 'persist', value: 'yes' });
        await ok('session', { action: 'save', name: 'e2e' });
        await ok('storage', { action: 'clear', type: 'local' });
        await ok('session', { action: 'load', name: 'e2e', url: `${base}/` });
        const r = await ok('storage', { action: 'get', type: 'local', key: 'persist' });
        assert.ok(r.text.includes('yes'), r.text);
        const list = await ok('session', { action: 'list' });
        assert.ok(list.text.includes('e2e'));
    });
    it('close shuts the browser', async () => {
        await ok('close');
        assert.strictEqual(BrowserManager.isRunning(), false);
    });
});

function runPython(file: string): Promise<{ code: number | null; out: string }> {
    return new Promise(resolve => {
        const p = spawn('python3', [file], { cwd: tmp, env: { ...process.env, HEADLESS: '1', BROWSER_CHANNEL: process.env.WEBCURE_PY_CHANNEL ?? '' } });
        let out = '';
        p.stdout.on('data', d => out += d);
        p.stderr.on('data', d => out += d);
        p.on('error', () => resolve({ code: -1, out: 'python3 not available' }));
        p.on('close', code => resolve({ code, out }));
    });
}

describe('generated Python scripts (R-3/R-4/R-5/R-8)', () => {
    const loc = (value: string, strategy = 'css') => [{ strategy, value, confidence: 0.9 }];
    const write = (steps: any[], name: string) => {
        const file = path.join(tmp, name);
        fs.writeFileSync(file, generateStepsPythonScript(steps));
        return file;
    };
    it('a passing recording runs green; descriptions are clean and escaped', async () => {
        const file = write([
            { type: 'navigate', url: `${base}/` },
            { type: 'click', description: 'Click "Odd" C:\\path\\x', locators: loc(':r1:', 'id') },
            { type: 'assert_text', description: 'Odd text', assertionValue: 'Odd clicked', locators: loc(':r1:', 'id') },
            { type: 'assert_not_visible', description: 'Submenu hidden', locators: loc('#admin-sub') },
        ], 'pass.py');
        const src = fs.readFileSync(file, 'utf8');
        assert.ok(!/_record_step\(\d+, "Step \d+:/.test(src), 'R-3: step prefix should be stripped');
        const r = await runPython(file);
        if (r.code === -1 || /No module named 'playwright'|Executable doesn't exist/.test(r.out)) { console.log('      (skipped: Python Playwright unavailable)'); return; }
        assert.strictEqual(r.code, 0, r.out);
        assert.ok(r.out.includes('C:\\path\\x'), r.out);
    });
    it('assert_element_not_visible fails when the element is visible (R-5)', async () => {
        const file = write([
            { type: 'navigate', url: `${base}/` },
            { type: 'assert_not_visible', description: 'Username hidden?', locators: loc('#user') },
        ], 'fail.py');
        const r = await runPython(file);
        if (r.code === -1 || /No module named 'playwright'|Executable doesn't exist/.test(r.out)) { console.log('      (skipped: Python Playwright unavailable)'); return; }
        assert.strictEqual(r.code, 1, r.out);
    });
});

(async () => {
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
    try {
        await ok('navigate', { url: `${base}/` });
    } catch (e: any) {
        console.log(`  SKIPPED: cannot launch a browser (${e.message.split('\n')[0]}). Set WEBCURE_BROWSER=chrome or run "npx playwright install chromium".`);
        server.close();
        return;
    }
    await run();
    await BrowserManager.dispose().catch(() => undefined);
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    setTimeout(() => process.exit(process.exitCode ?? 0), 50);
})();
