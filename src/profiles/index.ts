// ---------------------------------------------------------------------------
// WebCure -- Site profiles
// ---------------------------------------------------------------------------
//
// A profile bundles site-specific heuristics (menu classes, grid selectors,
// loading indicators) so the generic tools stay generic. The active profile is
// chosen by the `webcure.profile` setting ("auto" = match on URL).
// ---------------------------------------------------------------------------

import { getProfileSetting } from '../core/settings';

export interface SiteProfile {
    name: string;
    /** Returns true when this profile applies to the URL. */
    matches(url: string): boolean;
    /** Default selector for leaf menu items (explorer_scrape_menu). */
    menuItemSelector: string;
    /** Selectors for clickable menu entries, used by saviynt_open_menu. */
    menuEntrySelectors: string[];
    /** Elements that mean "the app is still busy". */
    busySelectors: string[];
    /** Data grid / table selectors, most specific first. */
    gridSelectors: string[];
    /** Search box selectors near a grid. */
    searchSelectors: string[];
}

export const GENERIC_PROFILE: SiteProfile = {
    name: 'generic',
    matches: () => true,
    menuItemSelector: '[class*="MenuItem_level3Text"]',
    menuEntrySelectors: ['nav a', '[role="navigation"] a', '[role="menuitem"]', '[role="treeitem"]', 'aside a'],
    busySelectors: [
        '[role="progressbar"]', '[aria-busy="true"]', '.spinner', '.loading', '[class*="Spinner"]',
        '[class*="spinner"]', '[class*="loading-overlay"]', '.MuiBackdrop-root:not([style*="opacity: 0"]):not([aria-hidden="true"])',
    ],
    gridSelectors: ['[role="grid"]', '[role="treegrid"]', 'table', '[class*="DataGrid"]'],
    searchSelectors: ['input[type="search"]', '[role="searchbox"]', 'input[placeholder*="Search" i]'],
};

export const SAVIYNT_PROFILE: SiteProfile = {
    name: 'saviynt',
    matches: (url: string) => /saviyntcloud\.com|saviynt\.com|\/ECM\//i.test(url),
    menuItemSelector: '[class*="MenuItem_level3Text"]',
    menuEntrySelectors: [
        '[class*="MenuItem_level1Text"]', '[class*="MenuItem_level2Text"]', '[class*="MenuItem_level3Text"]',
        '[class*="MenuItem"]', '[role="menuitem"]', '[role="treeitem"]', 'nav a', 'aside a',
    ],
    busySelectors: [
        ...GENERIC_PROFILE.busySelectors,
        '.MuiCircularProgress-root', '.MuiLinearProgress-root', '#loading', '.blockUI', '.loader',
        '[class*="Loader"]', '.dataTables_processing[style*="block"]',
    ],
    gridSelectors: ['.MuiDataGrid-root', '[role="grid"]', 'table.dataTable', 'table', '[class*="DataGrid"]'],
    searchSelectors: [
        'input[placeholder*="Search" i]', 'input[type="search"]', '[role="searchbox"]',
        '.dataTables_filter input', 'input[aria-label*="search" i]',
    ],
};

export const PROFILES: SiteProfile[] = [SAVIYNT_PROFILE, GENERIC_PROFILE];

export function getActiveProfile(url?: string): SiteProfile {
    const setting = getProfileSetting();
    if (setting && setting !== 'auto') {
        return PROFILES.find(p => p.name === setting) ?? GENERIC_PROFILE;
    }
    if (url) {
        return PROFILES.find(p => p.matches(url)) ?? GENERIC_PROFILE;
    }
    return GENERIC_PROFILE;
}
