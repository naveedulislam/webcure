import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { dispatch } from './tools/registry';
import { TOOL_SPECS } from './bridge/command-map';
import { getWebcureDir } from './tools/common';

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Returns the API token, creating it (mode 0600) on first use. */
export function ensureApiToken(dir = getWebcureDir()): { token: string; file: string } {
    const file = path.join(dir, 'api-token');
    try {
        const existing = fs.readFileSync(file, 'utf-8').trim();
        if (existing.length >= 32) return { token: existing, file };
    } catch { /* create below */ }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, token + '\n', { mode: 0o600 });
    return { token, file };
}

function safeEqual(a: string, b: string): boolean {
    const ab = Buffer.from(a);
    const bb = Buffer.from(b);
    return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/**
 * Local HTTP API used by the Python client. Security model:
 * - binds to 127.0.0.1 only; rejects non-localhost Host headers (DNS rebinding)
 * - rejects any request carrying an Origin header (no browser access, no CORS)
 * - every endpoint except /health requires the token from `<webcureDir>/api-token`
 */
export class ApiServer {
    private server: http.Server | null = null;
    private startTime: Date | null = null;
    private _actualPort: number | null = null;
    private token = '';
    private tokenFile = '';

    constructor(private outputChannel: vscode.OutputChannel) { }

    public get actualPort(): number | null { return this._actualPort; }
    public get tokenPath(): string { return this.tokenFile; }

    public start(port: number, host = '127.0.0.1', maxRetries = 10): Promise<number> {
        if (this.server) return Promise.resolve(this._actualPort!);
        if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
            this.outputChannel.appendLine(`API Server: refusing to bind to non-loopback host "${host}"; using 127.0.0.1.`);
            host = '127.0.0.1';
        }
        const t = ensureApiToken();
        this.token = t.token;
        this.tokenFile = t.file;
        return new Promise((resolve, reject) => this.tryListen(port, host, maxRetries, 0, resolve, reject));
    }

    private send(res: http.ServerResponse, status: number, body: unknown) {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
    }

    private authorized(req: http.IncomingMessage): boolean {
        const auth = String(req.headers['authorization'] ?? '');
        const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
        const header = String(req.headers['x-webcure-token'] ?? '').trim();
        const given = bearer || header;
        return !!given && safeEqual(given, this.token);
    }

    private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
        const hostHeader = String(req.headers.host ?? '').replace(/:\d+$/, '');
        if (!ALLOWED_HOSTS.has(hostHeader)) return this.send(res, 403, { ok: false, success: false, error: 'Forbidden host' });
        if (req.headers.origin) return this.send(res, 403, { ok: false, success: false, error: 'Browser origins are not allowed' });

        const url = (req.url ?? '/').split('?')[0];
        if (url === '/health' && req.method === 'GET') {
            const uptime = this.startTime ? Math.floor((Date.now() - this.startTime.getTime()) / 1000) : 0;
            return this.send(res, 200, { status: 'ok', uptime, tools: TOOL_SPECS.length, authRequired: true });
        }
        if (!this.authorized(req)) {
            return this.send(res, 401, { ok: false, success: false, error: `Unauthorized. Send "Authorization: Bearer <token>" using the token in ${this.tokenFile}` });
        }
        if (url === '/tools' && req.method === 'GET') {
            return this.send(res, 200, { tools: TOOL_SPECS.map(s => s.key).sort(), specs: TOOL_SPECS });
        }
        if (url !== '/invoke') return this.send(res, 404, { ok: false, success: false, error: 'Not found. Endpoints: GET /health, GET /tools, POST /invoke' });
        if (req.method !== 'POST') return this.send(res, 405, { ok: false, success: false, error: 'Method not allowed' });
        if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return this.send(res, 415, { ok: false, success: false, error: 'Content-Type must be application/json' });
        }

        let body = '';
        let size = 0;
        let aborted = false;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES && !aborted) {
                aborted = true;
                this.send(res, 413, { ok: false, success: false, error: 'Request body too large' });
                req.destroy();
                return;
            }
            body += chunk;
        });
        req.on('end', async () => {
            if (aborted) return;
            let data: any;
            try { data = JSON.parse(body || '{}'); } catch {
                return this.send(res, 400, { ok: false, success: false, error: 'Invalid JSON body' });
            }
            const command = data.tool ?? data.command;
            const args = data.params ?? data.args ?? data.input ?? {};
            if (!command || typeof command !== 'string') return this.send(res, 400, { ok: false, success: false, error: 'Missing "tool"' });
            this.outputChannel.appendLine(`API invoke: ${command}`);
            try {
                const result = await dispatch(command, args, { source: 'api' });
                const status = result.ok ? 200 : (result.error?.code === 'UNKNOWN_COMMAND' || result.error?.code === 'INVALID_ARGS' ? 400 : 200);
                this.send(res, status, { ...result, success: result.ok, output: result.text, error: result.error?.message, errorInfo: result.error });
            } catch (e: any) {
                this.send(res, 500, { ok: false, success: false, error: e?.message ?? String(e) });
            }
        });
    }

    private tryListen(port: number, host: string, maxRetries: number, attempt: number, resolve: (port: number) => void, reject: (err: Error) => void) {
        const server = http.createServer((req, res) => {
            this.handle(req, res).catch(e => this.send(res, 500, { ok: false, success: false, error: String(e?.message ?? e) }));
        });
        server.on('error', (err: any) => {
            if (err.code === 'EADDRINUSE' && attempt < maxRetries) {
                this.outputChannel.appendLine(`Port ${port} in use, trying ${port + 1}...`);
                this.tryListen(port + 1, host, maxRetries, attempt + 1, resolve, reject);
            } else {
                this.outputChannel.appendLine(`API Server error: ${err.message}`);
                reject(err);
            }
        });
        server.listen(port, host, () => {
            const addr = server.address();
            port = typeof addr === 'object' && addr ? addr.port : port;
            this.server = server;
            this._actualPort = port;
            this.startTime = new Date();
            this.writePortFile(port);
            this.outputChannel.appendLine(`API Server started on http://${host}:${port} (token: ${this.tokenFile})`);
            resolve(port);
        });
    }

    private writePortFile(port: number | null) {
        const file = path.join(path.dirname(this.tokenFile || path.join(getWebcureDir(), 'x')), 'api-port');
        try {
            if (port === null) fs.rmSync(file, { force: true });
            else fs.writeFileSync(file, String(port), { mode: 0o600 });
        } catch { /* best effort */ }
    }

    public stop() {
        if (!this.server) return;
        this.server.close();
        this.server = null;
        this._actualPort = null;
        this.startTime = null;
        this.writePortFile(null);
        this.outputChannel.appendLine('API Server stopped');
    }
}
