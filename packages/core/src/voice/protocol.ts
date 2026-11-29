// Versioned control messages. Audio travels over WebRTC, never this socket.
export const VOICE_PROTOCOL = 1;
export const VOICE_START_TIMEOUT_MS = 30_000;
export const VOICE_MAX_CONTROL_BYTES = 100_000;

/** Minted by a trusted application; contains no project, provider or management key. */
export interface VoiceSessionGrant {
  url: string;
  token: string;
  expiresAt: string;
}

export type VoiceClientMessage =
  | { type: 'session.start'; version: 1; token: string; sdp: string }
  | { type: 'session.ready' }
  | { type: 'session.interrupt' }
  | { type: 'session.stop' }
  | { type: 'session.ping' };

export type VoiceServerMessage =
  | { type: 'session.started'; version: 1; sessionID: string; runtime: string; model: string; sdp: string }
  | { type: 'session.state'; state: 'listening' | 'thinking' }
  | { type: 'session.closed'; reason: string }
  | { type: 'session.error'; code: string; message: string }
  | { type: 'session.metrics'; turnID: string; inputMs: number; firstTextMs: number; handoffMs: number };

export type VoiceState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'error';
export type VoiceEvent =
  | { type: 'state'; state: VoiceState }
  | { type: 'activity'; input: number; output: number }
  | { type: 'stream'; stream: MediaStream }
  | { type: 'error'; code: string; message: string }
  | { type: 'closed'; reason: string }
  | Extract<VoiceServerMessage, { type: 'session.metrics' }>;

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function voiceURL(value: string, protocol: 'https:' | 'wss:'): URL {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.hash || (url.protocol !== protocol && !(local && url.protocol === (protocol === 'wss:' ? 'ws:' : 'http:'))))
    throw Error('Voice connections require HTTPS or WSS.');
  return url;
}
