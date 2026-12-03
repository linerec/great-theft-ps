// SPDX-License-Identifier: AGPL-3.0-only
//
// EXPERIMENTAL, and off unless the bridge is told otherwise (BridgeOptions.pageRecovery): getting the picture back
// without a key frame after the bridge left a frame out on the way to the page. See docs/status-and-next.md, "An audit
// for smooth play", item 5. NOT tried on a real console.
//
// A frame left out breaks every frame built on it. The usual answer is a key frame, and a real console takes about
// 0.9 s to make one. The console protocol has a cheaper answer, which the leg from the console to the bridge already
// uses (src/console/videoreceiver.ts): tell the console which frames are missing (a "corrupt frame" report), and it
// builds its next frames on an older frame that the other side still has. Here the other side is the page, and what
// the page has is only known to the bridge: the video receiver keeps its own list, of what arrived at the bridge.
//
// PageRefs decides, frame by frame:
//   - which frames the page was sent (the last 16, as the receiver's own list: a frame does not refer further back);
//   - whether the page has what a frame builds on, so that it may be sent;
//   - what to tell the console when a frame is left out: one range, from the first frame left out to the newest, both
//     included. Frames the console had already made when the report reached it still build on the missing ones: they
//     cannot be decoded either, are left out, and are reported too, because the page did not get them (the receiver
//     does the same on its leg: its range grows with every frame until one is handed out);
//   - when no frame the page could decode is to be expected, so that a key frame is asked for after all.
// GapMeter measures what the person sees of it, whichever way the picture comes back: how often frames were left out,
// how many each time, and for how long.
//
// Both are fed what was sent and what was left out, with the time; neither has a clock or talks to anything.

/** How many frames back a frame may build on: the length of the video receiver's own list (its `referenceFrames`). */
export const PAGE_REF_FRAMES = 16;
/**
 * How long after the first frame left out a frame the page can decode is waited for before a key frame is asked for
 * after all. A console that takes the report answers within a few frames; one that does not would otherwise leave the
 * picture standing for good. A guess (half the 0.9 s a key frame costs): no real console has been measured.
 */
export const PAGE_RECOVERY_TIMEOUT_MS = 500;

export interface PageFrame {
  /** The console's 16 bit frame index. */
  index: number;
  /** The index of the frame this one builds on. Null for a key frame, and for another frame when it is not known. */
  ref: number | null;
  key: boolean;
}

export interface LeftOutAnswer {
  /**
   * Tell the console that these frames are missing (16 bit indices, both included; across the wrap the start is above
   * the end). Null: there is nothing a report could achieve.
   */
  report: { start: number; end: number } | null;
  /** Ask for a key frame, the usual way: no frame the page could decode is to be expected. */
  keyframe: boolean;
}

export class PageRefs {
  #timeoutMs: number;
  /** The frames the page was sent, oldest first, PAGE_REF_FRAMES at most. */
  #have: number[] = [];
  /** The frames left out since the last one sent: first and newest, since when, and whether a key frame is the way out. */
  #gap: { first: number; last: number; since: number; keyframe: boolean } | null = null;

  constructor(o: { timeoutMs?: number } = {}) {
    this.#timeoutMs = o.timeoutMs ?? PAGE_RECOVERY_TIMEOUT_MS;
  }

  /** True from a frame left out to the next frame sent. */
  get waiting(): boolean {
    return this.#gap !== null;
  }

  /** The frames the page was sent that a later frame may still build on, oldest first. */
  get has(): readonly number[] {
    return this.#have;
  }

  /** Could the page decode this frame, by what it was sent? */
  usable(frame: PageFrame): boolean {
    if (frame.key) return true;
    // Not known what it builds on: the frame before it, as far as anybody can tell. That is at the page when nothing was
    // left out since the last frame sent (this is all the bridge did before it knew references), and not otherwise.
    if (frame.ref === null) return this.#gap === null && this.#have.length > 0;
    return this.#have.includes(frame.ref & 0xffff);
  }

  /** The frame went to the page. */
  sent(frame: PageFrame): void {
    // A key frame starts the decoder afresh, and the console's encoder with it: nothing older is built on after it.
    if (frame.key) this.#have.length = 0;
    this.#have.push(frame.index & 0xffff);
    if (this.#have.length > PAGE_REF_FRAMES) this.#have.shift();
    this.#gap = null;
  }

  /** The frame did not go to the page, for whatever reason. Says what to tell the console. */
  leftOut(frame: PageFrame, now: number): LeftOutAnswer {
    const index = frame.index & 0xffff;
    const gap = (this.#gap ??= { first: index, last: index, since: now, keyframe: false });
    gap.last = index;
    // The console began afresh with that key frame: what the page has from before it is nothing to build on any more.
    if (frame.key) this.#have.length = 0;
    if (!gap.keyframe && this.#hopeless(frame, index, now - gap.since)) gap.keyframe = true;
    // Once a key frame is asked for it is on its way, and it mends everything: no more reports. A frame the page can
    // decode that comes before it is still sent (usable() does not look at this).
    if (gap.keyframe) return { report: null, keyframe: true };
    return { report: { start: gap.first, end: gap.last }, keyframe: false };
  }

  /**
   * The page has nothing to build on any more: it took the session back after a break, or a frame reached it in part
   * (it then waits for a key frame by itself). Only a key frame is sent from here on, and nothing is reported.
   */
  forget(): void {
    this.#have.length = 0;
    if (this.#gap) this.#gap.keyframe = true;
  }

  #hopeless(frame: PageFrame, index: number, waitedMs: number): boolean {
    // Nothing at the page that a frame could build on.
    if (this.#have.length === 0) return true;
    // What this frame builds on is not known, so neither will it be for the next: nothing can be told to be decodable.
    if (!frame.key && frame.ref === null) return true;
    if (waitedMs >= this.#timeoutMs) return true;
    // The newest frame the page has is further back than the next frame could build on.
    return ((index - this.#have[this.#have.length - 1]!) & 0xffff) >= PAGE_REF_FRAMES;
  }
}

/** Why the first frame of a gap was left out. */
export type GapCause =
  /** Too much was waiting on the way to the page. */
  | 'backlog'
  /** The data channel took only a part of the frame. */
  | 'piece'
  /** On purpose (BridgeOptions.testDropFrameEveryMs). */
  | 'test'
  /** The page took the session back after a break and starts from a key frame. */
  | 'attach'
  /** The page did not have what the frame builds on, without the bridge having left anything out just before. */
  | 'reference';

/** One time frames were left out, from the first of them to the next frame sent. */
export interface PageGap {
  cause: GapCause;
  /** Frames left out. */
  frames: number;
  /** From the first frame left out to the next frame sent. */
  ms: number;
  /** Reports of missing frames sent to the console meanwhile. */
  reports: number;
  /** What the picture came back with: a frame built on one the page had, or a key frame. */
  resumedOn: 'reference' | 'keyframe';
  /**
   * The cheaper way was given up: a key frame was asked for because no frame the page could decode was to be expected.
   * False where a key frame was the way from the start (the usual recovery, a page taking its session back, a frame
   * that went out in part).
   */
  fellBack: boolean;
}

export class GapMeter {
  #gap: { cause: GapCause; since: number; frames: number; reports: number; fellBack: boolean } | null = null;

  get open(): boolean {
    return this.#gap !== null;
  }

  /** Why the first frame of the gap that is open was left out. */
  get cause(): GapCause | null {
    return this.#gap?.cause ?? null;
  }

  leftOut(now: number, cause: GapCause): void {
    this.#gap ??= { cause, since: now, frames: 0, reports: 0, fellBack: false };
    this.#gap.frames++;
  }

  reported(): void {
    if (this.#gap) this.#gap.reports++;
  }

  fellBack(): void {
    if (this.#gap) this.#gap.fellBack = true;
  }

  /** The page went away: what was left out is not a gap anybody saw the end of. */
  cancel(): void {
    this.#gap = null;
  }

  /** A frame was sent. The gap it ended, if any. */
  sent(now: number, key: boolean): PageGap | null {
    const g = this.#gap;
    if (!g) return null;
    this.#gap = null;
    return { cause: g.cause, frames: g.frames, ms: Math.max(0, Math.round(now - g.since)), reports: g.reports, resumedOn: key ? 'keyframe' : 'reference', fellBack: g.fellBack };
  }
}

/** How many gaps a run keeps one by one (the totals count all of them). */
export const PAGE_GAPS_KEPT = 500;

/**
 * How the picture came back each time the bridge left frames out on the way to the page, over one stream. Kept with
 * the stream's other measurements (StreamResearch in ps5-link.ts). The totals are of the gaps that ended.
 */
export interface PageRecoveryReport {
  /** The way in use: 'corrupt-report' only when it was asked for and the link can report missing frames. */
  mode: 'keyframe' | 'corrupt-report';
  totals: {
    gaps: number; frames: number; reports: number; onReference: number; onKeyframe: number; fellBack: number; maxMs: number;
    /** Key frames the page asked for itself, and how many of those right after the picture had come back without one. */
    pageAsked: number; pageAskedAfterReference: number;
  };
  /** Each time, with the second of the stream it ended in. The newest PAGE_GAPS_KEPT. */
  gaps: Array<PageGap & { t: number }>;
}

export const emptyPageRecovery = (): PageRecoveryReport => ({
  mode: 'keyframe',
  totals: { gaps: 0, frames: 0, reports: 0, onReference: 0, onKeyframe: 0, fellBack: 0, maxMs: 0, pageAsked: 0, pageAskedAfterReference: 0 },
  gaps: [],
});

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length === 0 ? 0 : sorted[Math.floor((sorted.length - 1) / 2)]!;
};
const times = (n: number): string => (n === 1 ? 'once' : `${n} times`);

/**
 * A run's page recovery in words, for a tool's summary (tools/snap-console.mjs). `asked` is what the tool was started
 * with: when the link could not do it, the lines say so instead of passing key frames off as the experiment.
 */
export function describePageRecovery(report: PageRecoveryReport | null | undefined, asked: PageRecoveryReport['mode'] = 'keyframe'): string[] {
  if (!report || report.totals.gaps === 0) return [`page recovery (${report?.mode ?? asked}): no frame was left out on the way to the page`];
  const t = report.totals;
  const notDone = asked === 'corrupt-report' && report.mode !== 'corrupt-report' ? ' (corrupt-report was asked for, but this link cannot report missing frames)' : '';
  const causes = new Map<string, number>();
  for (const g of report.gaps) causes.set(g.cause, (causes.get(g.cause) ?? 0) + 1);
  const lines = [
    `page recovery (${report.mode})${notDone}: frames were left out ${times(t.gaps)} (${[...causes].map(([cause, n]) => `${cause} ${n}`).join(', ')}), ${t.frames} frames in all; ${t.reports} reports of missing frames went to the console`,
  ];
  for (const [how, label] of [['reference', 'a frame built on an older one'], ['keyframe', 'a key frame']] as const) {
    const gaps = report.gaps.filter((g) => g.resumedOn === how);
    if (gaps.length === 0) {
      lines.push(`  back on ${label}: never`);
      continue;
    }
    const frames = gaps.map((g) => g.frames);
    const ms = gaps.map((g) => g.ms);
    const gaveUp = gaps.filter((g) => g.fellBack).length;
    lines.push(
      `  back on ${label}: ${times(gaps.length)}; frames left out each time: median ${median(frames)}, most ${Math.max(...frames)}; ms from the first frame left out to the next frame sent: median ${median(ms)}, longest ${Math.max(...ms)}` +
        (how === 'keyframe' && report.mode === 'corrupt-report' ? `; ${gaveUp} of them after the cheaper way was given up` : ''),
    );
    lines.push(`    each time (frames/ms): ${gaps.slice(0, 60).map((g) => `${g.frames}/${g.ms}`).join(' ')}${gaps.length > 60 ? ' …' : ''}`);
  }
  lines.push(`  the page asked for a key frame itself ${times(t.pageAsked)}${report.mode === 'corrupt-report' ? `, ${t.pageAskedAfterReference} of them within a second of the picture coming back without one (its decoder did not take that frame)` : ''}`);
  return lines;
}
