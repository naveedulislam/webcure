// Preload (node -r / tsx --require): resolves `import 'vscode'` to tests/mocks/vscode.js.
const Module = require('module');
const path = require('path');
const mock = path.join(__dirname, 'vscode.js');
const orig = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'vscode') return mock;
    return orig.call(this, request, ...rest);
};
globalThis.__webcureConfig = globalThis.__webcureConfig || {};
