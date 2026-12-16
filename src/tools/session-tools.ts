// ---------------------------------------------------------------------------
// WebCure -- Session, download, network and table tools
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { Locator } from 'playwright-core';
import { BrowserManager } from '../browserManager';
import { ToolError, textResult, truncate } from '../core/errors';
import { getMaxOutputChars } from '../core/settings';
import { hasTarget } from '../core/targeting';
import { getActiveProfile } from '../profiles';
import { getWebcureDir, locate, pickTarget, prepared, resolveUserPath, stringify, targetLabel, withData } from './common';
import type { TargetInput } from '../tools';

type Opts<T> = vscode.LanguageModelToolInvocationOptions<T>;
type Prep<T> = vscode.LanguageModelToolInvocationPrepareOptions<T>;

// ---------------------------------------------------------------------------
// explorer_session -- save/restore login state (cookies + localStorage)
// ---------------------------------------------------------------------------

export interface SessionParams { action: 'save' | 'load' | 'list' | 'delete'; name?: string; url?: string; }

export function sessionsDir(): string {
    return path.join(getWebcureDir(), 'sessions');
}

export function sessionFile(name: string): string {
    if (!/^[\w.-]+$/.test(name)) {
        throw new ToolError('INVALID_ARGS', `Invalid session name "${name}".`, 'Use letters, digits, ".", "_" or "-".');
    }
    return path.join(sessionsDir(), `${name}.json`);
}

export class SessionTool implements vscode.LanguageModelTool<SessionParams> {
    async prepareInvocation(options: Prep<SessionParams>) {
        const { action, name } = options.input;
        const msg = `Session ${action}${name ? ` "${name}"` : ''}`;
        if (action === 'load') return prepared(msg, { title: 'Load saved session', message: `Restart the browser with saved session **${name}** (cookies and local storage).` });
        if (action === 'delete') return prepared(msg, { title: 'Delete saved session', message: `Delete saved session **${name}**.` });
        return prepared(msg);
    }
    async invoke(options: Opts<SessionParams>) {
        const { action, name, url } = options.input;
        if (action === 'list') {
            const dir = sessionsDir();
            const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')) : [];
            const rows = files.map(f => {
                const st = fs.statSync(path.join(dir, f));
                return { name: f.replace(/\.json$/, ''), savedAt: st.mtime.toISOString(), bytes: st.size };
            });
            return withData(textResult(rows.length
                ? `Saved sessions (${dir}):\n${rows.map(r => `- ${r.name} (saved ${r.savedAt})`).join('\n')}`
                : `No saved sessions in ${dir}.`), { sessions: rows });
        }
        if (!name) throw new ToolError('INVALID_ARGS', `name is required for session ${action}.`);
        const file = sessionFile(name);
        if (action === 'save') {
            const page = BrowserManager.getExistingPage();
            if (!page) throw new ToolError('NO_BROWSER', 'No browser is open — nothing to save.', 'Log in first, then save the session.');
            fs.mkdirSync(path.dirname(file), { recursive: true });
            await page.context().storageState({ path: file });
            fs.chmodSync(file, 0o600);
            return withData(textResult(`Session "${name}" saved to ${file}. It contains login cookies — keep it private (it is git-ignored under .webcure/).`), { path: file });
        }
        if (action === 'load') {
            if (!fs.existsSync(file)) throw new ToolError('NOT_FOUND', `No saved session "${name}".`, 'Use explorer_session with action "list" to see saved sessions.');
            const current = BrowserManager.getExistingPage()?.url();
            const page = await BrowserManager.relaunch({ storageState: file }, url ?? current);
            return textResult(`Session "${name}" loaded. URL: ${page.url()}`);
        }
        if (action === 'delete') {
            if (!fs.existsSync(file)) throw new ToolError('NOT_FOUND', `No saved session "${name}".`);
            fs.unlinkSync(file);
            return textResult(`Session "${name}" deleted`);
        }
        throw new ToolError('INVALID_ARGS', `Unknown session action "${action}".`, 'Use save, load, list or delete.');
    }
}

// ---------------------------------------------------------------------------
// explorer_downloads
// ---------------------------------------------------------------------------

export interface DownloadsParams { action?: 'list' | 'wait' | 'last'; timeout?: number; }

export class DownloadsTool implements vscode.LanguageModelTool<DownloadsParams> {
    async prepareInvocation(options: Prep<DownloadsParams>) { return prepared(`Downloads: ${options.input.action ?? 'list'}`); }
    async invoke(options: Opts<DownloadsParams>) {
        const action = options.input.action ?? 'list';
        if (action === 'wait') {
            const timeout = Math.min(options.input.timeout ?? 30000, 300000);
            try {
                // Only downloads that start after this call (plus any that finished in the last 2s).
                const d = await BrowserManager.waitForDownload(timeout, Date.now() - 2000);
                if (d.state === 'failed') throw new ToolError('INTERNAL', `Download failed: ${d.error ?? 'unknown error'}`);
                return withData(textResult(`Downloaded ${d.suggestedFilename} → ${d.path}`), d);
            } catch (e) {
                if (e instanceof ToolError) throw e;
                throw new ToolError('TIMEOUT', (e as Error).message, 'Trigger the download first (e.g. click the export button), then wait.');
            }
        }
        const all = BrowserManager.listDownloads();
        if (action === 'last') {
            const d = all[all.length - 1];
            if (!d) throw new ToolError('NOT_FOUND', 'No downloads yet.');
            return withData(textResult(`${d.suggestedFilename} [${d.state}] → ${d.path ?? '(pending)'}`), d);
        }
        return withData(textResult(all.length
            ? all.map(d => `#${d.id} ${d.suggestedFilename} [${d.state}] → ${d.path ?? '(pending)'}${d.error ? ` (${d.error})` : ''}`).join('\n')
            : 'No downloads yet.'), { downloads: all });
    }
}

// ---------------------------------------------------------------------------
// explorer_network_request -- details of one captured request (by id)
// ---------------------------------------------------------------------------

export interface NetworkRequestParams { id: number; includeBody?: boolean; maxBodyChars?: number; }

const SENSITIVE_HEADERS = /^(authorization|cookie|set-cookie|x-csrf-token|x-xsrf-token|proxy-authorization)$/i;

function redactHeaders(h: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(h)) out[k] = SENSITIVE_HEADERS.test(k) ? `<redacted ${v.length} chars>` : v;
    return out;
}

export class NetworkRequestTool implements vscode.LanguageModelTool<NetworkRequestParams> {
    async prepareInvocation(options: Prep<NetworkRequestParams>) { return prepared(`Reading request #${options.input.id}`); }
    async invoke(options: Opts<NetworkRequestParams>) {
        const { id, includeBody = true } = options.input;
        const maxBody = options.input.maxBodyChars ?? 20000;
        const entry = BrowserManager.getNetworkRequests().find(e => e.id === Number(id));
        if (!entry) throw new ToolError('NOT_FOUND', `No captured request #${id}.`, 'Use explorer_network_requests to list request ids.');
        const res = BrowserManager.getResponse(entry.id);
        const req = res?.request();
        const data: any = { ...entry };
        if (req) {
            data.requestHeaders = redactHeaders(await req.allHeaders().catch(() => req.headers()));
            const post = req.postData();
            if (post) data.requestBody = truncate(post, maxBody);
        }
        if (res) {
            data.responseHeaders = redactHeaders(await res.allHeaders().catch(() => res.headers()));
            if (includeBody) {
                const ct = data.responseHeaders['content-type'] ?? '';
                if (/json|text|xml|javascript|html|csv/i.test(ct)) {
                    const body = await res.text().catch((e: Error) => `<body unavailable: ${e.message}>`);
                    data.responseBody = truncate(body, maxBody, 'Raise maxBodyChars to see more.');
                } else {
                    data.responseBody = `<${ct || 'binary'} body not shown>`;
                }
            }
        } else {
            data.note = 'Response details are kept only for the most recent requests.';
        }
        return withData(textResult(truncate(stringify(data), getMaxOutputChars())), data);
    }
}

// ---------------------------------------------------------------------------
// explorer_wait_for_response -- wait for an API call (e.g. after a search)
// ---------------------------------------------------------------------------

export interface WaitForResponseParams { url: string; method?: string; status?: number; timeout?: number; lookbackMs?: number; }

function urlMatcher(pattern: string): (u: string) => boolean {
    // /regex/flags — only when the tail is valid flags, so paths like "/api/data" stay substrings.
    const m = /^\/(.+)\/([dgimsuy]*)$/.exec(pattern);
    if (m) {
        try {
            const re = new RegExp(m[1], m[2]);
            return u => re.test(u);
        } catch { /* not a regex: fall through */ }
    }
    if (pattern.includes('*')) {
        const re = new RegExp('^' + pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
        return u => re.test(u);
    }
    return u => u.includes(pattern);
}

export class WaitForResponseTool implements vscode.LanguageModelTool<WaitForResponseParams> {
    async prepareInvocation(options: Prep<WaitForResponseParams>) { return prepared(`Waiting for response ${options.input.url}`); }
    async invoke(options: Opts<WaitForResponseParams>) {
        const page = await BrowserManager.getPage();
        const { url, method, status, timeout = 30000, lookbackMs = 0 } = options.input;
        if (!url) throw new ToolError('INVALID_ARGS', 'url (substring, glob or /regex/) is required.');
        const match = urlMatcher(url);
        const ok = (u: string, m: string, s?: number) => match(u) && (!method || m.toUpperCase() === method.toUpperCase()) && (status === undefined || s === status);
        if (lookbackMs > 0) {
            const since = Date.now() - lookbackMs;
            const hit = BrowserManager.getNetworkRequests().reverse().find(e => e.startTime >= since && e.status !== undefined && ok(e.url, e.method, e.status));
            if (hit) return withData(textResult(`Already received: #${hit.id} ${hit.method} ${hit.url} → ${hit.status}`), hit);
        }
        try {
            const res = await page.waitForResponse(r => ok(r.url(), r.request().method(), r.status()), { timeout });
            const entry = BrowserManager.getNetworkRequests().reverse().find(e => e.url === res.url());
            return withData(textResult(`Received${entry ? ` #${entry.id}` : ''} ${res.request().method()} ${res.url()} → ${res.status()}`),
                { id: entry?.id, url: res.url(), status: res.status() });
        } catch {
            throw new ToolError('TIMEOUT', `No response matching ${url} within ${timeout}ms.`,
                'Start this wait before triggering the request, or use lookbackMs to accept a recent one.');
        }
    }
}

// ---------------------------------------------------------------------------
// explorer_extract_table -- structured rows from a table or ARIA grid
// ---------------------------------------------------------------------------

export interface ExtractTableParams extends TargetInput {
    maxRows?: number;
    format?: 'json' | 'csv' | 'markdown';
    outputPath?: string;
    columns?: string[];
}

export interface TableData { headers: string[]; rows: string[][]; totalRows: number; source: string; }

export function tableToCsv(t: TableData): string {
    const esc = (v: string) => /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
    return [t.headers, ...t.rows].map(r => r.map(c => esc(c ?? '')).join(',')).join('\n') + '\n';
}

export function tableToMarkdown(t: TableData): string {
    const esc = (v: string) => (v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
    const headers = t.headers.length ? t.headers : (t.rows[0] ?? []).map((_, i) => `col${i + 1}`);
    return [
        `| ${headers.map(esc).join(' | ')} |`,
        `| ${headers.map(() => '---').join(' | ')} |`,
        ...t.rows.map(r => `| ${headers.map((_, i) => esc(r[i] ?? '')).join(' | ')} |`),
    ].join('\n') + '\n';
}

export function selectColumns(t: TableData, columns?: string[]): TableData {
    if (!columns?.length || !t.headers.length) return t;
    const idx = columns.map(c => t.headers.findIndex(h => h.toLowerCase() === c.toLowerCase())).filter(i => i >= 0);
    if (!idx.length) return t;
    return { ...t, headers: idx.map(i => t.headers[i]), rows: t.rows.map(r => idx.map(i => r[i] ?? '')) };
}

async function readTable(loc: Locator, maxRows: number): Promise<TableData> {
    return loc.evaluate((root: Element, max: number) => {
        const clean = (el: Element | null) => ((el as HTMLElement)?.innerText ?? el?.textContent ?? '').replace(/\s+/g, ' ').trim();
        const table = root.tagName === 'TABLE' ? root : root.querySelector('table');
        if (table && !root.matches('[role="grid"],[role="treegrid"]')) {
            const t = table as HTMLTableElement;
            let headerCells = Array.from(t.querySelectorAll('thead tr:last-child th, thead tr:last-child td'));
            const bodyRows = Array.from(t.tBodies.length ? Array.from(t.tBodies).flatMap(b => Array.from(b.rows)) : Array.from(t.rows));
            if (!headerCells.length && bodyRows.length && bodyRows[0].querySelector('th')) headerCells = Array.from(bodyRows.shift()!.cells);
            const rows = bodyRows.filter(r => r.cells.length > 0);
            return {
                headers: headerCells.map(clean),
                rows: rows.slice(0, max).map(r => Array.from(r.cells).map(clean)),
                totalRows: rows.length, source: 'table',
            };
        }
        const rowEls = Array.from(root.querySelectorAll('[role="row"]'));
        const headerRow = rowEls.find(r => r.querySelector('[role="columnheader"]'));
        const headers = headerRow ? Array.from(headerRow.querySelectorAll('[role="columnheader"]')).map(clean) : [];
        const dataRows = rowEls.filter(r => r !== headerRow && r.querySelector('[role="gridcell"],[role="cell"]'));
        return {
            headers,
            rows: dataRows.slice(0, max).map(r => Array.from(r.querySelectorAll('[role="gridcell"],[role="cell"],[role="rowheader"]')).map(clean)),
            totalRows: dataRows.length, source: 'grid',
        };
    }, maxRows);
}

export class ExtractTableTool implements vscode.LanguageModelTool<ExtractTableParams> {
    async prepareInvocation(options: Prep<ExtractTableParams>) {
        return prepared(`Extracting table${hasTarget(pickTarget(options.input)) ? ` ${targetLabel(options.input)}` : ''}`);
    }
    async invoke(options: Opts<ExtractTableParams>) {
        const page = await BrowserManager.getPage();
        const i = options.input;
        const maxRows = Math.max(1, i.maxRows ?? 200);
        let loc: Locator | undefined;
        if (hasTarget(pickTarget(i))) {
            loc = await locate(page, i, { timeout: i.timeout });
        } else {
            for (const sel of getActiveProfile(page.url()).gridSelectors) {
                const l = page.locator(sel).filter({ visible: true }).first();
                if (await l.count().catch(() => 0)) { loc = l; break; }
            }
        }
        if (!loc) throw new ToolError('NOT_FOUND', 'No visible table or grid on the page.', 'Pass a selector/ref for the table, or check explorer_frames if it is inside an iframe.');
        const table = selectColumns(await readTable(loc, maxRows), i.columns);
        if (!table.rows.length && !table.headers.length) throw new ToolError('NOT_FOUND', 'The target has no table rows.', 'Point at a <table> or an element with role="grid".');
        const format = i.format ?? 'markdown';
        const body = format === 'csv' ? tableToCsv(table) : format === 'json' ? JSON.stringify(table, null, 2) : tableToMarkdown(table);
        let saved = '';
        if (i.outputPath) {
            const p = resolveUserPath(i.outputPath);
            fs.mkdirSync(path.dirname(p), { recursive: true });
            fs.writeFileSync(p, body);
            saved = `\nSaved to ${p}`;
        }
        const more = table.totalRows > table.rows.length ? ` (showing ${table.rows.length} of ${table.totalRows}; raise maxRows for more)` : '';
        const header = `${table.rows.length} row(s), ${table.headers.length} column(s) from ${table.source}${more}${saved}`;
        return withData(textResult(`${header}\n\n${truncate(body, getMaxOutputChars(), 'Use outputPath to save the full table.')}`), table);
    }
}
