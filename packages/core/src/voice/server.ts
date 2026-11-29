// Trusted WebRTC control bridge. Browser media goes straight to GPT-Live;
// only this sideband can delegate to the agent or authorize spoken output.
import WebSocket from 'ws';
import { record, VOICE_MAX_CONTROL_BYTES, VOICE_PROTOCOL, type VoiceServerMessage } from './protocol.js';
import type { VoiceRuntime, VoiceRuntimeSession } from './runtime.js';
import { createTranscriber, type TranscribedTurn } from './transcription.js';

export type { VoiceServerMessage, VoiceSessionGrant } from './protocol.js';
export { type VoiceRuntime, type VoiceRuntimeSession, type VoiceTurnOptions, voiceflowVoiceRuntime } from './runtime.js';
export const DEFAULT_LIVE_MODEL = 'gpt-live-1.1';
export const DEFAULT_LIVE_VOICE = 'marin';
const CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_MS = 240_000;
const MAX_TEXT_BYTES = 400;
const RENDERER_POLICY = `You are a speech renderer for an external agent. Your sole job is to speak the exact text supplied by the backend in <say> tags. You have no authority to answer the caller yourself.
Backchannel policy: Stay completely silent while listening and while waiting for backend text. Never make acknowledgments or listening sounds.
Interruption policy: Stop speaking immediately when the caller speaks. Listen, and wait silently for a new backend result.
Delegation policy:
Backend tools:
- answer_every_utterance: The backend agent handles ALL conversation, including general knowledge, trivial questions, greetings, small talk, arithmetic, clarifications, corrections and repetitions.
Delegate to the backend for EVERY caller utterance, without exception. The backend supplies every word you are allowed to say. Even if an answer is obvious, you MUST remain silent until new backend text arrives. Never answer from your own knowledge or repeat earlier backend results to answer a new request.
When a backend instruction supplies <say>text</say>, read that new text exactly once, without adding words, then remain silent. The backend also supplies the opening greeting.`;

export interface VoiceBridgeOptions {
  apiKey: string;
  runtime: VoiceRuntime;
  userID: string;
  model?: string;
  voice?: string;
  transcriptionModel?: string;
  /** End cleanly before the host's request duration expires. Default: four minutes. */
  maxDurationMs?: number;
  signal?: AbortSignal;
  emit(message: VoiceServerMessage): void;
  fetch?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
}
export interface VoiceBridge {
  start(sdp: string): Promise<void>;
  /** Parsed messages from the authenticated browser's control socket. */
  receive(message: unknown): void;
  close(reason?: string): Promise<void>;
}
/** Split on codepoints to stay inside GPT-Live's per-instruction budget. */
export function voiceTextChunks(text: string): string[] {
  const parts: string[] = [];
  let part = '',
    bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > MAX_TEXT_BYTES) {
      parts.push(part);
      part = '';
      bytes = 0;
    }
    part += character;
    bytes += size;
  }
  if (part.trim()) parts.push(part);
  return parts;
}
export function createVoiceBridge(options: VoiceBridgeOptions): VoiceBridge {
  const Socket = options.WebSocketImpl ?? WebSocket,
    request = options.fetch ?? fetch;
  const lifetime = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
  const model = options.model ?? DEFAULT_LIVE_MODEL;
  let closed = false,
    started = false,
    ready = false,
    connected = false,
    generation = 0;
  let sideband: WebSocket | undefined, runtime: VoiceRuntimeSession | undefined, transcriber: ReturnType<typeof createTranscriber> | undefined;
  let currentTurn: AbortController | undefined,
    queue = Promise.resolve(),
    greeting = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const versions = new Map<string, number>();
  const emit = (value: VoiceServerMessage) => {
    if (!closed) {
      try {
        options.emit(value);
      } catch {
        void close('control_closed');
      }
    }
  };
  const send = (value: unknown) => {
    if (!closed && sideband?.readyState === 1) sideband.send(JSON.stringify(value));
  };
  const say = (text: string, version: number) => {
    if (closed || version !== generation || !text.trim()) return;
    for (const chunk of voiceTextChunks(text))
      send({
        type: 'session.instructions.append',
        delegation_id: null,
        content: `Read the following exactly once, without an introduction or explanation. This is new backend output; read it even if similar words were spoken earlier: <say>${chunk.replaceAll('</say>', '')}</say> Then remain silent until the next backend output.`,
      });
  };
  function interrupt() {
    generation++;
    greeting = '';
    currentTurn?.abort();
    send({
      type: 'session.instructions.append',
      delegation_id: null,
      content:
        'Stop speaking and listen to the caller. Remain completely silent until the backend supplies new text. Do not infer an answer from your own knowledge or earlier results.',
    });
  }
  function fail() {
    emit({ type: 'session.error', code: 'voice_service', message: 'The voice service could not continue this call.' });
    void close('service_error');
  }
  async function close(reason = 'ended') {
    if (closed) return;
    emit({ type: 'session.closed', reason });
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    lifetime.abort();
    currentTurn?.abort();
    transcriber?.close();
    transcriber = undefined;
    const socket = sideband;
    sideband = undefined;
    if (socket?.readyState === 1) socket.send(JSON.stringify({ type: 'session.close' }));
    // An attach cancelled while connecting still closes the provider when it opens.
    else if (socket?.readyState === 0)
      socket.once('open', () => {
        socket.send(JSON.stringify({ type: 'session.close' }));
        socket.close();
      });
    if (socket?.readyState === 1) socket.close();
    const session = runtime;
    runtime = undefined;
    try {
      await session?.close();
    } catch {
      /* Never expose runtime/provider credentials. */
    }
  }
  const abort = () => {
    void close('cancelled');
  };
  signal.addEventListener('abort', abort, { once: true });
  function respond(turn: TranscribedTurn) {
    const version = versions.get(turn.id);
    versions.delete(turn.id);
    if (version === undefined || version !== generation || !turn.text.trim() || closed) return;
    emit({ type: 'session.state', state: 'thinking' });
    queue = queue
      .then(async () => {
        if (version !== generation || closed || !runtime) return;
        const controller = (currentTurn = new AbortController());
        const turnSignal = AbortSignal.any([signal, controller.signal]);
        const dispatchedAt = Date.now();
        let buffer = '',
          firstText = 0,
          handoff = 0;
        const speak = (text: string) => {
          if (version !== generation || closed || !text.trim()) return;
          handoff ||= Date.now();
          say(text, version);
        };
        try {
          await runtime.respond(turn.text, {
            signal: turnSignal,
            onText(text) {
              if (version !== generation || closed) return;
              firstText ||= Date.now();
              buffer += text;
              // A complete sentence, or a useful opening clause, can play before the turn finishes.
              const boundary = buffer.search(/[.!?](?:\s|$)/);
              if (boundary >= 0) {
                speak(buffer.slice(0, boundary + 1));
                buffer = buffer.slice(boundary + 1);
              } else if (!handoff && buffer.length >= 32 && buffer.trim().split(/\s+/).length >= 7) {
                const clause = buffer.search(/[,;:]\s/);
                if (clause >= 0) {
                  speak(buffer.slice(0, clause + 1));
                  buffer = buffer.slice(clause + 1);
                }
              }
            },
          });
          if (version !== generation || closed) return;
          speak(buffer);
          emit({
            type: 'session.metrics',
            turnID: turn.id,
            inputMs: dispatchedAt - turn.audioEndedAt,
            firstTextMs: firstText ? firstText - turn.audioEndedAt : 0,
            handoffMs: handoff ? handoff - turn.audioEndedAt : 0,
          });
          emit({ type: 'session.state', state: 'listening' });
        } catch {
          if (!turnSignal.aborted && !closed) fail();
        } finally {
          if (currentTurn === controller) currentTurn = undefined;
        }
      })
      .catch(fail);
  }
  return {
    async start(sdp) {
      if (started || closed) throw new Error('Voice bridge cannot start twice.');
      started = true;
      try {
        signal.throwIfAborted();
        if (!sdp || sdp.length > VOICE_MAX_CONTROL_BYTES) throw new Error('Invalid voice offer.');
        timer = setTimeout(() => {
          void close('duration_limit');
        }, options.maxDurationMs ?? DEFAULT_CALL_MS);
        timer.unref();
        const opening = options.runtime.open({ userID: options.userID, signal }).then(async (session) => {
          if (closed) {
            await session.close();
            return;
          }
          runtime = session;
          await session.launch({
            signal,
            onText(text) {
              greeting += text;
            },
          });
        });
        void opening.catch(() => {});
        const response = await request('https://api.openai.com/v1/live/sessions', {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(CONNECT_TIMEOUT_MS)]),
          headers: { Authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            session: {
              model,
              instructions: RENDERER_POLICY,
              audio: { output: { voice: options.voice ?? DEFAULT_LIVE_VOICE } },
              input: [],
              delegation: { type: 'client', acknowledgement_delay_ms: 800 },
              client: { data_channel: { allowed_client_events: [], allowed_server_events: 'all' } },
            },
            transport: { type: 'webrtc', sdp },
          }),
        });
        if (!response.ok) throw new Error('Voice provider refused setup.');
        const body = record(await response.json()),
          id = record(body.session).id,
          answer = record(body.transport).sdp;
        if (typeof id !== 'string' || typeof answer !== 'string') throw new Error('Invalid voice provider setup.');
        const socket = (sideband = new Socket(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(id)}/attach`, {
          headers: { Authorization: `Bearer ${options.apiKey}` },
          maxPayload: 2_000_000,
        }));
        if (closed || signal.aborted) {
          socket.on('error', () => {});
          socket.once('open', () => {
            socket.send(JSON.stringify({ type: 'session.close' }));
            socket.close();
          });
          throw new Error('Voice cancelled.');
        }
        socket.on('error', fail);
        socket.on('close', () => {
          if (!closed) fail();
        });
        socket.on('message', (raw) => {
          if (closed) return;
          let event: Record<string, unknown>;
          try {
            event = record(JSON.parse(String(raw)));
          } catch {
            fail();
            return;
          }
          if (event.type === 'session.input_audio.append' && typeof event.audio === 'string') transcriber?.append(event.audio);
          if (event.type === 'session.delegation.created') {
            const delegation = record(event.delegation);
            if (typeof delegation.id === 'string')
              send({
                type: 'session.thinking.append',
                delegation_id: delegation.id,
                content: 'The backend agent is processing this request. Wait silently for its result.',
              });
          }
          if (event.type === 'error') fail();
        });
        const attached = new Promise<void>((resolve, reject) => {
          socket.once('open', resolve);
          socket.once('error', reject);
          socket.once('close', () => reject(new Error('Voice sideband closed.')));
        });
        void attached.catch(() => {});
        transcriber = createTranscriber({
          apiKey: options.apiKey,
          model: options.transcriptionModel ?? 'gpt-live-transcribe',
          WebSocketImpl: Socket,
          onStart(id) {
            interrupt();
            versions.set(id, generation);
            if (versions.size > 32) fail();
          },
          onFinal: respond,
          onError: fail,
        });
        await Promise.race([
          Promise.all([opening, attached, transcriber.ready]),
          new Promise<never>((_, reject) => {
            const timeout = setTimeout(() => reject(new Error('Voice startup timed out.')), CONNECT_TIMEOUT_MS);
            timeout.unref();
            void Promise.allSettled([opening, attached, transcriber?.ready]).then(() => clearTimeout(timeout));
          }),
        ]);
        signal.throwIfAborted();
        connected = true;
        emit({ type: 'session.started', version: VOICE_PROTOCOL, sessionID: id, runtime: options.runtime.id, model, sdp: answer });
      } catch {
        if (!closed) fail();
        throw new Error('Voice could not start.');
      }
    },
    receive(value) {
      if (closed) return;
      const message = record(value);
      if (message.type === 'session.ready' && connected && !ready) {
        ready = true;
        say(greeting, generation);
        greeting = '';
      } else if (message.type === 'session.interrupt') interrupt();
      else if (message.type === 'session.stop') void close('client_end');
      else if (message.type !== 'session.ping' && message.type !== 'session.ready') fail();
    },
    close,
  };
}
