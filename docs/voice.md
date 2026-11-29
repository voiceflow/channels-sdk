# WebRTC voice

Voice is available through `@voiceflow/channels-sdk/voice`. It is independent of
Chat SDK's message adapters and works in a browser without InterfaceKit.
Install `ws@^8` on a server that imports `/voice/server`.

```mermaid
flowchart LR
  Browser[Browser microphone and speaker] <-->|WebRTC audio| Live[GPT-Live speech]
  Browser <-->|Call control WebSocket| Bridge[channels.voiceflow.com]
  Live <-->|Trusted sideband| Bridge
  Bridge --> ASR[Streaming transcription]
  ASR --> Agent[Voiceflow agent runtime]
  Agent <--> Tools[Agent tools]
  Agent -->|Authorized speech text| Bridge
```

The agent runtime owns every response and tool call. GPT-Live renders the
runtime's text; it receives neither the Voiceflow session key nor tool
credentials. Transcription is internal to the bridge; the browser is not sent
conversation transcripts. This mode has ASR and agent latency as well as speech
rendering latency. WebRTC removes a media relay hop; it does not remove agent
execution. Speech rendering follows GPT-Live's backend-delegation instructions;
it is not a deterministic audio synthesis guarantee.

## Browser

Your application authenticates its visitor and mints a call grant on its own
server. Do not put a Channels management token in a browser bundle.

```ts
import { createVoiceClient } from '@voiceflow/channels-sdk/voice';

const voice = createVoiceClient({
  async createSession({ signal }) {
    const response = await fetch('/api/voice/session', { method: 'POST', signal });
    if (!response.ok) throw new Error('Voice is unavailable.');
    return response.json();
  },
});
const unsubscribe = voice.onEvent(event => {
  if (event.type === 'state') renderStatus(event.state);
  if (event.type === 'activity') animateLauncher(event.input, event.output);
});
// Invoke from a user gesture to allow microphone capture and native playback.
await voice.start();
voice.setMuted(true);
voice.interrupt();
await voice.stop();
unsubscribe();
```

A grant is `{ url, token, expiresAt }`. It expires after 60 seconds and opens one
call from the exact browser origin your server supplied. It is consumed across
relay instances before provider resources are created. It is sent in the first
WebSocket message, never in the URL. Always request a fresh grant for another
call. An interrupted control connection ends the call; sessions are not silently
replayed or resumed.

`start({ signal, stream })` accepts an existing microphone `MediaStream`. The
caller retains ownership; the SDK restores its tracks' enabled state and never
stops those tracks. Without a supplied stream the SDK owns and stops capture.
Native HTMLAudioElement playback is the default. `playback: false` emits the
remote stream for a caller-owned player; that player must be closed by the
caller. Optional audio meters degrade gracefully if Web Audio is unavailable.

The `state`, `activity`, `stream`, `error`, `closed` and `session.metrics` events
are observations, not a UI framework. Observers cannot block resource cleanup.
`session.metrics` reports input-to-runtime dispatch (`inputMs`), first agent text
(`firstTextMs`) and first speech handoff (`handoffMs`), relative to the bridge's
last detected input audio frame. They exclude browser playout and cannot be
reported as end-to-end voice latency. A zero text/handoff metric means no spoken
text. Measure remote audio onset in the browser for perceived response latency.

## Hosted Channels connection

Create or patch a relay connection with the Voiceflow API key and the voice
provider key on your trusted server. These are sealed using the relay's existing
credential store. Voice can coexist with messaging channels.

```json
{
  "voiceflow": { "apiKey": "<project key>", "projectID": "<project>", "environment": "production" },
  "channels": { "voice": { "openaiApiKey": "<provider key>" } }
}
```

Use `POST https://channels.voiceflow.com/v1alpha1/connections` and retain the
returned management token securely. Your application server then requests
`POST /v1alpha1/connections/<connection>/voice/sessions` with that Bearer token
and `{ "origin": "https://your-app.example" }`, and returns only the call grant
to its authenticated browser. Apply your application's visitor authorization,
rate limits and usage policy before minting it. This is a server API, not an
anonymous session-vending endpoint.

The initial hosted call budget is **four minutes**, ending cleanly before the
Vercel handler's five-minute deadline. Ending, disabling, deleting or changing a
connection ends its active calls (within five seconds for management changes).
Missing heartbeats end a call after 45 seconds. A grant issued before a
credential or configuration change is invalid. URLs and runtime endpoints are
operator-owned, never visitor-controlled.

General Runtime uses its existing v4 session and streaming API. Agent tools,
credits, state and Voiceflow Transcripts remain there. The bridge does not
reinstall tools or generate a duplicate transcript record.

## Another runtime or self-hosted bridge

`/voice/server` exports `createVoiceBridge` and the `VoiceRuntime` contract.
Supply a trusted runtime adapter with `open({userID, signal})`, then `launch`,
`respond`, and `close`. Turns receive `signal` and `onText`; stream only text
that the agent has authorized for speech. The bridge serializes turns, aborts
superseded output and never replays a partial runtime turn.

```ts
import { createVoiceBridge, voiceflowVoiceRuntime } from '@voiceflow/channels-sdk/voice/server';

const bridge = createVoiceBridge({
  apiKey: process.env.OPENAI_API_KEY!,
  userID: verifiedSession.userID,
  runtime: voiceflowVoiceRuntime({
    apiKey: process.env.VOICEFLOW_API_KEY!,
    projectID: process.env.VOICEFLOW_PROJECT_ID!,
  }),
  signal: connectionLifetime.signal,
  emit: message => controlSocket.send(JSON.stringify(message)),
});
await bridge.start(verifiedOffer.sdp);
// Forward authenticated call-control messages to bridge.receive(parsedMessage).
// On socket close/error, always await bridge.close().
```

`createVoiceBridge` does not authenticate visitors or mint grants. A self-host
must do that before `start`, bound payload sizes, own the WebSocket lifetime,
close on disconnect, and configure a call budget below its host's deadline.
Voiceflow Portal can implement this runtime contract without exposing Portal or
InterfaceKit internals in the public SDK. Hosting a Portal execution service is
separate from hosting this media/control bridge.
