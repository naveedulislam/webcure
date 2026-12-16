// ---------------------------------------------------------------------------
// WebCure -- Tool registry and dispatcher
// ---------------------------------------------------------------------------
//
// Single source of truth for tool instances. Used by:
//   - VS Code Language Model tool registration (with tracing + error shaping)
//   - the file bridge (.webcure/cli.js)
//   - the HTTP API (python client)
//   - explorer_batch and the JSON script runner
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';
import * as fs from 'fs';
import { BrowserManager } from '../browserManager';
import { ToolError, toErrorInfo, truncate } from '../core/errors';
import { getMaxOutputChars } from '../core/settings';
import { Trace } from '../core/trace';
import { isRecording as isActionLogRecording, recordAction, startRecording, stopRecording } from '../recorder/action-log';
import { generatePythonScript } from '../recorder/script-generator';
import { allCommandNames, findToolSpec, mapCommand, TOOL_SPECS, ToolSpec } from '../bridge/command-map';
import { getData, resolveUserPath } from './common';
import {
    ClickTool, CloseTool, ConsoleMessagesTool, DragTool, EvaluateTool, ExtractTool, FileUploadTool, FillFormTool,
    FindTool, HandleDialogTool, HoverTool, InstallBrowserTool, InteractTool, NavigateBackTool, NavigateTool,
    NetworkRequestsTool, PressKeyTool, ResizeTool, ScrapeMenuTool, ScrapePageTool, ScreenshotTool, SelectTool,
    SnapshotTool, TabsTool, TypeFromFileTool, TypeTool, WaitForElementTool, WaitForTool,
} from '../tools';
import {
    AssertTool, EmulateTool, FramesTool, GetTool, HighlightTool, MouseTool, PageInfoTool, PdfTool, ScrollTool, StorageTool,
} from './extra-tools';
import { DownloadsTool, ExtractTableTool, NetworkRequestTool, SessionTool, WaitForResponseTool } from './session-tools';
import { OpenMenuTool, SearchTool, WaitIdleTool } from './app-tools';
import { BatchTool, RecordTool, TraceTool } from './control-tools';

export type AnyTool = vscode.LanguageModelTool<any>;

const FACTORIES: Record<string, () => AnyTool> = {
    navigate: () => new NavigateTool(), navigateBack: () => new NavigateBackTool(), tabs: () => new TabsTool(),
    resize: () => new ResizeTool(), close: () => new CloseTool(), install: () => new InstallBrowserTool(),
    click: () => new ClickTool(), hover: () => new HoverTool(), type: () => new TypeTool(), typeFromFile: () => new TypeFromFileTool(),
    pressKey: () => new PressKeyTool(), select: () => new SelectTool(), fillForm: () => new FillFormTool(), drag: () => new DragTool(),
    fileUpload: () => new FileUploadTool(), handleDialog: () => new HandleDialogTool(), interact: () => new InteractTool(),
    scroll: () => new ScrollTool(), mouse: () => new MouseTool(),
    snapshot: () => new SnapshotTool(), find: () => new FindTool(), extract: () => new ExtractTool(), get: () => new GetTool(),
    extractTable: () => new ExtractTableTool(), screenshot: () => new ScreenshotTool(), pageInfo: () => new PageInfoTool(),
    frames: () => new FramesTool(), highlight: () => new HighlightTool(), pdf: () => new PdfTool(),
    scrapeMenu: () => new ScrapeMenuTool(), scrapePage: () => new ScrapePageTool(),
    waitFor: () => new WaitForTool(), waitForElement: () => new WaitForElementTool(), waitIdle: () => new WaitIdleTool(),
    waitForResponse: () => new WaitForResponseTool(), assert: () => new AssertTool(),
    consoleMessages: () => new ConsoleMessagesTool(), networkRequests: () => new NetworkRequestsTool(),
    networkRequest: () => new NetworkRequestTool(), evaluate: () => new EvaluateTool(),
    session: () => new SessionTool(), storage: () => new StorageTool(), emulate: () => new EmulateTool(), downloads: () => new DownloadsTool(),
    openMenu: () => new OpenMenuTool(), search: () => new SearchTool(),
    record: () => new RecordTool(), trace: () => new TraceTool(), batch: () => new BatchTool(),
};

const instances = new Map<string, AnyTool>();

export function getToolInstance(key: string): AnyTool {
    let t = instances.get(key);
    if (!t) {
        const f = FACTORIES[key];
        if (!f) throw new ToolError('INTERNAL', `No implementation registered for tool "${key}".`);
        t = f();
        instances.set(key, t);
    }
    return t;
}

/** Tool instances keyed by short key (click, screenshot, …). */
export function getAllToolInstances(): Record<string, AnyTool> {
    const out: Record<string, AnyTool> = {};
    for (const s of TOOL_SPECS) out[s.key] = getToolInstance(s.key);
    return out;
}

let log: vscode.OutputChannel | undefined;
export function setRegistryLogger(channel: vscode.OutputChannel) { log = channel; }

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

export function resultText(result: vscode.LanguageModelToolResult | undefined): string {
    let text = '';
    for (const part of result?.content ?? []) {
        if (part instanceof vscode.LanguageModelTextPart) text += part.value;
        else if ((part as any)?.value && typeof (part as any).value === 'string') text += (part as any).value;
    }
    return text;
}

function cancellationRace<T>(p: Promise<T>, token?: vscode.CancellationToken): Promise<T> {
    if (!token) return p;
    if (token.isCancellationRequested) return Promise.reject(new ToolError('CANCELLED', 'Cancelled.'));
    let sub: vscode.Disposable | undefined;
    const cancelled = new Promise<never>((_, reject) => {
        sub = token.onCancellationRequested(() => reject(new ToolError('CANCELLED', 'Cancelled by user.')));
    });
    return Promise.race([p, cancelled]).finally(() => sub?.dispose());
}

export function formatError(info: { code: string; message: string; hint?: string }): string {
    return `ERROR [${info.code}]: ${info.message}${info.hint ? `\nHint: ${info.hint}` : ''}`;
}

// ---------------------------------------------------------------------------
// Language Model registration
// ---------------------------------------------------------------------------

/** Wraps a tool for vscode.lm: cancellation, tracing, logging and consistent error text. */
class LmToolWrapper implements vscode.LanguageModelTool<any> {
    constructor(private readonly spec: ToolSpec, private readonly inner: AnyTool) {}

    prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<any>, token: vscode.CancellationToken) {
        return this.inner.prepareInvocation?.(options, token);
    }

    async invoke(options: vscode.LanguageModelToolInvocationOptions<any>, token: vscode.CancellationToken) {
        const start = Date.now();
        try {
            const res = await cancellationRace(Promise.resolve(this.inner.invoke(options, token)), token);
            const text = resultText(res ?? undefined);
            Trace.record({ tool: this.spec.lmName, source: 'lm', input: options.input ?? {}, ok: true, durationMs: Date.now() - start, summary: text.split('\n')[0].substring(0, 200), url: BrowserManager.getExistingPage()?.url() });
            if (!this.spec.readOnly && isActionLogRecording()) recordAction(this.spec.key, options.input ?? {}, 'agent');
            log?.appendLine(`[lm] ${this.spec.lmName} ok (${Date.now() - start}ms)`);
            return res;
        } catch (err) {
            const info = toErrorInfo(err);
            Trace.record({ tool: this.spec.lmName, source: 'lm', input: options.input ?? {}, ok: false, durationMs: Date.now() - start, summary: '', error: info.message, url: BrowserManager.getExistingPage()?.url() });
            log?.appendLine(`[lm] ${this.spec.lmName} ${info.code}: ${info.message}`);
            // Thrown errors are shown to the model as the tool result and marked as failed in the UI.
            throw new Error(formatError(info));
        }
    }
}

export function registerLanguageModelTools(): vscode.Disposable[] {
    const out: vscode.Disposable[] = [];
    for (const spec of TOOL_SPECS) {
        try {
            out.push(vscode.lm.registerTool(spec.lmName, new LmToolWrapper(spec, getToolInstance(spec.key))));
        } catch (e) {
            log?.appendLine(`Failed to register ${spec.lmName}: ${(e as Error).message}`);
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Dispatcher (bridge, API, batch, script runner)
// ---------------------------------------------------------------------------

export interface DispatchOptions { source: 'bridge' | 'api' | 'batch' | 'user'; token?: vscode.CancellationToken; }

export interface DispatchResult {
    ok: boolean;
    /** v1 compatibility: "ok" | "error". */
    status: 'ok' | 'error';
    command: string;
    tool?: string;
    text: string;
    data?: unknown;
    error?: { code: string; message: string; hint?: string };
    durationMs: number;
    /** v1 compatibility: `result.output` held the text. */
    result?: Record<string, unknown>;
}

function okResult(command: string, tool: string | undefined, text: string, data: unknown, start: number): DispatchResult {
    return { ok: true, status: 'ok', command, tool, text, data, durationMs: Date.now() - start, result: { output: text, ...(data && typeof data === 'object' && !Array.isArray(data) ? data as object : data !== undefined ? { data } : {}) } };
}

function errResult(command: string, tool: string | undefined, err: unknown, start: number): DispatchResult {
    const error = toErrorInfo(err);
    const data = err instanceof ToolError ? err.data : undefined;
    return { ok: false, status: 'error', command, tool, text: formatError(error), error, ...(data !== undefined ? { data } : {}), durationMs: Date.now() - start };
}

const NO_TOKEN = new vscode.CancellationTokenSource().token;

export async function dispatch(command: string, args: Record<string, unknown> = {}, opts: DispatchOptions): Promise<DispatchResult> {
    const start = Date.now();
    const mapped = mapCommand(command, args ?? {});
    if (mapped.kind === 'unknown') {
        const hint = mapped.suggestions.length ? `Did you mean: ${mapped.suggestions.join(', ')}?` : 'Run "help" for the command list.';
        return errResult(command, undefined, new ToolError('UNKNOWN_COMMAND', `Unknown command "${command}".`, hint), start);
    }
    if (mapped.kind === 'special') {
        try {
            const { text, data } = await runSpecial(mapped.name, mapped.args, opts);
            return okResult(command, undefined, text, data, start);
        } catch (e) {
            return errResult(command, undefined, e, start);
        }
    }
    const { spec, input } = mapped;
    try {
        const tool = getToolInstance(spec.key);
        const token = opts.token ?? NO_TOKEN;
        const res = await cancellationRace(Promise.resolve(tool.invoke({ input, toolInvocationToken: undefined } as any, token)), opts.token);
        const text = truncate(resultText(res ?? undefined), getMaxOutputChars() * 2);
        Trace.record({ tool: spec.lmName, source: opts.source, input, ok: true, durationMs: Date.now() - start, summary: text.split('\n')[0].substring(0, 200), url: BrowserManager.getExistingPage()?.url() });
        if (!spec.readOnly && isActionLogRecording()) recordAction(command, args, opts.source === 'user' ? 'user' : 'agent');
        log?.appendLine(`[${opts.source}] ${command} → ${spec.lmName} ok (${Date.now() - start}ms)`);
        return okResult(command, spec.lmName, text, getData(res), start);
    } catch (e) {
        const info = toErrorInfo(e);
        Trace.record({ tool: spec.lmName, source: opts.source, input, ok: false, durationMs: Date.now() - start, summary: '', error: info.message, url: BrowserManager.getExistingPage()?.url() });
        log?.appendLine(`[${opts.source}] ${command} → ${spec.lmName} ${info.code}: ${info.message}`);
        return errResult(command, spec.lmName, e, start);
    }
}

async function runSpecial(name: string, a: Record<string, any>, opts: DispatchOptions): Promise<{ text: string; data?: unknown }> {
    switch (name) {
        case 'ping':
            return { text: 'pong', data: { browserOpen: BrowserManager.isRunning() } };
        case 'help':
        case 'listTools': {
            const tools = TOOL_SPECS.map(s => ({ name: s.lmName, key: s.key, readOnly: s.readOnly, aliases: s.aliases ?? [] }));
            return { text: `Commands:\n${allCommandNames().join(', ')}`, data: { tools, commands: allCommandNames() } };
        }
        case 'launchBrowser': {
            const page = await BrowserManager.getPage();
            if (a.url) await page.goto(String(a.url), { waitUntil: 'load' });
            const data = { url: page.url(), title: await page.title(), viewport: page.viewportSize() };
            return { text: `Browser ready: ${data.url}`, data };
        }
        case 'getPageContent': {
            const page = await BrowserManager.getPage();
            const html = await page.content();
            const max = Number(a.maxLength ?? 50000);
            return { text: truncate(html, max), data: { html: html.slice(0, max), length: html.length } };
        }
        case 'getPageText': {
            const page = await BrowserManager.getPage();
            const text = await page.innerText('body');
            const max = Number(a.maxLength ?? 50000);
            return { text: truncate(text, max), data: { text: text.slice(0, max), length: text.length } };
        }
        case 'getDialogText': {
            const d = BrowserManager.getLastDialogInfo();
            return { text: d ? `${d.type}: ${d.message}` : 'No dialog seen', data: { text: d?.message ?? null, type: d?.type ?? null, handled: d?.handled ?? false, response: d?.response ?? null } };
        }
        case 'startRecording':
            startRecording();
            return { text: 'Action recording started', data: { recording: true } };
        case 'stopRecording': {
            const actions = stopRecording();
            const script = actions.length > 0 ? generatePythonScript(actions) : null;
            return { text: `Recorded ${actions.length} action(s)`, data: { actionCount: actions.length, script } };
        }
        case 'restartExtensionHost':
            setTimeout(() => void vscode.commands.executeCommand('workbench.action.restartExtensionHost'), 200);
            return { text: 'Restarting extension host', data: { restarted: true } };
        case 'runScript': {
            const file = a.file ?? a.path;
            if (!file) throw new ToolError('INVALID_ARGS', 'Missing required argument "file".');
            const p = resolveUserPath(String(file));
            if (!fs.existsSync(p)) throw new ToolError('NOT_FOUND', `Script not found: ${p}`);
            const script = JSON.parse(fs.readFileSync(p, 'utf-8'));
            const steps: any[] = Array.isArray(script) ? script : script.steps ?? [];
            const stopOnError = (script.stopOnError ?? a.stopOnError) !== false;
            const results: DispatchResult[] = [];
            for (const step of steps) {
                const r = await dispatch(step.command ?? step.tool, step.args ?? step.params ?? step.input ?? {}, opts);
                results.push(r);
                if (!r.ok && stopOnError) break;
            }
            const failed = results.filter(r => !r.ok).length;
            const summary = `Ran ${results.length}/${steps.length} step(s), ${failed} failed`;
            if (failed && stopOnError) {
                const last = results[results.length - 1];
                throw new ToolError(last.error?.code as any ?? 'INTERNAL', `${summary}. Step ${results.length} (${last.command}): ${last.error?.message}`, last.error?.hint);
            }
            return { text: summary, data: { steps: results.length, failed, results: results.map(r => ({ command: r.command, ok: r.ok, text: r.text.substring(0, 500), error: r.error })) } };
        }
    }
    throw new ToolError('UNKNOWN_COMMAND', `Unknown command "${name}".`);
}

export { findToolSpec };
