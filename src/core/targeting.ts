// ---------------------------------------------------------------------------
// WebCure -- Unified element targeting
// ---------------------------------------------------------------------------
//
// Every element-oriented tool accepts the same target fields and resolves
// them here into a Playwright Locator:
//
//   ref          - from explorer_snapshot (e5, f1e3) or explorer_find (w1)
//   selector     - CSS, xpath=..., //xpath, text=..., link=..., role=...
//   text         - visible text
//   role + name  - ARIA role and accessible name
//   label        - associated <label> text / aria-label
//   placeholder  - input placeholder
//   testId       - data-testid
//   exact        - exact text/name matching
//   nth          - 0-based index among matches
//   frame        - iframe name, URL substring, or iframe selector
//   within       - container selector/text to scope the search
//   toLeftOf / toRightOf / above / below / near - positional filters
// ---------------------------------------------------------------------------

import type { Page, Frame, Locator, FrameLocator } from 'playwright-core';
import { ToolError } from './errors';

export interface TargetParams {
    ref?: string;
    selector?: string;
    text?: string;
    role?: string;
    name?: string;
    label?: string;
    placeholder?: string;
    testId?: string;
    exact?: boolean;
    nth?: number;
    index?: number;
    frame?: string;
    within?: string;
    toLeftOf?: string;
    toRightOf?: string;
    above?: string;
    below?: string;
    near?: string;
}

export const TARGET_KEYS: (keyof TargetParams)[] = [
    'ref', 'selector', 'text', 'role', 'name', 'label', 'placeholder', 'testId',
    'exact', 'nth', 'index', 'frame', 'within', 'toLeftOf', 'toRightOf', 'above', 'below', 'near',
];

type Scope = Page | Frame | FrameLocator | Locator;

/** Pluggable ref lookup so this module stays independent of BrowserManager. */
export interface RefResolver {
    getRefLocator(ref: string): Locator | undefined;
}

export function hasTarget(p: TargetParams): boolean {
    return !!(p.ref || p.selector || p.text || p.role || p.label || p.placeholder || p.testId);
}

export function describeTarget(p: TargetParams & { element?: string }): string {
    let d = '';
    if (p.ref) d = `ref=${p.ref}`;
    else if (p.role) d = `role=${p.role}${p.name ? ` name="${p.name}"` : ''}`;
    else if (p.label) d = `label="${p.label}"`;
    else if (p.placeholder) d = `placeholder="${p.placeholder}"`;
    else if (p.testId) d = `testId="${p.testId}"`;
    else if (p.text) d = `text="${p.text}"`;
    else if (p.selector) d = `selector="${p.selector}"`;
    else d = p.element || 'element';
    if (p.nth !== undefined) d += ` nth=${p.nth}`;
    if (p.frame) d += ` in frame "${p.frame}"`;
    if (p.within) d += ` within "${p.within}"`;
    if (p.toLeftOf) d += ` left of "${p.toLeftOf}"`;
    if (p.toRightOf) d += ` right of "${p.toRightOf}"`;
    if (p.above) d += ` above "${p.above}"`;
    if (p.below) d += ` below "${p.below}"`;
    if (p.near) d += ` near "${p.near}"`;
    return d;
}

/**
 * Parse a selector string into a locator.
 * Supports CSS, `xpath=`, `//...`, `text=`, `link=`, `role=button[name="Save"]`, `label=`, `placeholder=`, `testid=`.
 */
export function getLocator(scope: Scope, selector: string): Locator {
    const s = selector.trim();
    if (s.startsWith('link=')) return scope.getByRole('link', { name: s.slice(5) });
    if (s.startsWith('text=')) return scope.getByText(s.slice(5), { exact: false });
    if (s.startsWith('label=')) return scope.getByLabel(s.slice(6));
    if (s.startsWith('placeholder=')) return scope.getByPlaceholder(s.slice(12));
    if (s.startsWith('testid=')) return scope.getByTestId(s.slice(7));
    if (s.startsWith('xpath=')) return scope.locator(s);
    if (s.startsWith('//') || s.startsWith('(//')) return scope.locator(`xpath=${s}`);
    const role = s.match(/^role=([a-z]+)(?:\[name=["'](.+)["']\])?$/i);
    if (role) return scope.getByRole(role[1] as any, role[2] ? { name: role[2] } : undefined);
    return scope.locator(s);
}

/** Resolve a `frame` param to a scope: frame name, URL substring, or iframe selector. */
export function resolveFrameScope(page: Page, frame: string): Page | Frame | FrameLocator {
    const frames = page.frames();
    const byName = frames.find(f => f.name() === frame);
    if (byName) return byName;
    const byUrl = frames.find(f => f !== page.mainFrame() && f.url().includes(frame));
    if (byUrl) return byUrl;
    if (/^\d+$/.test(frame)) {
        const idx = parseInt(frame, 10);
        const child = frames.filter(f => f !== page.mainFrame())[idx];
        if (child) return child;
    }
    return page.frameLocator(frame);
}

function isSnapshotRef(ref: string): boolean {
    return /^(f\d+)?e\d+$/.test(ref);
}

function baseLocator(scope: Scope, p: TargetParams): Locator | undefined {
    const exact = p.exact === true;
    if (p.role) return scope.getByRole(p.role as any, { name: p.name ?? p.text, exact });
    if (p.label) return scope.getByLabel(p.label, { exact });
    if (p.placeholder) return scope.getByPlaceholder(p.placeholder, { exact });
    if (p.testId) return scope.getByTestId(p.testId);
    if (p.selector) {
        const loc = getLocator(scope, p.selector);
        return p.text ? loc.filter({ hasText: p.text }) : loc;
    }
    if (p.text) return scope.getByText(p.text, { exact });
    return undefined;
}

interface Box { x: number; y: number; width: number; height: number; }

/** Positional predicate shared by all tools (pure; unit-tested). */
export function matchesPosition(box: Box, anchor: Box, p: TargetParams): { ok: boolean; distance: number } {
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const ax = anchor.x + anchor.width / 2;
    const ay = anchor.y + anchor.height / 2;
    const distance = Math.hypot(cx - ax, cy - ay);
    const rowTol = Math.max(50, anchor.height);
    const colTol = Math.max(100, anchor.width);
    let ok = true;
    if (p.toLeftOf) ok = ok && cx < anchor.x && Math.abs(cy - ay) < rowTol;
    if (p.toRightOf) ok = ok && cx > anchor.x + anchor.width && Math.abs(cy - ay) < rowTol;
    if (p.above) ok = ok && cy < anchor.y && Math.abs(cx - ax) < colTol;
    if (p.below) ok = ok && cy > anchor.y + anchor.height && Math.abs(cx - ax) < colTol;
    if (p.near) ok = ok && distance < 200;
    return { ok, distance };
}

async function anchorBox(scope: Scope, text: string): Promise<Box> {
    const loc = scope.getByText(text, { exact: false });
    const count = await loc.count();
    for (let i = 0; i < Math.min(count, 20); i++) {
        const b = await loc.nth(i).boundingBox().catch(() => null);
        if (b && b.width > 0 && b.height > 0) return b;
    }
    throw new ToolError('NOT_FOUND', `Reference element "${text}" not found (or not visible).`,
        'Positional filters (below/above/toLeftOf/toRightOf/near) need a visible text anchor.');
}

export interface ResolveOptions {
    /** Wait up to this long for at least one match (ms). 0 = don't wait. */
    timeout?: number;
    /** If false, return a locator even when nothing matches yet (used by wait-for-hidden). */
    mustExist?: boolean;
}

/**
 * Resolve target params into all matching locators (best first).
 * Positional filters sort by distance to the anchor; otherwise visible matches come first.
 */
export async function resolveAll(
    page: Page,
    p: TargetParams,
    refs: RefResolver,
    opts: ResolveOptions & { limit?: number } = {},
): Promise<Locator[]> {
    const timeout = opts.timeout ?? 5000;
    const limit = opts.limit ?? 50;

    if (p.ref) {
        return [await resolveTarget(page, p, refs, opts)];
    }

    let scope: Scope = p.frame ? resolveFrameScope(page, p.frame) : page;
    if (p.within) scope = getLocator(scope, p.within).first();

    const base = baseLocator(scope, p);
    if (!base) {
        throw new ToolError('INVALID_ARGS', 'No target given.', 'Provide one of: ref, selector, text, role(+name), label, placeholder, testId.');
    }

    let count = await base.count();
    if (count === 0 && timeout > 0) {
        try {
            await base.first().waitFor({ state: 'attached', timeout });
            count = await base.count();
        } catch { /* fall through */ }
    }
    if (count === 0) return [];

    const positional = !!(p.toLeftOf || p.toRightOf || p.above || p.below || p.near);
    if (positional) {
        const anchorText = (p.toLeftOf || p.toRightOf || p.above || p.below || p.near)!;
        const anchor = await anchorBox(scope, anchorText);
        const hits: { i: number; distance: number }[] = [];
        for (let i = 0; i < Math.min(count, 200); i++) {
            const box = await base.nth(i).boundingBox().catch(() => null);
            if (!box || box.width === 0 || box.height === 0) continue;
            const m = matchesPosition(box, anchor, p);
            if (m.ok) hits.push({ i, distance: m.distance });
        }
        hits.sort((a, b) => a.distance - b.distance);
        return hits.slice(0, limit).map(h => base.nth(h.i));
    }

    const visible: Locator[] = [];
    const hidden: Locator[] = [];
    for (let i = 0; i < Math.min(count, limit); i++) {
        const loc = base.nth(i);
        if (count === 1 || await loc.isVisible().catch(() => false)) visible.push(loc); else hidden.push(loc);
    }
    return [...visible, ...hidden];
}

/**
 * Resolve target params into a single Locator.
 * Throws ToolError(NOT_FOUND | INVALID_ARGS).
 */
export async function resolveTarget(
    page: Page,
    p: TargetParams,
    refs: RefResolver,
    opts: ResolveOptions = {},
): Promise<Locator> {
    const timeout = opts.timeout ?? 5000;
    const mustExist = opts.mustExist !== false;
    const nth = p.nth ?? p.index;

    if (p.ref) {
        const registered = refs.getRefLocator(p.ref);
        let loc: Locator;
        if (registered) {
            loc = registered;
        } else if (isSnapshotRef(p.ref)) {
            loc = page.locator(`aria-ref=${p.ref}`);
        } else {
            throw new ToolError('NOT_FOUND', `Unknown ref "${p.ref}".`, 'Run explorer_snapshot (refs e1, e2, …) or explorer_find (refs w1, w2, …) first.');
        }
        if (!mustExist) return loc;
        let count = 0;
        try { count = await loc.count(); } catch { count = 0; }
        if (count === 0) {
            throw new ToolError('NOT_FOUND', `Element ref "${p.ref}" is no longer on the page.`,
                'Refs expire when the page navigates or re-renders. Run explorer_snapshot again.');
        }
        return loc.first();
    }

    const positional = !!(p.toLeftOf || p.toRightOf || p.above || p.below || p.near);
    if (!mustExist && !positional) {
        let scope: Scope = p.frame ? resolveFrameScope(page, p.frame) : page;
        if (p.within) scope = getLocator(scope, p.within).first();
        const base = baseLocator(scope, p);
        if (!base) throw new ToolError('INVALID_ARGS', 'No target given.', 'Provide one of: ref, selector, text, role(+name), label, placeholder, testId.');
        return nth !== undefined ? base.nth(nth) : base.first();
    }

    const all = await resolveAll(page, { ...p, nth: undefined, index: undefined }, refs, { timeout, limit: Math.max(50, (nth ?? 0) + 1) });
    if (all.length === 0) {
        const what = positional
            ? `${describeTarget({ ...p, toLeftOf: undefined, toRightOf: undefined, above: undefined, below: undefined, near: undefined })} positioned ${describeTarget({ toLeftOf: p.toLeftOf, toRightOf: p.toRightOf, above: p.above, below: p.below, near: p.near, element: ' ' }).trim()}`
            : describeTarget(p);
        throw new ToolError('NOT_FOUND', `No element matches ${what}.`,
            'Check spelling, try exact=false, a role/label target, frame=, or run explorer_snapshot to see what is on the page.');
    }
    if (nth !== undefined) {
        if (nth >= all.length) {
            throw new ToolError('NOT_FOUND', `Only ${all.length} element(s) match ${describeTarget({ ...p, nth: undefined, index: undefined })}; nth=${nth} requested.`);
        }
        return all[nth];
    }
    return all[0];
}
