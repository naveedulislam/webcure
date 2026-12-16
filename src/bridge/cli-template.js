#!/usr/bin/env node
// ---------------------------------------------------------------------------
// WebCure CLI -- terminal client for the WebCure file bridge.
// Copied into .webcure/ by the WebCure extension; do not edit (it is overwritten).
//
// Usage:
//   node .webcure/cli.js <command> [key=value ...] [--timeout=<ms>] [--text] [--input='<json>']
//
// Examples:
//   node .webcure/cli.js navigate url=https://example.com
//   node .webcure/cli.js snapshot interactiveOnly=true
//   node .webcure/cli.js click ref=e12
//   node .webcure/cli.js click role=button name="Save"
//   node .webcure/cli.js type label="User name" value=admin
//   node .webcure/cli.js assert kind=text text="Status" expected=Active
//   node .webcure/cli.js extractTable format=csv outputPath=users.csv
//   node .webcure/cli.js batch --input='{"steps":[{"tool":"click","input":{"text":"Users"}}]}'
//   node .webcure/cli.js status
//   node .webcure/cli.js help
//
// Exit codes: 0 ok, 1 tool/command error, 2 timeout, 3 extension not running.
// ---------------------------------------------------------------------------

'use strict';

const fs = require('fs');
const path = require('path');

const CLI_VERSION = '2.0.0';
const BRIDGE_DIR = __dirname;
const REQUESTS = path.join(BRIDGE_DIR, 'requests');
const RESPONSES = path.join(BRIDGE_DIR, 'responses');
const HEARTBEAT = path.join(BRIDGE_DIR, 'bridge.json');
const V1_INPUT = path.join(BRIDGE_DIR, 'input.json');
const V1_OUTPUT = path.join(BRIDGE_DIR, 'output.json');
const HEARTBEAT_STALE_MS = 20000;

/** Keys whose values are always strings, even if they look like numbers/booleans. */
const STRING_KEYS = new Set([
    'text', 'value', 'name', 'label', 'placeholder', 'testId', 'into', 'target', 'query', 'expected',
    'key', 'url', 'title', 'selector', 'promptText', 'element', 'function', 'expression', 'filter',
    'textGone', 'comboBox', 'source', 'path', 'attribute', 'within', 'near', 'above', 'below',
    'toLeftOf', 'toRightOf', 'leftOf', 'rightOf', 'frame', 'outputPath', 'filePath', 'file',
]);

const HELP = `WebCure CLI v${CLI_VERSION} -- drive the WebCure browser from the terminal.

Usage: node .webcure/cli.js <command> [key=value ...] [options]

Options:
  --timeout=<ms>   Wait this long for a result (default 60000; batch/runScript 600000)
  --text           Print only the text result instead of JSON
  --input='<json>' Merge a JSON object into the arguments (for nested input)
  --version        Print the CLI version

Values: true/false/null, numbers and JSON ({..} / [..]) are parsed; keys such as
text, value, name, label, url, selector, expected are always strings.

Targeting (any element command): ref=e12 | selector=<css|xpath> | text=<visible text>
  | role=<role> name=<name> | label=<label> | placeholder=<text> | testId=<id>
  modifiers: exact=true nth=<n> frame=<iframe> within=<css>
  near=<text> above=<text> below=<text> toLeftOf=<text> toRightOf=<text>

Browser & navigation
  navigate url=<URL> [newTab=true] | navigate action=back|forward|reload
  launchBrowser [url=...]   refresh   goBack   goForward   closeBrowser
  tabs action=list|new|select|close [index=<n>] [title=<substring>] [url=...]
  resize width=<n> height=<n> | preset=desktop|tablet|mobile|fullscreen
Reading the page
  snapshot [interactiveOnly=true] [within=<text>] [maxDepth=<n>]
  find <target> [limit=<n>]        get <target> property=text|value|attribute|count|...
  extract [<target>] [maxLength=<n>]   extractTable [<target>] [format=markdown|csv|json] [outputPath=...]
  screenshot [<target>] [fullPage=true] [outputPath=...]   pdf [outputPath=...]
  pageInfo   frames   highlight <target>   scrapeMenu   scrapePage
Acting
  click <target> [double=true] [button=right]   hover <target>
  type <target> value=<text> [submit=true] [slowly=true] [append=true]
  typeText text=<text> into=<field>   (legacy)
  pressKey key=<Enter|Tab|Control+A> [<target>]   selectOption <target> values=<v>
  fillForm fields='[{"label":"Name","value":"x"}]'   fileUpload paths=a.pdf,b.pdf [<target>]
  drag source=<text|selector> target=<text|selector>   scroll direction=down [amount=600] | to=top|bottom
  interact action=<click|type|hover|clear|select|check|uncheck|press|focus> <target> [value=...]
  mouse action=click x=<n> y=<n>   handleDialog accept=true [promptText=...]
Waiting & checking
  waitFor text=<t> | textGone=<t> | time=<s> | url=<pattern>   waitForElement <target> [state=visible|hidden]
  waitIdle [timeout=<ms>]   waitForResponse url=<pattern> [status=200]
  assert kind=visible|hidden|text|value|checked|enabled|count|attribute|title|url [<target>] [expected=...]
Diagnostics & state
  consoleMessages [onlyErrors=true]   networkRequests [filter=...]   networkRequest id=<n>
  evaluate function="() => document.title"   downloads [action=list|wait|last]
  session action=save|load|list|delete [name=<name>]   storage action=get type=local|session|cookies
  emulate colorScheme=dark | offline=true
Saviynt / app-aware
  openMenu path="Admin > Identity Repository > Users"   search query=<text>
Recording & automation
  record action=start|stop|status [mode=markdown|python|both|helium]
  trace action=start|stop|export [format=markdown|python|json]
  batch --input='{"steps":[...]}'   runScript file=<steps.json>
  startStepRecorder [url=...]   stopStepRecorder   startRecording   stopRecording
Meta
  status   tools   help   restartExtensionHost
`;

// --- Argument parsing (exported for tests) ---------------------------------

function parseValue(key, raw) {
    if (STRING_KEYS.has(key)) return raw;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (raw === 'null') return null;
    if (/^-?\d+(\.\d+)?$/.test(raw) && raw.length < 16) return Number(raw);
    if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
        try { return JSON.parse(raw); } catch { /* keep as string */ }
    }
    return raw;
}

function parseArgs(argv) {
    const out = { command: undefined, args: {}, options: { timeout: undefined, text: false, version: false, help: false } };
    for (const a of argv) {
        if (a === '--text') { out.options.text = true; continue; }
        if (a === '--version' || a === '-v') { out.options.version = true; continue; }
        if (a === '--help' || a === '-h') { out.options.help = true; continue; }
        if (a.startsWith('--timeout=')) { out.options.timeout = Number(a.slice(10)); continue; }
        if (a.startsWith('--input=')) {
            const json = a.slice(8);
            let obj;
            try { obj = JSON.parse(json); } catch (e) { throw new Error(`--input is not valid JSON: ${e.message}`); }
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('--input must be a JSON object');
            Object.assign(out.args, obj);
            continue;
        }
        const eq = a.indexOf('=');
        if (out.command === undefined && eq < 0) { out.command = a; continue; }
        if (eq > 0) {
            const key = a.slice(0, eq);
            out.args[key] = parseValue(key, a.slice(eq + 1));
        } else if (out.command !== undefined) {
            // A bare word after the command is a boolean flag.
            out.args[a] = true;
        }
    }
    return out;
}

// --- Bridge I/O ------------------------------------------------------------

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function readHeartbeat() {
    try { return JSON.parse(fs.readFileSync(HEARTBEAT, 'utf-8')); } catch { return null; }
}

function bridgeAlive(hb) {
    return !!hb && typeof hb.lastSeen === 'number' && Date.now() - hb.lastSeen < HEARTBEAT_STALE_MS;
}

function writeAtomic(file, data) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

function newId() {
    return `${Date.now().toString(36).padStart(9, '0')}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
}

async function sendV2(command, args, timeoutMs) {
    const id = newId();
    const reqFile = path.join(REQUESTS, `${id}.json`);
    const resFile = path.join(RESPONSES, `${id}.json`);
    writeAtomic(reqFile, { id, command, args, cli: CLI_VERSION });
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (fs.existsSync(resFile)) {
            try {
                const result = JSON.parse(fs.readFileSync(resFile, 'utf-8'));
                try { fs.unlinkSync(resFile); } catch { /* ignore */ }
                return result;
            } catch { /* being renamed; retry */ }
        }
        await sleep(50);
    }
    const stillQueued = fs.existsSync(reqFile);
    try { fs.unlinkSync(reqFile); } catch { /* ignore */ }
    const err = new Error(stillQueued
        ? `Timeout after ${timeoutMs}ms: the request was never picked up. Is VS Code open with the WebCure extension active?`
        : `Timeout after ${timeoutMs}ms waiting for "${command}". It may still be running in VS Code; raise --timeout.`);
    err.code = 'TIMEOUT';
    throw err;
}

/** Legacy single-slot protocol, for older extensions without requests/. */
async function sendV1(command, args, timeoutMs) {
    const start = Date.now();
    while (fs.existsSync(V1_INPUT)) {
        if (Date.now() - start > 10000) throw Object.assign(new Error('Another command is still being processed.'), { code: 'TIMEOUT' });
        await sleep(50);
    }
    try { fs.unlinkSync(V1_OUTPUT); } catch { /* ignore */ }
    writeAtomic(V1_INPUT, { command, args });
    let consumed = false;
    while (Date.now() - start < timeoutMs) {
        if (!consumed && !fs.existsSync(V1_INPUT)) consumed = true;
        if (consumed && fs.existsSync(V1_OUTPUT)) {
            try { return JSON.parse(fs.readFileSync(V1_OUTPUT, 'utf-8')); } catch { /* partial; retry */ }
        }
        await sleep(100);
    }
    try { fs.unlinkSync(V1_INPUT); } catch { /* ignore */ }
    throw Object.assign(new Error(`Timeout after ${timeoutMs}ms. Is the WebCure extension running?`), { code: 'TIMEOUT' });
}

function defaultTimeout(command, args) {
    if (/^(batch|run|runScript)$/i.test(command)) return 600000;
    const t = Number(args.timeout);
    // Tools with their own timeout argument (in ms) get some headroom.
    if (Number.isFinite(t) && t > 0) return Math.max(60000, t + 15000);
    if (/^wait/i.test(command) && Number.isFinite(Number(args.time))) return Math.max(60000, Number(args.time) * 1000 + 15000);
    return 60000;
}

function isOk(result) {
    return !!result && (result.ok === true || (result.ok === undefined && result.status === 'ok'));
}

function print(result, textOnly) {
    if (textOnly) {
        const text = result.text ?? (result.result && result.result.output) ?? result.error ?? '';
        (isOk(result) ? console.log : console.error)(typeof text === 'string' ? text : JSON.stringify(text, null, 2));
    } else {
        console.log(JSON.stringify(result, null, 2));
    }
}

async function main(argv) {
    let parsed;
    try { parsed = parseArgs(argv); } catch (e) { console.error(e.message); return 1; }
    const { command, args, options } = parsed;

    if (options.version) { console.log(CLI_VERSION); return 0; }
    if (!command || command === 'help' || options.help) { console.log(HELP); return 0; }

    const hb = readHeartbeat();
    const v2 = fs.existsSync(REQUESTS);

    if (command === 'status') {
        const alive = bridgeAlive(hb);
        console.log(JSON.stringify({
            cli: CLI_VERSION,
            bridgeDir: BRIDGE_DIR,
            protocol: v2 ? 2 : 1,
            extensionRunning: alive,
            extensionVersion: hb && hb.extensionVersion,
            browserOpen: hb ? !!hb.browserOpen : null,
            lastSeenMsAgo: hb && hb.lastSeen ? Date.now() - hb.lastSeen : null,
        }, null, 2));
        return alive ? 0 : 3;
    }

    let beat = hb;
    // Missing heartbeat = extension stopped (or still starting): allow a short grace period.
    for (let i = 0; v2 && !bridgeAlive(beat) && i < 15; i++) { await sleep(200); beat = readHeartbeat(); }
    if (v2 && !bridgeAlive(beat)) {
        console.error(beat && beat.lastSeen
            ? `WebCure extension is not responding (last heartbeat ${Math.round((Date.now() - beat.lastSeen) / 1000)}s ago).`
            : 'WebCure extension is not running (no heartbeat in bridge.json).');
        console.error('Open this workspace in VS Code with the WebCure extension enabled, then retry.');
        return 3;
    }

    const cmd = command === 'tools' ? 'listTools' : command;
    const timeoutMs = options.timeout && options.timeout > 0 ? options.timeout : defaultTimeout(cmd, args);
    try {
        const result = v2 ? await sendV2(cmd, args, timeoutMs) : await sendV1(cmd, args, timeoutMs);
        print(result, options.text);
        if (isOk(result)) return 0;
        return result.error && result.error.code === 'TIMEOUT' ? 2 : 1;
    } catch (e) {
        console.error(e.message);
        return e.code === 'TIMEOUT' ? 2 : 1;
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error((e && e.stack) || e); process.exit(1); });
}

module.exports = { parseArgs, parseValue, defaultTimeout, isOk, CLI_VERSION, STRING_KEYS };
