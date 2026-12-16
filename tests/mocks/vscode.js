// Minimal `vscode` module stand-in so extension modules can be imported under tsx/node.
// Configuration values come from globalThis.__webcureConfig (keys without the "webcure." prefix).
const config = (globalThis.__webcureConfig = globalThis.__webcureConfig || {});
const messages = (globalThis.__vscodeMessages = globalThis.__vscodeMessages || []);

class Disposable { constructor(fn) { this._fn = fn; } dispose() { if (this._fn) this._fn(); } static from(...d) { return new Disposable(() => d.forEach(x => x && x.dispose && x.dispose())); } }
class EventEmitter { constructor() { this._l = []; this.event = l => { this._l.push(l); return new Disposable(() => { this._l = this._l.filter(x => x !== l); }); }; } fire(e) { this._l.forEach(l => l(e)); } dispose() { this._l = []; } }
class CancellationTokenSource { constructor() { const em = new EventEmitter(); this.token = { isCancellationRequested: false, onCancellationRequested: em.event }; this._em = em; } cancel() { this.token.isCancellationRequested = true; this._em.fire(); } dispose() {} }
class LanguageModelTextPart { constructor(value) { this.value = value; } }
class LanguageModelDataPart { constructor(data, mimeType) { this.data = data; this.mimeType = mimeType; } static image(data, mimeType) { return new LanguageModelDataPart(data, mimeType); } }
class LanguageModelToolResult { constructor(content) { this.content = content; } }
class MarkdownString { constructor(value = '') { this.value = value; } appendMarkdown(v) { this.value += v; return this; } }
const Uri = { file: p => ({ fsPath: p, path: p, scheme: 'file', toString: () => `file://${p}` }), parse: s => ({ fsPath: s.replace(/^file:\/\//, ''), path: s, scheme: 'file', toString: () => s }) };

function getConfiguration(section) {
    const prefix = section && section !== 'webcure' ? `${section.replace(/^webcure\.?/, '')}.` : '';
    return {
        get: (key, def) => (Object.prototype.hasOwnProperty.call(config, prefix + key) ? config[prefix + key] : def),
        has: key => Object.prototype.hasOwnProperty.call(config, prefix + key),
        update: async (key, value) => { config[prefix + key] = value; },
        inspect: () => undefined,
    };
}

const output = { appendLine: m => messages.push(['log', m]), append() {}, show() {}, clear() {}, dispose() {}, name: 'WebCure' };
const note = kind => async (m, ...items) => { messages.push([kind, m]); return undefined; };

module.exports = {
    Disposable, EventEmitter, CancellationTokenSource, LanguageModelTextPart, LanguageModelDataPart, LanguageModelToolResult, MarkdownString, Uri,
    StatusBarAlignment: { Left: 1, Right: 2 },
    workspace: {
        get workspaceFolders() { return globalThis.__webcureWorkspace ? [{ uri: Uri.file(globalThis.__webcureWorkspace), name: 'ws', index: 0 }] : undefined; },
        getConfiguration,
        onDidChangeConfiguration: () => new Disposable(),
        openTextDocument: async () => ({}),
        fs: {},
    },
    window: {
        showInformationMessage: note('info'), showWarningMessage: note('warn'), showErrorMessage: note('error'),
        showQuickPick: async () => undefined, showInputBox: async () => undefined, showOpenDialog: async () => undefined,
        showTextDocument: async () => undefined,
        createOutputChannel: () => output,
        createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {}, text: '', tooltip: '', command: undefined }),
    },
    commands: { executeCommand: async () => undefined, registerCommand: () => new Disposable() },
    env: { clipboard: { writeText: async () => undefined, readText: async () => '' } },
    lm: { registerTool: (name) => { (globalThis.__registeredTools = globalThis.__registeredTools || []).push(name); return new Disposable(); } },
};
