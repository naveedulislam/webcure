// ---------------------------------------------------------------------------
// WebCure -- App-aware tools (profile-driven; tuned for Saviynt)
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';
import type { Locator, Page } from 'playwright-core';
import { BrowserManager } from '../browserManager';
import { ToolError, textResult } from '../core/errors';
import { getActiveProfile, SiteProfile } from '../profiles';
import { locate, pickTarget, prepared, targetLabel, withData } from './common';
import { hasTarget } from '../core/targeting';
import type { TargetInput } from '../tools';

type Opts<T> = vscode.LanguageModelToolInvocationOptions<T>;
type Prep<T> = vscode.LanguageModelToolInvocationPrepareOptions<T>;

/**
 * Wait until no busy indicator is visible and the network has been quiet for `quietMs`.
 * Returns how long it waited.
 */
export async function waitForIdle(page: Page, profile: SiteProfile, timeout = 30000, quietMs = 500): Promise<{ waitedMs: number; idle: boolean }> {
    const start = Date.now();
    const deadline = start + timeout;
    let quietSince = Date.now();
    let lastCount = BrowserManager.getNetworkRequests().filter(e => e.status === undefined && !e.failure).length;
    const busySel = profile.busySelectors.join(', ');
    while (Date.now() < deadline) {
        const busy = await page.evaluate((sel: string) => {
            for (const el of Array.from(document.querySelectorAll(sel))) {
                const h = el as HTMLElement;
                const st = getComputedStyle(h);
                if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
                const r = h.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) return true;
            }
            return document.readyState !== 'complete';
        }, busySel).catch(() => false);
        // Pending fetch/XHR requests (static assets are ignored).
        const pending = BrowserManager.getNetworkRequests()
            .filter(e => e.status === undefined && !e.failure && (e.resourceType === 'xhr' || e.resourceType === 'fetch') && Date.now() - e.startTime < 20000).length;
        if (busy || pending > 0 || pending !== lastCount) quietSince = Date.now();
        lastCount = pending;
        if (Date.now() - quietSince >= quietMs) return { waitedMs: Date.now() - start, idle: true };
        await page.waitForTimeout(100);
    }
    return { waitedMs: Date.now() - start, idle: false };
}

// ---------------------------------------------------------------------------
// explorer_wait_idle
// ---------------------------------------------------------------------------

export interface WaitIdleParams { timeout?: number; quietMs?: number; }

export class WaitIdleTool implements vscode.LanguageModelTool<WaitIdleParams> {
    async prepareInvocation() { return prepared('Waiting for the app to finish loading'); }
    async invoke(options: Opts<WaitIdleParams>) {
        const page = await BrowserManager.getPage();
        const profile = getActiveProfile(page.url());
        const r = await waitForIdle(page, profile, options.input.timeout ?? 30000, options.input.quietMs ?? 500);
        if (!r.idle) {
            throw new ToolError('TIMEOUT', `Page still busy after ${r.waitedMs}ms (profile: ${profile.name}).`,
                'A spinner or a long-running request is still active. Increase timeout, or check explorer_network_requests.');
        }
        return withData(textResult(`Page idle after ${r.waitedMs}ms (profile: ${profile.name})`), r);
    }
}

// ---------------------------------------------------------------------------
// explorer_open_menu -- walk a navigation path like "Admin > Identity Repository > Users"
// ---------------------------------------------------------------------------

export interface OpenMenuParams { path: string | string[]; exact?: boolean; timeout?: number; }

export function parseMenuPath(p: string | string[]): string[] {
    if (Array.isArray(p)) return p.map(s => String(s).trim()).filter(Boolean);
    const str = String(p ?? '');
    // Prefer > › »; only fall back to " / " (spaced) so labels like "Import/Export" survive.
    const parts = /[>›»]/.test(str) ? str.split(/\s*[>›»]\s*/) : str.split(/\s+\/\s+/);
    return parts.map(s => s.trim()).filter(Boolean);
}

async function findMenuEntry(page: Page, profile: SiteProfile, label: string, exact: boolean): Promise<Locator | undefined> {
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
    const want = norm(label);
    // 1) Profile menu selectors, filtered by text.
    for (const sel of profile.menuEntrySelectors) {
        const cands = page.locator(sel).filter({ hasText: exact ? new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i') : label });
        const n = await cands.count().catch(() => 0);
        for (let i = 0; i < Math.min(n, 20); i++) {
            const c = cands.nth(i);
            if (!(await c.isVisible().catch(() => false))) continue;
            const t = norm(await c.innerText().catch(() => ''));
            if (exact ? t === want : t.includes(want)) return c;
        }
    }
    // 2) Generic accessible fallbacks.
    for (const role of ['menuitem', 'link', 'treeitem', 'button', 'tab'] as const) {
        const c = page.getByRole(role, { name: label, exact }).first();
        if (await c.isVisible().catch(() => false)) return c;
    }
    const txt = page.getByText(label, { exact }).first();
    if (await txt.isVisible().catch(() => false)) return txt;
    return undefined;
}

export class OpenMenuTool implements vscode.LanguageModelTool<OpenMenuParams> {
    async prepareInvocation(options: Prep<OpenMenuParams>) {
        const p = parseMenuPath(options.input.path ?? '').join(' › ');
        return prepared(`Opening menu ${p}`, { title: 'Open menu', message: `Navigate: **${p}**` });
    }
    async invoke(options: Opts<OpenMenuParams>) {
        const page = await BrowserManager.getPage();
        const steps = parseMenuPath(options.input.path ?? '');
        if (!steps.length) throw new ToolError('INVALID_ARGS', 'path is required, e.g. "Admin > Identity Repository > Users".');
        const exact = options.input.exact ?? false;
        const timeout = options.input.timeout ?? 10000;
        const profile = getActiveProfile(page.url());
        const done: string[] = [];
        for (const label of steps) {
            const deadline = Date.now() + timeout;
            let entry: Locator | undefined;
            while (!entry && Date.now() < deadline) {
                entry = await findMenuEntry(page, profile, label, exact);
                if (!entry) await page.waitForTimeout(250);
            }
            if (!entry) {
                throw new ToolError('NOT_FOUND', `Menu entry "${label}" not found${done.length ? ` after ${done.join(' › ')}` : ''}.`,
                    'Use explorer_scrape_menu to list the available menu entries, or explorer_snapshot to inspect the navigation.');
            }
            await entry.scrollIntoViewIfNeeded().catch(() => undefined);
            await entry.click();
            done.push(label);
            await waitForIdle(page, profile, 15000, 300);
        }
        const title = await page.title().catch(() => '');
        return textResult(`Opened ${done.join(' › ')}\nURL: ${page.url()}\nTitle: ${title}`);
    }
}

// ---------------------------------------------------------------------------
// explorer_search -- type into the page's search box, submit, wait for results
// ---------------------------------------------------------------------------

export interface SearchParams extends TargetInput { query: string; submit?: 'enter' | 'button' | 'none'; waitForIdle?: boolean; }

export class SearchTool implements vscode.LanguageModelTool<SearchParams> {
    async prepareInvocation(options: Prep<SearchParams>) {
        return prepared(`Searching for "${options.input.query}"`, { title: 'Search', message: `Search for **${options.input.query}**` });
    }
    async invoke(options: Opts<SearchParams>) {
        const page = await BrowserManager.getPage();
        const i = options.input;
        if (i.query === undefined || i.query === null) throw new ToolError('INVALID_ARGS', 'query is required.');
        const profile = getActiveProfile(page.url());
        let box: Locator | undefined;
        if (hasTarget(pickTarget(i))) {
            box = await locate(page, i, { timeout: i.timeout });
        } else {
            for (const sel of profile.searchSelectors) {
                const l = page.locator(sel).filter({ visible: true }).first();
                if (await l.count().catch(() => 0)) { box = l; break; }
            }
            if (!box) {
                const l = page.getByRole('searchbox').or(page.getByPlaceholder(/search/i)).filter({ visible: true }).first();
                if (await l.count().catch(() => 0)) box = l;
            }
        }
        if (!box) throw new ToolError('NOT_FOUND', 'No visible search box found.', 'Pass the search field as a target (selector, label, placeholder or ref).');
        await box.fill(String(i.query));
        const submit = i.submit ?? 'enter';
        if (submit === 'enter') await box.press('Enter');
        else if (submit === 'button') {
            const btn = page.getByRole('button', { name: /search|go|apply/i }).filter({ visible: true }).first();
            if (await btn.count()) await btn.click(); else await box.press('Enter');
        }
        let idleNote = '';
        if (i.waitForIdle !== false) {
            const r = await waitForIdle(page, profile, 30000, 500);
            idleNote = r.idle ? ` (results settled after ${r.waitedMs}ms)` : ' (page still busy after 30s)';
        }
        const where = hasTarget(pickTarget(i)) ? ` in ${targetLabel(i)}` : '';
        return textResult(`Searched for "${i.query}"${where}${idleNote}. Use explorer_extract_table to read the results.`);
    }
}
