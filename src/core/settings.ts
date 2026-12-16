// ---------------------------------------------------------------------------
// WebCure -- Typed access to `webcure.*` configuration
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { CONFIG_SECTION } from '../constants';

export interface BrowserSettings {
    channel: string;
    headless: boolean;
    viewport: { width: number; height: number } | null;
    userDataDir: string;
    args: string[];
    followPopups: boolean;
    actionTimeout: number;
}

function cfg(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(CONFIG_SECTION);
}

function envBool(name: string): boolean | undefined {
    const v = process.env[name];
    if (v === undefined || v === '') return undefined;
    return /^(1|true|yes|on)$/i.test(v);
}

export function expandHome(p: string): string {
    if (!p) return p;
    if (p === '~') return os.homedir();
    if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
    return p;
}

export function getBrowserSettings(): BrowserSettings {
    const c = cfg();
    // Legacy env var WEBEXPLORER_BROWSER still honoured; WEBCURE_BROWSER wins.
    const envChannel = process.env.WEBCURE_BROWSER || process.env.WEBEXPLORER_BROWSER;
    const vw = c.get<number>('browser.viewport.width', 1280);
    const vh = c.get<number>('browser.viewport.height', 800);
    return {
        channel: envChannel || c.get<string>('browser.channel', 'chrome'),
        headless: envBool('WEBCURE_HEADLESS') ?? c.get<boolean>('browser.headless', false),
        viewport: vw > 0 && vh > 0 ? { width: vw, height: vh } : null,
        userDataDir: expandHome(c.get<string>('browser.userDataDir', '')),
        args: c.get<string[]>('browser.args', []),
        followPopups: c.get<boolean>('browser.followPopups', true),
        actionTimeout: c.get<number>('browser.actionTimeout', 10000),
    };
}

export function getDownloadsDir(): string {
    const configured = expandHome(cfg().get<string>('downloads.dir', ''));
    return configured || path.join(os.homedir(), 'Downloads');
}

export function isEvaluateAllowed(): boolean {
    return cfg().get<boolean>('allowEvaluate', true);
}

export function maskSensitiveInputs(): boolean {
    return cfg().get<boolean>('recorder.maskSensitiveInputs', true);
}

export function getProfileSetting(): string {
    return cfg().get<string>('profile', 'auto');
}

export function getBridgeFolderSetting(): string {
    return expandHome(cfg().get<string>('bridge.folder', ''));
}

export function getMaxOutputChars(): number {
    return cfg().get<number>('maxOutputChars', 40000);
}
