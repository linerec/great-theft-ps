// SPDX-License-Identifier: AGPL-3.0-only
//
// The console's picture, decoded and drawn off the page's thread (`?worker=1`; a prototype, see docs/player.md). The page's
// thread also runs the 4 ms input step, the interface and the handlers of the connection, and whatever keeps it busy
// used to hold the picture back with it. Here a VideoPlayer (the same one the page uses, so the same decoder handling
// and the same pacing) draws on a canvas the page handed over; the frames still come through the page, which hands
// their bytes on without copying them.

import { VideoPlayer } from './video-player.ts';
import { WorkerHost } from './video-worker-host.ts';
import { STATS_EVERY_MS, type ToWorker } from './video-worker-protocol.ts';

const host = new WorkerHost<OffscreenCanvas>({
  post: (message) => self.postMessage(message),
  makePlayer: (canvas) => new VideoPlayer(canvas),
  timeOrigin: performance.timeOrigin,
});
self.onmessage = (e: MessageEvent<ToWorker>) => host.handle(e.data);
setInterval(() => host.tick(), STATS_EVERY_MS);
