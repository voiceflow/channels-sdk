// The agent stays behind this trusted-server contract. The default adapter uses
// the v4 stream, including the runtime's own tools, state, billing and transcripts.
import { stripMarkup } from '../translate.js';
import { createVoiceflowClient, type VoiceflowConfig } from '../voiceflow.js';
import { record } from './protocol.js';

export interface VoiceTurnOptions {
  signal: AbortSignal;
  onText(text: string): void;
}
export interface VoiceRuntimeSession {
  launch(options: VoiceTurnOptions): Promise<void>;
  respond(text: string, options: VoiceTurnOptions): Promise<void>;
  close(): void | Promise<void>;
}
export interface VoiceRuntime {
  readonly id: string;
  open(options: { userID: string; signal: AbortSignal }): Promise<VoiceRuntimeSession>;
}
export function voiceflowVoiceRuntime(config: VoiceflowConfig): VoiceRuntime {
  return {
    id: 'general-runtime',
    async open({ userID, signal }) {
      signal.throwIfAborted();
      const client = createVoiceflowClient(config);
      let sessionKey: string | null = null,
        closed = false;
      const lifetime = new AbortController();
      const sessions = {
        async get() {
          return sessionKey;
        },
        async set(value: string) {
          sessionKey = value;
        },
        async delete() {
          sessionKey = null;
        },
      };
      async function send(action: { type: string; payload?: string }, options: VoiceTurnOptions) {
        if (closed) throw new Error('Voice runtime closed.');
        const result = await client.stream({
          userID,
          sessions,
          action,
          signal: AbortSignal.any([signal, lifetime.signal, options.signal]),
          requireStreamEnd: true,
          variables: { interaction_mode: 'voice' },
        });
        if (result.outOfCredits) throw new Error('Voice runtime could not run the turn.');
        const streamed = new Map<string, string>();
        for await (const trace of result.traces) {
          options.signal.throwIfAborted();
          const payload = record(trace.payload);
          const id = typeof payload.messageID === 'string' ? payload.messageID : '';
          if (trace.type === 'completion' && payload.state === 'start') streamed.set(id, '');
          if (trace.type === 'completion' && payload.state === 'content' && typeof payload.content === 'string') {
            streamed.set(id, (streamed.get(id) ?? '') + payload.content);
            options.onText(payload.content);
          }
          if (
            (trace.type === 'text' || trace.type === 'speak') &&
            typeof payload.message === 'string' &&
            !streamed.has(id) &&
            ![...streamed.values()].includes(payload.message)
          )
            options.onText(trace.type === 'speak' ? stripMarkup(payload.message) : payload.message);
        }
      }
      return {
        launch: (options) => send({ type: 'launch' }, options),
        respond: (text, options) => send({ type: 'text', payload: text }, options),
        close() {
          closed = true;
          lifetime.abort();
          sessionKey = null;
        },
      };
    },
  };
}
