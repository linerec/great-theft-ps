# Where the project stands, and what comes next

Written on 2026-11-21 when the work moved from one development session to another. It collects what is not in the
other documents: what is in progress, what was decided, what is unverified, and the traps. The other documents say how
things work (`README.md`, `docs/ts-protocol-port.md`, `docs/stream-research.md`, `docs/keyboard-mouse-mapping.md`).

## What works, and how it was checked

| Thing | Checked how |
|---|---|
| Discovery, registration, session, control connection, video (H.264 up to 1080p60), input | on a real PS5, from Windows and macOS |
| Picture in the browser, d-pad input from the page | real PS5, headless Chrome (`tools/snap-console.mjs --nudge`) |
| A person playing a real game with keyboard and mouse | yes, by the owner, for more than twenty minutes at a time |
| Handover between two computers (signals) | both ways between Windows and macOS, with stand-in holders (`npm run handover -- hold`) |
| Handover of a real running stream between two computers | **not tried** |
| Paced playout | simulation, and headless Chrome on a real PS5 (74 hitches against 10 in 45 s); the owner's own impression is not recorded |
| `tap:` (an 80 ms press) on a real console | **not tried** (a plain 120 ms press was) |
| The touch pad | desktop headless Chrome with synthetic pointer events only; **never on a phone** |
| iPhone Safari decoding this stream | **not tried**; the first thing to find out (see below) |
| The link simulator and `--latency` | unit tests and the test double; **no real measurement yet** (the console was off) |
| `--trust-host` | unit tests with hand-made requests; **never behind a real proxy** |
| Waking a console in rest mode (automatic on connect, `POST /api/wake`, `npm run wake`) | unit tests (the credential against chiaki-ng's conversion and the stored key's real shape, the waiting on a fake clock, the link, the API) and the real console: `npm run wake -- --check` (read-only), and one real wake (rest mode, then "ready" 13 s after the datagram, then a session accepted); **a session asked for right at the first "ready" has not been tried** |
| `--tls-cert` / `--tls-key` (HTTPS by the bridge, option B) | unit tests and real TLS handshakes with a throwaway certificate (page and `wss` upgrade); started once on loopback with the real `tailscale cert` files and checked with curl against the system's trust store (trusted, 200; a foreign Host gets 421); **never reached from another device, never bound to the tailnet address** |
| Mouse carry-over | simulation and tests; **not yet tried in a game** |

## Measuring a console game's camera response (written 2026-11-22; not yet tried on a real console)

Reported by the owner on the real game: moving the mouse turns the camera a little and then it stands still. The engine
was checked and is right on its own terms: it holds the stick for as long as the mouse moves and turns the camera by the
angle the hand asked for, *if* the game responds as the profile says. A simulation with the default profile gave stick
values of 0.14 for a slow drift, 0.36 for a normal turn and 0.75 for a fast one: small values that a game with a larger
deadzone or a camera that speeds up with time barely turns for. So the profile's idea of the game is what is wrong.

`web/calibrate-console.ts` (panel in the settings, "Auto-calibrate to the game") runs `src/engine/lookcalibrate.ts`: one full turn at
full deflection for the scale and the delay, 14 horizontal levels measured in a window of 0.1 to 0.7 s after the first
movement (the window of a mouse flick), up to three vertical pushes at moderate rates (the camera cannot look far up or
down). It builds the table (`buildTable`: monotone, deadzone where the rising part meets zero, ends at full deflection) and
puts it in the profile on request. The measuring of the picture is `src/engine/lookmeasure.ts`: block matching on 256 x 144
grey frames with a median over the blocks, so the character, the HUD and traffic are outvoted by the background; the gap between
the frames of a pair is chosen so the picture moves a few pixels; a picture that moves too far between frames is looked at
from half size.

Tested: 48 unit tests against a made-up world with a HUD, a fixed character, moving things and noise (the response is
recovered to within a few percent at 30 and 60 frames a second, with a delay and a ramp-up), and `npm run e2e:look` in a
real Chrome against `test/support/game-link.ts` (scale 3.20 px/deg exactly, deadzone 0.22, rates within 1 to 5 %).

**Not yet seen:** a real game. What can go wrong there: a scene with too little in it (the panel says so), a camera that
auto-centres or is blocked by a wall during the turn (a warning, or a wrong scale: the scale then falls back to an assumed 80
degrees across and says so), a game whose camera acceleration is not about time held (then the table is only right for
flicks of about half a second), traffic or crowds that outvote the background. The first real run will show.

## First measurement of GTA V's camera on the real console (2026-11-29)

Run from the owner's page during a real session (owner present, on foot in an open street, GTA's own look settings as they
were), with "Auto-calibrate to the game". Result: **dead zone 0.37** of the stick, and a steep curve after it: in the window of
a flick (0.1 to 0.7 s after the push) the camera turned about 1 deg/s at 0.40, 4.6 at 0.50, 10 at 0.60, 20 at 0.70, 38 at
0.80, 53 at 0.90; full stick could not be measured (the picture moved too far) and was extrapolated to 68 deg/s; vertical
0.70 of horizontal; picture delay 523 ms. Warnings: the full turn was not recognised, so the degrees rest on an assumed 80 deg
field of view (the shape is right, the scale may be off), and one level was unclear. GTA's look acceleration is inside these
numbers (it ramps during the window), so they are lower than the camera's eventual speed.

What it explains: the profile assumed a dead zone of 0.10 and a straight line to 360 deg/s, so a normal 45 deg/s turn asked
for a stick of about 0.21, inside the real dead zone: no turn at all. Only the fast part of a swipe got past 0.37, which is
"the view turns a little and then stands still". Raising the sensitivity helped because it pushes the stick deeper.

Applied to the owner's working profile in that browser (the old one is kept in `gtp.profile.backup-before-calibration`). (2026-12-07: these numbers were also what every new browser started with, for every game; they are now only in
the "GTA V, measured on a PS5" preset, `gta5ConsoleProfile()`, and the page starts generic and offers the measuring.) Not
yet known: how it feels; the sensitivity (0.2 deg/count at the time) probably wants lowering now. To do next: run it again
after setting GTA's look sensitivity high, its dead zone low and its acceleration high, and see whether the full turn is
recognised then.

## Comparing ways of connecting (the owner wants to try them all)

Starting: `npm run dev`, one bridge, one process: this computer's own address (http, no token) and, when Tailscale is
running and a certificate exists, the tailnet address over HTTPS with the token, port 8788 for both (`--phone` once to get
the first certificate, `--no-phone` to leave the tailnet side out). A stream's numbers: `npm run runs`.

Every stream the bridge carries is kept when it ends (`src/bridge/runlog.ts`, `npm run runs`), with the client's kind,
device and tailnet path. The ways to compare, and who can run them:

| # | Way | Measured by | Who runs it |
|---|---|---|---|
| A | chiaki-ng on a computer in the home network, straight to the console (the reference client; it keeps no statistics, so this is by eye or by camera) | feel; its on-screen numbers if it shows any | owner at the computer (installed under ~/Applications) |
| B | this bridge and a browser on the same computer (no network hop) | the run file | Claude, with the owner's go-ahead for a real stream |
| C | the bridge on one computer, a page on another in the home network (Wi-Fi) | the run file | owner's other computer or the phone on home Wi-Fi |
| D | the bridge, the phone on a mobile line, through Tailscale | the run file (`from` says tailnet, `path` says direct or relay) | owner, away from home |
| E | Sony's own app on the phone over a mobile line (Sony's path) | feel only; it shows nothing | owner |

What each number answers. `lost fr %` and `lost units %` are the console-to-bridge leg (home network, error correction
included); `to page dropped %` is the bridge-to-page leg (what the TCP connection could not carry in time: this is where
a mobile line shows); `RTT` is the page's round trip to the bridge; `shown delay` is the pacing delay the page added.
Only B, C and D give numbers; the same latency measure across A to E is a camera one: film the console's screen and the
client's screen together while pressing a button, and count frames. For D, `path` matters most: a relay adds a detour
that no setting here can remove. Keep the game, the scene and the quality the same across runs.

## In progress: playing away from home on an iPhone

Goal set by the owner: play smoothly over mobile internet on an iPhone, by touch. Picture quality may be given up.

Agreed order:

0. Wire the PS5 (its link is the unstable part of the home network: pings to it vary up to 28 ms).
1. A baseline with the bridge as it is (WebSocket), over Tailscale, at a low quality. Decide from that how much the
   transport has to change.
2. If needed, an unreliable transport (WebRTC data channel) with retransmission and FEC done by the bridge.
3. Re-encoding last, if at all. The console's slow key frame (0.85 to 0.95 s) does not force it: what is lost on the
   mobile leg can be sent again by the bridge, which has the original.
4. No relay server expected: Tailscale's direct connection, and if that fails a forwarded UDP port at home or a
   Tailscale peer relay.

Decided:

- **HTTPS by the bridge itself** ("option B"): a browser's video decoder only exists on a secure page, so a phone
  needs HTTPS. The bridge is to serve it with the certificate `tailscale cert` gives, bound to the tailnet address
  only. `tailscale serve` is NOT to be used on the home Mac: its port 443 carries public (Funnel) services, and a serve
  command there once took those down.
- Dependencies stay at zero until the baseline is measured. Candidates for step 2, for the owner to choose between:
  werift (pure TypeScript WebRTC, no native code, before 1.0) and node-datachannel (libdatachannel binding with
  prebuilt binaries, MPL-2.0).

**Option B is built** (`src/bridge/tls.ts`, `hostAllowed` in `src/bridge/static.ts`, `test/tls.test.ts`).

- `--tls-cert <file> --tls-key <file>`: `node:https` instead of `node:http`; the WebSocket handshake runs over the same
  server (`wss`). At start it prints the certificate's expiry (a warning in the last 14 days, a refusal to start once it
  has expired), checks that the key belongs to the certificate, and warns when a `--trust-host` name is not one of the
  certificate's names.
- Used with `--host <the tailnet address>` (a token is mandatory off loopback) and `--trust-host <name>`. Command on
  the Mac: `npm run dev`, which works those arguments out (`src/bridge/phone.ts`) and serves the tailnet address next to
  loopback from the same bridge (`BridgeOptions.also`); by hand it is
  `npm run bridge -- --port 8788 --host <100.x address> --tls-cert <crt> --tls-key <key> --trust-host <name>`.
- The Host check is closed: off loopback with names trusted, only those names and the bound address are answered (and
  the loopback names when bound to every address), so a page under another name that points at this computer (DNS
  rebinding) is turned away with 421. Off loopback with no name trusted it is open as before; the token protects.
- When the address is not the computer's (Tailscale down), the bridge says so and does not start.
- The tests make their own certificate (`test/support/selfsigned.ts`, a hand-built DER structure signed with an ECDSA
  key from `node:crypto`): no key is kept in the repository.
- The certificate and key for the home Mac are in `~/.gtp/tls/` (owner only). The certificate lasts about 90 days:
  renew with `tailscale cert` and restart. **Switching it on for the tailnet is the owner's decision** (it opens the
  bridge, with its token, to the owner's devices on the tailnet); until then the bridge runs on loopback.

Then, on the phone, in this order (each failure changes the plan):

1. On home Wi-Fi first: does the page load, does the console card show.
2. Quality "Data saver", connect: **does a picture appear.** If not, iPhone Safari does not decode this stream through
   WebCodecs (it has the API from iOS 16.4) and another path is needed (a `<video>` element fed through Managed Media
   Source is the candidate; it would also give full screen, which an iPhone only has for video elements).
3. Touch: buttons, the stick, dragging for the camera; the hitch counter in the menu.
4. "Add to Home Screen": no browser bars, screen stays awake?
5. Then on mobile data: the same, and whether `tailscale ping` says direct or relayed.

Also needed for playing away from home:

- **Waking the console: built, and tried once on the real console (it woke).** Away from home it will be in rest mode. Pressing connect
  on a console in rest mode now wakes it first (`src/console/wake.ts`, called from `Ps5Link.start`), waits until it
  answers and then asks for the session: one press, from a phone too. The wake-up credential is made from the stored
  key the way chiaki-ng does it (`credentialFromStoredKey`: the key bytes up to the first zero, read as text, at most 8
  hexadecimal characters; the older `credentialFromRegistKey` takes a hexadecimal STRING and is not for the stored
  form). Also `POST /api/wake` (sends the datagram only) and `npm run wake` (`-- --check` only says what the console
  answers). It needs "Enable Turning on PS5 from Network" in the console's rest-mode settings; that cannot be seen from
  here, the console simply ignores the datagram, and the link then says it did not wake after 60 s.

  **First real try (2026-11-21, `npm run wake`, one datagram, the console had been in rest mode):** it answered the
  probe with "standby" until the datagram, was silent while it started (the 5 s and 9 s polls got no answer: a silent
  probe costs about 2.4 s, so polls are about 4 s apart then), and said "ready" 13 s after the datagram. The datagram was
  not sent again, as designed (only "standby" asks for another one). About 35 s later a session request and the control
  connection were accepted (`npm run connect`), which also confirms that the credential made from the stored key is
  the one the console expects. **Not yet seen:** a session asked for right when the console first says "ready"
  (`settleMs`, 1.5 s, is still a guess; the first real use through the page will show whether it needs more), and a
  console with "Enable Turning on PS5 from Network" switched off (it was on here).
- **Sound.** Written end to end, checked everywhere except against a real console. The console's audio packets are
  reassembled in `src/console/audioreceiver.ts` (a port of chiaki-ng's jitter buffer; the copies in a packet are taken
  before its own frames, on purpose), sent by the bridge as `MSG.AUDIO` frames (a lost frame is a flag, not a gap) after
  one JSON `{type:'audio'}` message with the format, decoded in the page with WebCodecs `AudioDecoder`, and placed on
  the sound card's clock by `web/audio-schedule.ts` (cushion that follows the picture's delay + 40 ms; pieces too far
  ahead are dropped; a lost frame passes in silence). The audio context is made inside the connect tap (iPhone), the
  audio session is set to "playback" where `navigator.audioSession` exists (silent switch), a hidden tab decodes nothing,
  any tap wakes a context the phone interrupted. The real-browser check (`npm run e2e`) feeds a 440 Hz tone through a
  real Opus encoder, the player and Chrome's decoder and measures what reaches the sound card (444 Hz, right strength).
  **Not yet seen:** the console's real audio header (channel count: browsers decode at most 2, the player says so in
  words if the PS5 sends more, and then there is no sound), real frames decoding, lip-sync with the picture (the target
  delay is a guess), an iPhone (iOS before 26 has no `AudioDecoder`: a WASM Opus decoder would be a new dependency, the
  owner's decision). The first real stream shows the first three.
- One client per bridge: a second browser gets "another client is connected". The handover rule exists between
  bridges, not between two pages of one bridge. A phone taking over from the PC at home needs that.
- Replace the link simulator's assumed profiles with a recording from the real mobile line (the page already pings
  the bridge; it only has to keep the series).

## The picture over UDP (2026-11-30)

The owner saw the picture go blocky and stop for a moment now and then. On the way from the bridge to the page that
is what TCP does with a lost packet (see 8 in `docs/stream-research.md`). The picture, sound and pads now go over a
WebRTC data channel when it opens, written here without a library (`src/bridge/rtc/`), with the WebSocket taking
over again when it does not open or goes quiet. Option "Fast path (UDP)" in the options (on by default), `--no-rtc` on
the bridge. Checked in Chrome against the test double, also with 5 % of the datagrams thrown away; **not yet** on the
real network or with the real console. What to do next: one evening of GTA V with it on and off, the same scene,
Wi-Fi and then wired, and compare the runs (`npm run runs`). If the page stays on TCP at home, look first at a
firewall on the server (UDP 8788 must come in from the home network).

## Reported and fixed last, not yet confirmed in a game

"In a real game the view turns a little and then stands still, however far the mouse moves." Cause: movement faster
than the speed limit was thrown away. Now carried over (`mouse.carryMs`). See "Mouse look: distance against speed" in
`docs/keyboard-mouse-mapping.md`, which also says what remains: the game's own sensitivity at maximum, and measuring
the game's turn rate and dead zone on the console (designed there, not built). That measuring tool is the most useful
next step for keyboard and mouse play.

## Traps

- **A session request that is accepted and not followed up blocks the console for about 30 s** ("in use",
  `0x80108b10`); a finished connection for about 6 s. Never send a session request you do not continue.
  `POST /api/session-check` is exactly that and is no longer used by the page.
- **A key frame costs about 0.9 s.** Ask the console for one only when nothing else helps. Twice already a "reasonable"
  reaction to a backlog turned short stalls into one-second freezes.
- **A hidden browser tab** stops drawing and holds its work back. The page stops decoding and reporting while hidden;
  measurements taken with the tab in the background are worthless.
- **Headless Chrome without a GPU cannot decode 1080p60 in time.** `tools/snap-console.mjs` leaves the GPU on; its
  numbers still contain the test browser's own stalls.
- **The tools hold the console while they run.** They take part in the handover unlocked, so a page that connects gets
  the console, but only through the handover (same registration, same network).
- **Timing tests fail when two test runs overlap** or the machine is busy (`bridge.test.ts`, the PNG frame rate one).
  Rerun alone before believing a failure.
- **PowerShell 5.1 mangles source edits** that contain backticks, `${`, apostrophes or curly quotes. On Windows, edit
  such lines with an editor tool, not with a shell replace.
- **Fixtures must use neutral addresses** (192.168.1.50, 100.64.0.2). Two real ones slipped into tests; no real
  console name, address, account or key belongs in the repository, and the scans so far only looked for the console's.
- **The handover listens on the network by default** (UDP 47876). It is the one exception to "loopback only", it only
  reads datagrams made with the console registration's keys, and `--no-handover` removes it. Clocks more than two
  minutes apart make it fail silently.
- **A remote page keeps its token in the address and in localStorage**, so that an iPhone's home screen page has it.
  Do not share screenshots or links of that address. Deleting `~/.gtp/bridge-token` and restarting changes the token.
- The profile's game numbers (360 deg/s at full stick, 10% dead zone) are guesses, not a game's.
- The default key layout changed once already (Tab, Enter, backquote). Saved profiles keep what they had.

## Things on the list, with a view on their order

1. Switch option B on for the tailnet (the owner decides), then the iPhone checks: everything else about playing away
   from home waits on "does the phone decode it". The iPhone must first be in the tailnet (the Tailscale app, same account).
2. Waking the console: done and tried once on the real console. What is left is its use through the page, away from
   home, where the session right after the first "ready" gets its real test.
3. Sound: built; what is left is hearing it from the real console and on the iPhone (see above).
4. The look calibration on a real console: the largest gain for keyboard and mouse.
5. Taking over between two pages of one bridge.
6. Touch layout: size and opacity, moving buttons, a per-game layout. Wait for the first real use; the defaults are
   untested on a real hand.
7. Analog values from keys (see `docs/keyboard-mouse-mapping.md`): trigger modifier, time as depth for driving.
8. Gyro (the phone's sensor as the camera): after touch is settled. iOS asks for permission and needs HTTPS.
9. Stepping the quality down by itself when the decoder falls behind; the Senkusha RTT/MTU test; the login PIN. (HEVC is
   built: see "Streaming improvements" below.)

## Tools that are not obvious

```sh
npm run connect -- --stream 30 --video 1920x1080x60x15000 --stats run.json   # what arrives at the bridge
node tools/snap-console.mjs --watch 60 --playout smooth --quality quality --stats run.json   # what the screen shows
node tools/snap-console.mjs --nudge              # d-pad down and up from the page, compared by picture
node tools/snap-console.mjs --latency 20 --link-sim lte-average   # press to picture, through a simulated mobile line
npm run handover -- who | hold | ask             # the handover, without a console for "hold"
node tools/research/analyze-run.mjs run.json     # per-second summary of a --stats file from connect
node tools/research/side-by-side.mjs run.json    # bridge side and screen side around the worst moments (snap-console --stats)
node tools/research/release-time.mjs ctrl|stream # how long the console says "in use" after a connection (real console)
node tools/research/hold-time.mjs                # the same after an abandoned session request (real console)
node tools/research/swipe-sim.mjs                # what the stick does for a mouse swipe, no console
```

`?touchpreview=1` on the page shows the touch controls without a console. `?snap=1`, `?watch=N`, `?latency=N`,
`?playout=`, `?quality=` are what `snap-console.mjs` uses and work by hand too.

## Running at home for the family (2026-11-24)

Built and tested here (unit tests and a real browser against the simulator, 1060+ tests):

- **Login and minutes per day** (`accounts.ts`, `auth-api.ts`, `web/account-ui.ts`): owner without limit, members with
  minutes per day (the day ends in a chosen time zone), one-time invitations, scrypt hashes, 30-day sessions in an
  HttpOnly SameSite=Strict cookie, slowed-down guessing, owner-only API (register, forget, tuning, people). A stream is
  counted while the picture runs and ended at zero.
- **Finding the console again** when the router gives it another address (`locate.ts`): by its id, as the registration is.
- **More than one PSN account on a console** (`src/console/store.ts`, `api.ts`, `web/ps5.ts`): a console logs a session in
  as the account its registration was made for, so the store keeps one registration per account. Registering another
  account adds it (it used to replace the first); each person who logs in here picks theirs under "Play as" (the owner
  can set it for the others through `POST /api/consoles/profile`), and who has not chosen plays as the first. The
  account ids stay on the server: the page sees a short hash and the last four digits. **Tested against stubs only:**
  not yet seen on the real PS5 that two registrations of one console work side by side.
- **A real controller** (`web/gamepad.ts`): standard layout, analog triggers, the sticks sent as read (only a 0.03 noise floor, no dead zone of its own in front of the game's; 2026-12-07); joins keyboard and mouse.
- **A server that keeps itself current** (`tools/supervise.mjs`, `deploy/compose.yaml`): a new commit on `main` is
  started on the side and taken only if it answers and nobody is playing; a commit that fails is not retried. Seen
  working against a local repository, including refusing a broken commit, and on the real server (it took a commit by
  itself within a minute).
- **Live reload and a version line** for development.

**Not yet seen:** a stream from the real console through the server (the bridge on the NAS has the registration, the
HTTPS address works and asks for a login, but nobody has pressed connect from outside yet); a real DualSense in a real
browser (the mapping follows the browser's standard layout and is tested with a fake pad); how much of the NAS's CPU a
1080p60 stream needs; Safari on an iPhone with a controller; the minutes counted over a real evening.

## Setting up and running it for a family (2026-12-07)

Built and tested here (unit tests, `npm run e2e`, and `npm run preview -- --accounts` looked at in headless Chrome); **none
of it seen on the real server, a real PS5 or a phone yet**:

- **Registering in the order it can be done** (`web/index.html` #addDialog, `web/tester.ts`, `web/ps5.ts` openAdd): the
  window looks for the console when it opens and shows a card per console found; then the PSN account (folded away once an
  id is saved); then, last, "open Link Device on the PS5" with the 8-digit field (the code expires in minutes).
- **Who is playing** (`server.ts` Holder, `web/player-logic.ts` describeHolder): a page that finds the console taken says
  "Jiho is playing (since 19:10, 23 min left)". There is no "take over" for another person: the handover
  (`handover.ts`) is between this project's own clients on different computers, not between people on one bridge, and a
  forced kick was not invented.
- **Invitation** (`web/invite.ts`, `web/qr.ts`): a QR code next to the link and the Share sheet where the browser has
  one; once after a password is chosen, how to keep the page on the home screen. The QR encoder is this project's own (byte
  mode, level M, versions 1 to 10); its symbols were compared module for module with Apple's Core Image encoder for
  versions 1, 4, 9 and 10 (same mask chosen too), and the page's rendered code was read back to the right link by Core
  Image's QR detector. Not tried with a phone camera.
- **Minutes for families** (`accounts.ts`, `auth-api.ts`, `web/account-ui.ts`): +15/+30 min for today (gone at midnight in
  `GTP_TIMEZONE`), weekend minutes, hours in which a member may start (checked when a game starts only; a running game is
  not cut at the end of the hours), and a member's "Ask for more time" with a badge and a list for the owner. Everything
  that gives time is under `/api/users/` (owner only); a member can only ask (`POST /api/me/ask-time`, once per two
  minutes, grants nothing). The daily limit and the ending of a stream at zero are as before (tested again with extra
  minutes).
- **The owner's status view and install check** (`owner-status.ts`, `GET /api/owner/status`, `web/owner-status.ts`,
  `web/install-check.ts`): read only; the updater's `deploy.log` and `bad-commits.txt` are read as they are (tokens in the
  log are blanked). The "update waiting" line is read from the log's last words, so it is as right as the log.
- **Backups** (`backups.ts`, `POST /api/owner/backup`, `npm run consoles -- import-accounts`): daily encrypted copies with
  `GTP_BACKUP_PASSPHRASE` (none without it, and the status view says so), the newest 7 kept, and a download from the page.
  Restoring through the page was left out on purpose; the command line restores (`docs/deploy-nas.md`, Backups).


## The interface (2026-11-24)

The PS5 page was redone around the picture: a player with a big button before the stream, a bar over the picture while it plays,
full screen, screenshots and clips, a connection indicator with charts, light and dark, an account menu with the time left,
toasts, and a phone layout with a bottom bar. `docs/player.md` has the list and what was checked. Not yet seen: an iPhone, an
Android phone, a real DualSense, and any of it on a real stream.

One thing it changed that was wrong before: the time left in the header was counted down by the page even when no stream was
running (the bridge counts only from the moment the picture starts), so it showed less than a member had. It is counted down
only while a stream runs now.

## The mouse feel (2026-11-25)

Reported by the owner: playing GTA V with the mouse is "far from a real keyboard and mouse". What was done without a console:
the input is stepped by its own 4 ms timer and takes raw mouse updates; a panel over the picture (`G`) with three starting
points for the mouse, the picture's display delay with its numbers, sliders, keys that work while the mouse is locked
(`PageUp`, `PageDown`, `Home`), and the game measuring started from there; smoothing that fades with speed
(`mouse.smoothingFadeRate`, new, 0 = as before). `docs/player.md` says what each is, `docs/mouse-feel-research.md` what the
papers and tools say (there is no literature on mouse to stick; delay matters more than evenness; GTA V's look ramps up
with time), and `node tools/research/feel-sim.mjs` puts numbers on the starting points.

A correction to what was first said about this: the 300 ms carry-over does **not** make the camera run on after an ordinary
turn; that was the 12 ms filter (92 ms). The carry-over only acts on a swipe faster than the game can turn.

**Not known:** whether any of it can be felt. Everything above is the engine on its own or a browser with a pretend console;
a locked mouse cannot be given to a script, and the measuring of the real game has never been run. The first thing to try in
the game: pick "Balanced" in the panel (the profile saved in the browser still has the old values until then), set GTA's own
look sensitivity high and its dead zone low, run "Auto-calibrate to the game" once, and compare the three starting points with `Home`.

## English by default, Korean on request; the study made easier (2026-11-26)

Everything a person reads is now English in the code and has its Korean in a dictionary (`docs/i18n.md`): the page, what the
bridge says while connecting (in the language the page names in `hello`), the analysis report (also `--lang ko` on the CLI).
A button in the header, the settings and the login box switch it; English is the default whatever the browser says. Checked:
`test/i18n.test.ts` (every sentence has Korean, none is left over, no Hangul outside the dictionary), and the page's own
self-test in a real Chrome switching to Korean and visiting the panels and the study (`npm run e2e`). **Not checked:** every
state of the page in Korean by eye (the idle page, the study and the panels were looked at in both languages); the Korean of the
server's messages was written by hand from the old text and read by no native speaker but the owner; a few texts made once
stay in the old language until they are made again (`docs/i18n.md`, "Not done").

The study (`docs/feel-study.md`) is quicker to do: Start locks the mouse and puts the panel away; a strip over the picture shows
the number, the progress and whether there has been time to score; **one number key scores and moves on** (`1`–`9`, `0` = 10),
`Y U I H J K` mark what felt off, `[` undoes (the score is dropped), `]` skips; a score pressed too early is saved by itself
when the 8 s are there. The keys while the mouse is locked were exercised by calling the page's functions, not with a locked
mouse (a script cannot lock it).

## A key layout for GTA VI, a Keyboard tab, settings kept with the account (2026-11-29)

Asked for by the owner. A layout for GTA VI on PS5 after the PC versions of the earlier games (`gta6Profile`,
`docs/keyboard-mouse-mapping.md`); a "Keyboard" tab in the mouse feel card with GTA VI, Default and "My own" (the editor, in the
card); and the profile in use kept on the bridge per person, so that it is the same the next day and on another computer
(`docs/player.md`). The guide under the picture now shows the keys of the mode in use instead of both at once.
Checked: what the layout sends to the pad (unit tests on the engine), the file and the API with two logins (unit tests: each
their own, nobody another's, what is not a profile refused), and in a real Chrome by the page's self-test against the test
double: the tab, the three choices, the guide changing with `F` and Caps Lock, and that the server has the choice afterwards.
**Not checked:** the layout in the game (the buttons come from players' guides, which disagree in places; the doc lists
them), a real console, two browsers on one account (the account's copy wins when a page opens; a page that stays open does
not notice a change made elsewhere), logging in on the page and seeing the settings arrive (the API with logins was tested, the
page was only run without logins).

## The key guide drawn as a pad (2026-11-29)

Asked for by the owner: the list of chips ("△ F", "R2 Left click") was confusing, so the guide, the key layout panel and the
card under the player now draw the layout as a pad, each button where it is on the controller (`docs/player.md`, "The key
guide"). The "All keys" button of the guide is gone: nothing is cut off any more. Checked in a real Chrome by the page's
self-test (`npm run e2e`, now in a 1440 by 900 window so that the three wings are side by side): the face buttons are in
their diamond, the D-pad is a cross on the left, the sticks are between them, the shoulders are above; and what was checked
before still holds (under the picture, on top in the covering full screen, `B`, the language). Looked at in screenshots at
1440, 1280 and 1024 px wide (the last one folds), with the default and the GTA layout, connected to the test double.
**Not checked:** a real console, the browser's own full screen, the card under the player in the light theme, a phone.
**Known:** the guide is about 100 px taller than the row of chips was, so the picture is that much smaller with it on; and
a key of another layer is listed with the rest ("R2 Left click, W": W is R2 only while driving), which the drawing does not
tell apart.

## The key guide beside the picture (2026-11-26)

Asked for by the owner: the key layout under the picture, and in full screen a bar over it with the picture a little smaller
(`docs/player.md`, "The key guide"). Checked in a real Chrome by the page's self-test (`npm run e2e`): the guide sits under the
picture and the bar over the picture ends where it begins; in the covering-the-window full screen it is on top, the picture below
it is smaller and the bar starts under it; `B` hides it, gives the room back and remembers; the chips follow the language. Looked at
in screenshots at 1440 and 1100 px wide. **Not checked:** the browser's own full screen (a headless Chrome refuses it, so the
window-covering path was tested, which has the same rules), a phone, a very narrow window. While fixing it a real gap was found
and closed: the summary of the layout left out any key that does two things (`F`, get in the car and switch to the driving
controls), the key a player looks for first.

## The study of the mouse feel (2026-11-25)

The owner asked for many candidate settings to be made, to be scored by playing, and the scores to be analysed ("not just a
key mapping: a solution at the level of how the movement behaves in each situation"). Built: 48 candidates in a fixed blind
order, a panel (`L`) with keys that work while the mouse is locked, ratings kept in the browser and on the server, and an
analysis that says what each knob and each behaviour of the filter does to the score, how much the scores themselves move,
what the best setting seems to be and what to try next. `docs/feel-study.md` has the whole of it.

**Not known:** whether the candidates can be told apart in the game, and what the owner's scores will say. The analysis was
checked against a made-up person only. Next: the owner plays and scores (ten to a hundred ratings), the analysis is run, and
the second round is made from what it proposes. If the situation marks and scenes say different situations want different
settings, the next thing to build is a feel that depends on speed or on the layer (aim, drive, walk).

## Getting the PSN account id: what was checked against Sony (2026-12-03)

The owner could not add a second PSN account. Checked from a computer with no login (a login needs the account's own
password, which is typed only by its owner): Sony's login page accepts the address we hand out; the Remote Play
application's client id and secret are still valid (a wrong secret gives 401 `invalid_client`, ours reaches `invalid_grant`
for a made-up code); the token endpoint takes our request body, with or without chiaki-ng's newer four-part scope; the
redirect page answers 200. So nothing on Sony's side explains a failure by itself. **Not checked:** a real login and a real
code. Known from chiaki-ng's issues (autumn 2025): Sony's login page sometimes answers "Something went wrong" or "too many
requests" for Linux browsers, VPNs or a browser that is not signed in; a private window, no VPN and a signed-in
playstation.com session got people through. The page now says that, and a login that Sony ended with `error=...` shows
Sony's reason instead of "no login code". The failure and its reason are also in the bridge log.

## The interface, first steps of a remodel (2026-12-03)

The owner finds the interface too busy. A request for opinions (what is on each screen, what repeats, a first proposal) was
written for ChatGPT to answer; its answer had not come when work went on, so only two changes that nobody is likely to
argue with were made: the card under the player that repeated the key layout is gone (the layout is in the guide under the
picture and in the key panel, `K`), and the five setup dots fold into one line ("Setup complete") once the stream runs, and
come back when something needs attention (`setupSteps` in `web/player-logic.ts`, tested). **Looked at** in headless Chrome
against the pretend console; **not looked at:** a phone, the light theme, a real console. The proposal for the rest (one
control column with Play / Feel / Keys, connection options and routes moved to Settings, the bar over the picture in groups,
the practice range moved under Advanced) waits for the second opinion. `npm run e2e` has one failing check on a clean
checkout too ("bridge saw W as stick up ... mouse as right stick": the right stick stays 0); not caused by these changes, not
looked into yet.

## An audit for smooth play (2026-12-03)

Asked for by the owner: where can the network, the picture and the stability still be made better. The code was read here
and, separately, by Codex; what is below is what both found, with how far each was checked. Nothing in it was tried on a
real console.

**Fixed with the audit** (each with a test that fails without it): a text message that is valid JSON but not an object
(`null`, a number) sent before the login ended the whole bridge, for whoever was playing too (`received` in
`src/bridge/server.ts`); a page that left while the console was still being reached left the once-a-second timers running for
good, which also counted a member's minutes with nobody playing; and the E2E check "mouse as right stick" looked at the pad
seconds after the mouse had stopped (it passed only when the steps before it were quick).

**Done since** (2026-12-03, each with tests; Chrome against the test double where a browser matters, never a console):

- A time stamp of its own for every frame given to the decoder (two frames of a burst in one ms shared one, and the second
  was paced as frame 0).
- A key held on the picture is let go when the focus moves on inside the page.
- A picture decoder that throws is made again from the next key frame; a sound decoder that reports an error is made again
  (three times at most); the canvas says it has no transparency. **Not done:** a `desynchronized` canvas
  (it can tear on some systems: wants the owner's eyes). Asking whether the device decodes in hardware was added on
  2026-12-07 (the stream numbers, "Streaming improvements" below).
- An error nothing caught is written down and the bridge carries on, unless there are five within a minute
  (`src/bridge/guard.ts`).
- Ten seconds of nothing at all from the console end the link with a sentence that says so (`CONSOLE_SILENCE_MS`).
- The sound's 16 bit packet number wrapping around is no longer reported to the console as a loss (not as in the reference,
  on purpose: `src/console/packetstats.ts`).
- Sound on the data channel waits up to 20 ms for a frame that comes late, and a lost frame's silence stays in its place
  (Chrome's decoder stamps its output one after another whatever went in, so the places are kept on this side).
- On the data channel a complete key frame goes out at once, the wait for a piece is the sender's 400 ms plus 50, and what is
  held is bounded.
- While it plays, the console card shows only the console in use, who plays and Disconnect.
- What may wait on the way to the page is a time now, not 1.5 MB: half a second of what the line has been carrying
  (`src/bridge/backlog.ts`; the first second of a transport keeps the old limit, a key frame may wait whole, and over the
  data channel a round trip's worth of unacknowledged bytes is allowed on top). A key frame that comes while too much waits
  is left out as well, only one request for a key frame is on its way at a time (1.2 s), and it is asked for at once when
  what waits will have left before it can come. The page keeps only the newest pad while its own sends are waiting, and a
  button pressed and let go meanwhile is still sent once as pressed. Tried with a made-up console through the simulated
  lines (WebSocket only, 20 s each): where the line carries the stream nothing is left out (4 Mbit/s over `lte-average` and
  `moving`, 15 Mbit/s over `lte-good`); where it does not (4 Mbit/s over the 3 Mbit/s of `lte-poor`) a third of the frames
  get through with little delay, where before three quarters did with seconds of delay: neither can be played, and the
  offer of a lighter picture is what helps there. **No real narrow line and no real console** has been played on with
  it, and the operating system's own TCP buffer is not seen by any of it.
- Offers for the data channel that overlap no longer leave a UDP peer behind: only the newest offer's peer is kept, a peer
  whose handshake is not finished after 10 s ends, and a connection gets four offers per 12 s.
- A connection of the page that ends without a goodbye no longer ends the console session at once: it is kept for 8 s
  (`RESUME_GRACE_MS`, the pad let go, picture and sound thrown away meanwhile), and the page connects again by itself, about
  once a second, with the secret the bridge gave it in `ready`. Taking a session back needs the same login or token as
  before, the same person, and that secret; the same person without it (the page loaded again) ends the held one and starts
  afresh; a secret that fits no session is refused and nothing is started in its place (an abandoned session request blocks
  the console for half a minute). The minutes go on counting during the grace time. A page that is closed says goodbye
  (`pagehide`). Seen in Chrome against the pretend console: socket cut, "Reconnecting…", back on the same session and on UDP
  about a second later. On the real console (2026-12-03, headless Chrome, the page's connection cut twice through a relay):
  both times back on the same session, the picture standing still about 1.1 to 1.3 s (most of it the key frame).
  The page notices a dead connection long before the bridge does, so the page that shows its secret takes the session
  over from a connection that still looks alive (it used to be refused as "busy" and locked out of its own session);
  the bridge pings every connection every 5 s and closes one not heard from for 15 s, so a page that vanished no longer
  holds the console for minutes. **Not seen:** a real Wi-Fi blip, a phone changing networks.

**Still open:**

5. What the bridge leaves out on the way to the page costs a key frame (0.9 s). The console protocol has a cheaper answer that
   the console-to-bridge leg already uses: a corrupt-frame report, after which the console builds the next frame on an older
   one. **Built as an experiment, off by default, and not tried on a real console** (`--page-recovery corrupt-report`;
   `src/bridge/page-refs.ts`): each frame from the PS5 link says which frame it builds on (read from the slice header, after
   the video receiver's own rewrite), the bridge keeps the last 16 frames the page was sent, reports what it leaves out to
   the console as one growing range (the frames the console had already made on top of it are left out and reported too),
   and goes on with the first frame built on one the page has. It asks for a key frame after all when none has come in
   500 ms, when a frame does not say what it builds on, when the page's newest frame is more than 16 back, when a frame
   went out in part over the data channel (the page then waits for a key frame by itself), when the page takes its session
   back, and when the page asks for one. Checked only against made-up consoles: the rule by hand, the session with frames
   that merely say what they build on, and Chrome with the test double (whose pictures are whole PNGs, so no decoder was
   tried). **Not known:** whether a real console answers the report at all when nothing was lost on its own leg, how many
   frames that takes, and whether a browser's H.264 decoder takes a frame built on an older one after frames it never
   saw (it may refuse it, or show a broken picture until the next key frame). To find out, on a console that shows
   something moving: `node tools/snap-console.mjs --watch 60 --drop-every 5` once as it is and once with
   `--page-recovery corrupt-report`; the summary says how often frames were left out, how many each time, for how long,
   how many reports went out, how often a key frame was needed after all, and whether the page asked for a key frame
   right after the picture had come back without one.
10. No congestion control on the data channel and no way to tell the console to send less while it runs: a line that gets
    narrower keeps getting the same bitrate. Large and risky (the transport's own policy). What there is instead: the page
    offers the next lighter preset when half of twenty seconds were bad (`StepDownAdvisor` in `web/player-logic.ts`; a
    message with one button, at most every three minutes; taking it connects again). Its thresholds are guesses: no real
    narrow line has been played on since.
11. Video packets from the console go through the reference's reorder queue, so one lost packet holds what follows it for
    16 ms even when the parity that already came would rebuild the frame; and when the last parity unit of a frame is lost it
    is the next frame, of which nothing is missing, that waits. Measured against a simulated console on a clock of the test's
    own (`test/videoreorder.test.ts`): the frame comes out 14 to 16 ms after it could have, at 60 and at 30 frames a second
    alike, which at 60 is one frame time (32 ms between two pictures instead of 17). There is now a rule that gives such a
    gap up at once (`src/console/videoreorder.ts`): the order of the packets stays, only the waiting goes, and where parity
    cannot rebuild the frame nothing changes. It is the tuning `fecAwareReorder` and **off by default** (the reference's
    behaviour), because it has **not been tried on a real console**: that a console numbers its packets as the rule takes
    for granted, how many parity units it sends and what its losses look like has not been seen (there has been no loss on
    the home's own network to look at). To try: `npm run connect -- --stream 60 --fec-aware-reorder` prints how each wait for a
    missing packet ended; or `POST /api/stream/tuning {"fecAwareReorder": true}` before a connection. Tried once on the real
    console (2026-12-03, 30 s at 720p60, both ways): streams the same, but nothing was lost, so the rule had nothing to do.
    Looked at and left: the update's last "is anybody playing" and the
    swap are not one step (a fraction of a second per push, and it would cost a connection that had only just begun).
12. Decoding and drawing in a worker (`OffscreenCanvas`), so that the page's own work cannot hold the picture or the 4 ms input
    step back. Large. **A prototype is in, behind `?worker=1`** (`docs/player.md`, "The picture in a worker"): in headless
    Chrome with a recorded 1080p60 H.264 stream and the page's thread kept busy for 30 ms every 100 ms, 4 standstills of two
    frame times in a minute where the page's own player had 597, for 5 ms more delay; no gain for the input step (it stays
    on the page's thread) and none with the pretend console's PNG frames. Not tried on a console, a real display, or any
    browser but Chrome. Found on the way: the page's count of hitches takes the time the browser gives an animation
    callback, which in headless Chrome does not move when the page's thread was busy, so those standstills are not counted
    (0 hitches reported for the 597 above); PNG frames are not counted at all; `VideoPlayer.error` is shown nowhere.

## Streaming improvements (2026-12-07)

Six changes, each with tests; checked against the test double and in Chrome (`npm run e2e`), **none on a real PS5**.

| Change | Where | Checked | Needs a real PS5 for |
|---|---|---|---|
| Pad changes sent twice more (8, 25 ms) on the data channel | `web/bridge-client.ts` `PAD_REPEAT_MS` | unit tests with a fake clock; the bridge drops the copies by sequence number | whether a press lost on Wi-Fi is now felt less (needs a lossy link too) |
| Rumble to a controller (`vibrationActuator`; a PS5 pad over WebHID, `web/dualsense-hid.ts`) or the phone (`navigator.vibrate`), switch "Vibration" | `src/console/takion-transport.ts` `parseRumble`, `MSG.RUMBLE`, `web/rumble.ts` | unit tests: chiaki-ng's byte layout, the bridge, the page | whether the console sends rumble at all to a client that says it is a DUALSHOCK 4 (`CONTROLLERCONNECTION` in `streamconnection.ts`), and how it feels |
| Stream numbers over the picture (F2) | `web/stats-overlay.ts`, `consoleCounters` in `server.ts` | unit tests, e2e | the console leg's counters with real loss |
| Sound follows the picture's delay while it plays | `web/audio-schedule.ts`, `web/audio-player.ts` | unit tests | hearing it in sync |
| HEVC where the browser decodes it ("Video format"), H.264 again when it fails | `src/bridge/hevc.ts`, `web/codec-choice.ts`, `web/video-player.ts` | unit tests on x265 headers; `E2E_GPU=1 npm run e2e` encodes HEVC with Chrome's own encoder on a Mac and plays it through the player (plain `npm run e2e` skips it: headless Chrome without the GPU cannot encode HEVC) | the console's HEVC stream in a browser at all, Safari's behaviour |
| A tip about Wi-Fi background scans in the settings | `web/index.html` `wifiTip`, `docs/stream-research.md` 2 | the words only | whether it removes the 50 to 63 ms stalls on the measured laptop |

**Checked on a real PS5 afterwards (2026-12-07, a PS5 game in free roam, Chrome on a Mac, 960x540 30 fps).**
`node tools/snap-console.mjs --watch 20 --codec hevc|h264` and `--keys ...` (inputs to reach a scene) report the codec,
the sound against the picture and the pad messages:

- *HEVC:* the console sends it (`hev1.1.6.L120.B0`), Chrome decodes it in hardware, no decoder errors, no key-frame
  restarts. Against H.264 in the same scene: 424 against 463 frames shown in 20 s, 11 against 10 hitches, decode 3.3
  against 3.9 ms, 2.2 against 1.1 Mbit/s (the console spends more on HEVC at the same setting). Not looked at: whether
  it looks sharper, 1080p and 60 fps, Safari.
- *Sound against the picture:* in every run the sound was held 4 to 14 ms longer than its target (target = picture
  pacing + decode + refresh - output latency + 10 ms, 39 to 116 ms as the pacing changed), 0 underruns, about 10
  pieces left out at the start. That is the page's own account; it was not heard or filmed (lip-sync by ear: not done).
- *Rumble:* told the pad was a DUALSHOCK 4, the PS5 game sent **no rumble message** while walking, melee, jumping and
  aiming. chiaki-ng's source says why and what to do: it always tells a PS5 the pad is a DualSense
  (`enable_dualsense` in `gui/src/streamsession.cpp`), the console then sends the DualSense's haptics as 16 bit stereo
  samples in audio packets (first byte 0x02), and for an ordinary pad chiaki-ng turns them into rumble. Sony's own page
  says only that a DUALSHOCK 4's vibration "might not be available". Now done the same way (`dualsense` in
  `streamconnection.ts`, `src/console/haptics-rumble.ts`): on the real PS5 the console then sent trigger effects and
  haptics (1655 frames in one run), and walking and melee reached the page as 21 rumble messages, strongest 27 of 255.
  Seen once: the first connection as a DualSense found the PS5's control center open (not again after it was closed).
  Not tried: how it feels on a pad or a phone, a PS4 (still told DUALSHOCK 4).
- *Rumble on a PS5 pad at a PC:* reported as not felt. Chromium's own source says why: its Gamepad API rumbles a
  DUALSHOCK 4, Xbox pads and a few HID-haptics pads, but has no vibration path for a DualSense on Windows or macOS
  (`device/gamepad`, read at main on 2026-12-07). Now the page writes the DualSense's rumble report itself over WebHID
  (`web/dualsense-hid.ts`; the bytes chiaki-ng sends through SDL), after the player presses *Connect a PS5 controller
  (USB) for vibration* under Vibration and picks the pad. USB only: over Bluetooth the report would switch the pad to an
  input report the browser does not read. There is also a strength setting (chiaki-ng's five steps) and a *Test* button.
  **Not felt on a real pad yet** (no pad at the computer used for the work).
- *Picture quality:* the page started every visit at "Balanced" (540p, 30 fps) and did not remember a choice. Now it
  remembers it, and starts a computer at 1080p60 and a phone at 720p60 (`web/quality-choice.ts`, as chiaki-ng starts a
  PS5 at home and away); 1080p is the most a PS5 sends to Remote Play.
- *Profile per game (`web/game-profile.ts`):* does not work on a PS5. With a game running, the console's discovery
  answer had no `running-app-titleid` or `running-app-name` (only host id, name, type, request port, system version,
  protocol version), so the page never learns the game. A PS4 may still send them (not tried).
- Not checked yet: the new default mouse values turning the view in a game (walking with W, the pause menu and the
  in-game phone worked), and a real phone.

**Next, not built (too risky without a real PS5 to try them on):**

- *Adaptive bitrate from loss reports.* The console is told every 200 ms how many units arrived and how many were lost
  (`#startCongestionReports` in `src/console/streamconnection.ts`, about lines 507 to 525, clamped to `packetLossMax`), and
  the PS5 launch spec asks for `"adaptiveStreamMode": "resize"` (`formatLaunchSpec` in `src/console/launchspec.ts`, about
  lines 33 to 51). What the console does with the reports, whether it lowers its bitrate or resolution by itself in that
  mode, and how fast, has never been seen: the home network has had no loss. A first step is to watch it: raise the
  reported loss by hand through `/api/stream/tuning` (or a test build that reports the page leg's losses as well as the
  console leg's) and see in `/api/stream/stats` whether the bitrate follows. Only then decide whether the page's own losses
  (the data channel's `givenUp`, the bridge's `dropped`) should be added to what the console is told.
- *Error correction on the way to the page.* The console's FEC protects only its leg; on the data channel a lost piece is
  sent again (one round trip) or given up after 400 ms, and a frame given up costs a key frame (about 0.9 s). Parity pieces
  per frame from the bridge (the same Reed-Solomon code as `src/console/fec.ts`, applied to the `PART` pieces of
  `encodeParts` in `src/bridge/protocol.ts`, rebuilt in `PartAssembler`) would let the page rebuild a frame without the
  round trip. It costs bandwidth on every frame, and the right share depends on losses that have not been measured on a
  real Wi-Fi or mobile line yet.
