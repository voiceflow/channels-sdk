// Browser-only voice client. A caller can supply its existing microphone/player;
// otherwise the client owns native capture and playback, with no UI dependency.
import { ChannelsError } from '../errors.js';
import {
  record,
  VOICE_MAX_CONTROL_BYTES,
  VOICE_PROTOCOL,
  VOICE_START_TIMEOUT_MS,
  type VoiceClientMessage,
  type VoiceEvent,
  type VoiceSessionGrant,
  type VoiceState,
  voiceURL,
} from './protocol.js';

export interface VoiceDependencies {
  peer: () => RTCPeerConnection;
  socket: (url: string) => WebSocket;
  microphone: () => Promise<MediaStream>;
  player: () => HTMLAudioElement;
  audioContext: () => AudioContext;
}
export interface VoiceClientOptions {
  createSession(options: { signal: AbortSignal }): Promise<VoiceSessionGrant>;
  /** false delivers the remote stream to the caller's own player. */
  playback?: boolean;
  dependencies?: Partial<VoiceDependencies>;
  timeoutMs?: number;
}
export interface VoiceClient {
  readonly state: VoiceState;
  readonly sessionID: string | undefined;
  readonly remoteStream: MediaStream | undefined;
  onEvent(listener: (event: VoiceEvent) => void): () => void;
  /** A supplied stream remains owned by the caller and is never stopped here. */
  start(options?: { signal?: AbortSignal; stream?: MediaStream }): Promise<void>;
  stop(): Promise<void>;
  setMuted(muted: boolean): void;
  interrupt(): void;
}

const METER_INTERVAL_MS = 50;
const SPEECH_THRESHOLD = 0.025;
const SPEECH_RELEASE_MS = 250;
const PING_INTERVAL_MS = 15_000;

function withAbort<T>(work: Promise<T>, signal: AbortSignal, late?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new DOMException('Voice start cancelled.', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void work.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) late?.(value);
        else resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

export function createVoiceClient(options: VoiceClientOptions): VoiceClient {
  const deps: VoiceDependencies = {
    peer: () => new RTCPeerConnection(),
    socket: (url) => new WebSocket(url),
    microphone: () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }),
    player: () => new Audio(),
    audioContext: () => new AudioContext(),
    ...options.dependencies,
  };
  const listeners = new Set<(event: VoiceEvent) => void>();
  let state: VoiceState = 'idle',
    sessionID: string | undefined,
    remoteStream: MediaStream | undefined;
  let epoch = 0,
    lifetime: AbortController | undefined,
    peer: RTCPeerConnection | undefined,
    socket: WebSocket | undefined;
  let microphone: MediaStream | undefined,
    ownsMicrophone = false,
    player: HTMLAudioElement | undefined,
    context: AudioContext | undefined;
  let meter: ReturnType<typeof setInterval> | undefined, ping: ReturnType<typeof setInterval> | undefined;
  let rejectStart: ((reason: unknown) => void) | undefined, removeAbort: (() => void) | undefined;
  let muted = false,
    lastSpeech = 0;
  const trackStates = new Map<MediaStreamTrack, boolean>();
  const emit = (event: VoiceEvent) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        /* Consumer observers cannot strand media. */
      }
    }
  };
  const setState = (next: VoiceState) => {
    if (state !== next) {
      state = next;
      emit({ type: 'state', state });
    }
  };
  const send = (message: VoiceClientMessage) => {
    if (socket?.readyState === 1) socket.send(JSON.stringify(message));
  };
  function release() {
    clearInterval(meter);
    clearInterval(ping);
    meter = undefined;
    ping = undefined;
    removeAbort?.();
    removeAbort = undefined;
    lifetime?.abort();
    lifetime = undefined;
    peer?.close();
    peer = undefined;
    socket?.close();
    socket = undefined;
    if (ownsMicrophone)
      microphone?.getTracks().forEach((track) => {
        track.stop();
      });
    else for (const [track, enabled] of trackStates) track.enabled = enabled;
    trackStates.clear();
    microphone = undefined;
    remoteStream?.getTracks().forEach((track) => {
      track.stop();
    });
    remoteStream = undefined;
    if (player) {
      player.pause();
      player.srcObject = null;
      player = undefined;
    }
    void context?.close().catch(() => {});
    context = undefined;
    emit({ type: 'activity', input: 0, output: 0 });
  }
  function fail(code: string, message: string) {
    const reject = rejectStart;
    rejectStart = undefined;
    ++epoch;
    release();
    setState('error');
    emit({ type: 'error', code, message });
    reject?.(new ChannelsError('voice_connection', message));
  }
  function observeAudio(stream: MediaStream): AnalyserNode | undefined {
    try {
      context ??= deps.audioContext();
      void context.resume().catch(() => {});
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      const silent = context.createGain();
      silent.gain.value = 0;
      context.createMediaStreamSource(stream).connect(analyser);
      analyser.connect(silent).connect(context.destination);
      return analyser;
    } catch {
      return undefined;
    }
  }
  function level(analyser: AnalyserNode | undefined) {
    if (!analyser) return 0;
    const samples = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const value of samples) sum += value * value;
    return Math.min(1, Math.sqrt(sum / samples.length) * 5);
  }
  return {
    get state() {
      return state;
    },
    get sessionID() {
      return sessionID;
    },
    get remoteStream() {
      return remoteStream;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async start(start = {}) {
      if (lifetime) throw new ChannelsError('voice_configuration', 'A voice session is already active.');
      start.signal?.throwIfAborted();
      const ticket = ++epoch,
        active = () => ticket === epoch;
      const controller = (lifetime = new AbortController());
      sessionID = undefined;
      muted = false;
      setState('connecting');
      const abort = () => {
        void this.stop();
      };
      start.signal?.addEventListener('abort', abort, { once: true });
      removeAbort = () => start.signal?.removeEventListener('abort', abort);
      const timeout = setTimeout(() => {
        if (active()) fail('voice_timeout', 'Voice did not connect in time.');
      }, options.timeoutMs ?? VOICE_START_TIMEOUT_MS);
      try {
        const stream =
          start.stream ??
          (await withAbort(deps.microphone(), controller.signal, (stream) => {
            for (const track of stream.getTracks()) track.stop();
          }));
        if (!active()) {
          if (!start.stream)
            stream.getTracks().forEach((track) => {
              track.stop();
            });
          throw new DOMException('Voice start cancelled.', 'AbortError');
        }
        microphone = stream;
        ownsMicrophone = !start.stream;
        for (const track of stream.getAudioTracks()) trackStates.set(track, track.enabled);
        const pc = (peer = deps.peer());
        for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
        const control = pc.createDataChannel('oai-events');
        let providerReady = false,
          serverReady = false,
          readySent = false,
          remoteMeter: AnalyserNode | undefined;
        let resolveReady: (() => void) | undefined;
        const ready = new Promise<void>((resolve, reject) => {
          resolveReady = resolve;
          rejectStart = reject;
        });
        // Install the rejection handler before permission/network work can reject readiness.
        void ready.catch(() => {});
        const finish = () => {
          if (!active() || !providerReady || !serverReady || readySent) return;
          readySent = true;
          send({ type: 'session.ready' });
          setState('listening');
          rejectStart = undefined;
          resolveReady?.();
          resolveReady = undefined;
        };
        control.addEventListener('open', () => {
          providerReady = true;
          finish();
        });
        pc.addEventListener('connectionstatechange', () => {
          if (active() && ['failed', 'closed'].includes(pc.connectionState))
            fail('voice_connection', 'The voice connection ended. Start a new call to reconnect.');
        });
        pc.addEventListener('track', (event) => {
          if (!active()) {
            event.track.stop();
            return;
          }
          remoteStream = event.streams[0] ?? new MediaStream([event.track]);
          remoteMeter = observeAudio(remoteStream);
          emit({ type: 'stream', stream: remoteStream });
          if (options.playback !== false) {
            player ??= deps.player();
            player.autoplay = true;
            player.srcObject = remoteStream;
            void player.play().catch(() => {
              if (active()) fail('voice_playback', 'Audio playback was blocked. Start voice from a user action.');
            });
          }
        });
        const inputMeter = observeAudio(stream);
        meter = setInterval(() => {
          if (!active()) return;
          const input = muted ? 0 : level(inputMeter),
            output = level(remoteMeter);
          emit({ type: 'activity', input, output });
          if (input > SPEECH_THRESHOLD) setState('listening');
          else if (output > SPEECH_THRESHOLD) {
            lastSpeech = Date.now();
            setState('speaking');
          } else if (state === 'speaking' && Date.now() - lastSpeech > SPEECH_RELEASE_MS) setState('listening');
        }, METER_INTERVAL_MS);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        controller.signal.throwIfAborted();
        const grant = await withAbort(options.createSession({ signal: controller.signal }), controller.signal);
        controller.signal.throwIfAborted();
        if (!grant.token || !Number.isFinite(Date.parse(grant.expiresAt)) || Date.parse(grant.expiresAt) <= Date.now())
          throw new ChannelsError('voice_configuration', 'The voice session grant has expired.');
        const url = voiceURL(grant.url, 'wss:');
        const ws = (socket = deps.socket(url.href));
        ws.addEventListener('open', () => {
          if (active()) send({ type: 'session.start', version: VOICE_PROTOCOL, token: grant.token, sdp: offer.sdp ?? '' });
        });
        ws.addEventListener('message', (event) => {
          if (!active()) return;
          if (typeof event.data !== 'string' || event.data.length > VOICE_MAX_CONTROL_BYTES) {
            fail('voice_protocol', 'The voice service returned an invalid message.');
            return;
          }
          let message: Record<string, unknown>;
          try {
            message = record(JSON.parse(String(event.data)));
          } catch {
            fail('voice_protocol', 'The voice service returned an invalid message.');
            return;
          }
          if (message.type === 'session.started') {
            if (serverReady || message.version !== VOICE_PROTOCOL || typeof message.sdp !== 'string' || typeof message.sessionID !== 'string') {
              fail('voice_protocol', 'The voice service returned an invalid session.');
              return;
            }
            sessionID = message.sessionID;
            serverReady = true;
            void pc
              .setRemoteDescription({ type: 'answer', sdp: message.sdp })
              .then(finish)
              .catch(() => {
                if (active()) fail('voice_protocol', 'The voice connection answer was invalid.');
              });
          } else if (message.type === 'session.state' && (message.state === 'listening' || message.state === 'thinking')) setState(message.state);
          else if (message.type === 'session.error') fail('voice_connection', 'The voice service could not continue this call.');
          else if (message.type === 'session.closed') {
            const reject = rejectStart;
            rejectStart = undefined;
            ++epoch;
            release();
            setState('idle');
            reject?.(new ChannelsError('voice_connection', 'The voice session ended.'));
            emit({ type: 'closed', reason: 'remote_end' });
          } else if (
            message.type === 'session.metrics' &&
            typeof message.turnID === 'string' &&
            [message.inputMs, message.firstTextMs, message.handoffMs].every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)
          )
            emit({
              type: 'session.metrics',
              turnID: message.turnID,
              inputMs: Number(message.inputMs),
              firstTextMs: Number(message.firstTextMs),
              handoffMs: Number(message.handoffMs),
            });
        });
        ws.addEventListener('error', () => {
          if (active()) fail('voice_connection', 'The voice control connection failed.');
        });
        ws.addEventListener('close', () => {
          if (active()) fail('voice_connection', 'The voice control connection closed. Start a new call to reconnect.');
        });
        ping = setInterval(() => send({ type: 'session.ping' }), PING_INTERVAL_MS);
        await ready;
      } catch (error) {
        if (active()) {
          const reject = rejectStart;
          rejectStart = undefined;
          ++epoch;
          release();
          setState('error');
          emit({ type: 'error', code: 'voice_connection', message: 'Voice could not start. Check microphone permission and the session endpoint.' });
          reject?.(error);
        }
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        if (error instanceof ChannelsError) throw error;
        throw new ChannelsError('voice_connection', 'Voice could not start. Check microphone permission and the session endpoint.');
      } finally {
        clearTimeout(timeout);
      }
    },
    async stop() {
      send({ type: 'session.stop' });
      const reject = rejectStart;
      rejectStart = undefined;
      ++epoch;
      release();
      setState('idle');
      reject?.(new DOMException('Voice start cancelled.', 'AbortError'));
    },
    setMuted(value) {
      muted = value;
      for (const track of microphone?.getAudioTracks() ?? []) track.enabled = !value;
    },
    interrupt() {
      send({ type: 'session.interrupt' });
    },
  };
}
