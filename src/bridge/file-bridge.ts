// ---------------------------------------------------------------------------
// WebCure -- File-based command bridge (protocol v2)
// ---------------------------------------------------------------------------
//
// Lets any agent or terminal drive WebCure by writing JSON files: no MCP,
// no HTTP, no Language Model API needed. `.webcure/cli.js` wraps it.
//
// v2 (concurrent-safe):
//   client writes  .webcure/requests/<id>.json   {id, command, args}
//   extension      runs requests one at a time, in order
//   extension      writes .webcure/responses/<id>.json  {id, ok, text, data, error, ...}
//   client         reads and deletes the response
// All writes are atomic (tmp file + rename), files are mode 0600.
//
// v1 (legacy, single slot): input.json → output.json, still accepted.
//
// bridge.json holds a heartbeat so clients can tell whether VS Code is listening.
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

import { BRIDGE_INPUT, BRIDGE_OUTPUT, BRIDGE_CLI } from '../constants';
import { BrowserManager } from '../browserManager';
import { dispatch, DispatchResult } from '../tools/registry';
import { getWebcureDir } from '../tools/common';

export const BRIDGE_PROTOCOL_VERSION = 2;
const REQUESTS = 'requests';
const RESPONSES = 'responses';
const HEARTBEAT_FILE = 'bridge.json';
const POLL_MS = 250;
const HEARTBEAT_MS = 5000;
const STALE_REQUEST_MS = 10 * 60 * 1000;
const STALE_RESPONSE_MS = 10 * 60 * 1000;

let bridgeDir: string | null = null;
let watchers: fs.FSWatcher[] = [];
let pollTimer: NodeJS.Timeout | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let draining = false;
let drainAgain = false;
let extensionVersion = '0.0.0';
let log: vscode.OutputChannel | undefined;

export function getBridgeDir(): string | null {
    return bridgeDir;
}

/** Start the bridge in `<workspace>/.webcure` (or the `webcure.bridge.folder` setting). */
export function startBridge(context: vscode.ExtensionContext, outputChannel?: vscode.OutputChannel): string | null {
    stopBridge();
    log = outputChannel;
    extensionVersion = context.extension?.packageJSON?.version ?? extensionVersion;
    const dir = getWebcureDir();
    try {
        for (const sub of ['', REQUESTS, RESPONSES, 'artifacts']) {
            fs.mkdirSync(path.join(dir, sub), { recursive: true, mode: 0o700 });
        }
    } catch (e) {
        log?.appendLine(`Bridge: cannot create ${dir}: ${(e as Error).message}`);
        return null;
    }
    bridgeDir = dir;
    BrowserManager.setArtifactsDir(path.join(dir, 'artifacts'));

    writeCLIScript(dir);
    writeLocalGitignore(dir);
    cleanStale(dir);
    writeHeartbeat();

    // fs.watch is unreliable on some file systems, so a light poll backs it up.
    const kick = () => void drain();
    for (const d of [dir, path.join(dir, REQUESTS)]) {
        try { watchers.push(fs.watch(d, kick)); } catch { /* polling still works */ }
    }
    pollTimer = setInterval(kick, POLL_MS);
    heartbeatTimer = setInterval(writeHeartbeat, HEARTBEAT_MS);
    kick();
    log?.appendLine(`Bridge listening in ${dir} (protocol v${BRIDGE_PROTOCOL_VERSION})`);
    return dir;
}

export function stopBridge(): void {
    for (const w of watchers) { try { w.close(); } catch { /* ignore */ } }
    watchers = [];
    if (pollTimer) clearInterval(pollTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    pollTimer = heartbeatTimer = null;
    if (bridgeDir) safeDelete(path.join(bridgeDir, HEARTBEAT_FILE));
    bridgeDir = null;
}

// ---------------------------------------------------------------------------
// Queue processing
// ---------------------------------------------------------------------------

interface PendingRequest { kind: 'v1' | 'v2'; file: string; id: string; }

function listPending(dir: string): PendingRequest[] {
    const out: PendingRequest[] = [];
    const reqDir = path.join(dir, REQUESTS);
    let names: string[] = [];
    try { names = fs.readdirSync(reqDir); } catch { /* ignore */ }
    for (const n of names.filter(n => n.endsWith('.json')).sort()) {
        out.push({ kind: 'v2', file: path.join(reqDir, n), id: n.replace(/\.json$/, '') });
    }
    const v1 = path.join(dir, BRIDGE_INPUT);
    if (fs.existsSync(v1)) out.push({ kind: 'v1', file: v1, id: 'v1' });
    return out;
}

async function drain(): Promise<void> {
    if (draining) { drainAgain = true; return; }
    const dir = bridgeDir;
    if (!dir) return;
    draining = true;
    try {
        do {
            drainAgain = false;
            for (const req of listPending(dir)) {
                if (bridgeDir !== dir) return;
                await handleRequest(dir, req);
            }
        } while (drainAgain);
    } finally {
        draining = false;
    }
}

async function handleRequest(dir: string, req: PendingRequest): Promise<void> {
    let raw: string;
    try {
        raw = fs.readFileSync(req.file, 'utf-8');
    } catch {
        return; // already taken
    }
    let cmd: any;
    let parseError: string | undefined;
    try { cmd = JSON.parse(raw); } catch (e) { parseError = (e as Error).message; }
    if (parseError) {
        // Possibly half-written by a non-atomic (v1) client: give it a moment before failing.
        const age = (() => { try { return Date.now() - fs.statSync(req.file).mtimeMs; } catch { return Infinity; } })();
        if (age < 1000) return;
    }
    // Claim it so a second drain can't run it again.
    safeDelete(req.file);

    let id = req.id;
    let result: DispatchResult | Record<string, unknown>;
    try {
        if (parseError) throw new Error(parseError);
        if (cmd.id && /^[\w.-]+$/.test(String(cmd.id))) id = String(cmd.id);
        if (!cmd.command) {
            result = errorShape('unknown', 'INVALID_ARGS', 'Missing "command" field.');
        } else {
            result = await dispatch(String(cmd.command), cmd.args ?? {}, { source: 'bridge' });
        }
    } catch (e) {
        result = errorShape('unknown', 'INVALID_ARGS', `Invalid JSON request: ${(e as Error).message}`);
    }

    const payload = { id, protocol: BRIDGE_PROTOCOL_VERSION, ...result };
    if (req.kind === 'v1') {
        writeAtomic(path.join(dir, BRIDGE_OUTPUT), payload);
    } else {
        writeAtomic(path.join(dir, RESPONSES, `${id}.json`), payload);
    }
}

function errorShape(command: string, code: string, message: string) {
    return { ok: false, status: 'error', command, text: `ERROR [${code}]: ${message}`, error: { code, message }, durationMs: 0 };
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export function writeAtomic(file: string, data: unknown): void {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

function writeHeartbeat(): void {
    if (!bridgeDir) return;
    try {
        writeAtomic(path.join(bridgeDir, HEARTBEAT_FILE), {
            protocol: BRIDGE_PROTOCOL_VERSION,
            extensionVersion,
            pid: process.pid,
            lastSeen: Date.now(),
            browserOpen: BrowserManager.isRunning(),
            workspace: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
        });
    } catch { /* non-critical */ }
}

function writeCLIScript(dir: string): void {
    const cliPath = path.join(dir, BRIDGE_CLI);
    const candidates = [
        path.join(__dirname, 'cli-template.js'),                                    // out/src/bridge (copied by compile)
        path.join(__dirname, '..', '..', '..', 'src', 'bridge', 'cli-template.js'), // dev checkout
    ];
    const templatePath = candidates.find(p => fs.existsSync(p));
    try {
        if (templatePath) {
            fs.copyFileSync(templatePath, cliPath);
            fs.chmodSync(cliPath, 0o755);
        } else if (!fs.existsSync(cliPath)) {
            fs.writeFileSync(cliPath, '#!/usr/bin/env node\nconsole.error("CLI template not found. Reinstall the WebCure extension.");\nprocess.exit(1);\n', { mode: 0o755 });
        }
    } catch (e) {
        log?.appendLine(`Bridge: could not write cli.js: ${(e as Error).message}`);
    }
}

/** Keep the folder out of git without editing the user's own .gitignore. */
function writeLocalGitignore(dir: string): void {
    const gi = path.join(dir, '.gitignore');
    try {
        if (!fs.existsSync(gi)) fs.writeFileSync(gi, '# Created by WebCure: bridge files, sessions and artifacts are local-only.\n*\n');
    } catch { /* non-critical */ }
}

function cleanStale(dir: string): void {
    safeDelete(path.join(dir, BRIDGE_INPUT));
    safeDelete(path.join(dir, BRIDGE_OUTPUT));
    const now = Date.now();
    for (const [sub, maxAge] of [[REQUESTS, STALE_REQUEST_MS], [RESPONSES, STALE_RESPONSE_MS]] as const) {
        const d = path.join(dir, sub);
        let names: string[] = [];
        try { names = fs.readdirSync(d); } catch { continue; }
        for (const n of names) {
            const f = path.join(d, n);
            try {
                if (n.endsWith('.tmp') || now - fs.statSync(f).mtimeMs > maxAge) fs.unlinkSync(f);
            } catch { /* ignore */ }
        }
    }
}

function safeDelete(filePath: string): void {
    try { fs.unlinkSync(filePath); } catch { /* already gone */ }
}
