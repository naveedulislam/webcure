// ---------------------------------------------------------------------------
// WebCure -- Helpers shared by all tool implementations
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { getBridgeFolderSetting } from '../core/settings';
import type { Locator, Page } from 'playwright-core';
import { BrowserManager } from '../browserManager';
import { ResolveOptions, resolveTarget, TargetParams, TARGET_KEYS, describeTarget, hasTarget } from '../core/targeting';
import { ToolError } from '../core/errors';

export type PrepareResult = vscode.PreparedToolInvocation;

/** Build a prepareInvocation result. Omit `confirm` for read-only tools. */
export function prepared(message: string, confirm?: { title: string; message: string }): PrepareResult {
    if (!confirm) return { invocationMessage: message };
    return {
        invocationMessage: message,
        confirmationMessages: { title: confirm.title, message: new vscode.MarkdownString(confirm.message) },
    };
}

/** Copy the targeting fields out of a tool input. */
export function pickTarget(input: any): TargetParams & { element?: string } {
    const t: any = {};
    if (!input) return t;
    for (const k of TARGET_KEYS) {
        if (input[k] !== undefined && input[k] !== null && input[k] !== '') t[k] = input[k];
    }
    if (input.element) t.element = input.element;
    return t;
}

export function targetLabel(input: any): string {
    return input?.element || describeTarget(pickTarget(input));
}

export function requireTarget(input: any, what = 'element'): TargetParams {
    const t = pickTarget(input);
    if (!hasTarget(t)) {
        throw new ToolError('INVALID_ARGS', `No ${what} target given.`,
            'Provide one of: ref (from explorer_snapshot/explorer_find), selector, text, role(+name), label, placeholder, testId.');
    }
    return t;
}

/** Resolve the input's target on the active page. */
export async function locate(page: Page, input: any, opts: ResolveOptions = {}): Promise<Locator> {
    return resolveTarget(page, requireTarget(input), BrowserManager, opts);
}

/** Optional post-action wait: number (ms), 'load' | 'domcontentloaded' | 'networkidle'. */
export async function waitAfter(page: Page, spec: unknown): Promise<void> {
    if (spec === undefined || spec === null || spec === false) return;
    if (typeof spec === 'number') {
        await page.waitForTimeout(spec);
        return;
    }
    if (spec === 'load' || spec === 'domcontentloaded' || spec === 'networkidle') {
        await page.waitForLoadState(spec, { timeout: 30000 }).catch(() => undefined);
    }
}

/**
 * Run an action and report any dialog it triggered.
 * BrowserManager auto-handles dialogs, so actions never hang on them.
 */
export async function withDialogCapture<T>(fn: () => Promise<T>): Promise<{ value: T; dialogNote: string }> {
    BrowserManager.pickDialogInfo();
    const value = await fn();
    // Give a dialog handler fired by the action a moment to record its response.
    await new Promise(r => setTimeout(r, 50));
    const d = BrowserManager.getLastDialogInfo();
    const dialogNote = d ? ` (dialog ${d.type} "${d.message}" → ${d.response ?? 'pending'})` : '';
    return { value, dialogNote };
}

export function resolveUserPath(p: string): string {
    const trimmed = p.trim().replace(/^~(?=$|\/|\\)/, process.env.HOME || process.env.USERPROFILE || '~');
    if (path.isAbsolute(trimmed)) return trimmed;
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return path.resolve(ws ?? process.cwd(), trimmed);
}

export function artifactPath(prefix: string, ext: string, outputPath?: string): string {
    if (outputPath && outputPath.trim()) return resolveUserPath(outputPath);
    return path.join(BrowserManager.getArtifactsDir(), `webcure-${prefix}-${Date.now()}.${ext}`);
}

export function stringify(v: unknown): string {
    if (typeof v === 'string') return v;
    if (v === undefined) return 'undefined';
    try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

/** Attach structured data to a tool result (read by the bridge/API dispatcher). */
export function withData<T extends vscode.LanguageModelToolResult>(res: T, data: unknown): T {
    (res as any).__data = data;
    return res;
}

export function getData(res: unknown): unknown {
    return (res as any)?.__data;
}

/**
 * Base folder for WebCure state (sessions, artifacts, bridge):
 * `webcure.bridge.folder` setting → `<workspace>/.webcure` → `~/.webcure`.
 */
export function getWebcureDir(): string {
    const configured = getBridgeFolderSetting();
    if (configured) return configured;
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    return path.join(ws ?? os.homedir(), '.webcure');
}
