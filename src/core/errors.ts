// ---------------------------------------------------------------------------
// WebCure -- Structured tool errors and result helpers
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';

export type ToolErrorCode =
    | 'NOT_FOUND'
    | 'AMBIGUOUS'
    | 'NOT_VISIBLE'
    | 'TIMEOUT'
    | 'INVALID_ARGS'
    | 'DISABLED'
    | 'NO_BROWSER'
    | 'ASSERTION_FAILED'
    | 'UNKNOWN_COMMAND'
    | 'CANCELLED'
    | 'INTERNAL';

/**
 * Error thrown by tools. The bridge/API turn it into `{ok:false, error:{code,message,hint}}`;
 * VS Code surfaces the message to the model.
 */
export class ToolError extends Error {
    readonly plainMessage: string;
    constructor(public code: ToolErrorCode, message: string, public hint?: string, public data?: unknown) {
        super(hint ? `${message}\nHint: ${hint}` : message);
        this.name = 'ToolError';
        this.plainMessage = message;
    }
}

/** Convert any thrown value into a {code,message,hint} triple. */
export function toErrorInfo(err: unknown): { code: ToolErrorCode; message: string; hint?: string } {
    if (err instanceof ToolError || (err && (err as any).name === 'ToolError')) {
        const e = err as ToolError;
        return { code: e.code, message: e.plainMessage ?? e.message, hint: e.hint };
    }
    const message = err instanceof Error ? err.message : String(err);
    if (/Timeout \d+ms exceeded|timed out/i.test(message)) {
        return { code: 'TIMEOUT', message };
    }
    if (/Target (page, context or browser has been closed|closed)|browser has been closed|Browser closed/i.test(message)) {
        return { code: 'NO_BROWSER', message, hint: 'The browser was closed. Run navigate to start a new session.' };
    }
    if (/strict mode violation/i.test(message)) {
        return { code: 'AMBIGUOUS', message, hint: 'Add nth=, exact=true, or a more specific selector/role.' };
    }
    return { code: 'INTERNAL', message };
}

export function textPart(text: string): vscode.LanguageModelTextPart {
    return new vscode.LanguageModelTextPart(text);
}

/** Image result part, when the running VS Code supports it. */
export function imagePart(data: Uint8Array, mime: string): unknown | undefined {
    const DataPart = (vscode as any).LanguageModelDataPart;
    if (DataPart && typeof DataPart.image === 'function') {
        try { return DataPart.image(data, mime); } catch { return undefined; }
    }
    return undefined;
}

export function result(parts: unknown[]): vscode.LanguageModelToolResult {
    return new vscode.LanguageModelToolResult(parts as any);
}

export function textResult(text: string): vscode.LanguageModelToolResult {
    return result([textPart(text)]);
}

/** Truncate long text, telling the model how to get more. */
export function truncate(text: string, max: number, hint = 'Use a narrower selector or maxLength to see more.'): string {
    if (max <= 0 || text.length <= max) return text;
    return `${text.slice(0, max)}\n… [truncated ${text.length - max} of ${text.length} chars. ${hint}]`;
}

/** Throw CANCELLED if the token was cancelled. */
export function throwIfCancelled(token?: vscode.CancellationToken): void {
    if (token?.isCancellationRequested) {
        throw new ToolError('CANCELLED', 'The operation was cancelled.');
    }
}
