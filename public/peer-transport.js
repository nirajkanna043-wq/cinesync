(function () {
  function sanitizeRoomSlug(roomId) {
    return String(roomId || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '')
      .slice(0, 24);
  }

  function makeHostPeerId(roomId) {
    return `cinesync-v1-${sanitizeRoomSlug(roomId)}`;
  }

  function randomId() {
    if (window.crypto && crypto.randomUUID) {
      return crypto.randomUUID().slice(0, 12);
    }
    return Math.random().toString(36).slice(2, 14);
  }

  class PeerRoomTransport {
    constructor({ roomId, preferCreate = false, iceServers = [] }) {
      this.OPEN = 1;
      this.CLOSED = 3;
      this.readyState = 0;

      this.roomId = String(roomId || '').toUpperCase();
      this.hostPeerId = makeHostPeerId(this.roomId);
      this.preferCreate = Boolean(preferCreate);
      this.iceServers = iceServers;

      this.peer = null;
      this.isHub = false;
      this.guestConn = null;
      this.hubConns = new Map(); // peerId -> DataConnection

      // Host hub state (mirrors server.js)
      this.hubState = null;

      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;

      this._start();
    }

    _start() {
      if (typeof window.Peer !== 'function') {
        setTimeout(() => {
          if (this.onerror) this.onerror(new Error('PeerJS library not loaded'));
        }, 0);
        return;
      }

      if (this.preferCreate) {
        this._startAsHub();
      } else {
        this._startAsGuest();
      }
    }

    _peerConfig() {
      return {
        debug: 0,
        config: {
          iceServers:
            this.iceServers && this.iceServers.length > 0
              ? this.iceServers
              : [{ urls: 'stun:stun.l.google.com:19302' }],
        },
      };
    }

    _startAsHub() {
      const peer = new window.Peer(this.hostPeerId, this._peerConfig());
      this.peer = peer;

      peer.on('open', () => {
        this.isHub = true;
        this.readyState = this.OPEN;
        const hostId = randomId();
        this.hubState = {
          roomId: this.roomId,
          hostId,
          allowGuestControl: false,
          peers: new Map(), // peerId -> { id, name, micEnabled, isSpeaking, isLocal }
          movie: {
            mode: 'none',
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

        peer.on('connection', (conn) => this._handleIncomingGuestConn(conn));

        if (this.onopen) this.onopen();
      });

      peer.on('error', (err) => {
        if (err && err.type === 'unavailable-id' && !this.isHub) {
          // Room already exists — fall back to joining as guest
          try { peer.destroy(); } catch {}
          this._startAsGuest();
          return;
        }
        if (this.onerror) this.onerror(err);
      });
    }

    _startAsGuest() {
      const peer = new window.Peer(undefined, this._peerConfig());
      this.peer = peer;

      peer.on('open', () => {
        const conn = peer.connect(this.hostPeerId, {
          reliable: true,
          serialization: 'json',
        });
        this.guestConn = conn;

        const connectTimeout = setTimeout(() => {
          if (this.readyState !== this.OPEN) {
            if (this.onerror) {
              this.onerror(new Error('Room not found or host is offline.'));
            }
          }
        }, 9000);

        conn.on('open', () => {
          clearTimeout(connectTimeout);
          this.readyState = this.OPEN;
          if (this.onopen) this.onopen();
        });

        conn.on('data', (raw) => {
          const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
          if (this.onmessage) this.onmessage({ data: text });
        });

        conn.on('close', () => {
          clearTimeout(connectTimeout);
          this.readyState = this.CLOSED;
          if (this.onclose) this.onclose();
        });

        conn.on('error', (err) => {
          clearTimeout(connectTimeout);
          if (this.onerror) this.onerror(err);
        });
      });

      peer.on('error', (err) => {
        if (this.onerror) this.onerror(err);
      });
    }

    _handleIncomingGuestConn(conn) {
      const guestId = randomId();
      conn.on('data', (raw) => {
        let msg;
        try {
          msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch {
          return;
        }
        this._processHubMessage(guestId, conn, msg);
      });

      conn.on('close', () => {
        this.hubConns.delete(guestId);
        this._handleHubDisconnect(guestId);
      });
    }

    _deliverToLocal(payload) {
      if (this.onmessage) {
        this.onmessage({ data: JSON.stringify(payload) });
      }
    }

    _sendToPeer(peerId, payload) {
      if (!this.hubState) return;
      if (peerId === this.hubState.hostId) {
        this._deliverToLocal(payload);
        return;
      }
      const conn = this.hubConns.get(peerId);
      if (conn && conn.open) {
        conn.send(payload);
      }
    }

    _broadcastHub(payload, excludePeerId = null) {
      if (!this.hubState) return;
      if (this.hubState.hostId !== excludePeerId) {
        this._deliverToLocal(payload);
      }
      for (const [pid, conn] of this.hubConns.entries()) {
        if (pid !== excludePeerId && conn.open) {
          conn.send(payload);
        }
      }
    }

    _serializeHubPeers() {
      return Array.from(this.hubState.peers.values()).map((p) => ({
        id: p.id,
        name: p.name,
        isHost: p.id === this.hubState.hostId,
        micEnabled: p.micEnabled,
        isSpeaking: p.isSpeaking,
      }));
    }

    _effectiveMovieState() {
      const m = this.hubState.movie;
      let t = m.currentTime || 0;
      if (m.playing && (m.mode === 'url' || m.mode === 'youtube')) {
        t += Math.max(0, (Date.now() - m.updatedAt) / 1000) * (m.playbackRate || 1);
      }
      return { ...m, currentTime: t, serverTime: Date.now() };
    }

    _addHubSystemMsg(text) {
      const msg = {
        id: randomId(),
        type: 'system',
        text,
        timestamp: Date.now(),
      };
      this.hubState.chatHistory.push(msg);
      if (this.hubState.chatHistory.length > 60) this.hubState.chatHistory.shift();
      this._broadcastHub({ type: 'chat-message', message: msg });
    }

    _handleHubDisconnect(peerId) {
      if (!this.hubState) return;
      const leaving = this.hubState.peers.get(peerId);
      if (!leaving) return;
      this.hubState.peers.delete(peerId);

      if (this.hubState.movie.sharerId === peerId) {
        this.hubState.movie = {
          mode: 'none',
          url: '',
          title: '',
          playing: false,
          currentTime: 0,
          playbackRate: 1,
          updatedAt: Date.now(),
          sharerId: null,
        };
        this._broadcastHub({
          type: 'movie-state',
          movie: this._effectiveMovieState(),
          actorId: peerId,
          actorName: leaving.name,
        });
      }

      this._broadcastHub({
        type: 'peer-left',
        peerId,
        hostId: this.hubState.hostId,
        peers: this._serializeHubPeers(),
      });
      this._addHubSystemMsg(`${leaving.name} left the theater.`);
    }

    _processHubMessage(senderId, conn, data) {
      if (!data || typeof data.type !== 'string' || !this.hubState) return;
      const st = this.hubState;

      if (data.type === 'join-room') {
        const name = String(data.name || 'Guest').trim().slice(0, 28) || 'Guest';
        if (conn) this.hubConns.set(senderId, conn);

        const peerObj = {
          id: senderId,
          name,
          micEnabled: Boolean(data.micEnabled),
          isSpeaking: false,
        };
        st.peers.set(senderId, peerObj);

        this._sendToPeer(senderId, {
          type: 'room-joined',
          peerId: senderId,
          roomId: st.roomId,
          hostId: st.hostId,
          allowGuestControl: st.allowGuestControl,
          peers: this._serializeHubPeers(),
          movie: this._effectiveMovieState(),
          chatHistory: st.chatHistory,
        });

        this._broadcastHub(
          {
            type: 'peer-joined',
            peer: {
              id: peerObj.id,
              name: peerObj.name,
              isHost: peerObj.id === st.hostId,
              micEnabled: peerObj.micEnabled,
              isSpeaking: peerObj.isSpeaking,
            },
            peers: this._serializeHubPeers(),
            hostId: st.hostId,
          },
          senderId
        );

        this._addHubSystemMsg(`${name} joined the theater.`);
        return;
      }

      const sender = st.peers.get(senderId);
      if (!sender) return;
      const canControl =
        senderId === st.hostId || st.allowGuestControl || senderId === st.movie.sharerId;

      switch (data.type) {
        case 'rtc-signal':
          this._sendToPeer(data.to, {
            type: 'rtc-signal',
            from: senderId,
            channel: data.channel === 'movie' ? 'movie' : 'voice',
            description: data.description || null,
            candidate: data.candidate || null,
          });
          break;

        case 'request-movie-stream':
          if (st.movie.sharerId && st.movie.sharerId !== senderId) {
            this._sendToPeer(st.movie.sharerId, {
              type: 'viewer-needs-movie-stream',
              viewerId: senderId,
            });
          }
          break;

        case 'movie-set-source': {
          if (!canControl && data.mode !== 'screenshare' && data.mode !== 'local-stream') {
            this._sendToPeer(senderId, {
              type: 'error',
              message: 'Only the host can change the movie right now.',
            });
            return;
          }
          const mode = ['none', 'screenshare', 'url', 'youtube', 'local-stream'].includes(data.mode)
            ? data.mode
            : 'none';
          st.movie = {
            mode,
            url: String(data.url || '').slice(0, 2048),
            title: String(data.title || '').slice(0, 120),
            playing: Boolean(data.playing),
            currentTime: Number(data.currentTime) || 0,
            playbackRate: Number(data.playbackRate) || 1,
            updatedAt: Date.now(),
            sharerId: mode === 'screenshare' || mode === 'local-stream' ? senderId : null,
          };
          this._broadcastHub({
            type: 'movie-state',
            movie: this._effectiveMovieState(),
            actorId: senderId,
            actorName: sender.name,
          });
          if (mode === 'screenshare') {
            this._addHubSystemMsg(`${sender.name} started streaming a browser tab / screen.`);
          } else if (mode === 'local-stream') {
            this._addHubSystemMsg(`${sender.name} started streaming "${st.movie.title || 'a movie'}".`);
          } else if (mode === 'url' || mode === 'youtube') {
            this._addHubSystemMsg(`${sender.name} loaded "${st.movie.title || 'a video'}" in synced playback.`);
          } else {
            this._addHubSystemMsg(`${sender.name} ended the movie stream.`);
          }
          break;
        }

        case 'movie-sync':
          if (!canControl) return;
          if (typeof data.playing === 'boolean') st.movie.playing = data.playing;
          if (typeof data.currentTime === 'number' && Number.isFinite(data.currentTime)) {
            st.movie.currentTime = Math.max(0, data.currentTime);
          }
          if (typeof data.playbackRate === 'number' && data.playbackRate > 0) {
            st.movie.playbackRate = data.playbackRate;
          }
          st.movie.updatedAt = Date.now();
          this._broadcastHub(
            {
              type: 'movie-sync',
              movie: this._effectiveMovieState(),
              actorId: senderId,
              actorName: sender.name,
              action: data.action || 'sync',
            },
            senderId
          );
          break;

        case 'room-settings':
          if (senderId !== st.hostId) return;
          if (typeof data.allowGuestControl === 'boolean') {
            st.allowGuestControl = data.allowGuestControl;
            this._broadcastHub({
              type: 'room-settings',
              allowGuestControl: st.allowGuestControl,
            });
          }
          break;

        case 'voice-state':
          if (typeof data.micEnabled === 'boolean') sender.micEnabled = data.micEnabled;
          if (typeof data.isSpeaking === 'boolean') sender.isSpeaking = data.isSpeaking;
          this._broadcastHub({
            type: 'peer-voice-state',
            peerId: senderId,
            micEnabled: sender.micEnabled,
            isSpeaking: sender.isSpeaking,
          });
          break;

        case 'chat-message': {
          const text = String(data.text || '').trim().slice(0, 1000);
          if (!text) return;
          const msg = {
            id: randomId(),
            type: 'user',
            senderId,
            senderName: sender.name,
            isHost: senderId === st.hostId,
            text,
            timestamp: Date.now(),
          };
          st.chatHistory.push(msg);
          if (st.chatHistory.length > 60) st.chatHistory.shift();
          this._broadcastHub({ type: 'chat-message', message: msg });
          break;
        }

        case 'reaction': {
          const emoji = String(data.emoji || '').slice(0, 8);
          if (!emoji) return;
          this._broadcastHub({
            type: 'reaction',
            peerId: senderId,
            senderName: sender.name,
            emoji,
          });
          break;
        }

        default:
          break;
      }
    }

    send(raw) {
      if (this.readyState !== this.OPEN) return;
      const msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (this.isHub) {
        this._processHubMessage(this.hubState.hostId, null, msg);
      } else if (this.guestConn && this.guestConn.open) {
        this.guestConn.send(msg);
      }
    }

    close() {
      this.readyState = this.CLOSED;
      for (const conn of this.hubConns.values()) {
        try { conn.close(); } catch {}
      }
      this.hubConns.clear();
      if (this.guestConn) {
        try { this.guestConn.close(); } catch {}
      }
      if (this.peer) {
        try { this.peer.destroy(); } catch {}
      }
    }
  }

  window.PeerRoomTransport = PeerRoomTransport;
})();
