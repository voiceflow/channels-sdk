// Browser exports are isolated from Node, Chat SDK and trusted server credentials.
export { createVoiceClient, type VoiceClient, type VoiceClientOptions, type VoiceDependencies } from './client.js';
export type { VoiceEvent, VoiceSessionGrant, VoiceState } from './protocol.js';
