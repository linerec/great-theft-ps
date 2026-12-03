// SPDX-License-Identifier: AGPL-3.0-only
//
// The search field of Settings: typing shows the settings whose words match, from every pane, under the name of their pane, and
// hides the rest; emptying it (the × button, Esc) gives back the pane that was open. What is found is decided in
// settings-logic.ts; here the panes are read into its list and its answer is put on the page.
//
// Nothing is moved and nothing is made: a part that does not match gets a class that hides it, and a pane with matches is
// shown where it stands. So every control keeps its id, its listeners and its place for the code that holds on to it (the
// profile's sliders, the key layout editor), and the `hidden` that other code sets on a part stays that code's.

import { searchSettings, type SearchEntry } from './settings-logic.ts';

/** Not read as words on a control: what is chosen in it or shown by it, and what is not on the screen. */
const NOT_WORDS = 'select, output, textarea, pre, [hidden]';
/** Where a part that is not one labelled control says what it is for. */
const NAMED = 'button, label, summary, a[href]';
const MISS = 'search-miss';

/** The words a person reads on `el` now, in the language of the page. */
function words(el: Element): string {
  let out = '';
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    // Only up to `el`: above it is the pane, which is `hidden` whenever it is not the open one.
    let skip = false;
    for (let up = n.parentElement; up && !skip; up = up === el ? null : up.parentElement) skip = up.matches(NOT_WORDS);
    if (!skip) out += ` ${n.nodeValue ?? ''}`;
  }
  return out;
}

/** The names of the controls in a part (a row of buttons, a switch, the key layout editor). */
const names = (el: Element): string => [...(el.matches(NAMED) ? [el] : []), ...el.querySelectorAll(NAMED)].map(words).join(' ');

/**
 * The panes as the list the search reads, and for each entry the elements it stands for. A pane is its name, then sections:
 * a heading (h3) with what follows it. In a section every `label` is a control of its own (a slider, a choice, a check
 * box), found by its words and shown alone under the heading, with the sentences right after it; everything else (a line of
 * buttons, a switch with its explanation, a list) belongs to the heading as a whole, and its buttons' names find the heading.
 */
function readPanes(panes: readonly HTMLElement[]): { entries: SearchEntry[]; parts: HTMLElement[][] } {
  const entries: SearchEntry[] = [];
  const parts: HTMLElement[][] = [];
  const add = (entry: SearchEntry, el: HTMLElement): number => {
    entries.push(entry);
    parts.push([el]);
    return entries.length - 1;
  };
  for (const pane of panes) {
    const title = pane.querySelector<HTMLElement>(':scope > .pane-title');
    if (!title) continue;
    const top = add({ pane: pane.id, text: words(title) }, title);
    let head = top;
    let row = -1;
    for (const el of pane.children) {
      if (!(el instanceof HTMLElement) || el === title) continue;
      if (el.matches('h3')) {
        head = add({ pane: pane.id, text: words(el), under: top }, el);
        row = -1;
      } else if (el.matches('label')) {
        row = add({ pane: pane.id, text: words(el), under: head }, el);
      } else if (row >= 0 && el.matches('p')) {
        parts[row]!.push(el); // what is said about the control above it goes where it goes
      } else if (head === top) {
        parts[top]!.push(el); // before the first heading: about the pane as a whole (which profile it changes)
      } else {
        entries[head]!.text += ` ${names(el)}`;
        add({ pane: pane.id, text: '', under: head }, el);
        row = -1;
      }
    }
  }
  return { entries, parts };
}

export interface SettingsSearch {
  /** Empties the field and shows the open pane again. Nothing happens when nothing was being searched. */
  clear(): void;
}

/** Wires the field. `showOpenPane` puts the page back as it is without a search (the pane that was open, its button pressed). */
export function mountSettingsSearch(showOpenPane: () => void): SettingsSearch {
  const input = document.getElementById('setSearch') as HTMLInputElement;
  const clearBtn = document.getElementById('setSearchClear') as HTMLButtonElement;
  const empty = document.getElementById('setSearchEmpty') as HTMLElement;
  const layout = document.querySelector<HTMLElement>('.settings-layout')!;
  const panes = [...layout.querySelectorAll<HTMLElement>('.pane')];
  let searching = false;

  // The list is read again every time: the words change with the language, and the key layout editor with the profile.
  function apply(): void {
    const { entries, parts } = readPanes(panes);
    const found = searchSettings(entries, input.value);
    clearBtn.hidden = input.value === '';
    if (!found) {
      if (!searching) return;
      searching = false;
      delete layout.dataset.searching;
      for (const el of layout.querySelectorAll(`.${MISS}`)) el.classList.remove(MISS);
      empty.hidden = true;
      showOpenPane();
      return;
    }
    searching = true;
    layout.dataset.searching = 'true';
    parts.forEach((els, i) => {
      for (const el of els) el.classList.toggle(MISS, !found.shown[i]);
    });
    for (const pane of panes) pane.hidden = !found.panes.includes(pane.id);
    // No pane is "the open one" while results from several are on the screen.
    for (const b of layout.querySelectorAll<HTMLButtonElement>('.subnav button')) b.setAttribute('aria-pressed', 'false');
    empty.hidden = found.panes.length > 0;
  }
  const clear = (): void => {
    if (input.value === '' && !searching) return;
    input.value = '';
    apply();
  };

  input.addEventListener('input', apply);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || input.value === '') return;
    e.preventDefault(); // some browsers empty a search field on Esc themselves, without telling the page: one way for all
    clear();
  });
  clearBtn.addEventListener('click', () => {
    clear();
    input.focus();
  });
  // The words on the page have just changed: what matched may not any more, and something else may.
  document.addEventListener('gtp:lang', () => {
    if (searching) apply();
  });
  return { clear };
}
