// SPDX-License-Identifier: AGPL-3.0-only
//
// Joins the stream connection (streamconnection.ts) to the Takion transport (takion.ts). The stream connection is
// written against a small interface so it can be tested without a network; this is the real thing behind it.

import { Takion, TAKION_MESSAGE_DATA_TYPE } from './takion.ts';
import { STREAM_PORT, type StreamTransport } from './streamconnection.ts';

export interface TakionTransportOptions {
  host: string;
  /** 12 for a PS5, 9 for a PS4. */
  protocolVersion: number;
  /** Default 9296. Changed only by tests. */
  port?: number;
  expectTimeoutMs?: number;
  /** Progress lines from the transport. Never contains keys or packet contents. */
  log?: (line: string) => void;
}

/**
 * A rumble message (Takion data type 7) as chiaki-ng reads it: at least 3 bytes after the 9 byte data header, byte 0
 * unknown, byte 1 "left", byte 2 "right", each 0..255 (lib/src/streamconnection.c, stream_connection_takion_data_rumble).
 * chiaki-ng hands them to SDL_GameControllerRumble(controller, left << 8, right << 8, 5000) (gui/src/controllermanager.cpp,
 * Controller::SetRumble), whose first strength is the low frequency (large, strong) motor and the second the high
 * frequency (small, weak) one. The console sends a new message whenever the strength changes, 0 0 to stop.
 * Checked against chiaki-ng's source only: no real console has been seen to send one here yet.
 */
export function parseRumble(payload: Uint8Array): { left: number; right: number } | null {
  if (payload.length < 3) return null;
  return { left: payload[1]!, right: payload[2]! };
}

export function takionTransport(o: TakionTransportOptions): StreamTransport & { takion: Takion } {
  const takion = new Takion();
  const transport: StreamTransport & { takion: Takion } = {
    takion,
    version: o.protocolVersion,
    events: {},
    connect: () =>
      takion.connect({
        host: o.host, port: o.port ?? STREAM_PORT, protocolVersion: o.protocolVersion, enableCrypt: true,
        ...(o.expectTimeoutMs !== undefined ? { expectTimeoutMs: o.expectTimeoutMs } : {}),
        ...(o.log ? { log: o.log } : {}),
      }),
    sendMessageData: (chunkFlags, channel, payload) => void takion.sendMessageData(chunkFlags, channel, payload),
    sendMessageDataCont: (chunkFlags, channel, payload) => void takion.sendMessageDataCont(chunkFlags, channel, payload),
    setCrypt: (local, remote) => takion.setCrypt(local, remote),
    sendCongestion: (received, lost) => takion.sendCongestion({ word0: 0, received, lost }),
    sendFeedbackState: (seqNum, payload) => takion.sendFeedbackState(seqNum, payload),
    sendFeedbackHistory: (seqNum, payload, eventCount) => takion.sendFeedbackHistory(seqNum, eventCount, payload),
    setFecAwareReorder: (on) => {
      takion.videoReorder.fecAware = on;
    },
    close: () => void takion.close().catch(() => {}),
  };
  // The transport's callbacks must be in place before connect(): a message can arrive before the caller's next line runs.
  takion.events.onData = (dataType, payload) => {
    if (dataType === TAKION_MESSAGE_DATA_TYPE.PROTOBUF) transport.events.onProtobuf?.(payload);
    else if (dataType === TAKION_MESSAGE_DATA_TYPE.RUMBLE) {
      const r = parseRumble(payload);
      if (r) transport.events.onRumble?.(r.left, r.right);
    } else if (dataType === TAKION_MESSAGE_DATA_TYPE.PAD_INFO) transport.events.onPadData?.('padInfo');
    else if (dataType === TAKION_MESSAGE_DATA_TYPE.TRIGGER_EFFECTS) transport.events.onPadData?.('triggerEffects');
    // Pad info and trigger effects (the DualSense's adaptive triggers) are for a physical controller that a browser
    // cannot drive: no page API sets a trigger's resistance. They are left out.
  };
  takion.events.onAv = (packet) => transport.events.onAv?.(packet);
  takion.events.onDisconnect = (reason) => transport.events.onClosed?.(reason?.message ?? 'the stream transport closed');
  return transport;
}
