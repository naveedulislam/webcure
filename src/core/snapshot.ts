// ---------------------------------------------------------------------------
// WebCure -- Accessibility snapshot capture + filtering
// ---------------------------------------------------------------------------
//
// Uses Playwright's AI snapshot (`page._snapshotForAI`) which embeds stable
// `[ref=eN]` markers that resolve through the `aria-ref=` selector engine.
// Falls back to `locator.ariaSnapshot()` (no refs) on older Playwright.
// ---------------------------------------------------------------------------

import type { Page } from 'playwright-core';

const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option',
    'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'treeitem',
    'gridcell', 'columnheader', 'row', 'cell',
]);
const CONTEXT_ROLES = new Set(['heading', 'dialog', 'alertdialog', 'alert', 'navigation', 'main', 'form', 'table', 'grid', 'tablist', 'menu', 'menubar', 'tree', 'banner', 'region']);

export interface SnapshotResult {
    yaml: string;
    hasRefs: boolean;
}

export async function captureSnapshot(page: Page, timeout = 10000): Promise<SnapshotResult> {
    const anyPage = page as any;
    if (typeof anyPage._snapshotForAI === 'function') {
        try {
            const snap = await anyPage._snapshotForAI({ timeout });
            const yaml = typeof snap === 'string' ? snap : (snap?.full ?? '');
            if (yaml) return { yaml, hasRefs: /\[ref=/.test(yaml) };
        } catch { /* fall back */ }
    }
    const yaml = await page.locator('body').ariaSnapshot({ timeout });
    return { yaml, hasRefs: false };
}

function indentOf(line: string): number {
    const m = line.match(/^(\s*)/);
    return m ? m[1].length : 0;
}

function roleOf(line: string): string | undefined {
    const m = line.match(/^\s*-\s+([a-zA-Z]+)/);
    return m?.[1];
}

export interface FilterOptions {
    /** Keep only interactive nodes (and structural context like headings/dialogs). */
    interactiveOnly?: boolean;
    /** Keep only the subtree under the first node whose line contains this text. */
    within?: string;
    /** Drop nodes deeper than this many levels (relative to the root). */
    maxDepth?: number;
}

/** Filter a YAML aria snapshot (pure; unit-tested). */
export function filterSnapshot(yaml: string, opts: FilterOptions): string {
    let lines = yaml.split('\n');

    if (opts.within) {
        const needle = opts.within.toLowerCase();
        const start = lines.findIndex(l => l.toLowerCase().includes(needle));
        if (start === -1) return '';
        const base = indentOf(lines[start]);
        const sub = [lines[start]];
        for (let i = start + 1; i < lines.length; i++) {
            if (lines[i].trim() === '') continue;
            if (indentOf(lines[i]) <= base) break;
            sub.push(lines[i]);
        }
        lines = sub.map(l => l.slice(Math.min(base, indentOf(l))));
    }

    if (opts.maxDepth !== undefined) {
        const root = Math.min(...lines.filter(l => l.trim()).map(indentOf));
        lines = lines.filter(l => (indentOf(l) - root) / 2 <= opts.maxDepth!);
    }

    if (opts.interactiveOnly) {
        lines = lines.filter(l => {
            const role = roleOf(l);
            if (!role) return false;
            return INTERACTIVE_ROLES.has(role) || CONTEXT_ROLES.has(role);
        });
    }

    return lines.join('\n');
}

/** Count `[ref=...]` markers. */
export function countRefs(yaml: string): number {
    return (yaml.match(/\[ref=/g) || []).length;
}
