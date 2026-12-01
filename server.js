const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// In-memory rooms map: roomId -> Room object
const rooms = new Map();

function buildIceServers() {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' },
  ];

  if (process.env.TURN_URL) {
    const turnEntry = { urls: process.env.TURN_URL };
    if (process.env.TURN_USER) turnEntry.username = process.env.TURN_USER;
    if (process.env.TURN_PASS) turnEntry.credential = process.env.TURN_PASS;
    iceServers.push(turnEntry);
  }

  return iceServers;
}

function sanitizeRoomId(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);
}

function sanitizeName(raw) {
  const cleaned = String(raw || '').trim().slice(0, 28);
  return cleaned || 'Guest';
}

function getOrCreateRoom(roomId) {
  let room = rooms.get(roomId);
  if (!room) {
    room = {
      id: roomId,
      createdAt: Date.now(),
      peers: new Map(), // peerId -> { id, name, ws, isHost, micEnabled, isSpeaking }
      hostId: null,
      allowGuestControl: false,
      movie: {
        mode: 'none', // 'none' | 'screenshare' | 'url' | 'youtube' | 'local-stream'
        url: '',
        title: '',
        playing: false,
        currentTime: 0,
        playbackRate: 1,
        updatedAt: Date.now(),
        sharerId: null,
      },
      chatHistory: [],
    };
    rooms.set(roomId, room);
  }
  return room;
}

function getEffectiveMovieState(movie) {
  let effectiveTime = movie.currentTime || 0;
  if (movie.playing && (movie.mode === 'url' || movie.mode === 'youtube')) {
    const elapsed = Math.max(0, (Date.now() - movie.updatedAt) / 1000);
    effectiveTime += elapsed * (movie.playbackRate || 1);
  }
  return {
    ...movie,
    currentTime: effectiveTime,
    serverTime: Date.now(),
  };
}

function serializePeers(room) {
  return Array.from(room.peers.values()).map((p) => ({
    id: p.id,
    name: p.name,
    isHost: p.id === room.hostId,
    micEnabled: p.micEnabled,
    isSpeaking: p.isSpeaking,
  }));
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcast(room, payload, excludePeerId = null) {
  const data = JSON.stringify(payload);
  for (const [peerId, peer] of room.peers.entries()) {
    if (peerId !== excludePeerId && peer.ws.readyState === WebSocket.OPEN) {
      peer.ws.send(data);
    }
  }
}

function addSystemMessage(room, text) {
  const msg = {
    id: crypto.randomUUID(),
    type: 'system',
    text,
    timestamp: Date.now(),
  };
  room.chatHistory.push(msg);
  if (room.chatHistory.length > 60) room.chatHistory.shift();
  broadcast(room, { type: 'chat-message', message: msg });
}

function serveStaticFile(reqPath, res) {
  let targetPath = reqPath === '/' ? '/index.html' : reqPath;
  targetPath = targetPath.split('?')[0];
  const resolved = path.normalize(path.join(PUBLIC_DIR, targetPath));

  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  fs.readFile(resolved, (err, content) => {
    if (err) {
      // Fallback to index.html for unknown routes so ?room= links work cleanly
      if (err.code === 'ENOENT' && !path.extname(resolved)) {
        fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (fallbackErr, html) => {
          if (fallbackErr) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not found');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
        });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (reqUrl.pathname === '/api/config') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        iceServers: buildIceServers(),
        serverTime: Date.now(),
      })
    );
    return;
  }

  if (reqUrl.pathname.startsWith('/api/room/')) {
    const roomId = sanitizeRoomId(reqUrl.pathname.slice('/api/room/'.length));
    const room = rooms.get(roomId);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        exists: Boolean(room),
        roomId,
        peerCount: room ? room.peers.size : 0,
        movieMode: room ? room.movie.mode : 'none',
        movieTitle: room ? room.movie.title : '',
      })
    );
    return;
  }

  if (reqUrl.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }

  serveStaticFile(reqUrl.pathname, res);
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  const peerId = crypto.randomUUID().slice(0, 12);
  let currentRoomId = null;
  ws.isAlive = true;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (!data || typeof data.type !== 'string') return;

    if (data.type === 'join-room') {
      const roomId = sanitizeRoomId(data.roomId);
      if (!roomId) {
        sendJson(ws, { type: 'error', message: 'Invalid room code.' });
        return;
      }

      const name = sanitizeName(data.name);
      const room = getOrCreateRoom(roomId);
      currentRoomId = roomId;

      if (!room.hostId || !room.peers.has(room.hostId)) {
        room.hostId = peerId;
      }

      const peer = {
        id: peerId,
        name,
        ws,
        micEnabled: Boolean(data.micEnabled),
        isSpeaking: false,
      };
      room.peers.set(peerId, peer);

      // Send full snapshot to the newly joined peer
      sendJson(ws, {
        type: 'room-joined',
        peerId,
        roomId,
        hostId: room.hostId,
        allowGuestControl: room.allowGuestControl,
        peers: serializePeers(room),
        movie: getEffectiveMovieState(room.movie),
        chatHistory: room.chatHistory,
      });

      // Notify existing peers
      broadcast(
        room,
        {
          type: 'peer-joined',
          peer: {
            id: peer.id,
            name: peer.name,
            isHost: peer.id === room.hostId,
            micEnabled: peer.micEnabled,
            isSpeaking: peer.isSpeaking,
          },
          peers: serializePeers(room),
          hostId: room.hostId,
        },
        peerId
      );

      addSystemMessage(room, `${name} joined the theater.`);
      return;
    }

    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const sender = room.peers.get(peerId);
    if (!sender) return;

    const canControlMovie =
      peerId === room.hostId ||
      room.allowGuestControl ||
      peerId === room.movie.sharerId;

    switch (data.type) {
      case 'rtc-signal': {
        const target = room.peers.get(data.to);
        if (!target) return;
        sendJson(target.ws, {
          type: 'rtc-signal',
          from: peerId,
          channel: data.channel === 'movie' ? 'movie' : 'voice',
          description: data.description || null,
          candidate: data.candidate || null,
        });
        break;
      }

      case 'request-movie-stream': {
        // Late joiner asks active sharer to send a WebRTC movie offer
        if (room.movie.sharerId && room.movie.sharerId !== peerId) {
          const sharer = room.peers.get(room.movie.sharerId);
          if (sharer) {
            sendJson(sharer.ws, {
              type: 'viewer-needs-movie-stream',
              viewerId: peerId,
            });
          }
        }
        break;
      }

      case 'movie-set-source': {
        if (!canControlMovie && data.mode !== 'screenshare' && data.mode !== 'local-stream') {
          sendJson(ws, { type: 'error', message: 'Only the host can change the movie right now.' });
          return;
        }
        const mode = ['none', 'screenshare', 'url', 'youtube', 'local-stream'].includes(data.mode)
          ? data.mode
          : 'none';

        room.movie = {
          mode,
          url: String(data.url || '').slice(0, 2048),
          title: String(data.title || '').slice(0, 120),
          playing: Boolean(data.playing),
          currentTime: Number(data.currentTime) || 0,
          playbackRate: Number(data.playbackRate) || 1,
          updatedAt: Date.now(),
          sharerId:
            mode === 'screenshare' || mode === 'local-stream' ? peerId : null,
        };

        broadcast(room, {
          type: 'movie-state',
          movie: getEffectiveMovieState(room.movie),
          actorId: peerId,
          actorName: sender.name,
        });

        if (mode === 'screenshare') {
          addSystemMessage(room, `${sender.name} started streaming a browser tab / screen.`);
        } else if (mode === 'local-stream') {
          addSystemMessage(room, `${sender.name} started streaming "${room.movie.title || 'a movie'}".`);
        } else if (mode === 'url' || mode === 'youtube') {
          addSystemMessage(room, `${sender.name} loaded "${room.movie.title || 'a video'}" in synced playback.`);
        } else {
          addSystemMessage(room, `${sender.name} ended the movie stream.`);
        }
        break;
      }

      case 'movie-sync': {
        if (!canControlMovie) return;
        if (typeof data.playing === 'boolean') room.movie.playing = data.playing;
        if (typeof data.currentTime === 'number' && Number.isFinite(data.currentTime)) {
          room.movie.currentTime = Math.max(0, data.currentTime);
        }
        if (typeof data.playbackRate === 'number' && data.playbackRate > 0) {
          room.movie.playbackRate = data.playbackRate;
        }
        room.movie.updatedAt = Date.now();

        broadcast(
          room,
          {
            type: 'movie-sync',
            movie: getEffectiveMovieState(room.movie),
            actorId: peerId,
            actorName: sender.name,
            action: data.action || 'sync',
          },
          peerId
        );
        break;
      }

      case 'room-settings': {
        if (peerId !== room.hostId) return;
        if (typeof data.allowGuestControl === 'boolean') {
          room.allowGuestControl = data.allowGuestControl;
          broadcast(room, {
            type: 'room-settings',
            allowGuestControl: room.allowGuestControl,
          });
          addSystemMessage(
            room,
            room.allowGuestControl
              ? 'Host enabled playback controls for everyone.'
              : 'Host restricted playback controls to Host only.'
          );
        }
        break;
      }

      case 'voice-state': {
        if (typeof data.micEnabled === 'boolean') sender.micEnabled = data.micEnabled;
        if (typeof data.isSpeaking === 'boolean') sender.isSpeaking = data.isSpeaking;
        broadcast(room, {
          type: 'peer-voice-state',
          peerId,
          micEnabled: sender.micEnabled,
          isSpeaking: sender.isSpeaking,
        });
        break;
      }

      case 'chat-message': {
        const text = String(data.text || '').trim().slice(0, 1000);
        if (!text) return;
        const msg = {
          id: crypto.randomUUID(),
          type: 'user',
          senderId: peerId,
          senderName: sender.name,
          isHost: peerId === room.hostId,
          text,
          timestamp: Date.now(),
        };
        room.chatHistory.push(msg);
        if (room.chatHistory.length > 60) room.chatHistory.shift();
        broadcast(room, { type: 'chat-message', message: msg });
        break;
      }

      case 'reaction': {
        const emoji = String(data.emoji || '').slice(0, 8);
        if (!emoji) return;
        broadcast(room, {
          type: 'reaction',
          peerId,
          senderName: sender.name,
          emoji,
        });
        break;
      }

      case 'ping-sync': {
        sendJson(ws, {
          type: 'pong-sync',
          clientTime: data.clientTime,
          serverTime: Date.now(),
        });
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const leavingPeer = room.peers.get(peerId);
    room.peers.delete(peerId);

    if (room.peers.size === 0) {
      rooms.delete(currentRoomId);
      return;
    }

    // If sharer left, clear active stream
    if (room.movie.sharerId === peerId) {
      room.movie = {
        mode: 'none',
        url: '',
        title: '',
        playing: false,
        currentTime: 0,
        playbackRate: 1,
        updatedAt: Date.now(),
        sharerId: null,
      };
      broadcast(room, {
        type: 'movie-state',
        movie: getEffectiveMovieState(room.movie),
        actorId: peerId,
        actorName: leavingPeer ? leavingPeer.name : 'Sharer',
      });
    }

    // Reassign host if host left
    let newHostName = null;
    if (room.hostId === peerId) {
      const nextPeer = room.peers.values().next().value;
      room.hostId = nextPeer ? nextPeer.id : null;
      newHostName = nextPeer ? nextPeer.name : null;
    }

    broadcast(room, {
      type: 'peer-left',
      peerId,
      hostId: room.hostId,
      peers: serializePeers(room),
    });

    if (leavingPeer) {
      addSystemMessage(room, `${leavingPeer.name} left the theater.`);
    }
    if (newHostName) {
      addSystemMessage(room, `${newHostName} is now the Host.`);
    }
  });
});

// Keep-alive heartbeat every 25 seconds
const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, 25000);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`CineSync Watch Party running at http://localhost:${PORT}`);
});
