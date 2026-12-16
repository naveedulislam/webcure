// ---------------------------------------------------------------------------
// WebCure -- Control tools: recording, tracing, batching
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { BrowserManager } from '../browserManager';
import { ToolError, ToolErrorCode, textResult } from '../core/errors';
import { Trace, traceToMarkdown, traceToPython } from '../core/trace';
import { getRecordingStatus, RecordingMode, startStepRecorder, stopStepRecorder } from '../recorder/step-recorder';
import { getWebcureDir, prepared, resolveUserPath, withData } from './common';

type Opts<T> = vscode.LanguageModelToolInvocationOptions<T>;
type Prep<T> = vscode.LanguageModelToolInvocationPrepareOptions<T>;

// ---------------------------------------------------------------------------
// explorer_record -- the step recorder, driven by the agent
// ---------------------------------------------------------------------------

export interface RecordParams { action: 'start' | 'stop' | 'status'; mode?: RecordingMode; url?: string; scriptName?: string; folderName?: string; defaultWaitSeconds?: number; }

export class RecordTool implements vscode.LanguageModelTool<RecordParams> {
    async prepareInvocation(options: Prep<RecordParams>) {
        const { action, mode } = options.input;
        if (action === 'start') {
            return prepared('Starting step recorder', { title: 'Start recording', message: `Record browser steps (${mode ?? 'markdown'}). Your own clicks and typing in the browser will be recorded too.` });
        }
        return prepared(action === 'stop' ? 'Stopping step recorder' : 'Reading recorder status');
    }
    async invoke(options: Opts<RecordParams>) {
        const { action, mode = 'markdown', url, scriptName, folderName, defaultWaitSeconds } = options.input;
        if (action === 'status') {
            const s = getRecordingStatus();
            return withData(textResult(s.recording ? `Recording (${s.mode}): ${s.steps} step(s)${s.logDir ? `, output folder ${s.logDir}` : ''}` : 'Not recording'), s);
        }
        if (action === 'start') {
            if (getRecordingStatus().recording) throw new ToolError('INVALID_ARGS', 'A recording is already in progress.', 'Stop it first with action "stop".');
            const startUrl = url ?? BrowserManager.getExistingPage()?.url();
            const started = await startStepRecorder(startUrl && startUrl !== 'about:blank' ? startUrl : undefined, mode, { scriptName, folderName, defaultWaitSeconds });
            if (!started) throw new ToolError('CANCELLED', 'Recording did not start.');
            return textResult(`Recording started (${mode}). Use explorer_assert to add checks; stop with action "stop".`);
        }
        if (action === 'stop') {
            if (!getRecordingStatus().recording) throw new ToolError('INVALID_ARGS', 'Not recording.');
            const r = await stopStepRecorder();
            const files = [r?.markdownPath, r?.scriptPath].filter(Boolean);
            return withData(textResult(`Recording stopped: ${r?.steps ?? 0} step(s).${files.length ? `\nFiles:\n- ${files.join('\n- ')}` : ''}`), r);
        }
        throw new ToolError('INVALID_ARGS', `Unknown record action "${action}".`, 'Use start, stop or status.');
    }
}

// ---------------------------------------------------------------------------
// explorer_trace -- log every tool call; export as JSON / Markdown / Python
// ---------------------------------------------------------------------------

export interface TraceParams { action: 'start' | 'stop' | 'status' | 'export'; format?: 'json' | 'markdown' | 'python'; outputPath?: string; }

export class TraceTool implements vscode.LanguageModelTool<TraceParams> {
    async prepareInvocation(options: Prep<TraceParams>) { return prepared(`Trace: ${options.input.action}`); }
    async invoke(options: Opts<TraceParams>) {
        const { action, format = 'markdown', outputPath } = options.input;
        const dir = path.join(getWebcureDir(), 'traces');
        switch (action) {
            case 'start': {
                const file = path.join(dir, `trace-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
                Trace.start(file);
                return textResult(`Trace started → ${file}`);
            }
            case 'stop': {
                const r = Trace.stop();
                return withData(textResult(`Trace stopped: ${r.entries} entries${r.filePath ? ` (${r.filePath})` : ''}. Use action "export" to convert it.`), r);
            }
            case 'status':
                return withData(textResult(JSON.stringify(Trace.status(), null, 2)), Trace.status());
            case 'export': {
                const entries = Trace.getEntries();
                if (!entries.length) throw new ToolError('NOT_FOUND', 'The trace is empty.', 'Start a trace, run some tools, then export.');
                const ext = format === 'python' ? 'py' : format === 'json' ? 'json' : 'md';
                const body = format === 'python' ? traceToPython(entries) : format === 'json' ? JSON.stringify(entries, null, 2) : traceToMarkdown(entries);
                const file = outputPath ? resolveUserPath(outputPath) : path.join(dir, `trace-${Date.now()}.${ext}`);
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, body);
                return withData(textResult(`Exported ${entries.length} entries as ${format} → ${file}`), { path: file, entries: entries.length });
            }
        }
        throw new ToolError('INVALID_ARGS', `Unknown trace action "${action}".`, 'Use start, stop, status or export.');
    }
}

// ---------------------------------------------------------------------------
// explorer_batch -- run several tool calls in one round trip
// ---------------------------------------------------------------------------

export interface BatchStep { tool: string; input?: Record<string, unknown>; args?: Record<string, unknown>; continueOnError?: boolean; }
export interface BatchParams { steps: BatchStep[]; stopOnError?: boolean; }

export class BatchTool implements vscode.LanguageModelTool<BatchParams> {
    async prepareInvocation(options: Prep<BatchParams>) {
        const steps = options.input.steps ?? [];
        const list = steps.slice(0, 15).map((s, i) => `${i + 1}. ${s.tool} ${JSON.stringify(s.input ?? s.args ?? {}).substring(0, 100)}`).join('\n');
        return prepared(`Running ${steps.length} step(s)`, {
            title: 'Run batch',
            message: `Run these steps without further confirmation:\n\n\`\`\`\n${list}${steps.length > 15 ? `\n… and ${steps.length - 15} more` : ''}\n\`\`\``,
        });
    }
    async invoke(options: Opts<BatchParams>, token: vscode.CancellationToken) {
        const steps = options.input.steps;
        if (!Array.isArray(steps) || steps.length === 0) throw new ToolError('INVALID_ARGS', 'steps must be a non-empty array of {tool, input}.');
        if (steps.length > 100) throw new ToolError('INVALID_ARGS', 'A batch can have at most 100 steps.');
        // Lazy import: the registry imports this module.
        const { dispatch } = await import('./registry');
        const stopOnError = options.input.stopOnError !== false;
        const results: { step: number; tool: string; ok: boolean; text: string; error?: unknown }[] = [];
        for (let i = 0; i < steps.length; i++) {
            if (token?.isCancellationRequested) throw new ToolError('CANCELLED', `Batch cancelled after ${i} step(s).`);
            const s = steps[i];
            if (/batch$/i.test(String(s.tool ?? ''))) throw new ToolError('INVALID_ARGS', 'Batches cannot be nested.');
            const r = await dispatch(s.tool, (s.input ?? s.args ?? {}) as Record<string, unknown>, { source: 'batch', token });
            results.push({ step: i + 1, tool: s.tool, ok: r.ok, text: r.ok ? r.text : r.error?.message ?? 'error', error: r.error });
            if (!r.ok && stopOnError && !s.continueOnError) break;
        }
        const failed = results.filter(r => !r.ok).length;
        const lines = results.map(r => `${r.ok ? '✓' : '✗'} ${r.step}. ${r.tool}: ${r.text.split('\n').slice(0, 6).join('\n   ')}`);
        const skipped = steps.length - results.length;
        const summary = `Batch: ${results.length - failed} ok, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`;
        const data = { results, failed, skipped };
        // Steps marked continueOnError may fail without failing the batch.
        const hard = results.find(r => !r.ok && !steps[r.step - 1].continueOnError);
        if (hard) {
            const code = ((hard.error as any)?.code ?? 'INTERNAL') as ToolErrorCode;
            throw new ToolError(code, `${summary} (first failure: step ${hard.step} ${hard.tool})\n\n${lines.join('\n')}`, (hard.error as any)?.hint, data);
        }
        return withData(textResult(`${summary}\n\n${lines.join('\n')}`), data);
    }
}
