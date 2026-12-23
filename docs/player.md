# The player and the interface

What the page does around the picture, where it lives, and how far each part has been checked. Written 2026-11-24.

## What a person sees

**Before the stream.** The picture area is a cover: the console's name at the lower left, "On" or "Rest mode" with a dot in the
colour of the state, and one big button: "Connect" or "Wake and connect". Along its bottom are the things the game will start
with, and each can be pressed (`web/home-facts.ts`): the quality and what it is played with (lists; on a phone its own picker;
the same choices as in the options), where the device is seen from (goes to the route), and for a member the time left today
(opens the account menu). While it connects a ring turns and a line says what is happening; when the stream ends the
reason is written in words and the button says "Reconnect". Beside it is one panel with two parts. The first has three tabs: my
PS5 (the list of consoles and the steps), the options, and the route. The second is the mouse feel (below), so that it can be
changed with the game in view; it has the sensitivity on top and two tabs, the presets (with the picture delay) and fine-tune
(the sliders and the measuring of the game). The tab chosen last is remembered (`gtp.tab.side`, `gtp.tab.feel2`).
The five setup steps are left out once a stream has worked in this browser (`gtp.connectedOnce`), and come back when
something is wrong (the bridge or the console out of reach, no console, a stream that ended with an error). While a stream
runs, the console's card says "Playing" (it said "Rest mode" for a console that had been woken), and "On" after it. On a
bridge with logins, nothing behind the login window says that the bridge cannot be reached: the button says "Log in to
play". Checked with the pretend console in headless Chrome (`npm run preview -- --standby`, `--accounts`) and unit tests.

**While it plays.** Over the picture, shown when the mouse moves and gone after about three seconds of quiet:

- top left: the console's name, a signal indicator (four bars: frame rate, round trip and stutter in one word) with the
  numbers, a member's time left today (yellow under five minutes, red under one; pressed twice it asks the owner for more, so
  that a press meant for the game does not), and a red mark while a clip is recording;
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
(about 740 px of width); narrower, the middle goes under the other two and it is taller. Not shown on a touch screen
(`pointer: coarse`) or a screen under 560 px tall, before connecting as well as while playing (it was 423 px tall on a 390 × 844
phone, under the Connect button); there the card beside the picture says how the touch pad works instead (below). A key
that presses a button and also switches a layer (`F`: get in the car and switch to driving) is at its button. The same
drawing is in the key layout panel (`K`; `renderPadMap` in `web/keymap.ts`). The card under the player that used to repeat it was taken away (2026-12-03). What is pressed lights up in it while playing (a button, a
trigger past a light pull, a pushed stick; from the pad state that goes to the console, so a controller and the touch pad
light it too); the page is touched only when what is pressed changes (`PadLights` in `web/keymap.ts`, 2026-12-07).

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
from `consoleProfile()`: a generic game (a 10 % dead zone, 180 degrees a second at full stick, a curve of 1.5: guesses, the same
for every game), Crisp, sensitivity 0.053, no ramp on a key's stick direction. Until 2026-12-07 it was GTA V's measured response
for every game; that is now a profile of its own ("GTA V, measured on a PS5" with the presets, `gta5ConsoleProfile()`). A
profile that was saved before keeps its numbers. While the profile in use has no measured table, the top of the mouse feel
says "This game has not been measured yet" with "Measure now" (opens the Fine-tune tab and starts the measuring) and "Not
now" (the offer stays away for that profile, in this browser). Checked by the

page's self-test in Chrome (the tabs, the move into the panel and back) and looked at with the pretend console; not yet on the
real console. The sliders are the sensitivity, the filter, where it fades out and the carry-over; the profile is what
they change, so the settings page and the saved profile show the same numbers. A profile that is already saved keeps its
values until a starting point is chosen. Under the sliders, "Sensitivity from another game" sets the sensitivity from a number a person already knows: CS2 / Apex
(0.022 degrees per count times the game's number), Valorant (0.07), Overwatch 2 (0.0066), or centimetres per full turn
and the mouse's DPI (`convertSensitivity` in `web/mouse-feel.ts`; Fortnite is left out, its yaw is not settled). It says
when the console game's top turn speed (the profile's) is reached by a hand slower than 20 cm/s, an ordinary quick
movement, and that the result is a guess while the game has not been measured. Checked in the tests (the arithmetic)
and by eye in the preview; whether the turn really matches the other game needs a measured game on a real console.
The panel also starts the measuring of the game's stick response ("Auto-calibrate to the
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
A toast says what happened (controller found, screenshot saved). When the picture has not kept up for half of twenty seconds, a message offers the next lighter quality with one button (leaving it alone is "no"; checked with made-up numbers in `npm run e2e`, not on a real narrow line). Light, dark or the device's choice
(the button in the header; the page does not flash the other theme on load). A member sees the time left as a bar in the
account menu, and at ten minutes, five and one a banner over the picture (also in full screen; it takes no click or
focus) says how long is left and to save the game now (the end of their hours instead, when the owner chose a bedtime). "Connect as soon as the page opens" (settings, off by default) connects
by itself when the address is opened. A web app manifest and icons make "Add to Home Screen" / "Install" give an app.

**Settings.** Six panes (General, Keys, Mouse, Profiles, Consoles, Advanced), each with an address of its own:
`#settings/keys`, `#settings/mouse` and so on (`#settings` alone opens the pane that was open last in this visit, General at first; the pane is not remembered
between visits).
The address opens the pane when the page loads and when it changes, and choosing a pane writes it (with `replaceState`, so
that Back leaves the page instead of walking through panes). The sentence in the key layout panel, "To change it, go to
Settings → Keys", is a link to that pane. A pane's address does not connect by itself: "Connect as soon as the page opens"
only acts at the PS5 view, as it did for `#settings`.

A search field at the top of Settings looks through all six panes at once. It reads the words a person sees (the label of
each control, the headings, the names on buttons, in the language in use), without regard to case, and every word typed has
to be found: in the setting itself, or in the heading or the name of the pane it is under. What matches is shown under the name of its pane, with its heading; a heading that matches shows everything
under it; the rest is hidden. Nothing is moved in the page (a class hides what does not match), so a control found this way
is the same control and works at once. Esc or the × empties the field and the pane that was open comes back; "Nothing
found" when there is nothing. What is not searched: values (the options of a list, the numbers shown beside a slider).

**A profile per game, chosen by itself** (`web/game-profile.ts`, 2026-12-07). A PS5 says which game it runs when it answers a
search (`running-app-titleid`, `running-app-name`); `GET /api/discover` now passes both on (`titleId`, `title`). The page asks
when it looks for the console, when a connection becomes ready, and every 30 seconds while it is (`ps5.ts`). A profile saved
under a name while a game is known keeps the game's title id (`game.id`), and takes it from any other saved profile that had
it (one profile per game, the latest). When a game is seen running that the page has not chosen for yet and a saved profile
is for it, that profile is used and a toast says "Switched to the profile X for <game>"; a profile chosen by hand while the
same game runs is left alone. Checked in the tests and in `npm run e2e` (the pretend console says it runs a game); **needs a
real PS5 to confirm** that the console sends the headers at all, and that it still answers the search while it is streaming.

**A profile as a link** (Settings → Profiles, "Copy share link"; `web/profile-link.ts`, 2026-12-07). The profile in use is put
after the page's address as `#profile=…` (its JSON deflated with the browser's CompressionStream and written in base64url,
or plain base64url where there is no CompressionStream) and copied; without a clipboard (an address without https) the link
is shown to be copied by hand. The link has the page's address without its own `#…`, so a token never goes with it. Opening
it: the address is cleaned at once, the profile is unpacked (no more than 64 KB once unpacked) and checked like a file, and
a message at the bottom asks "Use it?" for 30 seconds; leaving it is "no", nothing is used without the press. Checked in the
tests (both forms, refusals, a link that would unpack into megabytes) and in `npm run e2e`; not tried between two devices.

**On a phone** (written 2026-12-03; headless Chrome at 390 × 844 and 360 × 740, no real phone yet). What was wrong and
is now different:

- the cards beside the picture were wider than the screen (a long line of a console's card, the lists of the options);
  they now stay inside it, and a long choice list shrinks instead of pushing the card out;
- the bar over the picture did not fit a picture 360 to 390 px wide ("More" was cut off): under 480 px of picture it takes
  the whole width, eight buttons of equal size; "More" opens as two columns over it, without the key names (there is no
  keyboard); when the picture is lower than 340 px (a phone held upright: about 200 px) an open panel takes the whole
  picture instead of a strip 70 px tall;
- the menu of Settings wraps onto two lines instead of scrolling sideways with "Advanced" out of sight;
- with a finger (`pointer: coarse`), what is pressed is at least 40 px tall: buttons, lists, tabs, switches, sliders,
  the small icon buttons; text fields are 16 px so that an iPhone does not zoom into them;
- the touch pad, held upright: the middle row (CREATE, touchpad, OPTIONS, PS, the menu) went under the shoulder buttons
  and each other; upright it is a second row under the shoulders, and L3 is clear of R3. Lying down it is as before, with
  the middle buttons 40 px tall.
- (2026-12-03, after the owner found the picture "a little zoomed" on a phone) the picture is always shown whole, in its own
  proportions: the "Fit" choice is gone ("Fill (edges cropped)" cut a sixth off a 16:9 picture on a 19.5:9 phone in full
  screen, and a fit saved by an older page is ignored). While a game is on, and in full screen, the page cannot be zoomed
  (the viewport gets `maximum-scale=1`, which also takes back a zoom that was there; pinch and double tap are stopped on
  the picture), and it zooms again afterwards. A phone lying down covers the screen with the picture as soon as a game is
  on (in the card it had 254 × 143 px of 844 × 390, under the page's header and the key guide); that is the window-covering
  full screen, so the bar's full screen button shows it as on and takes the picture back to the card (held upright again,
  it goes back by itself). The touch pad's menu says "Exit full screen" in full screen (it said "Full screen" either way). On a
  touch screen or a screen under 560 px tall the key guide is not shown, in full screen (it took 145 px and left the picture
  two thirds of the height) and before connecting (2026-12-07). The tip over the picture goes when the picture is under 260 px tall (it lay on the bar). The touch pad's
  sizes follow the width too, lying down (its menu lay on R1 at 667 × 375 and 1024 × 768), and on the narrowest phones
  (320 × 568) its middle row is laid out by the words' widths.
- (2026-12-07, from a review of the preview) the first screen on a phone: with a finger the mouse feel card is not shown
  either, and one short card says how the touch pad works ("left side moves, right side looks; ⋯ for the menu") with a hint to
  add the page to the home screen, left out when the page runs from there (`display-mode: standalone`, or an iPhone's
  `navigator.standalone`; `web/touch-hints.ts`). Lying down (667 × 375, 844 × 390, 568 × 320) "Connect" / "Wake and connect" was
  under the menu bar at the bottom: where that bar is (860 px wide or less) the picture is made small enough to stay above it,
  and on a screen under 560 px tall the hero before connecting is the small one (under 360 px without its icon). Checked by
  `npm run e2e:phone` (the button is above the bar and is what a finger there hits; no key guide, `--kg-h` 0) and by eye in
  pictures; not on a real phone.
- (2026-12-07) the touch pad: the stick is drawn only under a thumb, so nothing showed that the empty halves do anything.
  Two faint rings (20 % white) now mark the stick's place (right of the d-pad lying down, under it upright) and the look area
  (left of the face buttons, or on the right upright); the first time the pad comes up in a browser a word is in each for
  three seconds ("Drag here to move", "Drag here to look"; remembered as `gtp.touch.coached`). The stick's ring goes while
  the real stick is up. Disconnect in the pad's menu is red. The menu's first line is one word for the signal ("Signal:
  Good"), with the numbers under it, and "Receiving picture…" until the first picture (the indicator over the picture said
  "No signal" then). `npm run e2e:phone` checks that the rings are on their own half, on no button, take no finger, and that
  the words come once.

**Vibration** (2026-12-07; the switch "Vibration" in the options, on by default). The console's rumble (Takion data type
7: a strong and a weak motor, 0 to 255 each, read as chiaki-ng reads it: `parseRumble` in
`src/console/takion-transport.ts`) goes to the page as `MSG.RUMBLE`, always on the WebSocket (a lost "stop" would leave a
pad shaking), and `web/rumble.ts` plays it on a controller connected to the device (`vibrationActuator.playEffect('dual-rumble')`,
Chrome and Edge; played again every 4.5 s while it lasts, since an effect stops after 5 s) or, while playing by touch, on
the phone (`navigator.vibrate`, Android only: short pulses, longer for a stronger rumble, at most one every 120 ms). The
DualSense's trigger effects (data type 11) are left out: no browser lets a page set a trigger's resistance.
**Unverified:** the console is told the pad is a DUALSHOCK 4 (`CONTROLLERCONNECTION` in `src/console/streamconnection.ts`),
and whether a PS5 sends rumble for that pad, and how often, has not been seen; it needs a real PS5 and a game that rumbles.
Checked with stand-ins only (`test/rumble.test.ts`: the bytes, the bridge, the page's pad and phone).

## How it looks (redone 2026-12-23, version 0.3)

The owner found the page "like a toy": blue-violet gradients and glow, a big icon tile, the console's name and state said
three times, everything in rounded cards of one weight. What `web/app.css` holds to since then:

- neutral graphite, light and dark; one blue, only for what is chosen, focused or dragged; green, yellow and red only for a
  state; the main button is plain ink (white on dark, black on light), and there is one of it on a screen;
- lines and space instead of boxes in boxes: Settings is a sheet (what a part is about on the left, its controls on the right,
  a line between parts), and a part that opens has a line around it, so that the fields in it are seen;
- on a phone (860 px and less) the menu is at the bottom, the cover has a height of its own with the button where a thumb is,
  windows rise from the bottom edge, the list of people is a card per person, and a request for more time has two large
  buttons to grant it;
- the touch pad is dark glass with a light edge, the d-pad one cross, the marks drawn (`#i-pad-…` in `index.html`; the
  characters for them differ from phone to phone). In its menu: how much is seen of the buttons and how large they are
  (`web/touch-look.ts`, kept as `gtp.touch.look2`), the look sensitivity, the sound, a member's time left with "Ask for more
  time". With a controller connected the drawn buttons go and only the menu stays; they come back when it is gone.

`test/stage-look.test.ts` holds the colours to 4.5:1 in both themes, and keeps `:fullscreen` out of rules an iPhone needs.

## Where it is

| File | What |
|---|---|
| `web/player-logic.ts` | the decisions, with no DOM: when the bar hides (`HudVisibility`), the signal word (`rateConnection`), clip format, file names, picture look, time left and warnings |
| `web/player-ui.ts` | the part that needs a browser: full screen, the bar and panels, charts, screenshot and clip, sound, the look, hotkeys, wake lock |
| `web/ui.ts` | toasts, settings kept in the browser, the theme |
| `web/home-facts.ts` | what the game will start with, along the bottom of the cover |
| `web/touch.ts`, `web/touch-look.ts` | the pad on a touch screen and its menu; how much is seen of it and how large it is (no DOM) |
| `web/rumble.ts` | the console's rumble on a controller or the phone (above) |
| `web/ps5.ts` | the console cards, the big button, the text before and after the stream, connecting on open |
| `web/settings-logic.ts` | with no DOM: the panes of Settings and their addresses (`parseHash`, `hashOf`), and what a search shows (`searchSettings`) |
| `web/settings-search.ts` | the search field of Settings: reads the words of the panes, hides what does not match, gives the open pane back |
| `web/account-ui.ts` | login, the account menu, the time left (counted down only while a stream runs); asking for more time; the owner's people with +15/+30 min, weekend minutes, hours to play and the requests |
| `web/invite.ts`, `web/qr.ts` | the invitation link with a QR code (an encoder of its own: byte mode, level M, versions 1 to 10) and Share, and the one-time hint to keep the page on the home screen |
| `web/owner-status.ts`, `web/install-check.ts` | Settings → Advanced for the owner: the server's state, the install check, the backup download (`docs/deploy-nas.md`) |
| `web/mouse-feel.ts` | the starting points for the mouse feel, the sensitivity step, and the rule that keeps a movement from being counted twice (`RawMouseGate`) |
| `web/study-ui.ts`, `web/study-session.ts`, `web/study-worker.ts` | the study of the mouse feel (`L`): the panel, the rules of one person's way through it, the analysis off the page's thread (`docs/feel-study.md`) |
| `web/lang.ts`, `src/i18n/` | English by default, Korean on request: the language of the page, the words of `index.html`, the dictionary (`docs/i18n.md`) |
| `src/engine/feel-study.ts` | the candidates, the check of a rating, the meter of the hand, what a setting does (by running the engine), the analysis |
| `src/bridge/study-store.ts` | the file of ratings (`GET/POST/DELETE /api/study/ratings`) |
| `tools/research/feel-report.mjs` | the analysis of a file of ratings, in the terminal |
| `web/tester.ts` | the input; exports `stage` (canvas, the canvas the picture is on, mouse lock, volume, the sound as a stream) and `mouseFeel` for the player |
| `web/video-worker.ts`, `web/video-worker-host.ts`, `web/video-worker-client.ts`, `web/video-worker-protocol.ts` | `?worker=1`, a prototype: the picture decoded and drawn off the page's thread (below) |
| `tools/preview.mjs` | `npm run preview`: the page with a pretend console (and `--accounts`), to look at and try the interface |
| `tools/e2e-phone.mjs` | `node tools/e2e-phone.mjs`: the page at two phone sizes in headless Chrome against the test double; fails when something is wider than the screen, sticks out of its card, is cut off, or is too small for a finger |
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
- **Settings: the addresses and the search** (2026-12-03). Unit tests (`test/settings-logic.test.ts`): which address is
  which pane, that the panes of `index.html` are the ones the addresses name, and the rules of the search (every word,
  headings and panes, Korean, case). In `npm run e2e`: `#settings/mouse` opens Mouse, choosing a pane writes the address,
  the link of the key layout panel arrives at Keys, a search shows a setting of another pane under that pane's name and
  hides the rest, the slider found that way still changes the mouse feel, "Nothing found", Esc gives the pane back, and a
  search in Korean. Chrome only.
- **Phone sizes** (2026-12-03): `node tools/e2e-phone.mjs` walks the PS5 view (before and while connected, the bar, "More",
  a panel), the six panes of Settings, a search and the touch pad (upright and lying down) at 390 × 844 in English and
  360 × 740 in Korean, with a finger for a pointer, and measures: nothing scrolls sideways, sticks out of its card or the
  screen, has its words cut, or is smaller than 38 px to press; the buttons of the touch pad do not lie on each other. It
  passes now and fails in 40 places with the style sheet as it was. Lying down at 844 × 390, 667 × 375 and 568 × 320, with the bar, in
  full screen and with the touch pad, and upright in full screen, it also checks that the picture is whole and fills one
  side of the screen, that the page cannot be zoomed while a game is on (and can afterwards), and that nothing over the
  picture lies on anything else (with an old "Fill" saved: 27 failures with the page as it was before). It is not part of `npm test` or `npm run e2e` (it
  needs a Chrome, like `npm run e2e`, and takes about half a minute). The same screens were also looked at as pictures.
  **Not checked:** a real phone, Safari or Firefox (the 16 px rule against zooming and `pointer: coarse` were only seen in
  Chrome's emulation), the dialogs (add a console, the route, the shortcuts, the users) and the practice range at phone
  size. Whether an iPhone really takes the zoom back when the viewport changes was not seen.
- **The new look** (2026-12-23). Looked at in pictures from headless Chrome (desktop, phone, tablet; light and dark; English
  and Korean; owner and member) and, for the cover, Settings, the registration window and the touch pad, in WebKit on a Mac at
  an iPhone's size (macOS's own web view: the engine of Safari, with a mouse and without the phone's safe areas). `npm run
  e2e:phone` now also checks the small and the large buttons at every size it visits, that Disconnect is in sight in the pad's
  menu lying down, and that the drawn buttons go and come back with a controller (a pretend one). **Not checked:** a real
  iPhone, a real controller on one, any of it against the real console.
- **The browser's own full screen with the keyboard locked** was tried once in Chrome on a Mac (full screen, the bar, the
  panels, the toast about Esc). **Not** tried: holding Esc to leave, a real game under keyboard lock.
- **Not tried:** an iPhone (the covering full screen, the bar, "Add to Home Screen" with the manifest), an Android phone
  (landscape lock), a real DualSense, a clip with the sound of a real stream, the wake lock, any of it against the real
  console. The picture the checks used is the test double's.

## The picture in a worker (`?worker=1`, a prototype, 2026-12-03)

Off unless the address says `?worker=1`; without it nothing is different. With it the console's picture is decoded, paced and
drawn by a worker, so that work on the page's thread (the interface, the 4 ms input step, the handlers of the connection)
holds a frame back only on its way through. The worker runs the page's own `VideoPlayer` (`web/video-worker.ts`), so the
decoder handling, `Playout` and `DisplayMeter` are the same code in both modes. The stage's canvas (`#game`) keeps this
thread's 2D context for the practice games and the words shown without a picture, and a canvas with a context cannot be
handed over, so the picture is on a second canvas laid exactly over it (`.picture-over`, made by `tester.ts`), in the page
only while there is a picture. The page's side (`WorkerVideoPlayer`) has the fields and methods of `VideoPlayer`; frames go
to the worker with their bytes handed over, and a note per drawn frame and the counters four times a second come back.

**What was tried, all in headless Chrome 158 on a Mac, never a console and never a real display:**

- `E2E_WORKER=1 npm run e2e` and `E2E_WORKER=1 npm run e2e:look`: every check of the plain runs passes with the worker (the
  stream there is the test double's PNG frames; H.264 goes through the worker only in the 12 frame codec check), plus the
  worker's own (the canvas is exactly over the stage, also in full screen; the saved screenshot holds the picture).
- What reads or styles the picture works on the second canvas as it is: screenshot, clip, the look and the fit, full screen,
  wide view, the measuring of the game, the frame captures of `?snap` and the E2E run, "Reconnecting…" over the last picture
  (copied to the stage's canvas for that). Looked at by eye in screenshots: playing, reconnecting, full screen with "fill"
  and a brighter look, wide view, disconnected, the practice range.
- **Measured** with a recorded H.264 stream (1920x1080, 60 a second, 14.8 Mbit/s, made by Chrome's own encoder and played
  back through the bridge by a link in a scratch script, WebSocket only), one minute each, the page's thread kept busy on
  purpose. Counted from the time of each draw:

  | page's thread | drawn by | frames | gaps over 33 ms | longest gap | delay in use |
  |---|---|---|---|---|---|
  | busy 30 ms every 100 ms | the page | 3600 | 597 | 41 ms | 27 ms |
  | | the worker | 3587 | 4 | 35 ms | 32 ms |
  | busy 50 ms every 200 ms | the page | 3282 | 300 (all over 2.5 frames) | 68 ms | 47 ms |
  | | the worker | 3601 | 0 | 19 ms | 55 ms |
  | not busy (30 s) | the page | 1800 | 0 | 19 ms | 5 ms |
  | | the worker | 1798 | 1 | 34 ms | 11 ms |

  So it does what it is for when the page is busy, and costs a little when it is not: 5 to 8 ms more delay (a frame's way
  through the page's thread is uneven, and the pacing covers that with delay), and one doubled frame time in 30 s. The input
  step is not helped: it runs on the page's thread and was held back the same in both (a 4 ms timer's 99th percentile 30 ms
  under the first load, 5 ms without). With the pretend console of `npm run preview` there is no difference at all (2951
  and 2955 frames drawn in a minute, 172 and 183 gaps over 2.5 frames): its PNG frames are drawn on arrival, not paced.

**Known to be different or missing:**

- What reads pixels reads the page's copy of the worker's canvas, which the browser brings over about a frame later and only
  when the page's thread runs: the measuring of the game found 109 ms of delay with the worker and 79 ms without (one run each,
  a 30 a second picture); a clip made while the page is busy was not looked at.
- The counters are up to a quarter of a second old, and a refused frame or a needed key frame is known a moment later.
- The worker loads its own copy of what `video-player.ts` imports, the Korean dictionary included (through `player-logic.ts`).
- A worker that cannot decode (no WebCodecs in a worker) only sets `error`, which the page shows nowhere, and one that stops
  altogether brings a toast; in neither case does the page go back to drawing the picture itself. A browser that cannot hand a
  canvas over at all is told so and uses the page's player. None of the three was seen in a browser (Chrome can do all of it).

**Before it could be the default:** a real console and a real display (a busy page in a window, a phone); Safari and Firefox;
the frames arriving in the worker themselves (the WebSocket, and the data channel where it can be handed over), which would
take the page's thread out of the picture's way altogether and give the extra delay back; going back to the page's player
when the worker fails; the data channel, which was not measured.
