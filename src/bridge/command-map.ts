// ---------------------------------------------------------------------------
// WebCure -- Tool catalogue and command mapping (pure; no vscode import)
// ---------------------------------------------------------------------------
//
// One table describes every tool. The LM registry, file bridge, HTTP API and
// unit tests all derive names and aliases from it, so they can't drift apart.
// ---------------------------------------------------------------------------

export interface ToolSpec {
    /** Language Model tool name (package.json `languageModelTools[].name`). */
    lmName: string;
    /** Short key used by the bridge/API (`click`, `takeScreenshot`, …). */
    key: string;
    /** Never changes page state, so needs no confirmation. */
    readOnly: boolean;
    /** Extra names accepted by the bridge/API. */
    aliases?: string[];
}

export const TOOL_SPECS: ToolSpec[] = [
    // Navigation & browser
    { lmName: 'explorer_navigate', key: 'navigate', readOnly: false, aliases: ['goto', 'open'] },
    { lmName: 'explorer_navigate_back', key: 'navigateBack', readOnly: false, aliases: ['goBack', 'back'] },
    { lmName: 'explorer_tabs', key: 'tabs', readOnly: false },
    { lmName: 'explorer_resize', key: 'resize', readOnly: false, aliases: ['resizeBrowser'] },
    { lmName: 'explorer_close', key: 'close', readOnly: false, aliases: ['closeBrowser'] },
    { lmName: 'explorer_install', key: 'install', readOnly: true, aliases: ['installBrowser'] },
    // Interaction
    { lmName: 'explorer_click', key: 'click', readOnly: false },
    { lmName: 'explorer_hover', key: 'hover', readOnly: false },
    { lmName: 'explorer_type', key: 'type', readOnly: false },
    { lmName: 'explorer_type_from_file', key: 'typeFromFile', readOnly: false },
    { lmName: 'explorer_press_key', key: 'pressKey', readOnly: false, aliases: ['press'] },
    { lmName: 'explorer_select_option', key: 'select', readOnly: false, aliases: ['selectOption'] },
    { lmName: 'explorer_fill_form', key: 'fillForm', readOnly: false },
    { lmName: 'explorer_drag', key: 'drag', readOnly: false, aliases: ['dragTo'] },
    { lmName: 'explorer_file_upload', key: 'fileUpload', readOnly: false, aliases: ['uploadFile', 'upload'] },
    { lmName: 'explorer_handle_dialog', key: 'handleDialog', readOnly: false, aliases: ['setDialogAction'] },
    { lmName: 'explorer_interact', key: 'interact', readOnly: false },
    { lmName: 'explorer_scroll', key: 'scroll', readOnly: true },
    { lmName: 'explorer_mouse', key: 'mouse', readOnly: false },
    // Reading the page
    { lmName: 'explorer_snapshot', key: 'snapshot', readOnly: true, aliases: ['getAccessibilityTree'] },
    { lmName: 'explorer_find', key: 'find', readOnly: true },
    { lmName: 'explorer_extract', key: 'extract', readOnly: true },
    { lmName: 'explorer_get', key: 'get', readOnly: true },
    { lmName: 'explorer_extract_table', key: 'extractTable', readOnly: true, aliases: ['table'] },
    { lmName: 'explorer_take_screenshot', key: 'screenshot', readOnly: true, aliases: ['takeScreenshot'] },
    { lmName: 'explorer_page_info', key: 'pageInfo', readOnly: true, aliases: ['getPageInfo', 'status'] },
    { lmName: 'explorer_frames', key: 'frames', readOnly: true, aliases: ['listFrames'] },
    { lmName: 'explorer_highlight', key: 'highlight', readOnly: true },
    { lmName: 'explorer_pdf', key: 'pdf', readOnly: true, aliases: ['savePdf'] },
    { lmName: 'explorer_scrape_menu', key: 'scrapeMenu', readOnly: true },
    { lmName: 'explorer_scrape_page', key: 'scrapePage', readOnly: true },
    // Waiting & verification
    { lmName: 'explorer_wait_for', key: 'waitFor', readOnly: true, aliases: ['waitForText'] },
    { lmName: 'explorer_wait_for_element', key: 'waitForElement', readOnly: true },
    { lmName: 'explorer_wait_idle', key: 'waitIdle', readOnly: true, aliases: ['waitForIdle'] },
    { lmName: 'explorer_wait_for_response', key: 'waitForResponse', readOnly: true },
    { lmName: 'explorer_assert', key: 'assert', readOnly: true, aliases: ['expect', 'verify'] },
    // Diagnostics
    { lmName: 'explorer_console_messages', key: 'consoleMessages', readOnly: true, aliases: ['console'] },
    { lmName: 'explorer_network_requests', key: 'networkRequests', readOnly: true, aliases: ['network'] },
    { lmName: 'explorer_network_request', key: 'networkRequest', readOnly: true, aliases: ['request'] },
    { lmName: 'explorer_evaluate', key: 'evaluate', readOnly: false, aliases: ['eval', 'runJs'] },
    // State & environment
    { lmName: 'explorer_session', key: 'session', readOnly: false },
    { lmName: 'explorer_storage', key: 'storage', readOnly: false },
    { lmName: 'explorer_emulate', key: 'emulate', readOnly: false },
    { lmName: 'explorer_downloads', key: 'downloads', readOnly: true },
    // App-aware (profile-driven, tuned for Saviynt)
    { lmName: 'explorer_open_menu', key: 'openMenu', readOnly: false, aliases: ['menu'] },
    { lmName: 'explorer_search', key: 'search', readOnly: false },
    // Control
    { lmName: 'explorer_record', key: 'record', readOnly: false },
    { lmName: 'explorer_trace', key: 'trace', readOnly: true },
    { lmName: 'explorer_batch', key: 'batch', readOnly: false, aliases: ['run'] },
];

/** Normalise a name so `take_screenshot`, `takeScreenshot` and `explorer_take_screenshot` all match. */
export function normalizeName(name: string): string {
    return String(name ?? '').trim().replace(/^explorer[_-]/i, '').replace(/[_\-\s]/g, '').toLowerCase();
}

const NAME_INDEX = new Map<string, ToolSpec>();
for (const spec of TOOL_SPECS) {
    const names = [spec.lmName, spec.key, spec.lmName.replace(/^explorer_/, ''), ...(spec.aliases ?? [])];
    for (const n of names) {
        const k = normalizeName(n);
        if (!NAME_INDEX.has(k)) NAME_INDEX.set(k, spec);
    }
}

export function findToolSpec(name: string): ToolSpec | undefined {
    return NAME_INDEX.get(normalizeName(name));
}

// ---------------------------------------------------------------------------
// Legacy bridge commands → tool + input
// ---------------------------------------------------------------------------

type Args = Record<string, any>;

/** Heuristic: does a legacy `target=` value look like a CSS/XPath selector rather than visible text? */
export function looksLikeSelector(v: string): boolean {
    const s = String(v ?? '').trim();
    if (!s) return false;
    if (/^(\/\/|\.\/|xpath=|css=|text=|role=|id=|#|\.[a-z_-]|\[)/i.test(s)) return true;
    // tag.class, tag#id, tag[attr], a > b, input:checked
    if (/^[a-z][a-z0-9-]*([.#[]|:[a-z-]+(\(|$|[\s.#[>:])| *> *)/i.test(s) && !/\s{2,}/.test(s) && !/[.!?]$/.test(s)) return true;
    return false;
}

const LEGACY_TARGET_KEYS = ['target', 'into', 'comboBox', 'leftOf', 'rightOf'];

/** Common legacy target arguments → TargetInput. `textKey` is the arg that holds the element text. */
function legacyTarget(a: Args, textKey = 'target'): Args {
    const t: Args = {};
    const v = a[textKey];
    if (!a.ref && !a.selector && typeof v === 'string' && v) {
        if (looksLikeSelector(v)) t.selector = v; else t.text = v;
    }
    if (a.leftOf && !a.toLeftOf) t.toLeftOf = a.leftOf;
    if (a.rightOf && !a.toRightOf) t.toRightOf = a.rightOf;
    if (typeof v === 'string' && v && !a.element) t.element = v;
    return t;
}

function strip(a: Args, keys: string[]): Args {
    const out: Args = {};
    for (const [k, v] of Object.entries(a ?? {})) if (!keys.includes(k) && v !== undefined) out[k] = v;
    return out;
}

function merge(a: Args, extra: Args, drop: string[] = []): Args {
    const out = { ...strip(a, [...LEGACY_TARGET_KEYS, ...drop]), ...extra };
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return out;
}

/** Commands handled by the dispatcher itself rather than a tool. */
export const SPECIAL_COMMANDS = [
    'launchBrowser', 'getPageContent', 'getPageText', 'getDialogText',
    'startRecording', 'stopRecording', 'restartExtensionHost', 'runScript', 'help', 'listTools', 'ping',
] as const;

export type MappedCommand =
    | { kind: 'tool'; spec: ToolSpec; input: Args }
    | { kind: 'special'; name: string; args: Args }
    | { kind: 'unknown'; name: string; suggestions: string[] };

const LEGACY: Record<string, (a: Args) => { key: string; input: Args }> = {
    click: a => ({ key: 'click', input: merge(a, legacyTarget(a)) }),
    hover: a => ({ key: 'hover', input: merge(a, legacyTarget(a)) }),
    doubleClick: a => ({ key: 'click', input: merge(a, { ...legacyTarget(a), double: true }) }),
    rightClick: a => ({ key: 'click', input: merge(a, { ...legacyTarget(a), button: 'right' }) }),
    typeText: a => ({ key: 'type', input: merge(a, { ...legacyTarget(a, 'into'), value: a.value ?? a.text }, ['text']) }),
    type: a => (a.into !== undefined
        ? { key: 'type', input: merge(a, { ...legacyTarget(a, 'into'), value: a.value ?? a.text }, ['text']) }
        : { key: 'type', input: merge(a, legacyTarget(a)) }),
    pressKey: a => ({ key: 'pressKey', input: merge(a, { key: a.key ?? a.target }) }),
    selectOption: a => ({
        key: 'select',
        input: merge(a, { ...legacyTarget(a, 'comboBox'), values: a.values ?? (a.value !== undefined ? [a.value] : undefined) }, ['value']),
    }),
    screenshot: a => ({ key: 'screenshot', input: merge(a, { outputPath: a.outputPath ?? a.filename ?? a.path }, ['filename', 'path']) }),
    uploadFile: a => ({ key: 'fileUpload', input: merge(a, { paths: typeof a.paths === 'string' ? a.paths.split(',').map((s: string) => s.trim()) : a.paths }) }),
    evaluate: a => ({ key: 'evaluate', input: merge(a, { function: a.function ?? a.expression, ...(a.target && !a.ref && !a.selector ? { selector: a.target } : {}) }, ['expression']) }),
    drag: a => ({
        key: 'drag',
        input: merge(a, {
            startRef: a.startRef, startElement: a.startElement ?? a.source,
            ...(a.source && !a.startRef && !a.startSelector ? (looksLikeSelector(a.source) ? { startSelector: a.source } : { startText: a.source }) : {}),
            endRef: a.endRef, endElement: a.endElement ?? a.target,
            ...(a.target && !a.endRef && !a.endSelector ? (looksLikeSelector(a.target) ? { endSelector: a.target } : { endText: a.target }) : {}),
        }, ['source']),
    }),
    dragTo: a => LEGACY.drag(a),
    scrollDown: a => ({ key: 'scroll', input: { direction: 'down', amount: a.pixels ?? a.amount ?? 500, ...strip(a, ['pixels']) } }),
    scrollUp: a => ({ key: 'scroll', input: { direction: 'up', amount: a.pixels ?? a.amount ?? 500, ...strip(a, ['pixels']) } }),
    scrollRight: a => ({ key: 'scroll', input: { direction: 'right', amount: a.pixels ?? a.amount ?? 300, ...strip(a, ['pixels']) } }),
    scrollLeft: a => ({ key: 'scroll', input: { direction: 'left', amount: a.pixels ?? a.amount ?? 300, ...strip(a, ['pixels']) } }),
    scrollToTop: () => ({ key: 'scroll', input: { to: 'top' } }),
    scrollToBottom: () => ({ key: 'scroll', input: { to: 'bottom' } }),
    refresh: () => ({ key: 'navigate', input: { action: 'reload' } }),
    reload: () => ({ key: 'navigate', input: { action: 'reload' } }),
    goForward: () => ({ key: 'navigate', input: { action: 'forward' } }),
    navigate: a => ({ key: 'navigate', input: merge(a, { url: a.url ?? a.target }) }),
    switchWindow: a => ({ key: 'tabs', input: { action: 'select', title: a.title, index: a.index } }),
    listTabs: () => ({ key: 'tabs', input: { action: 'list' } }),
    newTab: a => ({ key: 'tabs', input: { action: 'new', url: a.url } }),
    closeTab: a => ({ key: 'tabs', input: { action: 'close', index: a.index } }),
    selectTab: a => ({ key: 'tabs', input: { action: 'select', index: a.index, title: a.title } }),
    tabs: a => ({ key: 'tabs', input: { ...a, action: a.action ?? 'list' } }),
    waitForText: a => ({ key: 'waitFor', input: a.state === 'hidden' && a.text ? { ...strip(a, ['text', 'state']), textGone: a.text } : strip(a, ['state']) }),
    waitForElement: a => ({ key: 'waitForElement', input: merge(a, legacyTarget(a)) }),
    wait: a => ({ key: 'waitFor', input: typeof a.ms === 'number' ? { time: a.ms / 1000 } : a }),
    fullscreenBrowser: () => ({ key: 'resize', input: { preset: 'fullscreen' } }),
    highlight: a => ({ key: 'highlight', input: merge(a, legacyTarget(a)) }),
    handleDialog: a => ({ key: 'handleDialog', input: { ...a, accept: a.accept ?? true } }),
    setDialogAction: a => ({ key: 'handleDialog', input: { ...a, accept: a.accept ?? true } }),
    startStepRecorder: a => ({ key: 'record', input: { action: 'start', url: a.url, mode: a.mode } }),
    stopStepRecorder: () => ({ key: 'record', input: { action: 'stop' } }),
    find: a => ({ key: 'find', input: merge(a, legacyTarget(a)) }),
    interact: a => ({ key: 'interact', input: merge(a, legacyTarget(a)) }),
};

/** Map any bridge/API command (legacy name, tool key, alias or LM name) to a tool call. */
export function mapCommand(command: string, args: Args = {}): MappedCommand {
    const name = String(command ?? '').trim();
    if ((SPECIAL_COMMANDS as readonly string[]).includes(name)) return { kind: 'special', name, args };
    const legacy = LEGACY[name];
    if (legacy) {
        const { key, input } = legacy(args ?? {});
        const spec = findToolSpec(key)!;
        return { kind: 'tool', spec, input };
    }
    const spec = findToolSpec(name);
    if (spec) return { kind: 'tool', spec, input: { ...(args ?? {}) } };
    return { kind: 'unknown', name, suggestions: suggest(name) };
}

/** All accepted command names (for help and error messages). */
export function allCommandNames(): string[] {
    return [...new Set([...TOOL_SPECS.map(s => s.key), ...Object.keys(LEGACY), ...SPECIAL_COMMANDS])].sort();
}

function editDistance(a: string, b: string): number {
    const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) dp[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
    }
    return dp[a.length][b.length];
}

export function suggest(name: string, max = 3): string[] {
    const n = normalizeName(name);
    if (!n) return [];
    return allCommandNames()
        .map(c => ({ c, d: normalizeName(c).includes(n) || n.includes(normalizeName(c)) ? 0 : editDistance(n, normalizeName(c)) }))
        .filter(x => x.d <= Math.max(2, Math.floor(n.length / 3)))
        .sort((x, y) => x.d - y.d)
        .slice(0, max)
        .map(x => x.c);
}
