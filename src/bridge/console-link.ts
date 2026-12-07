// SPDX-License-Identifier: AGPL-3.0-only
//
// The one seam between the client/bridge and a console. A link produces video frames and consumes pad state.
// Implementations: Ps5Link (this project's TypeScript port of Remote Play, for a real PlayStation) and CoreLink
// (the native gtp-core process built on libchiaki, for the same). Tests use a test double (test/support/fake-link.ts).

import type { Lang } from '../i18n/index.ts';
import type { VirtualPadState } from '../engine/types.ts';
import type { QualityRequest } from './quality.ts';
import type { VideoHeader } from './protocol.ts';

export interface LinkFrame {
  header: VideoHeader;
  data: Uint8Array;
  /**
   * The console's own 16 bit number of this frame (0..65535, wrapping), which is what a report of missing frames names
   * (reportMissing below). A link that can report gives it with every frame; others leave it out.
   */
  index?: number;
  /**
   * The index of the frame this one builds on, as the bytes in `data` say it (a link that rewrites a frame's reference
   * says the rewritten one). Null for a key frame and when it is not known; left out by a link that cannot tell.
   */
  ref?: number | null;
}

export interface LinkStatus {
  state: 'connecting' | 'streaming' | 'closed' | 'error';
  detail?: string;
}

/** What the page needs to play the console's sound (Opus). */
export interface LinkAudioHeader {
  channels: number;
  bits: number;
  /** Samples per second. */
  rate: number;
  /** Samples per channel in one Opus frame. */
  frameSize: number;
}

export interface LinkHandlers {
  onVideo(frame: LinkFrame): void;
  onStatus(status: LinkStatus): void;
  /** The sound is Opus; this says how many channels, which rate and how long a frame is. Once, before the first frame. */
  onAudioHeader?(header: LinkAudioHeader): void;
  /** The next Opus frame in order, or null for a frame that was lost (the page conceals it). Optional: a link without sound leaves it out. */
  onAudio?(frame: Uint8Array | null): void;
  /** The console set the pad's motors: strong (left) and weak (right), 0..255 each; 0 0 stops them. Optional. */
  onRumble?(left: number, right: number): void;
}

export interface LinkStartOptions {
  /** Which registered console to connect to (12 lower case hex digits). The first one when absent. */
  mac?: string;
  /**
   * Who is playing (the login name; "owner" for a tool with the token; "local" without logins). A console is registered
   * once per PSN account, and each person chooses theirs: the link logs in as that one. The first when absent.
   */
  user?: string;
  /** Do not let go when another of this project's clients asks for the console (see handover.ts). */
  locked?: boolean;
  /**
   * The language of the person this connection is for (see src/i18n): what the link says while connecting, and why it
   * failed, is written in it. The bridge serves many people at once, so the language travels with the connection.
   * English when absent; links that say nothing to people leave it alone.
   */
  lang?: Lang;
}

export interface ConsoleLink {
  readonly name: string;
  start(handlers: LinkHandlers, quality: QualityRequest, options?: LinkStartOptions): Promise<void>;
  /** `seq` is the client's PAD sequence number, echoed back in video headers where the source can tell. */
  sendPad(seq: number, state: VirtualPadState): void;
  setQuality(quality: QualityRequest): void;
  /** Change whether this connection lets go when another of this project's clients asks. Links that cannot be asked leave it out. */
  setLocked?(locked: boolean): void;
  requestKeyframe(): void;
  /**
   * Tell the console that frames startIndex..endIndex (16 bit indices, both included; across the wrap the start is
   * above the end) did not reach the page, although the link handed them over: the console then builds its next frames
   * on an older one instead, which is far cheaper than a key frame. Frames it had already made when the report reached
   * it still build on the missing ones. False when the report could not be sent. Optional: a link without it gets a
   * key frame request instead. EXPERIMENTAL (BridgeOptions.pageRecovery, page-refs.ts).
   */
  reportMissing?(startIndex: number, endIndex: number): boolean;
  stop(): Promise<void>;
}
