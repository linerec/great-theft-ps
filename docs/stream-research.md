# Studying the stream

One of this project's aims is a stream that does not stutter: to find out where hitches come from and to take them out
where a client can. This page says what can be measured, what can be changed, and what has been found so far.
Everything under "Found so far" was measured on one home network with one PS5 and one Windows laptop on Wi-Fi; it is
evidence about that setup, not a general result.

## What is measured

Two ends of the same stream:

- **`stream`**: frames as they arrive at the bridge from the console (after decryption, reordering, error correction).
- **`display`**: frames as they go onto the screen in the browser (after the WebSocket hop, decoding and pacing). This
  is the part a viewer sees.

Both are kept per second for the last ten minutes, with totals and an event list.

```
GET /api/stream/stats            everything; ?samples=N limits both series to the last N seconds
GET /api/stream/tuning           the settings below
POST /api/stream/tuning          { enableIdrOnFecFailure?, fecAwareReorder?, packetLossMax?, congestionIntervalMs?, heartbeatIntervalMs? }
                                 (applies to the next connection)
GET /api/handover                whether this client hands the console over to this project's other clients
```

`stream` (per second, and totals):

| Field | Meaning |
|---|---|
| `frames`, `keyFrames`, `bytes` | what arrived |
| `frameGapMeanMs`, `frameGapJitterMs`, `frameGapMaxMs` | time between frames: mean, standard deviation, longest |
| `stutters` (totals), event `stutter` | a gap longer than 2.5 frame times (83 ms at 30 fps, 42 ms at 60) |
| `assemblyMeanMs`, `assemblyMaxMs` | from the first packet of a frame to the complete frame: are its packets spread out? |
| `loopDelayMaxMs` | the longest this process kept its own event loop from running: was the hitch made here? (On Windows about 13 to 16 ms is the timer's own granularity, not a delay.) |
| `unitsReceived`, `unitsLost`, `lossReported` | packets counted per congestion interval, and the share reported to the console after the clamp |
| `framesLost`, `fecRecovered`, `corruptReports`, `idrRequests` | loss and what was done about it |
| `stages` | ms from the start to: session, control, transport, bang, streaminfo, first-frame |
| events | `stage`, `stutter`, `frames-lost`, `units-lost`, `fec-failure`, `corrupt-report`, `idr-request`, `session-in-use`, `control-retry`, `handover`, `profile`, `console-disconnect`, `stopped` |

`display` (per second, and totals), reported by the page once a second:

| Field | Meaning |
|---|---|
| `shown` | frames put on the screen |
| `gapMaxMs` | the longest the picture stood still |
| `hitches` | times it stood still for more than 2.5 frame times |
| `underruns` | frames that arrived after their slot (shown at once) |
| `skipped` | frames never shown because a newer one was due at the same refresh |
| `lateMaxMs` | how much later than the stream's own pace the latest frame arrived |
| `delayMs`, `mode` | the delay the page was holding frames back by, and the playout mode |
| `decodeMaxMs`, `decodeQueueMax` | the slowest frame through the decoder, and the most frames waiting inside it |
| `resyncs` | times the decoder was so far behind that the stream was restarted from a key frame |

## What can be changed

| Where | Setting | What it does |
|---|---|---|
| page, "Display mode" (or `?playout=`) | `smooth` / `balanced` / `immediate` / a number | paced playout with up to 100 ms or 50 ms of delay, showing on arrival, or a fixed delay in ms |
| page, "Quality" (or `?quality=`) | `saver`, `balanced`, `low-latency`, `quality` | 640x360@30 to 1920x1080@60; fixed when the stream starts |
| page, "Fast path (UDP)" (or `?rtc=0`) | on / off | the picture, sound and pads over the WebRTC data channel (see 8 below), or all on the WebSocket |
| bridge, `--no-rtc` / `--rtc-drop <share>` | | never answer the page's offer / throw away that share of the channel's datagrams (to try the recovery) |
| `/api/stream/tuning` | `enableIdrOnFecFailure` | ask for a key frame when error correction fails (the reference's option; off by default) |
| | `fecAwareReorder` | do not hold video back for 16 ms behind a lost packet when its frame can be rebuilt without it (not the reference's behaviour; off by default; only simulated so far, see `src/console/videoreorder.ts`) |
| | `packetLossMax` | the most loss reported to the console per interval (default 0.05, the reference's value) |
| | `congestionIntervalMs`, `heartbeatIntervalMs` | how often loss is reported (200) and the keep-alive is sent (1000) |

## Tools

```sh
npm run connect -- --stream 30 --video 1920x1080x60x15000 --stats run.json
        # receive only, no browser: what arrives at the bridge. Options: --idr-on-fec-failure --fec-aware-reorder --loss-max 0.05 --congestion-ms 200
node tools/snap-console.mjs --watch 60 --playout smooth --quality quality --stats run.json
        # a real (headless) browser on the whole path: what goes on the screen. --playout immediate to compare, --no-gpu for software decoding
node tools/snap-console.mjs --nudge
        # presses the d-pad down and up once from the page and compares pictures: does input arrive?
```

Both tools take part in the handover: connect from a page while one runs and it lets go.

## Found so far

1. **The stream itself is clean.** 30 s of 960x540@30 and of 1920x1080@60: no packet loss, exactly the nominal number of
   frames, mean gap 16.68 ms at "60 fps" (so the console runs at 59.94) and 33.35 ms at "30".

2. **Whole frames arrive late in short stalls.** At 1080p60, a few gaps of 50 to 63 ms about every 20 s, in pairs or
   threes 300 ms apart. In those seconds the event loop delay and the assembly time were as always, so the frames were
   late as a whole, before they reached this process. Pings from the same computer to the router, with the console not
   involved, showed delays of 42 to 57 ms in the same pattern. So this is the Wi-Fi link of the receiving computer.
   A Wi-Fi adapter that looks for other access points has to leave its channel for a moment, which fits the pattern;
   what triggers it on that computer has not been identified. The settings say what to try, under "Display mode" ("Short
   stalls on Wi-Fi?"): on a Windows laptop with Intel Wi-Fi, the adapter's advanced property "Global BG Scan blocking"
   set to "Always" (Intel's own setting for this; it keeps the adapter on its channel while connected); on any device
   5 GHz or a cable, and no app that scans for networks left open. Whether that removes the stalls on the measured
   laptop has **not** been tried.

3. **A client can make this much worse, and this one did.** After a stall of 0.15 to 0.7 s the held-up frames arrive
   together. The player saw a backlog in the decoder, dropped everything and asked for a key frame. The console delivers
   a key frame **0.85 to 0.95 s** after it is asked for, and the picture stood still until then: a stall of 0.2 s became
   a freeze of a second. Letting the decoder work through the backlog (it does that far faster than real time) removed
   these: restarts went from one per 45 s to none. A key frame request is the most expensive thing a client can do and
   should be the last resort.

4. **Pacing hides the short stalls.** `src/bridge/playout.ts` learns the stream's pace from its frame counter and shows
   each frame on that pace, later than the earliest possible by what the latest frame of the last minute needed. Same
   45 s test at 1080p60, same network: 74 hitches when showing on arrival, 10 with paced playout, and those 10 were
   around stalls longer than its 100 ms limit. The cost is that delay (it sat at 80 to 100 ms on this network, which
   had stalls of up to 0.5 s; on a quiet one it is a few ms). The test browser was a headless Chrome under load and
   added stalls of its own, so the absolute numbers are for that machine.
   **While the player gives input** (a button held, a trigger pulled, a stick off centre: `padBusy` in
   `web/player-logic.ts`, and for a second after) the delay is only what the last two seconds needed, all but the latest
   5 % of frames, instead of the latest frame of the minute. The rare late frame is then a small hitch instead of a
   delay on every frame, which is the trade the aiming studies favour (`docs/mouse-feel-research.md`). The delay drops
   at once when input starts and creeps back up at 20 ms a second after it stops. In the simulation of the Wi-Fi pattern
   (a 50 ms late frame every 20 s) the mean wait of a frame goes from over 40 ms to under 8 ms. `?quick=0` on the page
   (`--steady` for `snap-console.mjs`) keeps the old way, to compare.

5. **Software decoding of 1080p60 is not fast enough** on that laptop (about 57 frames a second): the decoder falls
   further and further behind. With the GPU it takes 2 to 20 ms a frame. The page reports `decodeMaxMs` and
   `decodeQueueMax` so this is visible; stepping the quality down by itself is not built.

6. **Connecting.** After a connection ends the console answers "Remote Play is already in use" (`0x80108b10`) for about
   6 s. After a session request that it accepted and that was not followed up, for about 30 s. Once, a console accepted
   the session and then did not answer the control request for 5 s (not reproduced, cause unknown). The link asks again
   for 36 s, starts over once when the control connection stays silent, and never sends a session request it does not
   intend to follow up.

7. **The receive buffer.** The reference asks the operating system for a 100 KiB socket buffer. With the browser's
   decoder busy on the same machine there was real loss at the bridge (14 to 34 frames in a minute) that was not there
   when only the bridge ran. The buffer is now 4 MiB; with the GPU decoding, loss was 0 again. Which of the two changes
   removed it has not been separated.

8. **The way to the page over UDP** (written 2026-11-30). The WebSocket is TCP: one lost packet holds back everything
   behind it until it is sent again, and TCP then halves its rate and builds it back slowly, so a hiccup of the Wi-Fi
   becomes a backlog, the backlog makes the bridge leave frames out (`BACKPRESSURE_BYTES`), and that costs a key frame,
   about 0.9 s of still picture (3 above). Now the page offers a WebRTC data channel right after it is ready, and when it
   opens the picture, the sound, the pads and the pings go that way; the WebSocket stays for the login and the control
   messages, and takes the picture back when the channel goes quiet (2.5 s on the page, 4 s on the bridge; the page
   offers it again a few seconds later, up to four times a connection).

   It is written here without a library (`src/bridge/rtc/`), because the home server runs the repository as it is,
   with no `npm install`, and because what this needs is not what a general SCTP gives: each message is one unordered
   datagram, so the browser hands it over the moment it comes; a frame is cut into pieces of 1100 bytes and put
   together by the page (`PartAssembler`), which knows which piece is missing; a lost piece is sent again as soon as the
   browser's SACK shows the gap (about one round trip at home) or after a short timeout, but only for 400 ms, then it is
   given up and FORWARD-TSN says so; sound is never waited for more than 40 ms, a pong never. There is no congestion
   window: the console already sends at the rate that was asked for. ICE is lite (the bridge only answers, with its own
   addresses as host candidates), DTLS is 1.2 with one suite (ECDHE-ECDSA-AES128-GCM-SHA256, the extended master secret),
   and both certificates are checked against the fingerprints in the offer and the answer, which went over the
   logged-in WebSocket. The UDP socket exists only while a page plays, on the bridge's port number (UDP 8788 on the
   home server, any free port when that is taken), and answers nothing that was not made with that session's password.

   Checked: in Chrome against the test double on one computer (`npm run e2e`: the picture moves to the channel, round
   trip about 1 ms, nothing sent again); with 5 % of the bridge's datagrams thrown away (`E2E_RTC_DROP=0.05`: 29 pieces
   sent again in the test, no picture given up, every check of the page passing); with all of them thrown away once the
   channel is open (the picture goes back to the WebSocket and carries on). Found on the way: a browser drops a chunk
   that is not padded to four bytes, which a size that happened to be a multiple of four hid. **Not checked:** a real
   home network, Wi-Fi, a phone, a tailnet, the real console's H.264 over it, the home server's CPU at 15 Mbit/s, and
   whether a firewall on the server lets UDP 8788 in (if not, the page stays on the WebSocket after 5 s).

   The pads (2026-12-07). The channel sends the page's datagrams once, without retransmits, so a lost pad change waited
   for the next change or the 100 ms keep-alive: a quick press could vanish, a release could leave a button held for up
   to 100 ms. Now each change goes twice more, 8 and 25 ms later, under the same sequence number (the bridge passes on
   only the first pad of a number), unless a newer state has gone out meanwhile (`PAD_REPEAT_MS` in
   `web/bridge-client.ts`; tests with a fake clock in `test/bridge-client.test.ts`, and the bridge's side in
   `test/bridge.test.ts`). Not over the WebSocket, which loses nothing. `--rtc-drop` throws away only what the bridge
   sends, so it cannot show this; it was checked with the unit tests only. A press that is lost and released within 8 ms
   is still lost (its release supersedes it), which only a bridge that keeps presses could change.

## Input to picture on a real PS5 (2026-12-03)

`snap-console.mjs --latency 30`: the bridge and a headless Chrome on the same Mac, the console on the home network, the
PS5's home screen (the d-pad moves the selection), 30 presses each. The time is from the key press in the page to the
first shown frame that differs from the one before and stays different for three more frames.

| pacing | median | fastest | 90 % within | pacing delay when the change showed |
|---|---|---|---|---|
| smooth, the minute's delay kept (`--steady`) | 83 ms | 16 ms | 167 ms | 20 ms |
| smooth, short delay while pressing (now the default) | 66 ms | 15 ms | 117 to 135 ms | 15 ms |
| immediate | 49 to 51 ms | 14 ms | 133 to 149 ms | 0 |

The spread is the console's: on its home screen it sends a frame only when something changes (24 frames a second here),
so some presses are answered within a frame and some after a menu animation. On this quiet link the pacing delay was
small to begin with (15 to 20 ms), so the short delay while pressing gains little here; it is made for Wi-Fi, where the
minute's delay sits at 40 to 100 ms. A game's own time from the controller to the picture (100 ms and more in many) is
on top of all this and cannot be measured on the home screen.

**Camera turn prediction** (an experiment, off by default: the switch "Predict camera turns" in the settings, `?turn=1`,
`--turn` for `snap-console.mjs`; `web/turn-predict.ts`). While the right stick is in use, the frame on the screen is
kept and redrawn every refresh moved by the part of the turn the console has been asked for and has not shown yet; the
next frames correct it. It learns the round trip and how far a second of stick turns the picture from the picture itself
(the motion between shown frames, measured on a 128x72 grey copy) and stays off until the stick explains at least 60 %
of the motion. Checked: in a real browser with a real H.264 encoder on a scene that pans 100 ms after a made-up stick
(`npm run e2e`: round trip found 100 ms, turn -0.79 against -0.8 picture widths a second), and on the real PS5 stream
that it costs the picture nothing (30 s at 1080p60: 0 hitches, 6 frames skipped against 4 with it off; measuring every
frame had made it 37, so the picture is only read back while the stick is in use). **Not checked:** a real game. Games
speed the turn up while the stick is held and slow it down near targets, which a single gain does not follow; it may
then simply never switch itself on. The HUD moves with the picture, and the edges are stretched while it moves. The
picture worker (`?worker=1`) does not have it.

## Upscaling the picture (2026-12-04, a test switch)

Settings, "Picture enhancement (test)", or `?enhance=bilinear | sharpen | fsr | video` (`web/enhance.ts`). The picture
then goes to an element of its own over the stage instead of the stage's canvas:

| Mode | What it is |
| --- | --- |
| `bilinear` | The graphics card's plain scaling, drawn with WebGL: the yardstick. |
| `sharpen` | Plain scaling, then AMD's contrast-adaptive sharpening (RCAS from FSR 1). |
| `fsr` | AMD FidelityFX Super Resolution 1: edge-adaptive upscaling (EASU) to the screen's own pixels, then RCAS. |
| `video` | The frames go into a MediaStream shown by a `<video>`. Chrome and Edge on Windows run their video upscaler on a `<video>` and never on a canvas: NVIDIA RTX Video Super Resolution (NVIDIA App or Control Panel, "RTX Video Enhancement", super resolution on) or Edge's own. |

The WebGL modes draw at the size the picture covers on the screen (CSS size × pixel ratio, at most 4K), so the
browser does not scale their work again. To see them work, ask the console for a lower quality: the page then scales
up 720p or 540p instead of showing 1080p as it came.

Checked: `npm run e2e` (software WebGL) — the picture stays the right way up, the colours survive, and FSR's edge is
2 px wide where plain scaling's is 4 at ×4; frames made in the page reach a `<video>`. In Chrome on a Mac with the
pretend console (`npm run preview`, 960x540 to the window's 773x435): all modes draw, 0.7 to 1.2 ms a frame on the
page's thread. **Not checked:** the real PS5 stream with these on, a real upscale (×1.5 or ×2) on a phone, and whether
RTX Video Super Resolution takes a `<video>` whose frames are made in the page (it needs a Windows PC with an RTX card;
NVIDIA's own pages speak of video sites). The turn prediction does not move a picture drawn there; the worker has none
of it; a screenshot of the picture shows the stage under it, not the enhanced picture.

**DLSS is not one of them, and cannot be.** DLSS 2 to 4.5 and DLSS 5 run inside a game, through NVIDIA's SDK, on the
game's depth buffer and motion vectors; a page has only the finished picture, and no browser exposes it. What exists
outside games, for anybody who wants to feel it with this page on Windows:

- RTX Video Super Resolution, above (`video` mode): NVIDIA's own, free, from the same family of networks.
- Lossless Scaling (a paid Steam app): its upscalers and frame generation work on any window, a browser too. Frame
  generation adds about a frame of delay.
- NeuralScreen (perseval-BLR/NeuralScreen on GitHub, and copies): lays DLSS 5's neural rendering over a window. It ships
  an NVIDIA DLL its own README calls leaked, the program is unsigned, and the README gives 25 to 60 ms of added delay
  (10 to 20 with Boost). Not part of this project, and not to be put in it. The settings have a guide to it under
  "Picture enhancement": the steps from its README, the risks, and whether the PC the page is open on can run it
  (Windows, and the RTX generation of the card WebGL names: `web/pc-check.ts`; until 2026-12-23 the check read Chrome's
  masked "WebKit WebGL" as a card that is not an RTX and told every Chrome on Windows "no").

**"DLSS 5" in the list (2026-12-23, `web/dlss5.ts`)** starts NeuralScreen from the page; it does not make the page run
DLSS. NeuralScreen has no link, port or command line of its own (v3.0.0, its source read), so the page offers a small
setup file, `gtp-dlss5-setup.cmd`, to be run once in NeuralScreen's folder. It registers the link `gtp-dlss5:` for the
Windows user (`HKCU\Software\Classes`, Microsoft's "Registering an Application to a URI Scheme"). The command has no
`%1`, so nothing from a link reaches a command line: another site using the link could only open NeuralScreen, and the
browser asks first. The page draws plainly in this mode, so that two upscalers do not stack. It starts the program only
when the player chooses it or presses the button, because a NeuralScreen that already runs answers a second start with
its menu, over the game. The page cannot see whether DLSS is on, and says so by never claiming it.
In NeuralScreen's menu DLSS 5 is the tile "NR"; "DLSS 4.5 FG" there is frame generation, a separate switch.

**Checked:** the setup file's text (`test/dlss5.test.ts`), the choice and its words in Chrome on a Mac, and that a link
no program knows leaves the page running. **Not checked:** the setup file on Windows, the browser's question there, and
NeuralScreen over this page.

## The stream numbers over the picture (2026-12-07)

F2 (or "Stream numbers" under More) shows a few lines over the picture, refreshed twice a second: the picture's size,
frames shown and received, the codec and whether the graphics card decodes it (`VideoDecoder.isConfigSupported` with
`hardwareAcceleration: 'prefer-hardware'`, asked once per codec), the decoder's typical and slowest time, the pacing delay,
frames skipped and hitches, the rate and round trip, what the data channel sent again or gave up and what the bridge left
out, and, with a real console, the console leg's losses, repaired frames and key frame requests (added by the bridge to its
once-a-second `stats` message: `consoleCounters` in `src/bridge/server.ts`). When the browser says the graphics card does
not decode the stream, the page says once that a lower quality may run better (5 above). `web/stats-overlay.ts`,
`test/stats-overlay.test.ts`; seen in `npm run e2e` against the test double. Whether `prefer-hardware` tells the truth
on every browser is not known (Chrome's answer is what was seen).

## Sound and picture together (2026-12-07)

The sound is held back as long as a frame of the picture takes from arriving to being seen: the pacing delay, plus the
decoder's typical time (the median of the slowest frame of each of the last ten seconds), plus one refresh, less the sound
card's own output latency (`AudioContext.outputLatency`, or `baseLatency` where only that exists), plus 10 ms, and never
under 40 ms (the cushion for a late piece of sound). It is worked out four times a second (`audioTargetMs` in
`web/audio-schedule.ts`). Before, it was the pacing delay plus 40 ms, once a second, and a higher target only took effect
at the next gap in the sound. Now the scheduler moves to the target while the sound plays: a short silence (at most 10 ms)
when it has to lag more, a whole 10 ms frame left out when it has to lag less, at most once every six pieces, with the
2 ms on either side of the seam faded (no click). How far ahead the sound runs is judged by the most of the last 200 ms,
so pieces that only came late (jitter) are not taken for a delay. Tests: `test/audio-schedule.test.ts` (a rise of 60 ms
reached within a second with no underrun, a fall by faded frames with no burst, 15 ms of jitter not chased) and
`test/audio-player.test.ts` (the faded samples). **Not checked:** hearing it with a real console, whether the result is
in sync to the eye and ear, and the browsers' output latency figures (Bluetooth headphones report hundreds of ms in some).

## Not yet looked at

- The official app on the same network, measured the same way (only a guess so far that it sees the same stalls).
- The same measurements from a wired computer, and from the Mac.
- Forward error correction and corrupt frame reports under real loss (there has been none), and whether
  `enableIdrOnFecFailure` helps or hurts given what a key frame costs.
- The bitrate the console actually sends against the one asked for (a still menu sends about 1 Mbit/s of the 15 asked).
- Input to picture latency with a real console (it needs a way to see the effect of an input in the picture).
- The browser hop over a real network, now that it can be UDP (8 above): the same run with "Fast path (UDP)" on and
  off, the same scene, Wi-Fi and wired. `npm run runs` shows which way each run went (`udp`, `tcp`, or `udp→tcp`).
- Audio.
