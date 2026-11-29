// Public voice boundaries: media ownership, cancellation, runtime delegation and isolation.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createVoiceClient } from '../dist/voice/index.js';
import { createVoiceBridge, voiceflowVoiceRuntime, voiceTextChunks } from '../dist/voice/server.js';
import { createPcmCapture, createTranscriber } from '../dist/voice/transcription.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const grant = { url: 'wss://channels.example/v1alpha1/voice', token: 'single-use', expiresAt: new Date(Date.now() + 60_000).toISOString() };
class Target extends EventTarget {
  dispatch(type, properties = {}) {
    const event = new Event(type);
    Object.assign(event, properties);
    this.dispatchEvent(event);
  }
}
function browser() {
  const track = {
    enabled: true,
    stopped: 0,
    stop() {
      this.stopped++;
    },
  };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  const data = new Target(),
    peer = new Target(),
    socket = new Target();
  Object.assign(peer, {
    connectionState: 'new',
    addTrack() {},
    createDataChannel: () => data,
    createOffer: async () => ({ type: 'offer', sdp: 'offer' }),
    setLocalDescription: async () => {},
    setRemoteDescription: async () => {},
    close() {
      this.closed = true;
    },
  });
  const sent = [];
  Object.assign(socket, {
    readyState: 1,
    send(value) {
      sent.push(JSON.parse(value));
    },
    close() {
      this.closed = true;
    },
  });
  const dependencies = {
    peer: () => peer,
    socket: () => socket,
    microphone: async () => stream,
    audioContext() {
      throw Error('Meter unavailable');
    },
  };
  return { track, stream, peer, socket, data, sent, dependencies };
}
async function connect(client, fixture, start = {}) {
  const opening = client.start(start);
  await tick();
  fixture.socket.dispatch('open');
  fixture.socket.dispatch('message', { data: JSON.stringify({ type: 'session.started', version: 1, sessionID: 'live-test', sdp: 'answer' }) });
  fixture.data.dispatch('open');
  await opening;
}
test('browser owns its mic and sends ready/greeting only once', async () => {
  const f = browser(),
    client = createVoiceClient({ createSession: async () => grant, dependencies: f.dependencies });
  await connect(client, f);
  f.data.dispatch('open');
  await tick();
  assert.equal(f.sent.filter((m) => m.type === 'session.ready').length, 1);
  client.setMuted(true);
  assert.equal(f.track.enabled, false);
  await client.stop();
  assert.equal(f.track.stopped, 1);
  assert.equal(f.peer.closed, true);
  assert.equal(f.socket.closed, true);
});
test('an injected mic remains owned by the consumer and its enabled state is restored', async () => {
  const f = browser();
  f.track.enabled = false;
  const client = createVoiceClient({ createSession: async () => grant, dependencies: f.dependencies });
  await connect(client, f, { stream: f.stream });
  client.setMuted(false);
  await client.stop();
  assert.equal(f.track.stopped, 0);
  assert.equal(f.track.enabled, false);
});
test('cancel during permission acquisition releases a late mic and never mints a grant', async () => {
  const f = browser();
  let resolve,
    grants = 0;
  const client = createVoiceClient({
    createSession: async () => {
      grants++;
      return grant;
    },
    dependencies: {
      ...f.dependencies,
      microphone: () =>
        new Promise((done) => {
          resolve = done;
        }),
    },
  });
  const controller = new AbortController(),
    opening = client.start({ signal: controller.signal });
  controller.abort();
  await assert.rejects(opening, { name: 'AbortError' });
  resolve(f.stream);
  await tick();
  assert.equal(f.track.stopped, 1);
  assert.equal(grants, 0);
  assert.equal(client.state, 'idle');
});
test('browser refuses expired, malformed and insecure grants without exposing their value', async () => {
  for (const invalid of [
    { ...grant, expiresAt: 'oops' },
    { ...grant, expiresAt: new Date(0).toISOString() },
    { ...grant, url: 'ws://remote.example/secret' },
  ]) {
    const f = browser(),
      client = createVoiceClient({ createSession: async () => invalid, dependencies: f.dependencies });
    await assert.rejects(client.start(), (error) => !error.message.includes('single-use'));
    assert.equal(f.track.stopped, 1);
  }
});
class Provider extends EventEmitter {
  static sockets = [];
  readyState = 0;
  sent = [];
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    Provider.sockets.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit('open');
    });
  }
  send(raw) {
    const value = JSON.parse(raw);
    this.sent.push(value);
    if (value.type === 'session.update') queueMicrotask(() => this.message({ type: 'session.updated' }));
  }
  message(value) {
    this.emit('message', JSON.stringify(value));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}
function pcm(voiceMs, silenceMs = 600) {
  const data = Buffer.alloc((voiceMs + silenceMs) * 48);
  for (let i = 0; i < voiceMs * 48; i += 2) data.writeInt16LE(5000, i);
  return data;
}
test('PCM endpoint retains pre-roll, requires real speech and commits once per silence', () => {
  const starts = [],
    ends = [],
    audio = [];
  const capture = createPcmCapture({ onStart: (id) => starts.push(id), onAudio: (bytes) => audio.push(bytes), onEnd: (turn) => ends.push(turn) });
  capture.append(pcm(70));
  assert.equal(starts.length, 0);
  capture.append(pcm(100));
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  capture.append(Buffer.alloc(48_000));
  assert.equal(ends.length, 1);
  assert.ok(Buffer.concat(audio).length >= 4800);
});
test('ASR results are delivered once, in capture order, including completion before ack', async () => {
  Provider.sockets = [];
  const results = [];
  const asr = createTranscriber({
    apiKey: 'private-key',
    model: 'test',
    WebSocketImpl: Provider,
    onStart() {},
    onFinal: (turn) => results.push(turn.text),
    onError() {
      assert.fail('ASR failed');
    },
  });
  await asr.ready;
  const socket = Provider.sockets[0];
  asr.append(pcm(100).toString('base64'));
  asr.append(pcm(100).toString('base64'));
  socket.message({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'two', transcript: 'second' });
  socket.message({ type: 'input_audio_buffer.committed', item_id: 'one' });
  socket.message({ type: 'input_audio_buffer.committed', item_id: 'two' });
  assert.deepEqual(results, []);
  socket.message({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'one', transcript: 'first' });
  socket.message({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'two', transcript: 'duplicate' });
  assert.deepEqual(results, ['first', 'second']);
  asr.close();
  assert.equal(socket.readyState, 3);
});
test('bridge delegates each committed utterance to its runtime and authorizes only that output', async () => {
  Provider.sockets = [];
  const events = [],
    turns = [];
  let closed = 0;
  const bridge = createVoiceBridge({
    apiKey: 'provider-private',
    userID: 'user',
    emit: (e) => events.push(e),
    WebSocketImpl: Provider,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.deepEqual(body.session.client.data_channel.allowed_client_events, []);
      return Response.json({ session: { id: 'session' }, transport: { sdp: 'answer' } });
    },
    runtime: {
      id: 'portal-test',
      async open() {
        return {
          async launch({ onText }) {
            onText('Hello.');
          },
          async respond(text, { onText }) {
            turns.push(text);
            onText('Blue.');
          },
          close() {
            closed++;
          },
        };
      },
    },
  });
  await bridge.start('offer');
  const live = Provider.sockets.find((s) => s.url.endsWith('/attach')),
    asr = Provider.sockets.find((s) => s !== live);
  assert.equal(live.sent.filter((m) => m.type === 'session.instructions.append').length, 0);
  bridge.receive({ type: 'session.ready' });
  bridge.receive({ type: 'session.ready' });
  assert.equal(live.sent.filter((m) => m.content?.includes('<say>Hello.</say>')).length, 1);
  live.message({ type: 'session.input_audio.append', audio: pcm(100).toString('base64') });
  asr.message({ type: 'input_audio_buffer.committed', item_id: 'first' });
  asr.message({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'first', transcript: 'What color?' });
  await tick();
  assert.deepEqual(turns, ['What color?']);
  assert.equal(live.sent.filter((m) => m.content?.includes('<say>Blue.</say>')).length, 1);
  assert.ok(events.some((e) => e.type === 'session.metrics'));
  await bridge.close();
  assert.equal(closed, 1);
  assert.ok(Provider.sockets.every((s) => s.readyState === 3));
  assert.ok(!JSON.stringify(events).includes('provider-private'));
});
test('runtime adapter keeps tools in v4, streams content once, and rejects truncated turns', async () => {
  const calls = [];
  let truncated = false;
  const runtime = voiceflowVoiceRuntime({
    apiKey: 'VF.DM.project-private',
    projectID: 'project',
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/session')) return Response.json({ sessionKey: 'private-jwt' });
      return new Response(
        'event: trace\ndata: {"type":"completion","payload":{"state":"start","messageID":"1"}}\n\nevent: trace\ndata: {"type":"completion","payload":{"state":"content","messageID":"1","content":"Hello"}}\n\nevent: trace\ndata: {"type":"text","payload":{"messageID":"1","message":"Hello"}}\n\n' +
          (truncated ? '' : 'event: end\ndata: {}\n\n'),
      );
    },
  });
  const controller = new AbortController(),
    session = await runtime.open({ userID: 'u', signal: controller.signal }),
    output = [];
  await session.launch({ signal: controller.signal, onText: (t) => output.push(t) });
  assert.deepEqual(output, ['Hello']);
  assert.equal(calls[0].init.headers.authorization, 'VF.DM.project-private');
  assert.equal(JSON.parse(calls[1].init.body).variables.interaction_mode, 'voice');
  truncated = true;
  await assert.rejects(session.respond('next', { signal: controller.signal, onText() {} }), /end event/);
  assert.equal(calls.filter((c) => c.url.endsWith('/session')).length, 1);
  await session.close();
});
test('provider instructions remain inside their UTF8 byte budget', () => {
  const text = '😀hello '.repeat(100);
  const chunks = voiceTextChunks(text);
  assert.equal(chunks.join(''), text);
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk) <= 400));
});

test('a runtime error event cannot be mistaken for a successful completed voice turn', async () => {
  const runtime = voiceflowVoiceRuntime({
    apiKey: 'key',
    projectID: 'project',
    fetch: async (url) =>
      url.endsWith('/session') ? Response.json({ sessionKey: 'session' }) : new Response('event: error\ndata: {}\n\nevent: end\ndata: {}\n\n'),
  });
  const signal = new AbortController().signal,
    session = await runtime.open({ userID: 'u', signal });
  await assert.rejects(session.launch({ signal, onText() {} }), /stream error/);
  await session.close();
});

test('barge-in aborts the old turn and suppresses its late output before dispatching the next', async () => {
  Provider.sockets = [];
  const turns = [];
  let releaseOld;
  const bridge = createVoiceBridge({
    apiKey: 'private',
    userID: 'u',
    emit() {},
    WebSocketImpl: Provider,
    fetch: async () => Response.json({ session: { id: 'session' }, transport: { sdp: 'answer' } }),
    runtime: {
      id: 'test',
      async open() {
        return {
          async launch() {},
          async respond(text, turn) {
            turns.push({ text, signal: turn.signal });
            if (turns.length === 1) {
              await new Promise((resolve) => {
                releaseOld = resolve;
              });
              turn.onText('Stale answer.');
            } else turn.onText('Fresh answer.');
          },
          close() {},
        };
      },
    },
  });
  await bridge.start('offer');
  bridge.receive({ type: 'session.ready' });
  const live = Provider.sockets.find((s) => s.url.endsWith('/attach')),
    asr = Provider.sockets.find((s) => s !== live);
  const utterance = (id, text) => {
    live.message({ type: 'session.input_audio.append', audio: pcm(100).toString('base64') });
    asr.message({ type: 'input_audio_buffer.committed', item_id: id });
    asr.message({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: text });
  };
  utterance('one', 'first');
  await tick();
  utterance('two', 'second');
  assert.equal(turns[0].signal.aborted, true);
  releaseOld();
  await tick();
  assert.deepEqual(
    turns.map((t) => t.text),
    ['first', 'second'],
  );
  assert.equal(live.sent.filter((m) => m.content?.includes('<say>Stale')).length, 0);
  assert.equal(live.sent.filter((m) => m.content?.includes('<say>Fresh answer.</say>')).length, 1);
  await bridge.close();
});
test('cancelling provider setup closes a late session and the runtime without starting ASR', async () => {
  Provider.sockets = [];
  let finishFetch,
    closed = 0;
  const controller = new AbortController();
  const bridge = createVoiceBridge({
    apiKey: 'private',
    userID: 'u',
    signal: controller.signal,
    emit() {},
    WebSocketImpl: Provider,
    fetch: () =>
      new Promise((resolve) => {
        finishFetch = resolve;
      }),
    runtime: {
      id: 'test',
      async open() {
        return {
          async launch() {},
          async respond() {},
          close() {
            closed++;
          },
        };
      },
    },
  });
  const opening = bridge.start('offer');
  await tick();
  controller.abort();
  finishFetch(Response.json({ session: { id: 'late' }, transport: { sdp: 'answer' } }));
  await assert.rejects(opening, /could not start/);
  await tick();
  assert.equal(closed, 1);
  assert.equal(Provider.sockets.length, 1);
  assert.equal(Provider.sockets[0].readyState, 3);
});

test('authored speech traces speak their words without SSML or embedded audio', async () => {
  const runtime = voiceflowVoiceRuntime({
    apiKey: 'key',
    projectID: 'p',
    fetch: async (url) =>
      url.endsWith('/session')
        ? Response.json({ sessionKey: 'key' })
        : new Response(
            'event: trace\ndata: {"type":"speak","payload":{"message":"<speak>Hello <audio src=\\"clip.wav\\">clip</audio>world.</speak>"}}\n\nevent: end\ndata: {}\n\n',
          ),
  });
  const signal = new AbortController().signal,
    session = await runtime.open({ userID: 'u', signal }),
    text = [];
  await session.launch({ signal, onText: (chunk) => text.push(chunk) });
  assert.deepEqual(text, ['Hello world.']);
  await session.close();
});
