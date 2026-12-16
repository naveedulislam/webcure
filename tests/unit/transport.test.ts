/**
 * WebCure v1.1 — transport tests: CLI argument parsing, file bridge v2 round trip with the
 * real cli.js, and the token-protected HTTP API. No browser is launched.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { spawnSync, spawn } from 'child_process';
import { describe, it, run } from './helpers/harness';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webcure-test-'));
const bridgeDir = path.join(tmp, '.webcure');
(globalThis as any).__webcureConfig['bridge.folder'] = bridgeDir;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const cli = require('../../src/bridge/cli-template.js');
import { startBridge, stopBridge } from '../../src/bridge/file-bridge';
import { ApiServer } from '../../src/apiServer';
import * as vscode from 'vscode';

const out = vscode.window.createOutputChannel('test');

function runCli(args: string[], timeoutMs = 20000): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise(resolve => {
        const p = spawn(process.execPath, [path.join(bridgeDir, 'cli.js'), ...args], { cwd: tmp });
        let stdout = '', stderr = '';
        p.stdout.on('data', d => stdout += d);
        p.stderr.on('data', d => stderr += d);
        const t = setTimeout(() => p.kill(), timeoutMs);
        p.on('close', code => { clearTimeout(t); resolve({ code, stdout, stderr }); });
    });
}

describe('cli parseArgs', () => {
    it('parses key=value, flags and typed values', () => {
        const r = cli.parseArgs(['click', 'text=Save', 'exact', 'nth=2', 'timeout=5000', '--timeout=9']);
        assert.strictEqual(r.command, 'click');
        assert.deepStrictEqual(r.args, { text: 'Save', exact: true, nth: 2, timeout: 5000 });
        assert.strictEqual(r.options.timeout, 9);
    });
    it('keeps string keys as strings and parses JSON values', () => {
        const r = cli.parseArgs(['type', 'value=007', 'text=true', 'fields=[{"name":"a"}]']);
        assert.strictEqual(r.args.value, '007');
        assert.strictEqual(r.args.text, 'true');
        assert.deepStrictEqual(r.args.fields, [{ name: 'a' }]);
    });
    it('--input merges JSON args, --text sets text output', () => {
        const r = cli.parseArgs(['batch', '--input={"steps":[{"tool":"ping"}]}', '--text']);
        assert.deepStrictEqual(r.args.steps, [{ tool: 'ping' }]);
        assert.strictEqual(r.options.text, true);
    });
    it('defaultTimeout scales for long commands', () => {
        assert.ok(cli.defaultTimeout('batch', {}) >= 600000);
        assert.strictEqual(cli.defaultTimeout('click', { timeout: 30000 }), 60000);
        assert.strictEqual(cli.defaultTimeout('waitFor', { timeout: 120000 }), 135000);
    });
});

describe('file bridge v2 + cli.js', () => {
    it('startBridge writes cli.js identical to the template, heartbeat and queues', () => {
        const dir = startBridge({ extension: { packageJSON: { version: '9.9.9' } } } as any, out);
        assert.strictEqual(dir, bridgeDir);
        const tpl = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'bridge', 'cli-template.js'), 'utf8');
        assert.strictEqual(fs.readFileSync(path.join(bridgeDir, 'cli.js'), 'utf8'), tpl);
        for (const f of ['bridge.json', 'requests', 'responses']) assert.ok(fs.existsSync(path.join(bridgeDir, f)), f);
    });
    it('the workspace copy of cli.js matches the template', () => {
        const tpl = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'bridge', 'cli-template.js'), 'utf8');
        const ws = path.join(__dirname, '..', '..', '..', '.webcure', 'cli.js');
        if (fs.existsSync(ws)) assert.strictEqual(fs.readFileSync(ws, 'utf8'), tpl, 'run npm run sync:cli');
    });
    it('status reads the heartbeat', async () => {
        const r = await runCli(['status']);
        assert.strictEqual(r.code, 0, r.stderr + r.stdout);
        assert.ok(/9\.9\.9|running/i.test(r.stdout), r.stdout);
    });
    it('ping round-trips with exit 0 and JSON output', async () => {
        const r = await runCli(['ping']);
        assert.strictEqual(r.code, 0, r.stderr + r.stdout);
        const j = JSON.parse(r.stdout);
        assert.strictEqual(j.ok, true);
        assert.strictEqual(j.protocol, 2);
    });
    it('listTools --text lists tools', async () => {
        const r = await runCli(['listTools', '--text']);
        assert.strictEqual(r.code, 0, r.stderr);
        assert.ok(r.stdout.includes('click') && r.stdout.includes('extractTable'), r.stdout.slice(0, 300));
    });
    it('unknown commands exit 1 with suggestions', async () => {
        const r = await runCli(['clik', 'text=Save']);
        assert.strictEqual(r.code, 1);
        const j = JSON.parse(r.stdout);
        assert.strictEqual(j.error.code, 'UNKNOWN_COMMAND');
        assert.ok(JSON.stringify(j).includes('click'));
    });
    it('concurrent requests each get their own response', async () => {
        const rs = await Promise.all([runCli(['ping']), runCli(['help', '--text']), runCli(['ping'])]);
        for (const r of rs) assert.strictEqual(r.code, 0, r.stderr + r.stdout);
        assert.ok(rs[1].stdout.length > 100);
        assert.deepStrictEqual(fs.readdirSync(path.join(bridgeDir, 'responses')), []);
    });
    it('reports "not running" (exit 3) once the bridge stops', async () => {
        stopBridge();
        const r = await runCli(['ping'], 10000);
        assert.strictEqual(r.code, 3, r.stdout + r.stderr);
    });
});

function request(port: number, method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? undefined : JSON.stringify(body);
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
            let s = '';
            res.on('data', c => s += c);
            res.on('end', () => { try { resolve({ status: res.statusCode!, json: JSON.parse(s) }); } catch (e) { reject(e); } });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

function spawnAsync(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string; error?: Error }> {
    return new Promise(resolve => {
        const p = spawn(cmd, args, { env });
        let stdout = '', stderr = '';
        p.stdout.on('data', d => stdout += d);
        p.stderr.on('data', d => stderr += d);
        p.on('error', error => resolve({ status: null, stdout, stderr, error }));
        p.on('close', status => resolve({ status, stdout, stderr }));
    });
}

describe('HTTP API', () => {
    const api = new ApiServer(out);
    let port = 0;
    let token = '';
    it('starts on loopback and writes a 0600 token + port file', async () => {
        port = await api.start(0, '0.0.0.0');
        assert.ok(port > 0);
        token = fs.readFileSync(path.join(bridgeDir, 'api-token'), 'utf8').trim();
        assert.match(token, /^[0-9a-f]{64}$/);
        assert.strictEqual(fs.statSync(path.join(bridgeDir, 'api-token')).mode & 0o077, 0);
        assert.strictEqual(fs.readFileSync(path.join(bridgeDir, 'api-port'), 'utf8'), String(port));
    });
    it('/health needs no token', async () => {
        const r = await request(port, 'GET', '/health');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.authRequired, true);
    });
    it('rejects missing/wrong tokens and browser origins', async () => {
        assert.strictEqual((await request(port, 'POST', '/invoke', { tool: 'ping' })).status, 401);
        assert.strictEqual((await request(port, 'POST', '/invoke', { tool: 'ping' }, { Authorization: 'Bearer nope' })).status, 401);
        assert.strictEqual((await request(port, 'POST', '/invoke', { tool: 'ping' }, { Authorization: `Bearer ${token}`, Origin: 'https://evil.test' })).status, 403);
    });
    it('invokes with a bearer or X-WebCure-Token header', async () => {
        const a = await request(port, 'POST', '/invoke', { tool: 'ping' }, { Authorization: `Bearer ${token}` });
        assert.strictEqual(a.status, 200);
        assert.strictEqual(a.json.success, true);
        const b = await request(port, 'GET', '/tools', undefined, { 'X-WebCure-Token': token });
        assert.ok(b.json.tools.includes('click'));
    });
    it('unknown tool → 400 with error info', async () => {
        const r = await request(port, 'POST', '/invoke', { tool: 'nope' }, { Authorization: `Bearer ${token}` });
        assert.strictEqual(r.status, 400);
        assert.strictEqual(r.json.errorInfo.code, 'UNKNOWN_COMMAND');
    });
    it('Python client authenticates via the token file', async () => {
        const py = await spawnAsync('python3', ['-c', [
            'import sys; sys.path.insert(0, sys.argv[1])',
            'from webcure.client import WebCure',
            'c = WebCure()',
            'print(c.health(), c.call("ping")["ok"])',
        ].join('\n'), path.join(__dirname, '..', '..', 'python')], { ...process.env, WEBCURE_DIR: bridgeDir });
        if (py.error) return; // python3 not installed
        assert.strictEqual(py.status, 0, py.stderr);
        assert.strictEqual(py.stdout.trim(), 'True True');
    });
    it('stop removes the port file', () => {
        api.stop();
        assert.ok(!fs.existsSync(path.join(bridgeDir, 'api-port')));
    });
});

describe('python helpers', () => {
    it('_target_args honours prefixes and the selector heuristic', () => {
        const py = spawnSync('python3', ['-c', [
            'import sys, json; sys.path.insert(0, sys.argv[1])',
            'from webcure import _target_args as t',
            'print(json.dumps([t("Save"), t("#id"), t("label=User name"), t("role=button[name=Go]"), t("Name: foo"), t("ref=e12"), t("div.card")]))',
        ].join('\n'), path.join(__dirname, '..', '..', 'python')], { encoding: 'utf8' });
        if (py.error) return;
        assert.strictEqual(py.status, 0, py.stderr);
        const [a, b, c, d, e, f, g] = JSON.parse(py.stdout);
        assert.strictEqual(a.text, 'Save');
        assert.strictEqual(b.selector, '#id');
        assert.strictEqual(c.label, 'User name');
        assert.deepStrictEqual([d.role, d.name], ['button', 'Go']);
        assert.strictEqual(e.text, 'Name: foo');
        assert.strictEqual(f.ref, 'e12');
        assert.strictEqual(g.selector, 'div.card');
    });
});

run().finally(() => { stopBridge(); fs.rmSync(tmp, { recursive: true, force: true }); setTimeout(() => process.exit(process.exitCode ?? 0), 50); });
