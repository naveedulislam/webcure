// ---------------------------------------------------------------------------
// WebCure -- Inspection, assertion and page-level tools
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { Locator, Page } from 'playwright-core';
import { BrowserManager } from '../browserManager';
import { ToolError, textResult, truncate } from '../core/errors';
import { getMaxOutputChars } from '../core/settings';
import { hasTarget, resolveAll } from '../core/targeting';
import { getRecordingStatus, recordAgentStep } from '../recorder/step-recorder';
import { Trace } from '../core/trace';
import {
    artifactPath, locate, pickTarget, prepared, requireTarget, stringify, targetLabel, withData,
} from './common';
import type { TargetInput } from '../tools';

type Opts<T> = vscode.LanguageModelToolInvocationOptions<T>;
type Prep<T> = vscode.LanguageModelToolInvocationPrepareOptions<T>;

// ---------------------------------------------------------------------------
// explorer_get -- read one property of an element (or the page)
// ---------------------------------------------------------------------------

export type GetProperty =
    | 'text' | 'innerText' | 'value' | 'attribute' | 'checked' | 'visible' | 'enabled'
    | 'count' | 'boundingBox' | 'html' | 'outerHtml' | 'title' | 'url' | 'property';

export interface GetParams extends TargetInput { property: GetProperty; attribute?: string; }

async function readProperty(page: Page, input: GetParams): Promise<unknown> {
    const prop = input.property ?? 'text';
    if (prop === 'title') return page.title();
    if (prop === 'url') return page.url();
    const t = requireTarget(input);
    if (prop === 'count') return (await resolveAll(page, t, BrowserManager, { timeout: 0, limit: 1000 })).length;
    if (prop === 'visible') {
        const all = await resolveAll(page, t, BrowserManager, { timeout: 0, limit: 1 });
        return all.length > 0 && await all[0].isVisible();
    }
    const loc = await locate(page, input, { timeout: input.timeout });
    const timeout = input.timeout ?? 5000;
    switch (prop) {
        case 'text': return (await loc.textContent({ timeout }))?.trim() ?? '';
        case 'innerText': return loc.innerText({ timeout });
        case 'value': return loc.inputValue({ timeout });
        case 'checked': return loc.isChecked({ timeout });
        case 'enabled': return loc.isEnabled({ timeout });
        case 'boundingBox': return loc.boundingBox({ timeout });
        case 'html': return loc.innerHTML({ timeout });
        case 'outerHtml': return loc.evaluate((el: Element) => el.outerHTML, undefined, { timeout });
        case 'attribute':
            if (!input.attribute) throw new ToolError('INVALID_ARGS', 'attribute is required when property is "attribute".');
            return loc.getAttribute(input.attribute, { timeout });
        case 'property':
            if (!input.attribute) throw new ToolError('INVALID_ARGS', 'attribute (the DOM property name) is required when property is "property".');
            return loc.evaluate((el: any, name: string) => el[name], input.attribute, { timeout });
        default:
            throw new ToolError('INVALID_ARGS', `Unknown property "${prop}".`,
                'Use text, innerText, value, attribute, property, checked, visible, enabled, count, boundingBox, html, outerHtml, title or url.');
    }
}

export class GetTool implements vscode.LanguageModelTool<GetParams> {
    async prepareInvocation(options: Prep<GetParams>) {
        const t = hasTarget(pickTarget(options.input)) ? ` of ${targetLabel(options.input)}` : '';
        return prepared(`Reading ${options.input.property ?? 'text'}${t}`);
    }
    async invoke(options: Opts<GetParams>) {
        const page = await BrowserManager.getPage();
        const value = await readProperty(page, options.input);
        const label = hasTarget(pickTarget(options.input)) ? ` of ${targetLabel(options.input)}` : '';
        return withData(textResult(`${options.input.property ?? 'text'}${label}: ${truncate(stringify(value), getMaxOutputChars())}`), { value });
    }
}

// ---------------------------------------------------------------------------
// explorer_assert -- verify page state; recorded as an assertion step
// ---------------------------------------------------------------------------

export type AssertKind =
    | 'visible' | 'hidden' | 'text' | 'value' | 'checked' | 'unchecked' | 'enabled' | 'disabled'
    | 'count' | 'attribute' | 'title' | 'url' | 'pageContains';

export interface AssertParams extends TargetInput {
    kind: AssertKind;
    expected?: string | number;
    attribute?: string;
    match?: 'contains' | 'exact' | 'regex';
}

function matchString(actual: string, expected: string, mode: 'contains' | 'exact' | 'regex'): boolean {
    if (mode === 'exact') return actual.trim() === expected.trim();
    if (mode === 'regex') return new RegExp(expected).test(actual);
    return actual.toLowerCase().includes(expected.toLowerCase());
}

/** Map an assert target to recorder locators so the assertion ends up in generated scripts. */
export function targetToRecordedLocators(t: Record<string, any>): { strategy: string; value: string; confidence: number }[] {
    const out: { strategy: string; value: string; confidence: number }[] = [];
    if (t.testId) out.push({ strategy: 'testId', value: `[data-testid="${String(t.testId).replace(/"/g, '\\"')}"]`, confidence: 1.0 });
    if (t.role) out.push({ strategy: 'aria', value: t.name ? `${t.role}[name="${t.name}"]` : t.role, confidence: 0.9 });
    if (t.label) out.push({ strategy: 'ariaLabel', value: t.label, confidence: 0.85 });
    if (t.placeholder) out.push({ strategy: 'css', value: `[placeholder="${String(t.placeholder).replace(/"/g, '\\"')}"]`, confidence: 0.7 });
    if (t.text) out.push({ strategy: 'text', value: t.text, confidence: 0.6 });
    if (t.selector) {
        const sel = String(t.selector);
        const isXpath = sel.startsWith('//') || sel.startsWith('xpath=');
        out.push({ strategy: isXpath ? 'xpath' : 'css', value: sel.replace(/^xpath=/, ''), confidence: 0.5 });
    }
    return out;
}

const RECORDER_ASSERT_TYPE: Partial<Record<AssertKind, string>> = {
    visible: 'assert_visible', hidden: 'assert_not_visible', text: 'assert_text', value: 'assert_value',
    checked: 'assert_checked', unchecked: 'assert_not_checked', enabled: 'assert_enabled', disabled: 'assert_disabled',
    count: 'assert_count', attribute: 'assert_attribute', title: 'assert_title', url: 'assert_url', pageContains: 'assert_snapshot',
};

export class AssertTool implements vscode.LanguageModelTool<AssertParams> {
    async prepareInvocation(options: Prep<AssertParams>) {
        const { kind, expected } = options.input;
        const t = hasTarget(pickTarget(options.input)) ? ` ${targetLabel(options.input)}` : '';
        return prepared(`Assert${t} ${kind}${expected !== undefined ? ` "${expected}"` : ''}`);
    }

    async invoke(options: Opts<AssertParams>) {
        const page = await BrowserManager.getPage();
        const input = options.input;
        const kind = input.kind;
        if (!kind) throw new ToolError('INVALID_ARGS', 'kind is required.');
        const match = input.match ?? (kind === 'value' || kind === 'attribute' ? 'exact' : 'contains');
        const timeout = input.timeout ?? 5000;
        const pageLevel = kind === 'title' || kind === 'url' || kind === 'pageContains';
        if (!pageLevel) requireTarget(input);
        const needsExpected = ['text', 'value', 'count', 'attribute', 'title', 'url', 'pageContains'].includes(kind);
        if (needsExpected && (input.expected === undefined || input.expected === null)) {
            throw new ToolError('INVALID_ARGS', `expected is required for kind "${kind}".`);
        }
        const expected = String(input.expected ?? '');

        const check = async (): Promise<{ pass: boolean; actual: unknown }> => {
            const t = pickTarget(input);
            switch (kind) {
                case 'title': { const a = await page.title(); return { pass: matchString(a, expected, match), actual: a }; }
                case 'url': { const a = page.url(); return { pass: matchString(a, expected, match), actual: a }; }
                case 'pageContains': {
                    const a = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '');
                    return { pass: matchString(a, expected, match), actual: `${a.length} chars of page text` };
                }
                case 'count': {
                    const n = (await resolveAll(page, t, BrowserManager, { timeout: 0, limit: 1000 })).length;
                    return { pass: n === Number(expected), actual: n };
                }
                case 'hidden': {
                    const all = await resolveAll(page, t, BrowserManager, { timeout: 0, limit: 50 });
                    for (const l of all) if (await l.isVisible().catch(() => false)) return { pass: false, actual: 'visible' };
                    return { pass: true, actual: all.length ? 'hidden' : 'absent' };
                }
                case 'visible': {
                    const all = await resolveAll(page, t, BrowserManager, { timeout: 0, limit: 50 });
                    for (const l of all) if (await l.isVisible().catch(() => false)) return { pass: true, actual: 'visible' };
                    return { pass: false, actual: all.length ? 'hidden' : 'not found' };
                }
            }
            const all = await resolveAll(page, t, BrowserManager, { timeout: 0, limit: 1 });
            if (all.length === 0) return { pass: false, actual: 'element not found' };
            const loc: Locator = all[0];
            const q = { timeout: 1000 };
            switch (kind) {
                case 'text': { const a = (await loc.innerText(q).catch(() => loc.textContent(q))) ?? ''; return { pass: matchString(a, expected, match), actual: a }; }
                case 'value': { const a = await loc.inputValue(q); return { pass: matchString(a, expected, match), actual: a }; }
                case 'checked': { const a = await loc.isChecked(q); return { pass: a, actual: a ? 'checked' : 'unchecked' }; }
                case 'unchecked': { const a = await loc.isChecked(q); return { pass: !a, actual: a ? 'checked' : 'unchecked' }; }
                case 'enabled': { const a = await loc.isEnabled(q); return { pass: a, actual: a ? 'enabled' : 'disabled' }; }
                case 'disabled': { const a = await loc.isEnabled(q); return { pass: !a, actual: a ? 'enabled' : 'disabled' }; }
                case 'attribute': {
                    if (!input.attribute) throw new ToolError('INVALID_ARGS', 'attribute is required for kind "attribute".');
                    const a = await loc.getAttribute(input.attribute, q);
                    return { pass: a !== null && matchString(a, expected, match), actual: a };
                }
            }
            throw new ToolError('INVALID_ARGS', `Unknown assertion kind "${kind}".`);
        };

        // Poll until pass or timeout (auto-retrying, like Playwright's expect).
        const deadline = Date.now() + timeout;
        let last: { pass: boolean; actual: unknown } = { pass: false, actual: undefined };
        for (;;) {
            try { last = await check(); } catch (e) {
                if (e instanceof ToolError) throw e;
                last = { pass: false, actual: (e as Error).message.split('\n')[0] };
            }
            if (last.pass || Date.now() >= deadline) break;
            await page.waitForTimeout(250);
        }

        const what = pageLevel ? `page ${kind}` : `${targetLabel(input)} ${kind}`;
        const expectedText = needsExpected ? ` ${match} "${expected}"` : '';
        const recorded = this.recordStep(input, kind, expected, match);
        if (!last.pass) {
            throw new ToolError('ASSERTION_FAILED',
                `Assertion failed: expected ${what}${expectedText}; actual: ${truncate(stringify(last.actual), 500)}`,
                'Take an explorer_snapshot to see the current page state.');
        }
        return withData(textResult(`✓ Assertion passed: ${what}${expectedText}${recorded ? ' (recorded)' : ''}`), { pass: true, actual: last.actual });
    }

    private recordStep(input: AssertParams, kind: AssertKind, expected: string, match: string): boolean {
        if (!getRecordingStatus().recording) return false;
        const type = RECORDER_ASSERT_TYPE[kind];
        if (!type) return false;
        const t = pickTarget(input);
        const label = input.element || targetLabel(input);
        return recordAgentStep({
            type,
            timestamp: Date.now(),
            locators: targetToRecordedLocators(t),
            cssSelector: t.selector && !String(t.selector).startsWith('//') ? t.selector : '',
            label,
            accessibleName: t.name || t.label || '',
            assertionValue: kind === 'count' ? Number(expected) : expected,
            assertionAttribute: input.attribute,
            assertionMatchType: match === 'exact' ? 'exact' : 'contains',
            description: `Assert '${label}' ${kind}${expected ? ` "${expected.substring(0, 60)}"` : ''}`,
            source: 'agent',
        });
    }
}

// ---------------------------------------------------------------------------
// explorer_scroll
// ---------------------------------------------------------------------------

export interface ScrollParams extends TargetInput {
    direction?: 'up' | 'down' | 'left' | 'right';
    amount?: number;
    to?: 'top' | 'bottom' | 'element';
    container?: string;
}

export class ScrollTool implements vscode.LanguageModelTool<ScrollParams> {
    async prepareInvocation(options: Prep<ScrollParams>) {
        const i = options.input;
        return prepared(i.to === 'element' || (hasTarget(pickTarget(i)) && !i.direction)
            ? `Scrolling ${targetLabel(i)} into view` : `Scrolling ${i.to ?? i.direction ?? 'down'}`);
    }
    async invoke(options: Opts<ScrollParams>) {
        const page = await BrowserManager.getPage();
        const i = options.input;
        const hasT = hasTarget(pickTarget(i));
        if (i.to === 'element' || (hasT && !i.direction && !i.to)) {
            const loc = await locate(page, i, { timeout: i.timeout });
            await loc.scrollIntoViewIfNeeded({ timeout: i.timeout ?? 10000 });
            return textResult(`Scrolled ${targetLabel(i)} into view`);
        }
        const amount = i.amount ?? 600;
        const dir = i.direction ?? 'down';
        const dx = dir === 'left' ? -amount : dir === 'right' ? amount : 0;
        const dy = dir === 'up' ? -amount : dir === 'down' ? amount : 0;
        // A container selector, or the target itself, scrolls that element instead of the window.
        const container = i.container ? page.locator(i.container).first() : hasT ? await locate(page, i) : undefined;
        const res = await (container
            ? container.evaluate((el: Element, a: { dx: number; dy: number; to?: string }) => {
                if (a.to === 'top') el.scrollTo({ top: 0 });
                else if (a.to === 'bottom') el.scrollTo({ top: el.scrollHeight });
                else el.scrollBy(a.dx, a.dy);
                return { x: el.scrollLeft, y: el.scrollTop, h: el.scrollHeight, vh: el.clientHeight };
            }, { dx, dy, to: i.to })
            : page.evaluate((a: { dx: number; dy: number; to?: string }) => {
                const el = document.scrollingElement || document.documentElement;
                if (a.to === 'top') window.scrollTo({ top: 0 });
                else if (a.to === 'bottom') window.scrollTo({ top: el.scrollHeight });
                else window.scrollBy(a.dx, a.dy);
                return { x: window.scrollX, y: window.scrollY, h: el.scrollHeight, vh: window.innerHeight };
            }, { dx, dy, to: i.to }));
        const atEnd = res.y + res.vh >= res.h - 2;
        return withData(textResult(`Scrolled ${i.to ?? `${dir} ${amount}px`}${container ? ' in container' : ''}. Position: x=${res.x}, y=${res.y} of ${res.h}${atEnd ? ' (at bottom)' : ''}`), res);
    }
}

// ---------------------------------------------------------------------------
// explorer_frames -- list frames (use the index or name as the `frame` target)
// ---------------------------------------------------------------------------

export class FramesTool implements vscode.LanguageModelTool<Record<string, never>> {
    async prepareInvocation() { return prepared('Listing frames'); }
    async invoke() {
        const page = await BrowserManager.getPage();
        const frames = page.frames();
        const rows = await Promise.all(frames.map(async (f, idx) => {
            const el = idx === 0 ? null : await f.frameElement().catch(() => null);
            const id = el ? await el.getAttribute('id').catch(() => null) : null;
            const title = el ? await el.getAttribute('title').catch(() => null) : null;
            return { index: idx, name: f.name(), id, title, url: f.url(), main: idx === 0, parent: f.parentFrame() ? frames.indexOf(f.parentFrame()!) : null };
        }));
        const lines = rows.map(r => `${r.main ? '[main]' : `[${r.index}]`} name=${r.name || '-'} id=${r.id || '-'}${r.title ? ` title="${r.title}"` : ''} url=${r.url}${r.parent !== null ? ` parent=${r.parent}` : ''}`);
        return withData(textResult(`${rows.length} frame(s):\n${lines.join('\n')}\n\nTarget an iframe with frame: "<name|id|css selector>" on any element tool.`), { frames: rows });
    }
}

// ---------------------------------------------------------------------------
// explorer_page_info -- cheap status check, never launches a browser
// ---------------------------------------------------------------------------

export class PageInfoTool implements vscode.LanguageModelTool<Record<string, never>> {
    async prepareInvocation() { return prepared('Reading page info'); }
    async invoke() {
        const page = BrowserManager.getExistingPage();
        const rec = getRecordingStatus();
        const trace = Trace.status();
        if (!page) {
            const data = { browserOpen: false, recording: rec.recording, tracing: trace.active };
            return withData(textResult('No browser is open. Use explorer_navigate to start one.'), data);
        }
        const tabs = await BrowserManager.listTabs();
        const title = await page.title().catch(() => '');
        const viewport = page.viewportSize();
        const dialog = BrowserManager.getLastDialogInfo();
        const downloads = BrowserManager.listDownloads();
        const errors = BrowserManager.getConsoleMessages(true).length;
        const data = {
            browserOpen: true, url: page.url(), title, viewport, tabs, frames: page.frames().length,
            recording: rec.recording, recordingMode: rec.recording ? rec.mode : undefined, recordedSteps: rec.recording ? rec.steps : undefined,
            tracing: trace.active, lastDialog: dialog, downloads: downloads.length, consoleErrors: errors,
        };
        const lines = [
            `URL: ${data.url}`, `Title: ${title}`,
            `Viewport: ${viewport ? `${viewport.width}x${viewport.height}` : 'window size'}`,
            `Tabs: ${tabs.length} (active #${tabs.find(t => t.active)?.index ?? '?'})`,
            `Frames: ${data.frames}`,
            `Recording: ${rec.recording ? `yes (${rec.mode}, ${rec.steps} steps)` : 'no'}`,
            `Trace: ${trace.active ? `on (${trace.entries} entries)` : 'off'}`,
            `Console errors: ${errors}`, `Downloads: ${downloads.length}`,
            ...(dialog ? [`Last dialog: ${dialog.type} "${dialog.message}" → ${dialog.response ?? 'pending'}`] : []),
        ];
        return withData(textResult(lines.join('\n')), data);
    }
}

// ---------------------------------------------------------------------------
// explorer_highlight -- show the user which element a target resolves to
// ---------------------------------------------------------------------------

export interface HighlightParams extends TargetInput { durationMs?: number; color?: string; all?: boolean; }

export class HighlightTool implements vscode.LanguageModelTool<HighlightParams> {
    async prepareInvocation(options: Prep<HighlightParams>) { return prepared(`Highlighting ${targetLabel(options.input)}`); }
    async invoke(options: Opts<HighlightParams>) {
        const page = await BrowserManager.getPage();
        const i = options.input;
        const t = requireTarget(i);
        const locs = i.all ? await resolveAll(page, t, BrowserManager, { timeout: i.timeout ?? 5000, limit: 50 }) : [await locate(page, i, { timeout: i.timeout })];
        if (locs.length === 0) throw new ToolError('NOT_FOUND', `No element matches ${targetLabel(i)}.`);
        const duration = Math.min(i.durationMs ?? 2000, 30000);
        for (const l of locs) {
            await l.evaluate((el: HTMLElement, a: { color: string; duration: number }) => {
                const prev = el.style.outline;
                const prevOffset = el.style.outlineOffset;
                el.style.outline = `3px solid ${a.color}`;
                el.style.outlineOffset = '2px';
                el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                setTimeout(() => { el.style.outline = prev; el.style.outlineOffset = prevOffset; }, a.duration);
            }, { color: i.color ?? '#ff3366', duration }).catch(() => undefined);
        }
        return textResult(`Highlighted ${locs.length} element(s) for ${duration}ms`);
    }
}

// ---------------------------------------------------------------------------
// explorer_pdf -- save the page as PDF (headless Chromium only)
// ---------------------------------------------------------------------------

export interface PdfParams { outputPath?: string; format?: string; landscape?: boolean; printBackground?: boolean; }

export class PdfTool implements vscode.LanguageModelTool<PdfParams> {
    async prepareInvocation() { return prepared('Saving page as PDF'); }
    async invoke(options: Opts<PdfParams>) {
        const page = await BrowserManager.getPage();
        const filePath = artifactPath('page', 'pdf', options.input.outputPath);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        try {
            await page.pdf({
                path: filePath, format: options.input.format ?? 'A4',
                landscape: !!options.input.landscape, printBackground: options.input.printBackground !== false,
            });
        } catch (e) {
            const msg = (e as Error).message;
            if (/headless/i.test(msg)) {
                throw new ToolError('DISABLED', 'PDF export only works in headless mode.',
                    'Set webcure.browser.headless to true (or WEBCURE_HEADLESS=1), or use explorer_take_screenshot with fullPage instead.');
            }
            throw e;
        }
        return withData(textResult(`Saved PDF to ${filePath}`), { path: filePath });
    }
}

// ---------------------------------------------------------------------------
// explorer_mouse -- coordinate-level mouse control (canvas, maps, charts)
// ---------------------------------------------------------------------------

export interface MouseParams {
    action: 'move' | 'click' | 'dblclick' | 'down' | 'up' | 'wheel';
    x?: number; y?: number;
    button?: 'left' | 'right' | 'middle';
    deltaX?: number; deltaY?: number;
}

export class MouseTool implements vscode.LanguageModelTool<MouseParams> {
    async prepareInvocation(options: Prep<MouseParams>) {
        const { action, x, y } = options.input;
        const msg = `Mouse ${action}${x !== undefined ? ` at (${x}, ${y})` : ''}`;
        return action === 'move' || action === 'wheel' ? prepared(msg) : prepared(msg, { title: 'Mouse action', message: msg });
    }
    async invoke(options: Opts<MouseParams>) {
        const page = await BrowserManager.getPage();
        const { action, x, y, button = 'left', deltaX = 0, deltaY = 0 } = options.input;
        const needXY = action === 'move' || action === 'click' || action === 'dblclick';
        if (needXY && (typeof x !== 'number' || typeof y !== 'number')) throw new ToolError('INVALID_ARGS', `x and y are required for mouse ${action}.`);
        switch (action) {
            case 'move': await page.mouse.move(x!, y!, { steps: 5 }); break;
            case 'click': await page.mouse.click(x!, y!, { button }); break;
            case 'dblclick': await page.mouse.dblclick(x!, y!, { button }); break;
            case 'down': if (typeof x === 'number' && typeof y === 'number') await page.mouse.move(x, y); await page.mouse.down({ button }); break;
            case 'up': if (typeof x === 'number' && typeof y === 'number') await page.mouse.move(x, y); await page.mouse.up({ button }); break;
            case 'wheel': await page.mouse.wheel(deltaX, deltaY || (deltaX ? 0 : 400)); break;
            default: throw new ToolError('INVALID_ARGS', `Unknown mouse action "${action}".`);
        }
        return textResult(`Mouse ${action} done`);
    }
}

// ---------------------------------------------------------------------------
// explorer_emulate -- media, color scheme, offline, geolocation, extra headers
// ---------------------------------------------------------------------------

export interface EmulateParams {
    colorScheme?: 'light' | 'dark' | 'no-preference' | 'reset' | null;
    media?: 'screen' | 'print' | 'reset' | null;
    reducedMotion?: 'reduce' | 'no-preference' | 'reset' | null;
    offline?: boolean;
    geolocation?: { latitude?: number; longitude?: number; accuracy?: number } | null;
    extraHeaders?: Record<string, string>;
}

export class EmulateTool implements vscode.LanguageModelTool<EmulateParams> {
    async prepareInvocation() { return prepared('Updating browser emulation'); }
    async invoke(options: Opts<EmulateParams>) {
        const page = await BrowserManager.getPage();
        const ctx = page.context();
        const i = options.input;
        const done: string[] = [];
        const media: any = {};
        const unset = (v: string | null) => (v === 'reset' ? null : v);
        if (i.colorScheme !== undefined) media.colorScheme = unset(i.colorScheme);
        if (i.media !== undefined) media.media = unset(i.media);
        if (i.reducedMotion !== undefined) media.reducedMotion = unset(i.reducedMotion);
        if (Object.keys(media).length) { await page.emulateMedia(media); done.push(`media ${JSON.stringify(media)}`); }
        if (typeof i.offline === 'boolean') { await ctx.setOffline(i.offline); done.push(`offline=${i.offline}`); }
        if (i.geolocation !== undefined) {
            const g = i.geolocation;
            if (g && typeof g.latitude === 'number' && typeof g.longitude === 'number') {
                await ctx.grantPermissions(['geolocation']).catch(() => undefined);
                await ctx.setGeolocation({ latitude: g.latitude, longitude: g.longitude, accuracy: g.accuracy });
                done.push(`geolocation ${g.latitude},${g.longitude}`);
            } else {
                await ctx.setGeolocation(null);
                done.push('geolocation cleared');
            }
        }
        if (i.extraHeaders) { await ctx.setExtraHTTPHeaders(i.extraHeaders); done.push(`headers ${Object.keys(i.extraHeaders).join(', ')}`); }
        if (!done.length) throw new ToolError('INVALID_ARGS', 'Nothing to emulate.', 'Pass colorScheme, media, reducedMotion, offline, geolocation or extraHeaders.');
        return textResult(`Emulation updated: ${done.join('; ')}`);
    }
}

// ---------------------------------------------------------------------------
// explorer_storage -- cookies, localStorage, sessionStorage
// ---------------------------------------------------------------------------

export interface StorageParams {
    action: 'get' | 'set' | 'remove' | 'clear';
    type: 'cookies' | 'local' | 'session';
    key?: string;
    value?: string;
    domain?: string;
}

export class StorageTool implements vscode.LanguageModelTool<StorageParams> {
    async prepareInvocation(options: Prep<StorageParams>) {
        const { action, type, key } = options.input;
        const msg = `${action} ${type}${key ? ` "${key}"` : ''}`;
        return action === 'get' ? prepared(`Storage: ${msg}`) : prepared(`Storage: ${msg}`, { title: 'Modify browser storage', message: msg });
    }
    async invoke(options: Opts<StorageParams>) {
        const page = await BrowserManager.getPage();
        const { action, type, key, value, domain } = options.input;
        if (type === 'cookies') {
            const ctx = page.context();
            if (action === 'get') {
                let cookies = await ctx.cookies();
                if (key) cookies = cookies.filter(c => c.name === key);
                if (domain) cookies = cookies.filter(c => c.domain.includes(domain));
                const safe = cookies.map(c => ({ name: c.name, domain: c.domain, path: c.path, expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite, value: c.value.length > 80 ? c.value.substring(0, 80) + '…' : c.value }));
                return withData(textResult(`${cookies.length} cookie(s):\n${stringify(safe)}`), { cookies: safe });
            }
            if (action === 'set') {
                if (!key || value === undefined) throw new ToolError('INVALID_ARGS', 'key and value are required to set a cookie.');
                await ctx.addCookies([{ name: key, value, url: domain ? undefined : page.url(), domain: domain || undefined, path: domain ? '/' : undefined } as any]);
                return textResult(`Cookie "${key}" set`);
            }
            if (action === 'remove') {
                if (!key) throw new ToolError('INVALID_ARGS', 'key is required to remove a cookie.');
                await ctx.clearCookies({ name: key, ...(domain ? { domain } : {}) });
                return textResult(`Cookie "${key}" removed`);
            }
            await ctx.clearCookies(domain ? { domain } : undefined);
            return textResult(`Cookies cleared${domain ? ` for ${domain}` : ''}`);
        }
        if ((action === 'set' || action === 'remove') && !key) throw new ToolError('INVALID_ARGS', `key is required to ${action} ${type}Storage.`);
        const res = await page.evaluate((a: { action: string; type: string; key?: string; value?: string }) => {
            const s = a.type === 'local' ? window.localStorage : window.sessionStorage;
            if (a.action === 'get') {
                if (a.key) return { [a.key]: s.getItem(a.key) };
                const out: Record<string, string | null> = {};
                for (let n = 0; n < s.length; n++) { const k = s.key(n)!; out[k] = s.getItem(k); }
                return out;
            }
            if (a.action === 'set') { s.setItem(a.key!, a.value ?? ''); return null; }
            if (a.action === 'remove') { s.removeItem(a.key!); return null; }
            s.clear();
            return null;
        }, { action, type, key, value });
        if (action === 'get') return withData(textResult(truncate(stringify(res), getMaxOutputChars())), { items: res });
        return textResult(`${type}Storage ${action}${key ? ` "${key}"` : ''} done`);
    }
}
