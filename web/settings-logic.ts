// SPDX-License-Identifier: AGPL-3.0-only
//
// The decisions of the Settings view, with no DOM: which place of the page an address names (#settings/keys), and what a search
// across the panes shows. The part that needs a browser is in app.ts (the address) and settings-search.ts (the field).

export type View = 'ps5' | 'lab' | 'settings';

/** The panes of Settings in the order of their menu: the id of the element, and the word for it in an address. */
export const PANES = [
  { id: 'paneGeneral', slug: 'general' },
  { id: 'paneKeys', slug: 'keys' },
  { id: 'paneMouse', slug: 'mouse' },
  { id: 'paneProfiles', slug: 'profiles' },
  { id: 'paneConsoles', slug: 'consoles' },
  { id: 'paneAdvanced', slug: 'advanced' },
] as const;
export type PaneId = (typeof PANES)[number]['id'];
export const DEFAULT_PANE: PaneId = 'paneGeneral';

export const isPane = (id: unknown): id is PaneId => PANES.some((p) => p.id === id);

export interface Place {
  view: View;
  /** The pane the address names; null when it names none (#settings alone: the pane that was open stays). */
  pane: PaneId | null;
}

/**
 * The place an address names, from what follows its `#`. Null when that is not a place of the page: the same part of an
 * address also carries a login token or an invitation (`#token=…`, `#invite=…`), which belong to other code and must not
 * move the page. A pane nobody knows (`#settings/nothing`) is still Settings.
 */
export function parseHash(hash: string): Place | null {
  const [first = '', second = '', ...rest] = hash.replace(/^#/, '').toLowerCase().split('/');
  if (first === 'settings' && rest.length === 0) return { view: 'settings', pane: PANES.find((p) => p.slug === second)?.id ?? null };
  if ((first === 'ps5' || first === 'lab') && second === '' && rest.length === 0) return { view: first, pane: null };
  return null;
}

/** The address of a place (the part from `#` on). Settings always says its pane, so that a copied address opens what was on the screen. */
export function hashOf(view: View, pane: PaneId): string {
  return view === 'settings' ? `#settings/${PANES.find((p) => p.id === pane)!.slug}` : `#${view}`;
}

// ------------------------------------------------------------------ search

/**
 * One thing of Settings a search can find, as a person reads it: the name of a pane, a heading in it, or the label of one
 * control. They form a tree through `under` (a control under its heading, a heading under its pane), parents first.
 */
export interface SearchEntry {
  /** The pane it is in. */
  pane: string;
  /** The words on it, in the language of the page. Empty for what has no words of its own (it is shown with what it is under). */
  text: string;
  /** The index of the entry it is under; absent for the name of a pane. Always smaller than its own index. */
  under?: number;
}

export interface SearchResult {
  /** For each entry, whether it is shown. */
  shown: boolean[];
  /** The panes that have something to show, in the order they came. */
  panes: string[];
}

/** Case and the width of spaces do not count, and neither does how a letter with a mark was typed (one sign or two). */
const plain = (s: string): string => s.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();

/** The words of a query: each of them has to be found, in any order. */
export const searchWords = (query: string): string[] => plain(query).split(' ').filter(Boolean);

/**
 * What a search shows. An entry is found when every word of the query is in its text or in the text of what it is under
 * ("mouse sens" finds the sensitivity in the Mouse pane, and not the one of another pane). A found entry is shown with
 * everything under it (a found heading brings its whole section, a found pane name the whole pane) and with what it is
 * under (a found control keeps its heading and the name of its pane over it, so that it is clear where it lives). Null
 * when the query is empty: that is not a search, and the pane that was open is shown as before.
 */
export function searchSettings(entries: readonly SearchEntry[], query: string): SearchResult | null {
  const words = searchWords(query);
  if (words.length === 0) return null;
  const path: string[] = [];
  const whole = entries.map((e, i) => {
    const text = plain(e.text);
    path[i] = e.under === undefined ? text : `${path[e.under] ?? ''} ${text}`;
    return text !== '' && words.every((w) => path[i]!.includes(w));
  });
  // Parents come first, so one pass down hands "all of it" on to everything below a found entry...
  entries.forEach((e, i) => {
    if (e.under !== undefined && whole[e.under]) whole[i] = true;
  });
  // ...and one pass up shows the headings over whatever is shown.
  const shown = whole.slice();
  for (let i = entries.length - 1; i >= 0; i--) {
    const up = entries[i]!.under;
    if (shown[i] && up !== undefined) shown[up] = true;
  }
  const panes: string[] = [];
  entries.forEach((e, i) => {
    if (shown[i] && !panes.includes(e.pane)) panes.push(e.pane);
  });
  return { shown, panes };
}
