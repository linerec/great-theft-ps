# The player and the interface

What the page does around the picture, where it lives, and how far each part has been checked. Written 2026-11-24.

## What a person sees

**Before the stream.** The picture area shows the console (its name, "On" or "Rest mode"), and one big button in the middle:
"Connect" or "Wake and connect". While it connects the icon breathes and a line says what is happening; when the stream ends the
reason is written in words and the button says "Reconnect". Beside it are two cards. The first has three tabs: my PS5 (the
list of consoles and the steps), the connection options, and the route. The second is the mouse feel (below), so that it can be
changed with the game in view; it has the sensitivity on top and two tabs, the presets (with the picture delay) and fine-tune
(the sliders and the measuring of the game). The tab chosen last is remembered (`gtp.tab.side`, `gtp.tab.feel2`).

**While it plays.** Over the picture, shown when the mouse moves and gone after about three seconds of quiet:

- top left: the console's name, a signal indicator (four bars: frame rate, round trip and stutter in one word) with the
  numbers, and a red mark while a clip is recording;
- a bar at the bottom, in three groups: **Disconnect**; the panels, with their names (**Mouse feel** `G`, **Keys** `K`,
  **Status** `S`: connection numbers with charts and the way the picture comes, "UDP (WebRTC)" with how many pieces were sent
  again and pictures given up, or "TCP (WebSocket)"; **Options** `O`: quality, display mode, volume, lock, touch pad, how the
  picture looks); then sound, full screen and **More**, a short menu with names and keys for what is done now and then
  (screenshot `P`, recording `R`, wide view `T`, the mouse feel study `L`). One panel or the menu is open at a time; Esc closes
  them, and closing never takes the mouse back for the game (that is a click on the picture). When the picture is narrower than
  860 px the bar keeps its icons and drops the words (the tooltips keep them).

While the game has the mouse (a click on the picture locks it) nothing is shown over the picture. **Esc** lets go of the
mouse and brings the bar back at once; after Esc the keyboard is not the game's any more, so the keys below work.

**The key guide** (`B` shows or hides it; the choice is remembered in the browser). The layout drawn as a pad under the
picture: every button where it is on the controller, with its keys next to it, so that the eye goes where the thumb would
instead of reading down a list. On the left L2 and L1 over the D-pad (a cross); in the middle CREATE, the touchpad and OPTIONS
over the two sticks with PS between them (the keys of the left stick around it, L3 and R3 beside their stick); on the right R2
and R1 over the four face buttons in their diamond. A button with no key is drawn faint, so the shape stays whole; what has
no button (walking by holding a key) is a line above the sticks. It is taken from the profile in use, so it follows a
changed layout and the language. In full screen it is on top of the picture, which is made smaller to make room (whatever is
over the picture, the bar and the panels, starts under it). It is about 145 px tall where the three wings fit side by side
(about 740 px of width); narrower, the middle goes under the other two and it is taller. Not shown on a touch screen. A key
that presses a button and also switches a layer (`F`: get in the car and switch to driving) is at its button. The same
drawing is in the key layout panel (`K`; `renderPadMap` in `web/keymap.ts`). The card under the player that used to repeat it was taken away (2026-12-03).

**A key of the game is the game's alone.** While the game has the mouse (or the picture has the keyboard), the page takes
every key away from the browser, the repeats of a held key included: Tab does not move the focus, Space does not scroll,
Backspace and the side buttons of the mouse do not go back, F5 does not reload. Checked in Chrome by the page's self-test
(the events are refused); not tried by hand, nor in Firefox or Safari. What a page cannot take away stays the browser's
or the system's: Ctrl/Cmd+W, T, N and Q, Alt+Tab, the Windows key, F11. In the browser's own full screen on Chromium the
keyboard is locked and most of those reach the game too.

**Keys** (only when the mouse is not locked): `F` full screen, `T` a wider picture, `M` sound, `P` screenshot, `R` clip,
`S` connection, `K` key layout, `B` key guide, `G` mouse feel, `O` options, `?` the list. Three keys work while the game has the mouse too
(no layout binds them): `PageUp` / `PageDown` raise and lower the mouse sensitivity by 6 % and say the new value in a toast,
`Home` goes to the next starting point of the mouse feel.

**Mouse feel** (the card beside the picture; in full screen the mouse button in the bar, or `G`, opens it as a panel over the
picture, and the controls move into it and back). Three starting points, a choice of how the picture is
shown with the delay it has now, and sliders, so that what a mouse feels like can be tried and compared in the game
instead of read about in the settings. The starting points differ in the low-pass filter only: "Crisp" none (what the page
starts with for a console, chosen by the owner in GTA V on 2026-11-29), "Balanced" 12 ms that fades out between 20 and 40
degrees a second (`mouse.smoothingFadeRate`), "Smooth" 12 ms at every speed; all three carry over 100 ms. A new browser starts
from `consoleProfile()`: GTA V's measured response, Crisp, sensitivity 0.053, no ramp on a key's stick direction. Checked by the
page's self-test in Chrome (the tabs, the move into the panel and back) and looked at with the pretend console; not yet on the
real console. The sliders are the sensitivity, the filter, where it fades out and the carry-over; the profile is what
they change, so the settings page and the saved profile show the same numbers. A profile that is already saved keeps its
values until a starting point is chosen. The panel also starts the measuring of the game's stick response ("Auto-calibrate to the
game", see `status-and-next.md`) with the game in view, which is where a safe place for the 40 seconds of turning is chosen.

**The key layout** is the third tab of the mouse feel card ("Keyboard"; in full screen it comes into the `G` panel with the
rest). A choice of three: "GTA VI" (`docs/keyboard-mouse-mapping.md`
has the table and where it came from; not tried in the game), "Default" (the general layout), and "My own", which opens the
editor of Settings → Keys in the card, starting from the layout in use. A choice changes the keys and nothing else
(the mouse feel and the measured response stay), and a layout made by hand is remembered while a ready-made one is in use,
so that going back to it is one click (`web/key-style.ts`). The guide under the picture shows the keys as they are now: a
layer that a key has switched on (the driving keys after `F`) replaces the keys it changes, and a line says so.

**The settings follow the person.** The profile in use (keys and mouse feel) and the layout made by hand are kept on the bridge
under the name of whoever is logged in (`GET` and `PUT /api/settings`, `src/bridge/settings-store.ts`; one file in `GTP_HOME`),
sent a second after the last change and read when the page opens, where the account's copy wins over the browser's. The
card says which it is ("Saved with your account" or "Kept in this browser only"). Without logins there is one set for
everybody who uses the bridge. Not kept with the account: the profiles saved under a name in Settings, the sound, the look of
the picture, the language (those stay in the browser).

What the starting points do to the stick, in the engine alone (`node tools/research/feel-sim.mjs`; a simulated hand that
makes whole counts, and the profile's own model of the game; no console): at a turn of 120 degrees a second the stick starts
0, 0 and 24 ms after the hand and runs on 0, 0 and 92 ms after it stops; at a slow pan of 3 degrees a second the angle the
game would turn per 16 ms frame varies by 18, 7 and 7 % (it is the fade that gives "Balanced" the evenness of "Smooth" and the
speed of "Crisp"). The carry-over (300 ms in all three) does nothing to a turn the game can follow; it only matters for a
swipe faster than the game turns, where without it a 90 degree swipe turns 55 to 60 degrees and with it about 90.
`mouse-feel-research.md` has the papers and tools this came from.

**Full screen** is the player alone (picture, bar and panels). Where the browser lets a page ask for it, it is the browser's
full screen, with the keyboard locked on Chromium so that Esc only lets go of the mouse (hold it to leave) and Ctrl+W,
Ctrl+R and friends reach the game instead of closing the tab. On a phone it also asks for landscape. Where there is no
full screen for a page (an iPhone), the player covers the window; "Add to Home Screen" is the only real full screen there.

**Other things.** Screenshots (PNG) and clips (WebM, or MP4 where that is all the browser has; up to five minutes; with the
page's sound when it can be taken) are saved to the downloads folder. The picture can be made brighter, more contrasty,
more or less saturated, and fitted by keeping its shape, filling, or stretching. The screen is kept awake while it plays.
A toast says what happened (controller found, screenshot saved, five minutes left). When the picture has not kept up for half of twenty seconds, a message offers the next lighter quality with one button (leaving it alone is "no"; checked with made-up numbers in `npm run e2e`, not on a real narrow line). Light, dark or the device's choice
(the button in the header; the page does not flash the other theme on load). A member sees the time left as a bar in the
account menu and gets a word at five minutes and at one. "Connect as soon as the page opens" (settings, off by default) connects
by itself when the address is opened. A web app manifest and icons make "Add to Home Screen" / "Install" give an app.

## Where it is

| File | What |
|---|---|
| `web/player-logic.ts` | the decisions, with no DOM: when the bar hides (`HudVisibility`), the signal word (`rateConnection`), clip format, file names, picture look, time left and warnings |
| `web/player-ui.ts` | the part that needs a browser: full screen, the bar and panels, charts, screenshot and clip, sound, the look, hotkeys, wake lock |
| `web/ui.ts` | toasts, settings kept in the browser, the theme |
| `web/ps5.ts` | the console cards, the big button, the text before and after the stream, connecting on open |
| `web/account-ui.ts` | login, the account menu, the time left (counted down only while a stream runs) |
| `web/mouse-feel.ts` | the starting points for the mouse feel, the sensitivity step, and the rule that keeps a movement from being counted twice (`RawMouseGate`) |
| `web/study-ui.ts`, `web/study-session.ts`, `web/study-worker.ts` | the study of the mouse feel (`L`): the panel, the rules of one person's way through it, the analysis off the page's thread (`docs/feel-study.md`) |
| `web/lang.ts`, `src/i18n/` | English by default, Korean on request: the language of the page, the words of `index.html`, the dictionary (`docs/i18n.md`) |
| `src/engine/feel-study.ts` | the candidates, the check of a rating, the meter of the hand, what a setting does (by running the engine), the analysis |
| `src/bridge/study-store.ts` | the file of ratings (`GET/POST/DELETE /api/study/ratings`) |
| `tools/research/feel-report.mjs` | the analysis of a file of ratings, in the terminal |
| `web/tester.ts` | the input; exports `stage` (canvas, mouse lock, volume, the sound as a stream) and `mouseFeel` for the player |
| `tools/preview.mjs` | `npm run preview`: the page with a pretend console (and `--accounts`), to look at and try the interface |
| `tools/make-icons.mjs` | `npm run icons`: the PNG icons from `web/icon.svg`, drawn by headless Chrome |

## How far it has been checked

- **Unit tests** (`test/player-logic.test.ts`, `audio-player.test.ts`, `static-files.test.ts`): the bar's timing, the
  signal word, formats and names, the look, the time left and its warnings, the sound as a stream, PNG icons arriving byte
  for byte.
- **The input path** (written 2026-11-25): the mapping engine is stepped by its own 4 ms timer (about 250 a second, checked
  in `npm run e2e`) and no longer inside the 60 Hz drawing, where it was sent in bursts of four ticks a frame apart; mouse
  movement is taken from `pointerrawupdate` where the browser has it (up to a frame sooner than `mousemove`) and from
  `mousemove` otherwise. Checked: the timer's rate and the once-only rule (unit tests), and in headless Chrome that both
  events arrive with the same total for the same movement. **Not checked:** a locked mouse (a browser refuses the lock to
  a script, so it needs a hand), and whether any of this can be felt. The lab's drawing is skipped while the lab is not on
  the page.
- **A real browser against the test double** (`npm run e2e`): the bar is up while connected, its panels open and the options
  move into the player and back, the look reaches the picture, a screenshot and a clip are made, `M` mutes, the full screen
  button covers the page (in headless Chrome the browser's own full screen is refused, so this is the covering path), the
  colour button goes round. Also looked at by eye in Chrome on a Mac and in headless Chrome at phone size.
- **The browser's own full screen with the keyboard locked** was tried once in Chrome on a Mac (full screen, the bar, the
  panels, the toast about Esc). **Not** tried: holding Esc to leave, a real game under keyboard lock.
- **Not tried:** an iPhone (the covering full screen, the bar, "Add to Home Screen" with the manifest), an Android phone
  (landscape lock), a real DualSense, a clip with the sound of a real stream, the wake lock, any of it against the real
  console. The picture the checks used is the test double's.
