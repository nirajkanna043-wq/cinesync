const assert = require('assert');
const { spawn } = require('child_process');
const { WebSocket } = require('ws');

const TEST_PORT = 3456;
const BASE_HTTP = `http://127.0.0.1:${TEST_PORT}`;
const BASE_WS = `ws://127.0.0.1:${TEST_PORT}`;

function waitForMessage(ws, predicate, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    function onMessage(raw) {
      const msg = JSON.parse(raw.toString());
      if (predicate(msg)) {
        cleanup();
        resolve(msg);
      }
    }

    function cleanup() {
      clearTimeout(timer);
      ws.off('message', onMessage);
    }

    ws.on('message', onMessage);
  });
}

function connectWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(BASE_WS);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

async function runTests() {
  const srv = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(TEST_PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Server start timeout')), 4000);
    srv.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('running at')) {
        clearTimeout(timer);
        resolve();
      }
    });
    srv.stderr.on('data', (chunk) => {
      console.error('Server stderr:', chunk.toString());
    });
  });

  try {
    // 1. Check HTTP endpoints & static files
    const healthRes = await fetch(`${BASE_HTTP}/api/health`);
    assert.strictEqual(healthRes.status, 200);
    const health = await healthRes.json();
    assert.strictEqual(health.ok, true);

    const cfgRes = await fetch(`${BASE_HTTP}/api/config`);
    assert.strictEqual(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.ok(Array.isArray(cfg.iceServers) && cfg.iceServers.length >= 1);

    const htmlRes = await fetch(`${BASE_HTTP}/`);
    assert.strictEqual(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('CineSync'));

    // 2. Two peers join same room
    const ws1 = await connectWs();
    const ws2 = await connectWs();

    const join1Promise = waitForMessage(ws1, (m) => m.type === 'room-joined');
    ws1.send(JSON.stringify({ type: 'join-room', roomId: 'TEST-ROOM', name: 'Alice' }));
    const join1 = await join1Promise;
    assert.strictEqual(join1.roomId, 'TEST-ROOM');
    assert.strictEqual(join1.hostId, join1.peerId);
    assert.strictEqual(join1.peers.length, 1);

    const peerJoinedOn1 = waitForMessage(ws1, (m) => m.type === 'peer-joined');
    const join2Promise = waitForMessage(ws2, (m) => m.type === 'room-joined');
    ws2.send(JSON.stringify({ type: 'join-room', roomId: 'TEST-ROOM', name: 'Bob' }));
    const [join2, pJoined] = await Promise.all([join2Promise, peerJoinedOn1]);
    assert.strictEqual(join2.peers.length, 2);
    assert.strictEqual(pJoined.peer.name, 'Bob');

    // 3. Room API reports 2 peers
    const roomRes = await fetch(`${BASE_HTTP}/api/room/TEST-ROOM`);
    const roomInfo = await roomRes.json();
    assert.strictEqual(roomInfo.exists, true);
    assert.strictEqual(roomInfo.peerCount, 2);

    // 4. WebRTC signaling on separate voice & movie channels
    const voiceSigPromise = waitForMessage(
      ws2,
      (m) => m.type === 'rtc-signal' && m.channel === 'voice'
    );
    ws1.send(
      JSON.stringify({
        type: 'rtc-signal',
        to: join2.peerId,
        channel: 'voice',
        description: { type: 'offer', sdp: 'fake-voice-sdp' },
      })
    );
    const voiceSig = await voiceSigPromise;
    assert.strictEqual(voiceSig.from, join1.peerId);
    assert.strictEqual(voiceSig.description.sdp, 'fake-voice-sdp');

    // 5. Host starts screenshare movie source & Bob gets notified
    const movieStateOn2 = waitForMessage(ws2, (m) => m.type === 'movie-state');
    ws1.send(
      JSON.stringify({
        type: 'movie-set-source',
        mode: 'screenshare',
        title: 'Other Website Movie Tab',
        playing: true,
      })
    );
    const mvState = await movieStateOn2;
    assert.strictEqual(mvState.movie.mode, 'screenshare');
    assert.strictEqual(mvState.movie.sharerId, join1.peerId);

    // 6. Text chat broadcast
    const chatOn2 = waitForMessage(
      ws2,
      (m) => m.type === 'chat-message' && m.message.type === 'user'
    );
    ws1.send(JSON.stringify({ type: 'chat-message', text: 'Can you hear me clearly?' }));
    const chatMsg = await chatOn2;
    assert.strictEqual(chatMsg.message.text, 'Can you hear me clearly?');
    assert.strictEqual(chatMsg.message.isHost, true);

    // 7. Movie URL sync
    const syncOn2 = waitForMessage(ws2, (m) => m.type === 'movie-sync');
    ws1.send(
      JSON.stringify({
        type: 'movie-set-source',
        mode: 'url',
        url: 'https://example.com/movie.mp4',
        title: 'Test Movie',
        playing: true,
        currentTime: 10,
      })
    );
    ws1.send(
      JSON.stringify({
        type: 'movie-sync',
        playing: false,
        currentTime: 42.5,
        action: 'pause',
      })
    );
    const syncMsg = await syncOn2;
    assert.strictEqual(syncMsg.movie.playing, false);
    assert.strictEqual(syncMsg.movie.currentTime, 42.5);

    // 8. Host disconnect promotes Bob
    const peerLeftOn2 = waitForMessage(ws2, (m) => m.type === 'peer-left');
    ws1.close();
    const leftMsg = await peerLeftOn2;
    assert.strictEqual(leftMsg.hostId, join2.peerId);

    ws2.close();
    console.log('ALL CINESYNC INTEGRATION TESTS PASSED!');
  } finally {
    srv.kill();
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
