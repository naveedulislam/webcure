// ---------------------------------------------------------------------------
// WebCure -- Language Model tool metadata + JSON input schemas.
//
// Source of truth for `contributes.languageModelTools` in package.json.
// Regenerate with:  npm run sync:tools   (checked by tests/unit/tool-schemas.test.ts)
// Pure module: no vscode import.
// ---------------------------------------------------------------------------

type Schema = Record<string, unknown>;

export interface ToolMeta {
    name: string;
    displayName: string;
    icon: string;
    userDescription: string;
    modelDescription: string;
    properties: Record<string, Schema>;
    required?: string[];
}

const str = (description: string, extra: Schema = {}): Schema => ({ type: 'string', description, ...extra });
const num = (description: string, extra: Schema = {}): Schema => ({ type: 'number', description, ...extra });
const bool = (description: string, extra: Schema = {}): Schema => ({ type: 'boolean', description, ...extra });
const oneOf = (values: string[], description: string, extra: Schema = {}): Schema => ({ type: 'string', enum: values, description, ...extra });
const strOrList = (description: string): Schema => ({ anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description });

/** Shared element-targeting fields (see src/core/targeting.ts). */
export const TARGET_PROPERTIES: Record<string, Schema> = {
    element: str('Short human-readable description of the element (for logs and confirmations).'),
    ref: str('Element ref from explorer_snapshot (e.g. "e12", "f1e3") or explorer_find (e.g. "w1"). Most reliable option.'),
    selector: str('CSS selector or XPath (prefix "xpath=" or start with "//").'),
    text: str('Visible text of the element (substring match unless exact=true).'),
    role: str('ARIA role, e.g. button, link, textbox, checkbox, combobox, tab, menuitem, row, cell.'),
    name: str('Accessible name used together with role, e.g. role=button name="Save".'),
    label: str('Text of the <label> or aria-label of a form field.'),
    placeholder: str('Placeholder text of an input.'),
    testId: str('data-testid attribute value.'),
    exact: bool('Require an exact (case-sensitive, whole-string) match for text/name/label.'),
    nth: num('0-based index when several elements match (default: first visible match).'),
    frame: str('Search inside this iframe (CSS selector, name or URL substring).'),
    within: str('Restrict the search to descendants of this CSS selector (e.g. a dialog or panel).'),
    toLeftOf: str('Pick the match closest to the left of the element with this visible text.'),
    toRightOf: str('Pick the match closest to the right of the element with this visible text.'),
    above: str('Pick the match closest above the element with this visible text.'),
    below: str('Pick the match closest below the element with this visible text.'),
    near: str('Pick the match nearest to the element with this visible text.'),
    timeout: num('Max time in ms to wait for the element (default from webcure.browser.actionTimeout).'),
};

const WAIT_AFTER: Schema = {
    anyOf: [{ type: 'number' }, { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle'] }],
    description: 'After the action, wait this many ms or for this load state.',
};

const withTarget = (props: Record<string, Schema>): Record<string, Schema> => ({ ...TARGET_PROPERTIES, ...props });

const TARGET_HELP = 'Target the element with ref (from explorer_snapshot/explorer_find), or role+name, label, text, placeholder, testId or selector. Positional modifiers (toLeftOf, toRightOf, above, below, near), within and frame narrow ambiguous matches.';

export const TOOL_META: ToolMeta[] = [
    // --- Navigation & browser ------------------------------------------------
    {
        name: 'explorer_navigate', displayName: 'Navigate to URL', icon: '$(globe)',
        userDescription: 'Open a URL, or go back/forward/reload.',
        modelDescription: 'Navigate the WebCure browser (launching it if needed). Pass url to open a page (scheme optional), or action=back|forward|reload. Returns the final URL and title. Follow with explorer_snapshot to see the page.',
        properties: {
            url: str('URL to open. "example.com" becomes https://example.com; absolute paths become file:// URLs.'),
            action: oneOf(['goto', 'back', 'forward', 'reload'], 'Navigation action (default goto when url is given).'),
            waitUntil: oneOf(['load', 'domcontentloaded', 'networkidle', 'commit'], 'Load state to wait for (default load).'),
            newTab: bool('Open the URL in a new tab.'),
            timeout: num('Navigation timeout in ms.'),
        },
    },
    {
        name: 'explorer_navigate_back', displayName: 'Navigate Back', icon: '$(arrow-left)',
        userDescription: 'Go back to the previous page.',
        modelDescription: 'Go back in browser history (same as explorer_navigate action=back).',
        properties: {},
    },
    {
        name: 'explorer_tabs', displayName: 'Manage Tabs', icon: '$(multiple-windows)',
        userDescription: 'List, open, select or close browser tabs.',
        modelDescription: 'Manage tabs and popup windows. action=list shows 1-based indices, titles and URLs (popups opened by the app appear here). action=select takes index or title (substring of title or URL). action=new optionally opens url. action=close closes index or the current tab.',
        properties: {
            action: oneOf(['list', 'new', 'select', 'close'], 'Tab operation.'),
            index: num('1-based tab index (from action=list).'),
            title: str('For select: substring of the tab title (or URL).'),
            url: str('For new: URL to open in the new tab.'),
        },
        required: ['action'],
    },
    {
        name: 'explorer_resize', displayName: 'Resize Window', icon: '$(screen-full)',
        userDescription: 'Resize the browser viewport.',
        modelDescription: 'Resize the viewport to width x height, or a preset (desktop 1440x900, tablet 820x1180, mobile 390x844, fullscreen = maximize the window).',
        properties: {
            preset: oneOf(['fullscreen', 'desktop', 'tablet', 'mobile'], 'Size preset.'),
            width: num('Viewport width in px.'),
            height: num('Viewport height in px.'),
        },
    },
    {
        name: 'explorer_close', displayName: 'Close Browser', icon: '$(close-all)',
        userDescription: 'Close the browser.',
        modelDescription: 'Close the WebCure browser and clear refs. The next tool call launches a fresh browser (use explorer_session load to restore a login).',
        properties: {},
    },
    {
        name: 'explorer_install', displayName: 'Install Browser', icon: '$(cloud-download)',
        userDescription: 'Check / install the browser used by WebCure.',
        modelDescription: 'Check that the configured browser (webcure.browser.channel: chrome, msedge or chromium) can be launched, and print install instructions if not.',
        properties: {},
    },

    // --- Acting --------------------------------------------------------------
    {
        name: 'explorer_click', displayName: 'Click Element', icon: '$(mouse)',
        userDescription: 'Click an element by ref, role, label, text or selector.',
        modelDescription: `Click an element. ${TARGET_HELP} Supports double click, right/middle button, modifier keys and waitAfter. Fails with AMBIGUOUS/NOT_FOUND and candidate hints instead of clicking the wrong element.`,
        properties: withTarget({
            button: oneOf(['left', 'right', 'middle'], 'Mouse button (default left).'),
            double: bool('Double-click.'),
            modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift', 'ControlOrMeta'] }, description: 'Modifier keys to hold.' },
            force: bool('Skip actionability checks (use only for covered elements).'),
            waitAfter: WAIT_AFTER,
        }),
    },
    {
        name: 'explorer_hover', displayName: 'Hover Element', icon: '$(eye)',
        userDescription: 'Hover the mouse over an element.',
        modelDescription: `Hover over an element (e.g. to open a hover menu or tooltip). ${TARGET_HELP}`,
        properties: withTarget({}),
    },
    {
        name: 'explorer_type', displayName: 'Type Text', icon: '$(edit)',
        userDescription: 'Type text into an input.',
        modelDescription: `Fill an input/textarea/contenteditable with value (replaces existing text unless append=true). ${TARGET_HELP} Use slowly=true for autocomplete fields that react to key events, submit=true to press Enter afterwards.`,
        properties: withTarget({
            value: str('Text to enter.'),
            submit: bool('Press Enter after typing.'),
            slowly: bool('Type one character at a time (triggers key handlers / autocomplete).'),
            append: bool('Append to the existing value instead of replacing it.'),
            waitAfter: WAIT_AFTER,
        }),
        required: ['value'],
    },
    {
        name: 'explorer_type_from_file', displayName: 'Type Text from File', icon: '$(file-code)',
        userDescription: 'Type the contents of a file into an input.',
        modelDescription: `Fill an input with the contents of a local file (e.g. a long JSON or SQL body). ${TARGET_HELP}`,
        properties: withTarget({
            filePath: str('Path to the file (absolute, ~/, or relative to the workspace).'),
            submit: bool('Press Enter after typing.'),
        }),
        required: ['filePath'],
    },
    {
        name: 'explorer_press_key', displayName: 'Press Key', icon: '$(keyboard)',
        userDescription: 'Press a key or key combination.',
        modelDescription: 'Press a key (Enter, Tab, Escape, ArrowDown, Control+A, Meta+K …). If a target is given the element is focused first; otherwise the key goes to the focused element.',
        properties: withTarget({
            key: str('Key or combination, Playwright syntax (e.g. "Enter", "Shift+Tab", "ControlOrMeta+A").'),
            repeat: num('Press the key this many times (default 1).'),
        }),
        required: ['key'],
    },
    {
        name: 'explorer_select_option', displayName: 'Select Option', icon: '$(list-selection)',
        userDescription: 'Choose option(s) in a dropdown.',
        modelDescription: `Select option(s) in a <select> by value or label. For custom (React/MUI/Saviynt) dropdowns it opens the combobox and clicks the matching option. ${TARGET_HELP}`,
        properties: withTarget({ values: strOrList('Option value(s) or visible label(s).') }),
        required: ['values'],
    },
    {
        name: 'explorer_fill_form', displayName: 'Fill Form', icon: '$(symbol-keyword)',
        userDescription: 'Fill several form fields at once.',
        modelDescription: 'Fill multiple fields in one call. Each field has a target (ref, label, name, placeholder, selector …) and a value; type is inferred (textbox, checkbox, radio, combobox, slider) unless given. Optional submit target is clicked at the end.',
        properties: {
            fields: {
                type: 'array',
                description: 'Fields to fill, in order.',
                items: {
                    type: 'object',
                    properties: {
                        ...TARGET_PROPERTIES,
                        type: oneOf(['textbox', 'checkbox', 'radio', 'combobox', 'slider'], 'Field kind (inferred when omitted).'),
                        value: { anyOf: [{ type: 'string' }, { type: 'boolean' }, { type: 'number' }], description: 'Value; true/false for checkboxes.' },
                    },
                    required: ['value'],
                },
            },
            submit: { type: 'object', description: 'Optional target to click after filling (e.g. {"role":"button","name":"Save"}).', properties: TARGET_PROPERTIES },
        },
        required: ['fields'],
    },
    {
        name: 'explorer_drag', displayName: 'Drag And Drop', icon: '$(grabber)',
        userDescription: 'Drag one element onto another.',
        modelDescription: 'Drag the start element onto the end element. Each side can be given by ref, selector or text.',
        properties: {
            startElement: str('Description of the source element.'),
            startRef: str('Ref of the source element.'),
            startSelector: str('Selector of the source element.'),
            startText: str('Visible text of the source element.'),
            endElement: str('Description of the drop target.'),
            endRef: str('Ref of the drop target.'),
            endSelector: str('Selector of the drop target.'),
            endText: str('Visible text of the drop target.'),
        },
    },
    {
        name: 'explorer_file_upload', displayName: 'Upload File', icon: '$(cloud-upload)',
        userDescription: 'Upload file(s) through a file input or chooser.',
        modelDescription: 'Upload local file(s). With a target, the element is clicked and the file chooser answered (works for styled "Browse" buttons); without one, the first <input type=file> is used.',
        properties: withTarget({ paths: strOrList('File path(s): absolute, ~/ or workspace-relative.') }),
        required: ['paths'],
    },
    {
        name: 'explorer_handle_dialog', displayName: 'Handle Dialog', icon: '$(comment)',
        userDescription: 'Accept or dismiss alert/confirm/prompt dialogs.',
        modelDescription: 'Set how the next JavaScript dialog (alert/confirm/prompt/beforeunload) is answered, and report the last dialog seen. Call it before the action that opens the dialog.',
        properties: {
            accept: bool('Accept (true) or dismiss (false).'),
            promptText: str('Text to enter for prompt() dialogs.'),
        },
        required: ['accept'],
    },
    {
        name: 'explorer_interact', displayName: 'Interact with Element', icon: '$(play)',
        userDescription: 'Perform an action (click, type, check, select …) on an element.',
        modelDescription: `Generic element action: click, dblclick, rightclick, type/fill (replace), append, hover, clear, select, focus, blur, check, uncheck, press (value = key), scrollIntoView. ${TARGET_HELP}`,
        properties: withTarget({
            action: oneOf(['click', 'dblclick', 'rightclick', 'type', 'fill', 'append', 'hover', 'clear', 'select', 'focus', 'blur', 'check', 'uncheck', 'press', 'scrollIntoView'], 'Action to perform.'),
            value: str('Text for type/fill/append, option for select, key for press.'),
            waitAfter: WAIT_AFTER,
        }),
        required: ['action'],
    },
    {
        name: 'explorer_scroll', displayName: 'Scroll', icon: '$(fold-down)',
        userDescription: 'Scroll the page, a container, or an element into view.',
        modelDescription: 'Scroll the page (or the container selector, e.g. a grid body) by direction/amount, to top/bottom, or scroll a target element into view (to=element or just give a target). Useful for virtualized grids that load rows on scroll.',
        properties: withTarget({
            direction: oneOf(['up', 'down', 'left', 'right'], 'Scroll direction (default down).'),
            amount: num('Pixels to scroll (default 600).'),
            to: oneOf(['top', 'bottom', 'element'], 'Scroll to the top/bottom, or the target element.'),
            container: str('CSS selector of a scrollable container to scroll instead of the page.'),
        }),
    },
    {
        name: 'explorer_mouse', displayName: 'Mouse (coordinates)', icon: '$(move)',
        userDescription: 'Low-level mouse actions at x/y coordinates.',
        modelDescription: 'Coordinate-based mouse control for canvases, charts or elements without accessible targets. Prefer explorer_click with a ref when possible.',
        properties: {
            action: oneOf(['move', 'click', 'dblclick', 'down', 'up', 'wheel'], 'Mouse action.'),
            x: num('X coordinate in CSS pixels.'),
            y: num('Y coordinate in CSS pixels.'),
            button: oneOf(['left', 'right', 'middle'], 'Mouse button.'),
            deltaX: num('Horizontal wheel delta.'),
            deltaY: num('Vertical wheel delta.'),
        },
        required: ['action'],
    },

    // --- Reading the page ------------------------------------------------------
    {
        name: 'explorer_snapshot', displayName: 'Accessibility Snapshot', icon: '$(search)',
        userDescription: 'Get an accessibility snapshot of the page with element refs.',
        modelDescription: 'Capture the accessibility tree as YAML with [ref=eN] markers for every element. Use the refs with click/type/select/assert. Use interactiveOnly=true for a compact list of controls, within=<text> to keep only the subtree of a node containing that text (e.g. a dialog title), maxDepth/maxChars to limit size. Refs stay valid until the page changes; take a new snapshot after navigation.',
        properties: {
            interactiveOnly: bool('Only include interactive elements (buttons, links, inputs, …) and headings.'),
            within: str('Only include the subtree(s) of nodes whose line contains this text (case-insensitive).'),
            maxDepth: num('Maximum tree depth.'),
            maxChars: num('Truncate output to this many characters (default webcure.maxOutputChars).'),
        },
    },
    {
        name: 'explorer_find', displayName: 'Find Elements', icon: '$(search-fuzzy)',
        userDescription: 'Find elements and get refs for them.',
        modelDescription: `Find elements matching a target and return refs (w1, w2 …) with tag, text, visibility and position. ${TARGET_HELP} Use it to disambiguate before acting.`,
        properties: withTarget({
            index: num('Return only the match at this 0-based index.'),
            limit: num('Maximum matches to return (default 10).'),
        }),
    },
    {
        name: 'explorer_extract', displayName: 'Extract Content', icon: '$(file-text)',
        userDescription: 'Extract visible text from the page or an element.',
        modelDescription: 'Extract the visible text of the page or a target element (innerText), truncated to maxLength. For tables prefer explorer_extract_table; for one value prefer explorer_get.',
        properties: withTarget({
            maxLength: num('Maximum characters (default 8000).'),
            trimWhitespace: bool('Collapse blank lines and spaces (default true).'),
        }),
    },
    {
        name: 'explorer_get', displayName: 'Get Property', icon: '$(symbol-property)',
        userDescription: 'Read text, value, attribute, state or count of an element.',
        modelDescription: `Read one thing without a full snapshot: property=text|innerText|value|attribute (with attribute)|property (DOM property, with attribute=name)|checked|visible|enabled|count|boundingBox|html|outerHtml, or page-level title|url. ${TARGET_HELP}`,
        properties: withTarget({
            property: oneOf(['text', 'innerText', 'value', 'attribute', 'property', 'checked', 'visible', 'enabled', 'count', 'boundingBox', 'html', 'outerHtml', 'title', 'url'], 'What to read (default text).'),
            attribute: str('Attribute or DOM property name for property=attribute|property.'),
        }),
    },
    {
        name: 'explorer_extract_table', displayName: 'Extract Table', icon: '$(table)',
        userDescription: 'Extract an HTML table or ARIA/MUI grid as JSON, CSV or Markdown.',
        modelDescription: 'Extract a data table (<table>, role=grid/table, MUI/ag-Grid style div grids) into headers + rows. Defaults to the first visible grid (Saviynt profile aware). Use columns to pick columns, maxRows to cap rows, outputPath to save CSV/JSON to a file.',
        properties: withTarget({
            format: oneOf(['markdown', 'csv', 'json'], 'Output format (default markdown).'),
            columns: { type: 'array', items: { type: 'string' }, description: 'Header names to keep (case-insensitive).' },
            maxRows: num('Maximum rows (default 200).'),
            outputPath: str('Save the table to this file (.csv/.json/.md).'),
        }),
    },
    {
        name: 'explorer_take_screenshot', displayName: 'Take Screenshot', icon: '$(device-camera)',
        userDescription: 'Screenshot the viewport, full page or an element.',
        modelDescription: 'Take a screenshot of the viewport, the full page (fullPage=true) or a target element. Saved under .webcure/artifacts (or outputPath) and attached as an image (up to 4 MB) unless includeImage=false.',
        properties: withTarget({
            type: oneOf(['png', 'jpeg'], 'Image format (default png).'),
            fullPage: bool('Capture the whole scrollable page.'),
            outputPath: str('File path to save to.'),
            includeImage: bool('Attach the image to the result (default true).'),
            quality: num('JPEG quality 0-100.'),
        }),
    },
    {
        name: 'explorer_page_info', displayName: 'Page Info', icon: '$(info)',
        userDescription: 'URL, title, tabs, dialogs and recent errors, without launching a browser.',
        modelDescription: 'Cheap status check: whether the browser is open, current URL/title, viewport, tab list, frame count, last dialog, console error count, downloads, and recording/trace state. Never launches a browser.',
        properties: {},
    },
    {
        name: 'explorer_frames', displayName: 'List Frames', icon: '$(window)',
        userDescription: 'List iframes on the page.',
        modelDescription: 'List frames (name, URL, parent) so you can pass frame=<name|url> to other tools for content inside iframes.',
        properties: {},
    },
    {
        name: 'explorer_highlight', displayName: 'Highlight Element', icon: '$(lightbulb)',
        userDescription: 'Visually highlight an element in the browser.',
        modelDescription: `Draw a temporary outline around the target (all=true for every match) so the user can see what will be acted on. ${TARGET_HELP}`,
        properties: withTarget({
            durationMs: num('How long to show the highlight (default 2000).'),
            color: str('CSS color (default #ff3366).'),
            all: bool('Highlight every match, not just the first.'),
        }),
    },
    {
        name: 'explorer_pdf', displayName: 'Save as PDF', icon: '$(file-pdf)',
        userDescription: 'Save the page as PDF (headless only).',
        modelDescription: 'Print the current page to PDF. Only works when the browser runs headless (webcure.browser.headless or WEBCURE_HEADLESS=1).',
        properties: {
            outputPath: str('File path for the PDF.'),
            format: str('Paper format, e.g. A4 or Letter (default A4).'),
            landscape: bool('Landscape orientation.'),
            printBackground: bool('Include background graphics (default true).'),
        },
    },
    {
        name: 'explorer_scrape_menu', displayName: 'Scrape Menu Structure', icon: '$(list-tree)',
        userDescription: 'Extract the navigation menu tree.',
        modelDescription: 'Expand and extract the application navigation menu as a tree (with URLs). Tuned for Saviynt but works with custom selectors. To navigate a known path use explorer_open_menu instead.',
        properties: {
            menuSelector: str('CSS selector for menu items.'),
            containerSelector: str('CSS selector for the menu container.'),
            expanderSelector: str('CSS selector for expand/collapse toggles.'),
            expandTimeout: num('Timeout in ms for each expansion (default 2000).'),
            maxDepth: num('Maximum depth (default 5).'),
            includeUrls: bool('Include hrefs (default true).'),
            outputPath: str('Save the JSON result to this file.'),
        },
    },
    {
        name: 'explorer_scrape_page', displayName: 'Scrape Page Content', icon: '$(file-code)',
        userDescription: 'Extract forms, tables and filters from the page.',
        modelDescription: 'Summarize the page structure: form fields (labels, types, values, options), data tables (headers + sample rows) and filter panels. Good first look at an unfamiliar admin page.',
        properties: {
            includeFormFields: bool('Include form fields (default true).'),
            includeTables: bool('Include tables (default true).'),
            includeFilters: bool('Include filter panels (default true).'),
            maxTableRows: num('Sample rows per table (default 10).'),
            formSelector: str('Custom form selector.'),
            tableSelector: str('Custom table selector.'),
            outputPath: str('Save the JSON result to this file.'),
        },
    },

    // --- Waiting & verifying ---------------------------------------------------
    {
        name: 'explorer_wait_for', displayName: 'Wait For', icon: '$(clock)',
        userDescription: 'Wait for text, text to disappear, a URL, a load state or a fixed time.',
        modelDescription: 'Wait until text appears, textGone disappears, the URL matches url (substring or * glob), the page reaches loadState, or time seconds pass (max 300). For SPA busy indicators use explorer_wait_idle.',
        properties: {
            text: str('Wait for this text to be visible.'),
            textGone: str('Wait for this text to disappear.'),
            url: str('Wait for the URL to contain this text or match this * glob.'),
            loadState: oneOf(['load', 'domcontentloaded', 'networkidle'], 'Wait for this load state.'),
            time: num('Seconds to wait.'),
            timeout: num('Max wait in ms (default 30000).'),
        },
    },
    {
        name: 'explorer_wait_for_element', displayName: 'Wait For Element', icon: '$(watch)',
        userDescription: 'Wait for an element to appear or disappear.',
        modelDescription: `Wait for a target element to become visible, hidden, attached or detached. ${TARGET_HELP}`,
        properties: withTarget({ state: oneOf(['visible', 'hidden', 'attached', 'detached'], 'State to wait for (default visible).') }),
    },
    {
        name: 'explorer_wait_idle', displayName: 'Wait Until Idle', icon: '$(loading)',
        userDescription: 'Wait until spinners are gone and XHR/fetch traffic has settled.',
        modelDescription: 'Wait until the app is idle: no visible busy indicators (spinners, progress bars, loading masks from the site profile) and no pending XHR/fetch for quietMs. Use after actions that trigger background loading in Saviynt and other SPAs.',
        properties: {
            timeout: num('Max wait in ms (default 30000).'),
            quietMs: num('How long the network must be quiet (default 500).'),
        },
    },
    {
        name: 'explorer_wait_for_response', displayName: 'Wait For Response', icon: '$(cloud)',
        userDescription: 'Wait for a network response matching a URL.',
        modelDescription: 'Wait for an HTTP response whose URL matches url (substring, glob or /regex/), optionally filtered by method and status. lookbackMs also accepts a matching response that arrived shortly before the call. Returns the request id for explorer_network_request.',
        properties: {
            url: str('URL pattern: substring, glob (*) or /regex/.'),
            method: str('HTTP method filter, e.g. POST.'),
            status: num('Expected status code.'),
            timeout: num('Max wait in ms (default 30000).'),
            lookbackMs: num('Also match responses received this many ms before the call (default 0).'),
        },
        required: ['url'],
    },
    {
        name: 'explorer_assert', displayName: 'Assert', icon: '$(pass)',
        userDescription: 'Verify page/element state (visible, text, value, count, URL …).',
        modelDescription: `Verify a condition, retrying until timeout (default 5000 ms). kind: visible, hidden, text, value, checked, unchecked, enabled, disabled, count, attribute (with attribute), title, url, pageContains. expected is matched with match=contains (default), exact or regex; count compares numbers. Fails with ASSERTION_FAILED and the actual value. While recording, assertions are added to the generated script. ${TARGET_HELP}`,
        properties: withTarget({
            kind: oneOf(['visible', 'hidden', 'text', 'value', 'checked', 'unchecked', 'enabled', 'disabled', 'count', 'attribute', 'title', 'url', 'pageContains'], 'What to assert.'),
            expected: { anyOf: [{ type: 'string' }, { type: 'number' }], description: 'Expected text/value/count/title/url.' },
            attribute: str('Attribute name for kind=attribute.'),
            match: oneOf(['contains', 'exact', 'regex'], 'String comparison mode (default contains).'),
        }),
        required: ['kind'],
    },

    // --- Diagnostics -------------------------------------------------------------
    {
        name: 'explorer_console_messages', displayName: 'Get Console Messages', icon: '$(output)',
        userDescription: 'Read browser console messages.',
        modelDescription: 'Return recent browser console messages and page errors (newest last). Use onlyErrors=true when debugging failures.',
        properties: {
            onlyErrors: bool('Only errors and page exceptions.'),
            filter: str('Only messages containing this text.'),
            limit: num('Maximum messages (default 100).'),
            clear: bool('Clear the buffer after reading.'),
        },
    },
    {
        name: 'explorer_network_requests', displayName: 'Get Network Requests', icon: '$(rss)',
        userDescription: 'List recent network requests.',
        modelDescription: 'List recent requests with id, method, status, type, duration and URL. Static assets are hidden unless includeStatic=true. Use explorer_network_request id=<n> for headers and body.',
        properties: {
            filter: str('Only URLs containing this text.'),
            resourceType: str('Only this resource type (xhr, fetch, document, script, …).'),
            onlyFailed: bool('Only failed requests or status >= 400.'),
            includeStatic: bool('Include images, fonts, stylesheets and scripts.'),
            limit: num('Maximum entries (default 100).'),
            clear: bool('Clear the buffer after reading.'),
        },
    },
    {
        name: 'explorer_network_request', displayName: 'Get Network Request', icon: '$(debug-console)',
        userDescription: 'Show headers and body of one request.',
        modelDescription: 'Show one request by id (from explorer_network_requests or explorer_wait_for_response): URL, method, status, timing, request/response headers (secrets redacted) and the response body for JSON/text responses.',
        properties: {
            id: num('Request id.'),
            includeBody: bool('Include the response body (default true).'),
            maxBodyChars: num('Truncate the body (default 20000).'),
        },
        required: ['id'],
    },
    {
        name: 'explorer_evaluate', displayName: 'Evaluate Script', icon: '$(code)',
        userDescription: 'Run JavaScript in the page.',
        modelDescription: 'Evaluate a JavaScript function in the page, e.g. "() => document.title", or "(el) => el.value" with a target. Returns JSON. Disabled when webcure.allowEvaluate is false. Prefer explorer_get / explorer_extract_table when they fit.',
        properties: withTarget({
            function: str('JavaScript function source, e.g. "() => window.location.href" or "(el, arg) => …".'),
            arg: { description: 'JSON-serializable argument passed to the function.' },
        }),
        required: ['function'],
    },

    // --- State ----------------------------------------------------------------
    {
        name: 'explorer_session', displayName: 'Login Session', icon: '$(key)',
        userDescription: 'Save or restore a login session (cookies + storage).',
        modelDescription: 'Persist and reuse logins (SSO/MFA included): action=save stores cookies and localStorage as <name>; action=load restarts the browser with that state (optionally opening url); list and delete manage saved sessions. Files live in .webcure/sessions (mode 0600, gitignored).',
        properties: {
            action: oneOf(['save', 'load', 'list', 'delete'], 'Session operation.'),
            name: str('Session name (letters, digits, . _ -). Required except for list.'),
            url: str('For load: URL to open afterwards (default: the current URL).'),
        },
        required: ['action'],
    },
    {
        name: 'explorer_storage', displayName: 'Cookies & Storage', icon: '$(database)',
        userDescription: 'Read or change cookies, localStorage or sessionStorage.',
        modelDescription: 'Get/set/remove/clear cookies (type=cookies, optional domain), localStorage (type=local) or sessionStorage (type=session) for the current origin.',
        properties: {
            action: oneOf(['get', 'set', 'remove', 'clear'], 'Operation.'),
            type: oneOf(['cookies', 'local', 'session'], 'Storage kind.'),
            key: str('Cookie name or storage key.'),
            value: str('Value for set.'),
            domain: str('Cookie domain filter / domain for set.'),
        },
        required: ['action', 'type'],
    },
    {
        name: 'explorer_emulate', displayName: 'Emulate', icon: '$(settings)',
        userDescription: 'Emulate color scheme, print media, offline mode, geolocation or extra headers.',
        modelDescription: 'Change emulation for the current context: colorScheme, media (screen/print), reducedMotion, offline, geolocation {latitude, longitude} or extraHeaders sent with every request. Pass null to reset a setting.',
        properties: {
            colorScheme: { type: 'string', enum: ['light', 'dark', 'no-preference', 'reset'], description: 'Preferred color scheme (reset = browser default).' },
            media: { type: 'string', enum: ['screen', 'print', 'reset'], description: 'CSS media type (reset = browser default).' },
            reducedMotion: { type: 'string', enum: ['reduce', 'no-preference', 'reset'], description: 'prefers-reduced-motion (reset = browser default).' },
            offline: bool('Simulate offline network.'),
            geolocation: { type: 'object', properties: { latitude: { type: 'number' }, longitude: { type: 'number' }, accuracy: { type: 'number' } }, description: 'Geolocation to report. Pass {} to clear.' },
            extraHeaders: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra HTTP headers.' },
        },
    },
    {
        name: 'explorer_downloads', displayName: 'Downloads', icon: '$(desktop-download)',
        userDescription: 'List downloaded files or wait for a download.',
        modelDescription: 'List files downloaded in this session (saved to webcure.downloads.dir), return the last one, or wait for the next download (start waiting, then trigger the export in a later call, or use action=wait right after clicking Export).',
        properties: {
            action: oneOf(['list', 'wait', 'last'], 'Operation (default list).'),
            timeout: num('For wait: max wait in ms (default 30000).'),
        },
    },

    // --- App-aware (Saviynt & similar SPAs) -------------------------------------------
    {
        name: 'explorer_open_menu', displayName: 'Open Menu Path', icon: '$(list-flat)',
        userDescription: 'Navigate a menu path like "Admin > Identity Repository > Users".',
        modelDescription: 'Click through a navigation menu path ("A > B > C" or an array), expanding each level and waiting for the app to settle. Uses the active site profile (Saviynt menu selectors) with role-based fallbacks. Much faster than snapshot+click per level.',
        properties: {
            path: strOrList('Menu path: "Admin > Users" or ["Admin", "Users"].'),
            exact: bool('Require exact label matches.'),
            timeout: num('Per-level timeout in ms.'),
        },
        required: ['path'],
    },
    {
        name: 'explorer_search', displayName: 'Search', icon: '$(search-view-icon)',
        userDescription: 'Type into the page search box and submit.',
        modelDescription: 'Fill the page\'s search box (site-profile aware, or a given target) with query, submit with Enter (or button / none) and wait for results to load.',
        properties: withTarget({
            query: str('Search text.'),
            submit: oneOf(['enter', 'button', 'none'], 'How to submit (default enter).'),
            waitForIdle: bool('Wait for the app to settle after submitting (default true).'),
        }),
        required: ['query'],
    },

    // --- Automation ---------------------------------------------------------------
    {
        name: 'explorer_record', displayName: 'Step Recorder', icon: '$(record)',
        userDescription: 'Start/stop recording browser steps into Markdown or a Python test.',
        modelDescription: 'Control the step recorder: action=start (mode markdown|python|both|helium, optional url, scriptName, folderName, defaultWaitSeconds) records user and agent actions; action=stop writes the Markdown log and/or Python script and returns their paths; action=status.',
        properties: {
            action: oneOf(['start', 'stop', 'status'], 'Recorder operation.'),
            mode: oneOf(['markdown', 'python', 'both', 'helium'], 'Output kind (default markdown).'),
            url: str('URL to open when starting.'),
            scriptName: str('Python file name.'),
            folderName: str('Folder name for Markdown output.'),
            defaultWaitSeconds: num('Sleep inserted after each step in the generated script.'),
        },
        required: ['action'],
    },
    {
        name: 'explorer_trace', displayName: 'Trace Tool Calls', icon: '$(debug-console)',
        userDescription: 'Record WebCure tool calls and export them as a replayable script.',
        modelDescription: 'Trace every WebCure tool call from any entry point (Copilot, CLI, API). action=start begins a JSONL trace in .webcure/traces; stop ends it; export writes it as json, markdown (a runbook) or python (a Playwright script). Secrets are redacted.',
        properties: {
            action: oneOf(['start', 'stop', 'status', 'export'], 'Trace operation.'),
            format: oneOf(['json', 'markdown', 'python'], 'Export format (default markdown).'),
            outputPath: str('File to export to.'),
        },
        required: ['action'],
    },
    {
        name: 'explorer_batch', displayName: 'Batch Steps', icon: '$(run-all)',
        userDescription: 'Run several WebCure tool calls in one request.',
        modelDescription: 'Run up to 100 tool calls sequentially in one round trip, e.g. [{"tool":"click","input":{"ref":"e5"}},{"tool":"wait_idle"},{"tool":"assert","input":{"kind":"text","text":"Saved"}}]. Tool names may be explorer_*, short names or CLI names. Stops at the first error unless stopOnError=false or the step has continueOnError=true. Returns a per-step summary.',
        properties: {
            steps: {
                type: 'array',
                description: 'Steps to run in order.',
                items: {
                    type: 'object',
                    properties: {
                        tool: str('Tool name (e.g. explorer_click, click, wait_idle).'),
                        input: { type: 'object', description: 'Tool input.' },
                        continueOnError: bool('Continue even if this step fails.'),
                    },
                    required: ['tool'],
                },
            },
            stopOnError: bool('Stop at the first failing step (default true).'),
        },
        required: ['steps'],
    },
];

/** Tool sets shown in the Copilot tool picker. */
export const TOOL_SETS: { name: string; description: string; icon: string; tools: string[] }[] = [
    {
        name: 'webcure', description: 'All WebCure browser automation tools', icon: 'globe',
        tools: TOOL_META.map(t => t.name),
    },
    {
        name: 'webcureRead', description: 'WebCure read-only page inspection (snapshot, find, get, tables, diagnostics)', icon: 'eye',
        tools: ['explorer_snapshot', 'explorer_find', 'explorer_get', 'explorer_extract', 'explorer_extract_table', 'explorer_page_info',
            'explorer_frames', 'explorer_take_screenshot', 'explorer_console_messages', 'explorer_network_requests', 'explorer_network_request',
            'explorer_scrape_menu', 'explorer_scrape_page', 'explorer_assert', 'explorer_wait_for', 'explorer_wait_idle'],
    },
];

/** Renders TOOL_META as package.json `languageModelTools` entries. */
export function toPackageJsonTools(): Record<string, unknown>[] {
    return TOOL_META.map(t => ({
        name: t.name,
        tags: ['language-model-tools', 'webcure', 'browser'],
        toolReferenceName: t.name,
        displayName: t.displayName,
        icon: t.icon,
        canBeReferencedInPrompt: true,
        userDescription: t.userDescription,
        modelDescription: t.modelDescription,
        inputSchema: {
            type: 'object',
            properties: t.properties,
            ...(t.required?.length ? { required: t.required } : {}),
        },
    }));
}

export function toPackageJsonToolSets(): Record<string, unknown>[] {
    return TOOL_SETS.map(s => ({ name: s.name, description: s.description, icon: `$(${s.icon})`, tools: s.tools }));
}
