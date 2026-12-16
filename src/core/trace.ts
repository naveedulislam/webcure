// ---------------------------------------------------------------------------
// WebCure -- Action trace
// ---------------------------------------------------------------------------
//
// Records every tool dispatch (LM tool, bridge, API) while active, so an agent
// session can be replayed, reviewed, or turned into a script afterwards.
// No vscode import: unit-testable.
// ---------------------------------------------------------------------------

import * as fs from 'fs';
import * as path from 'path';

export interface TraceEntry {
    seq: number;
    time: string;
    tool: string;
    source: 'lm' | 'bridge' | 'api' | 'batch' | 'user';
    input: Record<string, unknown>;
    ok: boolean;
    durationMs: number;
    summary: string;
    url?: string;
    error?: string;
}

const SECRET_KEYS = /passw|passcode|passphrase|secret|token|api[_-]?key|credential|(^|[^a-z])(pass|pwd|otp|pin)([^a-z]|$)/i;

/** True when a field name/label/selector looks like it holds a secret. */
export function isSecretHint(hint: string): boolean {
    return !!hint && SECRET_KEYS.test(hint);
}

/** Redact obviously sensitive fields before they hit disk. */
export function redactInput(tool: string, input: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input ?? {})) {
        out[k] = SECRET_KEYS.test(k) ? '********' : v;
    }
    // A typed value going into a password-ish target.
    const hint = [input?.label, input?.name, input?.selector, input?.placeholder, input?.element].filter(Boolean).join(' ');
    if ((tool.endsWith('_type') || tool.endsWith('_interact')) && SECRET_KEYS.test(hint) && 'value' in out) {
        out.value = '********';
    }
    if (tool.endsWith('_fill_form') && Array.isArray(input?.fields)) {
        out.fields = (input.fields as any[]).map(f => {
            const fh = [f?.name, f?.label, f?.selector].filter(Boolean).join(' ');
            return SECRET_KEYS.test(fh) || f?.type === 'password' ? { ...f, value: '********' } : f;
        });
    }
    return out;
}

class TraceRecorder {
    private active = false;
    private entries: TraceEntry[] = [];
    private seq = 0;
    private filePath: string | undefined;
    private startedAt: string | undefined;

    isActive(): boolean { return this.active; }

    start(filePath?: string): void {
        this.active = true;
        this.entries = [];
        this.seq = 0;
        this.startedAt = new Date().toISOString();
        this.filePath = filePath;
        if (filePath) {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(filePath, '', { mode: 0o600 });
        }
    }

    stop(): { entries: number; filePath?: string } {
        this.active = false;
        return { entries: this.entries.length, filePath: this.filePath };
    }

    status() {
        return { active: this.active, entries: this.entries.length, startedAt: this.startedAt, filePath: this.filePath };
    }

    getEntries(): TraceEntry[] { return this.entries.slice(); }

    record(e: Omit<TraceEntry, 'seq' | 'time'>): void {
        if (!this.active) return;
        // Don't trace the trace tool itself.
        if (e.tool.endsWith('_trace')) return;
        const entry: TraceEntry = { seq: ++this.seq, time: new Date().toISOString(), ...e, input: redactInput(e.tool, e.input) };
        this.entries.push(entry);
        if (this.filePath) {
            try { fs.appendFileSync(this.filePath, JSON.stringify(entry) + '\n'); } catch { /* best effort */ }
        }
    }
}

export const Trace = new TraceRecorder();

// ---- Export formats --------------------------------------------------------

export function traceToMarkdown(entries: TraceEntry[]): string {
    const lines = ['# WebCure trace', '', `Steps: ${entries.length}`, '', '| # | Tool | Input | Result | ms |', '|---|------|-------|--------|----|'];
    for (const e of entries) {
        const inp = JSON.stringify(e.input).replace(/\|/g, '\\|').substring(0, 160);
        const res = (e.ok ? '✅ ' : '❌ ') + (e.ok ? e.summary : e.error ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').substring(0, 160);
        lines.push(`| ${e.seq} | ${e.tool} | \`${inp}\` | ${res} | ${e.durationMs} |`);
    }
    return lines.join('\n') + '\n';
}

function py(s: unknown): string {
    return JSON.stringify(String(s ?? ''));
}

/** Python Playwright locator expression for a tool input's target. */
export function pyLocator(input: Record<string, any>): string | undefined {
    let loc: string | undefined;
    if (input.selector) loc = `page.locator(${py(input.selector)})`;
    else if (input.role) loc = `page.get_by_role(${py(input.role)}${input.name ? `, name=${py(input.name)}` : ''}${input.exact ? ', exact=True' : ''})`;
    else if (input.label) loc = `page.get_by_label(${py(input.label)}${input.exact ? ', exact=True' : ''})`;
    else if (input.placeholder) loc = `page.get_by_placeholder(${py(input.placeholder)})`;
    else if (input.testId) loc = `page.get_by_test_id(${py(input.testId)})`;
    else if (input.text) loc = `page.get_by_text(${py(input.text)}${input.exact ? ', exact=True' : ''})`;
    else if (input.ref) return undefined; // refs are session-local
    if (!loc) return undefined;
    if (typeof input.nth === 'number') loc += `.nth(${input.nth})`;
    else loc += '.first';
    return loc;
}

/** Best-effort conversion of a trace into a standalone Playwright (Python) script. */
export function traceToPython(entries: TraceEntry[]): string {
    const body: string[] = [];
    for (const e of entries) {
        if (!e.ok) continue;
        const i = e.input as Record<string, any>;
        const name = e.tool.replace(/^explorer_/, '');
        const loc = pyLocator(i);
        const todo = (why: string) => body.push(`        # TODO step ${e.seq} (${e.tool}): ${why} ${JSON.stringify(i).substring(0, 120)}`);
        switch (name) {
            case 'navigate':
                if (i.action === 'back') body.push('        page.go_back()');
                else if (i.action === 'forward') body.push('        page.go_forward()');
                else if (i.action === 'reload') body.push('        page.reload()');
                else if (i.url) body.push(`        page.goto(${py(i.url)})`);
                break;
            case 'navigate_back': body.push('        page.go_back()'); break;
            case 'click':
                if (!loc) { todo('ref-based target'); break; }
                body.push(`        ${loc}.${i.double ? 'dblclick' : 'click'}()`);
                break;
            case 'hover': loc ? body.push(`        ${loc}.hover()`) : todo('ref-based target'); break;
            case 'type':
                if (!loc) { todo('ref-based target'); break; }
                body.push(`        ${loc}.fill(${i.value === '********' ? 'os.environ.get("WEBCURE_SECRET", "")' : py(i.value)})`);
                if (i.submit) body.push(`        ${loc}.press("Enter")`);
                break;
            case 'press_key':
                body.push(loc ? `        ${loc}.press(${py(i.key)})` : `        page.keyboard.press(${py(i.key)})`);
                break;
            case 'select_option':
                loc ? body.push(`        ${loc}.select_option(${Array.isArray(i.values) ? `[${i.values.map(py).join(', ')}]` : py(i.values)})`) : todo('ref-based target');
                break;
            case 'wait_for':
                if (i.text) body.push(`        page.get_by_text(${py(i.text)}).first.wait_for()`);
                else if (i.time) body.push(`        page.wait_for_timeout(${Number(i.time) * 1000})`);
                break;
            case 'wait_for_element': loc ? body.push(`        ${loc}.wait_for(state=${py(i.state ?? 'visible')})`) : todo('ref-based target'); break;
            case 'take_screenshot': body.push(`        page.screenshot(path="step_${e.seq}.png")`); break;
            case 'assert':
                if (loc && i.kind === 'visible') body.push(`        expect(${loc}).to_be_visible()`);
                else if (loc && i.kind === 'text') body.push(`        expect(${loc}).to_contain_text(${py(i.expected)})`);
                else if (i.kind === 'title') body.push(`        expect(page).to_have_title(re.compile(re.escape(${py(i.expected)})))`);
                else if (i.kind === 'url') body.push(`        expect(page).to_have_url(re.compile(re.escape(${py(i.expected)})))`);
                else todo('assertion');
                break;
            case 'snapshot': case 'find': case 'extract': case 'get': case 'page_info': case 'console_messages':
            case 'network_requests': case 'frames': case 'extract_table': case 'scrape_page': case 'scrape_menu':
                break; // read-only, nothing to replay
            default: todo('not convertible');
        }
    }
    return [
        '"""Generated by WebCure from an action trace."""',
        'import os',
        'import re',
        'from playwright.sync_api import sync_playwright, expect',
        '',
        'HEADLESS = os.environ.get("HEADLESS", "0").lower() in ("1", "true", "yes")',
        'STORAGE_STATE = os.environ.get("STORAGE_STATE", "")',
        '',
        '',
        'def main():',
        '    with sync_playwright() as p:',
        '        browser = p.chromium.launch(channel="chrome", headless=HEADLESS)',
        '        context = browser.new_context(storage_state=STORAGE_STATE if STORAGE_STATE and os.path.exists(STORAGE_STATE) else None)',
        '        page = context.new_page()',
        ...(body.length ? body : ['        pass']),
        '        browser.close()',
        '',
        '',
        'if __name__ == "__main__":',
        '    main()',
        '',
    ].join('\n');
}
