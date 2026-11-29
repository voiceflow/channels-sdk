// Endpoint the PCM reflected by GPT-Live's trusted sideband. This does not add
// another browser upload; ASR stays on the server, away from UI transcripts.
import WebSocket from 'ws';
import { record } from './protocol.js';

const RATE = 24_000;
const FRAME = 480; // mono PCM16, 10 ms
const FRAME_MS = 10;
const MIN_SPEECH_MS = 80;
const SILENCE_MS = 600;
const PREROLL_FRAMES = 20;
const THRESHOLD = 0.012;
const TIMEOUT_MS = 10_000;
export interface CapturedTurn {
  id: string;
  audioStartedAt: number;
  audioEndedAt: number;
  committedAt: number;
}
export interface TranscribedTurn extends CapturedTurn {
  text: string;
  asrFinalAt: number;
}
export interface CaptureOptions {
  onStart(id: string): void;
  onAudio(bytes: Buffer): void;
  onEnd(turn: CapturedTurn): void;
  now?: () => number;
}
export function createPcmCapture(options: CaptureOptions) {
  const now = options.now ?? Date.now;
  let remainder = Buffer.alloc(0),
    preRoll: Buffer[] = [],
    speechMs = 0,
    silenceMs = 0,
    sequence = 0;
  let active: { id: string; audioStartedAt: number } | undefined,
    lastSpeechAt = 0,
    captured = 0;
  const emit = (bytes: Buffer) => {
    captured += bytes.length;
    options.onAudio(bytes);
  };
  function end() {
    if (!active) return;
    const turn = active;
    active = undefined;
    speechMs = 0;
    silenceMs = 0;
    preRoll = [];
    if (captured < (RATE / 10) * 2) emit(Buffer.alloc((RATE / 10) * 2 - captured));
    captured = 0;
    options.onEnd({ ...turn, audioEndedAt: lastSpeechAt, committedAt: now() });
  }
  return {
    append(bytes: Buffer) {
      remainder = Buffer.concat([remainder, bytes]);
      while (remainder.length >= FRAME) {
        const frame = remainder.subarray(0, FRAME);
        remainder = remainder.subarray(FRAME);
        let energy = 0;
        for (let i = 0; i < frame.length; i += 2) energy += (frame.readInt16LE(i) / 32768) ** 2;
        const speaking = Math.sqrt(energy / (FRAME / 2)) >= THRESHOLD;
        if (speaking) lastSpeechAt = now();
        if (!active) {
          preRoll.push(Buffer.from(frame));
          if (preRoll.length > PREROLL_FRAMES) preRoll.shift();
          speechMs = speaking ? speechMs + FRAME_MS : 0;
          if (speechMs < MIN_SPEECH_MS) continue;
          active = { id: `audio-${++sequence}`, audioStartedAt: now() - speechMs };
          options.onStart(active.id);
          for (const chunk of preRoll) emit(chunk);
          preRoll = [];
        } else {
          emit(frame);
          silenceMs = speaking ? 0 : silenceMs + FRAME_MS;
          if (silenceMs >= SILENCE_MS) end();
        }
      }
    },
  };
}
export function createTranscriber(options: {
  apiKey: string;
  model: string;
  WebSocketImpl?: typeof WebSocket;
  onStart(id: string): void;
  onFinal(turn: TranscribedTurn): void;
  onError(): void;
}) {
  const Socket = options.WebSocketImpl ?? WebSocket;
  const socket = new Socket('wss://api.openai.com/v1/realtime?intent=transcription', {
    headers: { Authorization: `Bearer ${options.apiKey}` },
    maxPayload: 2_000_000,
  });
  const awaiting: CapturedTurn[] = [],
    items = new Map<string, CapturedTurn>(),
    completed = new Map<string, { text: string; at: number }>();
  const delivered = new Set<string>(),
    order: string[] = [];
  let closed = false,
    configured = false,
    pending = 0;
  let resolveReady: () => void, rejectReady: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void ready.catch(() => {});
  const startup = setTimeout(fail, TIMEOUT_MS);
  startup.unref();
  let finalTimer: ReturnType<typeof setTimeout> | undefined;
  const send = (value: unknown) => {
    if (!closed && socket.readyState === 1) socket.send(JSON.stringify(value));
  };
  function fail() {
    if (closed) return;
    closed = true;
    clearTimeout(startup);
    clearTimeout(finalTimer);
    socket.close();
    rejectReady(new Error('Voice transcription failed.'));
    if (configured) options.onError();
  }
  function deliver() {
    while (order.length && completed.has(order[0])) {
      const id = order.shift() as string;
      const turn = items.get(id),
        result = completed.get(id);
      if (!turn || !result) {
        fail();
        return;
      }
      items.delete(id);
      completed.delete(id);
      delivered.add(id);
      pending--;
      options.onFinal({ ...turn, text: result.text, asrFinalAt: result.at });
    }
    clearTimeout(finalTimer);
    finalTimer = undefined;
    if (pending) finalTimer = setTimeout(fail, TIMEOUT_MS);
  }

  const capture = createPcmCapture({
    onStart: options.onStart,
    onAudio: (bytes) => send({ type: 'input_audio_buffer.append', audio: bytes.toString('base64') }),
    onEnd(turn) {
      if (++pending > 32) {
        fail();
        return;
      }
      awaiting.push(turn);
      send({ type: 'input_audio_buffer.commit' });
      finalTimer ??= setTimeout(fail, TIMEOUT_MS);
    },
  });
  socket.on('open', () =>
    send({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: RATE },
            transcription: { model: options.model },
            turn_detection: null,
          },
        },
      },
    }),
  );
  socket.on('message', (raw) => {
    if (closed) return;
    let event: Record<string, unknown>;
    try {
      event = record(JSON.parse(String(raw)));
    } catch {
      fail();
      return;
    }
    if (event.type === 'session.updated') {
      configured = true;
      clearTimeout(startup);
      resolveReady();
    }
    const id = typeof event.item_id === 'string' ? event.item_id : '';
    if (event.type === 'input_audio_buffer.committed') {
      if (!id || items.has(id) || delivered.has(id)) return;
      const turn = awaiting.shift();
      if (!turn) {
        fail();
        return;
      }
      items.set(id, turn);
      order.push(id);
      deliver();
    }
    if (event.type === 'conversation.item.input_audio_transcription.completed') {
      if (!id || delivered.has(id) || completed.size >= 32) return;
      completed.set(id, { text: typeof event.transcript === 'string' ? event.transcript : '', at: Date.now() });
      deliver();
    }
    if (event.type === 'conversation.item.input_audio_transcription.failed' || event.type === 'error') fail();
  });
  socket.on('error', fail);
  socket.on('close', fail);
  return {
    ready,
    append(base64: string) {
      if (configured && !closed && base64.length <= 2_000_000) capture.append(Buffer.from(base64, 'base64'));
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(startup);
      clearTimeout(finalTimer);
      rejectReady(new Error('Voice transcription cancelled.'));
      socket.close();
    },
  };
}
