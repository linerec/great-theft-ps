// SPDX-License-Identifier: AGPL-3.0-only
//
// The words that help someone who plays by touch: the hint about the home screen in the touch card (index.html, shown by
// app.css on a touch screen), and the one-time marks on the touch pad that say where to drag. The decisions are kept apart
// from the drawing so that they can be tested without a browser.

/** Where the page runs, as far as the home screen hint cares. */
export interface HomeScreenEnv {
  /** `(display-mode: standalone)` matches: started from the home screen, or installed. */
  standalone: boolean;
  /** iPhone Safari's own flag for the same (`navigator.standalone`); undefined elsewhere. */
  iosStandalone?: boolean | undefined;
}

/** Is it worth saying "add this page to the home screen"? Not once it was started from there. */
export const homeScreenHintWanted = (env: HomeScreenEnv): boolean => !env.standalone && env.iosStandalone !== true;

/** The key in this browser that says the marks on the touch pad were shown. */
export const COACH_KEY = 'gtp.touch.coached';
/** How long the marks stay. */
export const COACH_MS = 3000;
/** Are the marks to be shown, given what the browser keeps under COACH_KEY (null: nothing)? Once per browser. */
export const coachDue = (stored: string | null): boolean => stored !== '1';

/** Hides the home screen hint where the page already runs from the home screen. app.css does it for display-mode; this asks an iPhone too. */
export function paintHomeHint(hint: HTMLElement): void {
  let standalone = false;
  try {
    standalone = matchMedia('(display-mode: standalone)').matches;
  } catch {
    /* an old browser: then it is not */
  }
  hint.hidden = !homeScreenHintWanted({ standalone, iosStandalone: (navigator as Navigator & { standalone?: boolean }).standalone });
}
