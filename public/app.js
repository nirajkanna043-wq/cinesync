(function () {
  const QUALITY_PRESETS = {
    '2160p': { label: '4K 2160p', width: 3840, height: 2160, fps: 60, bitrate: 20_000_000 },
    '1440p': { label: '1440p QHD', width: 2560, height: 1440, fps: 60, bitrate: 12_000_000 },
    '1080p': { label: '1080p HD', width: 1920, height: 1080, fps: 60, bitrate: 6_500_000 },
    '720p': { label: '720p', width: 1280, height: 720, fps: 30, bitrate: 2_500_000 },
  };

  const state = {
    ws: null,
    peerId: null,
    roomId: null,
    hostId: null,
    allowGuestControl: false,
    myName: '',
    peers: [],
    streamQuality: '2160p',
    movie: {
      mode: 'none',
      url: '',
      title: '',
      playing: false,
      currentTime: 0,
      playbackRate: 1,
      sharerId: null,
    },
    movieVolume: 1.0,
    movieMuted: false,
    micEnabled: false,
    pttMode: false,
    pttPressed: false,
    sidebarOpen: true,
    unreadCount: 0,
    localCaptureStream: null,
    localObjectUrl: null,
    hlsInstance: null,
    ytPlayer: null,
    ytApiReady: false,
    ytReady: false,
    suppressPlayerEvents: false,
    peerSettings: new Map(), // peerId -> { gain: 100, muted: false }
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  const el = {
    lobbyView: $('lobbyView'),
    theaterView: $('theaterView'),
    displayNameInput: $('displayNameInput'),
    createRoomInput: $('createRoomInput'),
    joinRoomInput: $('joinRoomInput'),
    createRoomBtn: $('createRoomBtn'),
    joinRoomBtn: $('joinRoomBtn'),
    lobbyError: $('lobbyError'),

    roomCodeDisplay: $('roomCodeDisplay'),
    copyInviteBtn: $('copyInviteBtn'),
    remoteHelpBtn: $('remoteHelpBtn'),
    leaveRoomBtn: $('leaveRoomBtn'),

    movieMuteBtn: $('movieMuteBtn'),
    movieVolumeSlider: $('movieVolumeSlider'),
    movieVolValue: $('movieVolValue'),
    voiceOutputMuteBtn: $('voiceOutputMuteBtn'),
    voiceVolumeSlider: $('voiceVolumeSlider'),
    voiceVolValue: $('voiceVolValue'),

    micToggleBtn: $('micToggleBtn'),
    micBtnLabel: $('micBtnLabel'),
    pttModeBtn: $('pttModeBtn'),
    pttBanner: $('pttBanner'),
    pttHoldBtn: $('pttHoldBtn'),
    changeMovieBtn: $('changeMovieBtn'),
    toggleSidebarBtn: $('toggleSidebarBtn'),
    unreadBadge: $('unreadBadge'),

    audioUnlockBanner: $('audioUnlockBanner'),
    unlockAudioBtn: $('unlockAudioBtn'),
    noAudioWarningBanner: $('noAudioWarningBanner'),
    reshareWithAudioBtn: $('reshareWithAudioBtn'),
    stageSection: $('stageSection'),
    videoStage: $('videoStage'),
    movieVideo: $('movieVideo'),
    youtubeContainer: $('youtubeContainer'),
    audioOnlyStage: $('audioOnlyStage'),
    audioOnlyTitle: $('audioOnlyTitle'),
    floatingReactions: $('floatingReactions'),
    stageEmptyOverlay: $('stageEmptyOverlay'),
    emptyStageHeading: $('emptyStageHeading'),
    emptyStageSubtext: $('emptyStageSubtext'),
    sharerNotice: $('sharerNotice'),
    sharerSubNotice: $('sharerSubNotice'),
    stopShareBtn: $('stopShareBtn'),

    streamQualitySelect: $('streamQualitySelect'),
    liveQualitySelect: $('liveQualitySelect'),
    streamTelemetryBadge: $('streamTelemetryBadge'),

    pickTabShareBtn: $('pickTabShareBtn'),
    pickUrlBtn: $('pickUrlBtn'),
    pickLocalFileBtn: $('pickLocalFileBtn'),
    localFileInput: $('localFileInput'),

    playPauseBtn: $('playPauseBtn'),
    playIcon: $('playIcon'),
    pauseIcon: $('pauseIcon'),
    movieModeBadge: $('movieModeBadge'),
    movieTitleLabel: $('movieTitleLabel'),
    currentTimeLabel: $('currentTimeLabel'),
    seekSlider: $('seekSlider'),
    durationLabel: $('durationLabel'),
    guestControlWrap: $('guestControlWrap'),
    guestControlCheckbox: $('guestControlCheckbox'),
    fullscreenBtn: $('fullscreenBtn'),

    sidebar: $('sidebar'),
    peerCount: $('peerCount'),
    peersList: $('peersList'),
    chatMessages: $('chatMessages'),
    chatForm: $('chatForm'),
    chatInput: $('chatInput'),

    sourceModal: $('sourceModal'),
    closeSourceModalBtn: $('closeSourceModalBtn'),
    modalTabShareBtn: $('modalTabShareBtn'),
    modalLocalFileBtn: $('modalLocalFileBtn'),
    urlSourceForm: $('urlSourceForm'),
    movieUrlInput: $('movieUrlInput'),
    movieTitleInput: $('movieTitleInput'),

    remoteModal: $('remoteModal'),
    closeRemoteModalBtn: $('closeRemoteModalBtn'),
    toastContainer: $('toastContainer'),
  };

  // Audio & WebRTC instances
  const audioEngine = new window.VoiceAudioEngine();
  const webrtc = new window.WebRTCManager({
    sendSignal: (payload) => sendWs(payload),
    onRemoteVoiceStream: (peerId, stream) => {
      audioEngine.addRemoteVoiceStream(peerId, stream);
      const saved = state.peerSettings.get(peerId);
      if (saved) {
        audioEngine.setPeerVoiceGain(peerId, saved.gain);
        audioEngine.setPeerMuted(peerId, saved.muted);
      }
    },
    onRemoteMovieStream: (peerId, stream) => {
      if (state.movie.sharerId && peerId !== state.movie.sharerId) return;
      attachRemoteMovieStream(stream);
    },
    onMovieStreamEnded: () => {
      // Handled cleanly via movie-state from server as well
    },
  });

  audioEngine.onLocalSpeakingChange = (speaking) => {
    el.micToggleBtn.classList.toggle('speaking', speaking);
    updatePeerSpeakingUI(state.peerId, speaking);
    sendWs({ type: 'voice-state', micEnabled: state.micEnabled, isSpeaking: speaking });
  };

  audioEngine.onRemoteSpeakingChange = (peerId, speaking) => {
    updatePeerSpeakingUI(peerId, speaking);
  };

  audioEngine.onAudioContextState = (ctxState) => {
    el.audioUnlockBanner.classList.toggle('hidden', ctxState === 'running');
  };

  // Toast helper
  function showToast(message, duration = 3200) {
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    el.toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, duration);
  }

  function sendWs(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
    }
  }

  function randomRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = 'CINE-';
    for (let i = 0; i < 4; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
  }

  function extractRoomCode(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    try {
      if (trimmed.includes('://') || trimmed.includes('?room=')) {
        const parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://example.com/${trimmed}`);
        const q = parsed.searchParams.get('room');
        if (q) return q.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
      }
    } catch {}
    return trimmed.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
  }

  function isHost() {
    return Boolean(state.peerId && state.peerId === state.hostId);
  }

  function canControlMovie() {
    return isHost() || state.allowGuestControl || state.peerId === state.movie.sharerId;
  }

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) {
      return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function parseYouTubeId(url) {
    try {
      const u = new URL(url);
      if (u.hostname.includes('youtu.be')) {
        const id = u.pathname.replace('/', '').slice(0, 11);
        return id.length === 11 ? id : null;
      }
      if (u.hostname.includes('youtube.com')) {
        if (u.searchParams.get('v')) return u.searchParams.get('v').slice(0, 11);
        const parts = u.pathname.split('/').filter(Boolean);
        if ((parts[0] === 'embed' || parts[0] === 'shorts' || parts[0] === 'live') && parts[1]) {
          return parts[1].slice(0, 11);
        }
      }
    } catch {}
    return null;
  }

  // ---- LOBBY & JOIN FLOW ----
  function initFromUrl() {
    const savedName = localStorage.getItem('cinesync_name');
    if (savedName) el.displayNameInput.value = savedName;

    const params = new URLSearchParams(window.location.search);
    const roomParam = params.get('room');
    if (roomParam) {
      el.joinRoomInput.value = extractRoomCode(roomParam);
      el.displayNameInput.focus();
    }
  }

  async function enterRoom(roomId, preferCreate = false) {
    const name = el.displayNameInput.value.trim();
    if (!name) {
      showLobbyError('Please enter your display name first.');
      el.displayNameInput.focus();
      return;
    }
    const cleanRoom = extractRoomCode(roomId);
    if (!cleanRoom) {
      showLobbyError('Please enter a valid room code.');
      return;
    }

    el.lobbyError.classList.add('hidden');
    localStorage.setItem('cinesync_name', name);
    state.myName = name;

    // Unlock Web Audio on join click so incoming voices work immediately
    await audioEngine.ensureResumed();

    let iceServers = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ];
    let hasBackend = false;
    try {
      const cfgRes = await fetch('/api/config', { signal: AbortSignal.timeout(1500) });
      if (cfgRes.ok) {
        const cfg = await cfgRes.json();
        if (Array.isArray(cfg.iceServers)) {
          iceServers = cfg.iceServers;
          hasBackend = true;
        }
      }
    } catch {}

    let transport;
    if (hasBackend) {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      transport = new WebSocket(`${proto}//${window.location.host}`);
    } else if (window.PeerRoomTransport) {
      transport = new window.PeerRoomTransport({
        roomId: cleanRoom,
        preferCreate,
        iceServers,
      });
    } else {
      showLobbyError('No signaling transport available.');
      return;
    }

    state.ws = transport;

    transport.onopen = () => {
      transport.send(
        JSON.stringify({
          type: 'join-room',
          roomId: cleanRoom,
          name,
          micEnabled: false,
        })
      );
    };

    transport.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      handleServerMessage(msg, iceServers);
    };

    transport.onclose = () => {
      if (state.roomId) {
        showToast('Disconnected from room.');
      }
    };

    transport.onerror = (err) => {
      const detail = err && err.message ? err.message : 'Could not connect to room. Check the room code or ask the host to create it first.';
      showLobbyError(detail);
    };
  }

  function showLobbyError(msg) {
    el.lobbyError.textContent = msg;
    el.lobbyError.classList.remove('hidden');
  }

  function handleServerMessage(msg, iceServers) {
    switch (msg.type) {
      case 'error':
        showToast(msg.message || 'Action not allowed.');
        break;

      case 'room-joined': {
        state.peerId = msg.peerId;
        state.roomId = msg.roomId;
        state.hostId = msg.hostId;
        state.allowGuestControl = Boolean(msg.allowGuestControl);
        state.peers = msg.peers || [];

        webrtc.setIdentity(msg.peerId, iceServers);

        // Update browser URL cleanly so user can copy/refresh
        const newUrl = `${window.location.pathname}?room=${encodeURIComponent(msg.roomId)}`;
        window.history.replaceState({}, '', newUrl);

        el.roomCodeDisplay.textContent = msg.roomId;
        el.lobbyView.classList.add('hidden');
        el.theaterView.classList.remove('hidden');

        el.guestControlCheckbox.checked = state.allowGuestControl;
        updateHostUI();
        renderPeers();

        // Render chat history
        el.chatMessages.innerHTML = '';
        for (const item of msg.chatHistory || []) {
          appendChatMessage(item);
        }

        // Initiate voice mesh offers to peers already in room
        for (const p of state.peers) {
          if (p.id !== state.peerId) {
            webrtc.ensureVoiceConnection(p.id, true);
          }
        }

        // Apply room's current movie state
        applyMovieState(msg.movie, true);
        if (
          (msg.movie.mode === 'screenshare' || msg.movie.mode === 'local-stream') &&
          msg.movie.sharerId &&
          msg.movie.sharerId !== state.peerId
        ) {
          sendWs({ type: 'request-movie-stream' });
        }
        break;
      }

      case 'peer-joined': {
        state.peers = msg.peers || [];
        state.hostId = msg.hostId;
        updateHostUI();
        renderPeers();

        if (msg.peer && msg.peer.id !== state.peerId) {
          webrtc.ensureVoiceConnection(msg.peer.id, false);
          // If I am currently streaming my screen/tab or local file, send movie offer to newcomer
          if (
            (state.movie.mode === 'screenshare' || state.movie.mode === 'local-stream') &&
            state.movie.sharerId === state.peerId &&
            state.localCaptureStream
          ) {
            webrtc.sendMovieStreamToViewer(msg.peer.id);
          }
        }
        break;
      }

      case 'peer-left': {
        state.peers = msg.peers || [];
        state.hostId = msg.hostId;
        if (msg.peerId) {
          webrtc.removePeer(msg.peerId);
          audioEngine.removeRemoteVoiceStream(msg.peerId);
        }
        updateHostUI();
        renderPeers();
        break;
      }

      case 'viewer-needs-movie-stream': {
        if (
          msg.viewerId &&
          state.movie.sharerId === state.peerId &&
          state.localCaptureStream
        ) {
          webrtc.sendMovieStreamToViewer(msg.viewerId);
        }
        break;
      }

      case 'rtc-signal': {
        webrtc.handleSignal(msg);
        break;
      }

      case 'movie-state': {
        applyMovieState(msg.movie, true);
        break;
      }

      case 'movie-sync': {
        applyMovieSync(msg.movie);
        break;
      }

      case 'room-settings': {
        state.allowGuestControl = Boolean(msg.allowGuestControl);
        el.guestControlCheckbox.checked = state.allowGuestControl;
        updateHostUI();
        break;
      }

      case 'peer-voice-state': {
        const peer = state.peers.find((p) => p.id === msg.peerId);
        if (peer) {
          peer.micEnabled = msg.micEnabled;
          peer.isSpeaking = msg.isSpeaking;
          renderPeers();
        }
        break;
      }

      case 'chat-message': {
        appendChatMessage(msg.message);
        if (!state.sidebarOpen && msg.message.type === 'user' && msg.message.senderId !== state.peerId) {
          state.unreadCount += 1;
          el.unreadBadge.textContent = String(state.unreadCount);
          el.unreadBadge.classList.remove('hidden');
        }
        break;
      }

      case 'reaction': {
        spawnFloatingReaction(msg.emoji, msg.senderName);
        break;
      }

      default:
        break;
    }
  }

  // ---- PEERS & VOICE CONTROLS ----
  function updateHostUI() {
    el.guestControlWrap.classList.toggle('hidden', !isHost());
    const canCtrl = canControlMovie();
    const isSyncable = state.movie.mode === 'url' || state.movie.mode === 'youtube' || (state.movie.mode === 'local-stream' && state.movie.sharerId === state.peerId);
    el.playPauseBtn.disabled = !canCtrl || !isSyncable;
    el.seekSlider.disabled = !canCtrl || !isSyncable;

    if (state.movie.mode === 'none') {
      el.emptyStageHeading.textContent = isHost()
        ? 'Choose how to watch together'
        : 'Waiting for a movie (or start one yourself)';
    }
  }

  function renderPeers() {
    el.peerCount.textContent = String(state.peers.length);
    el.peersList.innerHTML = '';

    for (const peer of state.peers) {
      const card = document.createElement('div');
      card.className = 'peer-card' + (peer.isSpeaking ? ' speaking' : '');
      card.dataset.peerId = peer.id;

      const top = document.createElement('div');
      top.className = 'peer-row-top';

      const identity = document.createElement('div');
      identity.className = 'peer-identity';

      const avatar = document.createElement('div');
      avatar.className = 'peer-avatar';
      avatar.textContent = (peer.name || '?')[0].toUpperCase();

      const nameSpan = document.createElement('span');
      nameSpan.className = 'peer-name';
      nameSpan.textContent = peer.id === state.peerId ? `${peer.name} (You)` : peer.name;

      identity.appendChild(avatar);
      identity.appendChild(nameSpan);

      if (peer.isHost) {
        const badge = document.createElement('span');
        badge.className = 'role-badge';
        badge.textContent = 'HOST';
        identity.appendChild(badge);
      }

      const micLabel = document.createElement('span');
      micLabel.className = 'peer-mic-status' + (peer.micEnabled ? ' on' : '');
      micLabel.textContent = peer.micEnabled ? 'Mic On' : 'Muted';

      top.appendChild(identity);
      top.appendChild(micLabel);
      card.appendChild(top);

      // Individual volume boost slider for remote speakers (0 - 300%)
      if (peer.id !== state.peerId) {
        const saved = state.peerSettings.get(peer.id) || { gain: 100, muted: false };
        state.peerSettings.set(peer.id, saved);

        const gainRow = document.createElement('div');
        gainRow.className = 'peer-gain-row';

        const gainLabel = document.createElement('span');
        gainLabel.textContent = `Vol ${saved.muted ? 'Muted' : `${saved.gain}%`}`;

        const slider = document.createElement('input');
        slider.type = 'range';
        slider.min = '0';
        slider.max = '300';
        slider.value = String(saved.gain);
        slider.addEventListener('input', () => {
          saved.gain = Number(slider.value);
          saved.muted = saved.gain === 0;
          gainLabel.textContent = saved.muted ? 'Muted' : `Vol ${saved.gain}%`;
          audioEngine.setPeerVoiceGain(peer.id, saved.gain);
          audioEngine.setPeerMuted(peer.id, saved.muted);
        });

        gainRow.appendChild(gainLabel);
        gainRow.appendChild(slider);
        card.appendChild(gainRow);
      }

      el.peersList.appendChild(card);
    }
  }

  function updatePeerSpeakingUI(peerId, speaking) {
    const peer = state.peers.find((p) => p.id === peerId);
    if (peer) peer.isSpeaking = speaking;
    const card = el.peersList.querySelector(`[data-peer-id="${peerId}"]`);
    if (card) {
      card.classList.toggle('speaking', speaking);
    }
  }

  async function toggleMicrophone(forceState = null) {
    const next = forceState !== null ? Boolean(forceState) : !state.micEnabled;
    try {
      if (next && !audioEngine.localStream) {
        const stream = await audioEngine.startMicrophone(true);
        webrtc.attachLocalVoiceStream(stream);
      } else {
        audioEngine.setMicrophoneEnabled(next);
      }
      state.micEnabled = next;
      el.micToggleBtn.classList.toggle('mic-on', next);
      el.micBtnLabel.textContent = next ? 'Mic Live' : 'Mic Off';
      sendWs({ type: 'voice-state', micEnabled: next, isSpeaking: false });
      const me = state.peers.find((p) => p.id === state.peerId);
      if (me) {
        me.micEnabled = next;
        renderPeers();
      }
    } catch (err) {
      console.error('Mic error:', err);
      showToast('Microphone permission denied or no mic found.');
    }
  }

  // ---- MOVIE ENGINE (SCREEN SHARE / LOCAL STREAM / URL / YOUTUBE) ----
  function cleanupCurrentMovie(stopBroadcast = true) {
    if (stopBroadcast) {
      webrtc.stopMovieBroadcast();
    }
    if (state.localCaptureStream) {
      for (const track of state.localCaptureStream.getTracks()) {
        try { track.stop(); } catch {}
      }
      state.localCaptureStream = null;
    }
    if (state.localObjectUrl) {
      URL.revokeObjectURL(state.localObjectUrl);
      state.localObjectUrl = null;
    }
    if (state.hlsInstance) {
      state.hlsInstance.destroy();
      state.hlsInstance = null;
    }
    if (state.ytPlayer) {
      try { state.ytPlayer.destroy(); } catch {}
      state.ytPlayer = null;
      state.ytReady = false;
      el.youtubeContainer.innerHTML = '<div id="youtubePlayer"></div>';
    }
    el.youtubeContainer.classList.add('hidden');
    el.audioOnlyStage.classList.add('hidden');
    el.noAudioWarningBanner.classList.add('hidden');
    el.streamTelemetryBadge.classList.add('hidden');
    el.movieVideo.classList.remove('hidden');
    el.movieVideo.srcObject = null;
    el.movieVideo.removeAttribute('src');
    el.movieVideo.load();
    el.sharerNotice.classList.add('hidden');
  }

  function getSelectedQualityPreset() {
    return QUALITY_PRESETS[state.streamQuality] || QUALITY_PRESETS['2160p'];
  }

  function applyStreamQualitySelection(qualityKey) {
    if (!QUALITY_PRESETS[qualityKey]) return;
    state.streamQuality = qualityKey;
    el.streamQualitySelect.value = qualityKey;
    el.liveQualitySelect.value = qualityKey;

    const preset = QUALITY_PRESETS[qualityKey];
    webrtc.setMovieMaxBitrate(preset.bitrate);

    if (state.localCaptureStream && state.movie.mode === 'screenshare') {
      const [videoTrack] = state.localCaptureStream.getVideoTracks();
      if (videoTrack && videoTrack.applyConstraints) {
        videoTrack
          .applyConstraints({
            width: { ideal: preset.width },
            height: { ideal: preset.height },
            frameRate: { ideal: preset.fps, max: 60 },
          })
          .catch(() => {});
      }
    }
    updateStreamTelemetry();
  }

  function updateStreamTelemetry() {
    if (state.movie.mode === 'none') {
      el.streamTelemetryBadge.classList.add('hidden');
      return;
    }

    const parts = [];
    const w = el.movieVideo.videoWidth || 0;
    const h = el.movieVideo.videoHeight || 0;
    if (h >= 2000 || w >= 3600) parts.push(`4K ${w}×${h}`);
    else if (h >= 1400) parts.push(`1440p ${w}×${h}`);
    else if (h >= 1000) parts.push(`1080p ${w}×${h}`);
    else if (h > 0) parts.push(`${w}×${h}`);

    const activeStream = state.localCaptureStream || el.movieVideo.srcObject;
    if (activeStream && activeStream.getAudioTracks) {
      const hasAudio = activeStream.getAudioTracks().length > 0;
      parts.push(hasAudio ? 'Stereo Audio' : 'No Audio');
    }

    if (parts.length > 0) {
      el.streamTelemetryBadge.textContent = parts.join(' · ');
      el.streamTelemetryBadge.classList.remove('hidden');
    } else {
      el.streamTelemetryBadge.classList.add('hidden');
    }
  }

  function applyMovieVolumeToPlayer() {
    const effective = state.movieMuted ? 0 : state.movieVolume;
    // If I am sharing my own browser tab, keep local preview muted so I don't hear double audio
    const amTabSharer =
      state.movie.mode === 'screenshare' && state.movie.sharerId === state.peerId;
    el.movieVideo.muted = amTabSharer || state.movieMuted;
    el.movieVideo.volume = amTabSharer ? 0 : effective;

    if (state.ytPlayer && state.ytReady) {
      try {
        if (state.movieMuted) {
          state.ytPlayer.mute();
        } else {
          state.ytPlayer.unMute();
          state.ytPlayer.setVolume(Math.round(state.movieVolume * 100));
        }
      } catch {}
    }
  }

  async function startTabScreenShare() {
    closeSourceModal();
    await audioEngine.ensureResumed();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      showToast('Your browser does not support tab/screen sharing.');
      return;
    }

    const preset = getSelectedQualityPreset();
    webrtc.setMovieMaxBitrate(preset.bitrate);

    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: preset.width, max: 3840 },
          height: { ideal: preset.height, max: 2160 },
          frameRate: { ideal: preset.fps, max: 60 },
        },
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 2,
          sampleRate: 48000,
          suppressLocalAudioPlayback: false,
        },
        systemAudio: 'include',
        surfaceSwitching: 'include',
        selfBrowserSurface: 'exclude',
        monitorTypeSurfaces: 'include',
      });

      cleanupCurrentMovie(true);
      state.localCaptureStream = stream;

      const hasAudio = stream.getAudioTracks().length > 0;
      el.noAudioWarningBanner.classList.toggle('hidden', hasAudio);
      if (!hasAudio) {
        showToast('No audio track captured — pick a Browser Tab or Entire Screen and check "Share audio".', 5500);
      }

      const [videoTrack] = stream.getVideoTracks();
      const label = (videoTrack && videoTrack.label) || 'Shared Browser Tab';

      if (videoTrack) {
        videoTrack.onended = () => {
          if (state.movie.sharerId === state.peerId && state.movie.mode === 'screenshare') {
            stopStreamingMovie();
          }
        };
      }

      state.movie = {
        mode: 'screenshare',
        url: '',
        title: label,
        playing: true,
        currentTime: 0,
        playbackRate: 1,
        sharerId: state.peerId,
      };

      el.movieVideo.srcObject = stream;
      el.movieVideo.controls = false;
      applyMovieVolumeToPlayer();
      el.movieVideo.play().catch(() => {});

      el.stageEmptyOverlay.classList.add('hidden');
      el.sharerNotice.classList.remove('hidden');
      if (el.sharerSubNotice) {
        el.sharerSubNotice.textContent = hasAudio
          ? `Streaming up to ${preset.label} + Stereo Audio. Your voice mic stays separate & loud.`
          : 'Video only right now (no tab/system audio checked). Voice mic stays separate & loud.';
      }
      updatePlaybackBarMeta();
      updateHostUI();
      updateStreamTelemetry();

      sendWs({
        type: 'movie-set-source',
        mode: 'screenshare',
        title: label,
        playing: true,
      });

      const peerIds = state.peers.map((p) => p.id);
      webrtc.startMovieBroadcast(stream, peerIds);
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        console.error('Screen share error:', err);
        showToast('Could not start screen/tab share.');
      }
    }
  }

  async function startLocalFileStream(file) {
    if (!file) return;
    closeSourceModal();
    await audioEngine.ensureResumed();

    cleanupCurrentMovie(true);
    const objUrl = URL.createObjectURL(file);
    state.localObjectUrl = objUrl;
    const isAudioFile = file.type && file.type.startsWith('audio/');

    const preset = getSelectedQualityPreset();
    webrtc.setMovieMaxBitrate(preset.bitrate);

    state.movie = {
      mode: 'local-stream',
      url: '',
      title: file.name,
      playing: true,
      currentTime: 0,
      playbackRate: 1,
      sharerId: state.peerId,
    };

    el.movieVideo.srcObject = null;
    el.movieVideo.src = objUrl;
    el.movieVideo.controls = false;
    applyMovieVolumeToPlayer();

    if (isAudioFile) {
      el.audioOnlyTitle.textContent = file.name;
      el.audioOnlyStage.classList.remove('hidden');
    }

    try {
      await el.movieVideo.play();
    } catch {
      showToast('Click Play to start your local stream.');
    }

    const captureFn = el.movieVideo.captureStream || el.movieVideo.mozCaptureStream;
    if (!captureFn) {
      showToast('Your browser does not support streaming local files via captureStream.');
      return;
    }

    const stream = captureFn.call(el.movieVideo);
    state.localCaptureStream = stream;

    el.stageEmptyOverlay.classList.add('hidden');
    updatePlaybackBarMeta();
    updateHostUI();
    updateStreamTelemetry();

    sendWs({
      type: 'movie-set-source',
      mode: 'local-stream',
      title: file.name,
      playing: true,
    });

    const peerIds = state.peers.map((p) => p.id);
    webrtc.startMovieBroadcast(stream, peerIds);
  }

  function stopStreamingMovie() {
    cleanupCurrentMovie(true);
    state.movie = {
      mode: 'none',
      url: '',
      title: '',
      playing: false,
      currentTime: 0,
      playbackRate: 1,
      sharerId: null,
    };
    el.stageEmptyOverlay.classList.remove('hidden');
    updatePlaybackBarMeta();
    updateHostUI();
    sendWs({ type: 'movie-set-source', mode: 'none', title: '' });
  }

  function attachRemoteMovieStream(stream) {
    el.youtubeContainer.classList.add('hidden');
    el.movieVideo.classList.remove('hidden');
    el.movieVideo.removeAttribute('src');
    el.movieVideo.srcObject = stream;
    el.movieVideo.controls = false;
    applyMovieVolumeToPlayer();
    el.stageEmptyOverlay.classList.add('hidden');

    const hasVideo = stream.getVideoTracks().length > 0;
    if (!hasVideo && stream.getAudioTracks().length > 0) {
      el.audioOnlyTitle.textContent = state.movie.title || 'Live Stereo Audio Stream';
      el.audioOnlyStage.classList.remove('hidden');
    } else {
      el.audioOnlyStage.classList.add('hidden');
    }

    el.movieVideo.play().catch(() => {
      el.audioUnlockBanner.classList.remove('hidden');
    });
    updateStreamTelemetry();
  }

  function applyMovieState(movie, isFullReset = false) {
    if (!movie) return;
    const prevMode = state.movie.mode;
    const prevSharer = state.movie.sharerId;
    state.movie = { ...movie };

    // If I am the active sharer of screenshare/local-stream, keep my own local pipeline intact
    if (
      (movie.mode === 'screenshare' || movie.mode === 'local-stream') &&
      movie.sharerId === state.peerId
    ) {
      updatePlaybackBarMeta();
      updateHostUI();
      return;
    }

    if (movie.mode === 'none') {
      cleanupCurrentMovie(true);
      el.stageEmptyOverlay.classList.remove('hidden');
      updatePlaybackBarMeta();
      updateHostUI();
      return;
    }

    el.stageEmptyOverlay.classList.add('hidden');

    if (movie.mode === 'screenshare' || movie.mode === 'local-stream') {
      // Viewer waiting for or receiving WebRTC movie stream
      if (isFullReset && (prevMode !== movie.mode || prevSharer !== movie.sharerId)) {
        el.youtubeContainer.classList.add('hidden');
        el.movieVideo.classList.remove('hidden');
      }
      updatePlaybackBarMeta();
      updateHostUI();
      return;
    }

    if (movie.mode === 'youtube') {
      loadYouTubeMovie(movie);
    } else if (movie.mode === 'url') {
      loadDirectUrlMovie(movie);
    }

    updatePlaybackBarMeta();
    updateHostUI();
  }

  function loadDirectUrlMovie(movie) {
    cleanupCurrentMovie(true);
    el.youtubeContainer.classList.add('hidden');
    el.movieVideo.classList.remove('hidden');
    el.movieVideo.controls = false;

    const url = movie.url;
    const isHls = /\.m3u8(\?|$)/i.test(url);

    const startPlayback = () => {
      state.suppressPlayerEvents = true;
      el.movieVideo.currentTime = movie.currentTime || 0;
      applyMovieVolumeToPlayer();
      if (movie.playing) {
        el.movieVideo.play().catch(() => {
          el.audioUnlockBanner.classList.remove('hidden');
        });
      } else {
        el.movieVideo.pause();
      }
      setTimeout(() => {
        state.suppressPlayerEvents = false;
      }, 300);
    };

    if (isHls && !el.movieVideo.canPlayType('application/vnd.apple.mpegurl')) {
      ensureHlsJs()
        .then((Hls) => {
          if (!Hls || !Hls.isSupported()) {
            showToast('HLS playback is not supported in this browser.');
            return;
          }
          const hls = new Hls();
          state.hlsInstance = hls;
          hls.loadSource(url);
          hls.attachMedia(el.movieVideo);
          hls.on(Hls.Events.MANIFEST_PARSED, startPlayback);
        })
        .catch(() => {
          showToast('Could not load HLS player library. Try Tab Screen Share instead!');
        });
    } else {
      el.movieVideo.src = url;
      el.movieVideo.onloadedmetadata = startPlayback;
    }
  }

  function ensureHlsJs() {
    if (window.Hls) return Promise.resolve(window.Hls);
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js';
      s.onload = () => resolve(window.Hls);
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  function ensureYouTubeApi() {
    if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
    return new Promise((resolve, reject) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (prev) prev();
        resolve(window.YT);
      };
      if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
        const s = document.createElement('script');
        s.src = 'https://www.youtube.com/iframe_api';
        s.onerror = reject;
        document.head.appendChild(s);
      }
    });
  }

  function loadYouTubeMovie(movie) {
    cleanupCurrentMovie(true);
    const ytId = parseYouTubeId(movie.url);
    if (!ytId) {
      showToast('Invalid YouTube URL.');
      return;
    }
    el.movieVideo.classList.add('hidden');
    el.youtubeContainer.classList.remove('hidden');

    ensureYouTubeApi()
      .then((YT) => {
        state.ytPlayer = new YT.Player('youtubePlayer', {
          videoId: ytId,
          playerVars: {
            autoplay: movie.playing ? 1 : 0,
            controls: 0,
            rel: 0,
            modestbranding: 1,
            playsinline: 1,
          },
          events: {
            onReady: () => {
              state.ytReady = true;
              applyMovieVolumeToPlayer();
              state.suppressPlayerEvents = true;
              state.ytPlayer.seekTo(movie.currentTime || 0, true);
              if (movie.playing) {
                state.ytPlayer.playVideo();
              } else {
                state.ytPlayer.pauseVideo();
              }
              setTimeout(() => {
                state.suppressPlayerEvents = false;
              }, 400);
            },
            onStateChange: (ev) => {
              if (state.suppressPlayerEvents || !canControlMovie()) return;
              if (ev.data === YT.PlayerState.PLAYING) {
                emitMovieSync(true, state.ytPlayer.getCurrentTime(), 'play');
              } else if (ev.data === YT.PlayerState.PAUSED) {
                emitMovieSync(false, state.ytPlayer.getCurrentTime(), 'pause');
              }
            },
          },
        });
      })
      .catch(() => {
        showToast('Could not load YouTube player. Use "Stream Another Website / Tab" instead!');
      });
  }

  function applyMovieSync(movie) {
    if (!movie) return;
    state.movie = { ...state.movie, ...movie };
    updatePlaybackBarMeta();

    state.suppressPlayerEvents = true;
    if (movie.mode === 'url') {
      const drift = Math.abs((el.movieVideo.currentTime || 0) - (movie.currentTime || 0));
      if (drift > 1.2) {
        el.movieVideo.currentTime = movie.currentTime || 0;
      }
      if (movie.playing && el.movieVideo.paused) {
        el.movieVideo.play().catch(() => {});
      } else if (!movie.playing && !el.movieVideo.paused) {
        el.movieVideo.pause();
      }
    } else if (movie.mode === 'youtube' && state.ytPlayer && state.ytReady) {
      const cur = state.ytPlayer.getCurrentTime ? state.ytPlayer.getCurrentTime() : 0;
      if (Math.abs(cur - (movie.currentTime || 0)) > 1.3) {
        state.ytPlayer.seekTo(movie.currentTime || 0, true);
      }
      if (movie.playing) {
        state.ytPlayer.playVideo();
      } else {
        state.ytPlayer.pauseVideo();
      }
    }
    setTimeout(() => {
      state.suppressPlayerEvents = false;
    }, 350);
  }

  function emitMovieSync(playing, currentTime, action) {
    sendWs({
      type: 'movie-sync',
      playing,
      currentTime,
      playbackRate: 1,
      action,
    });
  }

  function updatePlaybackBarMeta() {
    const mode = state.movie.mode;
    el.movieModeBadge.classList.toggle('live', mode === 'screenshare' || mode === 'local-stream');

    const badgeText = {
      none: 'IDLE',
      screenshare: 'LIVE TAB',
      'local-stream': 'LIVE FILE',
      url: 'SYNC URL',
      youtube: 'YOUTUBE',
    };
    el.movieModeBadge.textContent = badgeText[mode] || 'IDLE';
    el.movieTitleLabel.textContent = state.movie.title || (mode === 'none' ? 'No movie loaded' : 'Movie Night');

    const playing = Boolean(state.movie.playing);
    el.playIcon.classList.toggle('hidden', playing);
    el.pauseIcon.classList.toggle('hidden', !playing);
  }

  // Update seekbar & timecodes smoothly
  setInterval(() => {
    if (state.movie.mode === 'url' || (state.movie.mode === 'local-stream' && state.movie.sharerId === state.peerId)) {
      const cur = el.movieVideo.currentTime || 0;
      const dur = el.movieVideo.duration || 0;
      el.currentTimeLabel.textContent = formatTime(cur);
      el.durationLabel.textContent = formatTime(dur);
      if (dur > 0) {
        el.seekSlider.max = String(dur);
        el.seekSlider.value = String(cur);
      }
    } else if (state.movie.mode === 'youtube' && state.ytPlayer && state.ytReady && state.ytPlayer.getDuration) {
      const cur = state.ytPlayer.getCurrentTime() || 0;
      const dur = state.ytPlayer.getDuration() || 0;
      el.currentTimeLabel.textContent = formatTime(cur);
      el.durationLabel.textContent = formatTime(dur);
      if (dur > 0) {
        el.seekSlider.max = String(dur);
        el.seekSlider.value = String(cur);
      }
    } else if (state.movie.mode === 'screenshare') {
      el.currentTimeLabel.textContent = 'LIVE';
      el.durationLabel.textContent = 'SYNC';
    } else {
      el.currentTimeLabel.textContent = '0:00';
      el.durationLabel.textContent = '0:00';
      el.seekSlider.value = '0';
    }
  }, 500);

  // ---- CHAT & REACTIONS ----
  function appendChatMessage(msg) {
    if (!msg) return;
    if (msg.type === 'system') {
      const div = document.createElement('div');
      div.className = 'chat-system';
      div.textContent = msg.text;
      el.chatMessages.appendChild(div);
    } else {
      const wrap = document.createElement('div');
      wrap.className = 'chat-msg' + (msg.senderId === state.peerId ? ' self' : '');

      const header = document.createElement('div');
      header.className = 'chat-msg-header';

      const sender = document.createElement('span');
      sender.className = 'chat-sender';
      sender.textContent = msg.senderName || 'Guest';
      if (msg.isHost) {
        const badge = document.createElement('span');
        badge.className = 'role-badge';
        badge.textContent = 'HOST';
        sender.appendChild(badge);
      }

      const time = document.createElement('span');
      time.className = 'chat-time';
      time.textContent = new Date(msg.timestamp || Date.now()).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });

      const body = document.createElement('div');
      body.textContent = msg.text;

      header.appendChild(sender);
      header.appendChild(time);
      wrap.appendChild(header);
      wrap.appendChild(body);
      el.chatMessages.appendChild(wrap);
    }

    el.chatMessages.scrollTop = el.chatMessages.scrollHeight;
  }

  function spawnFloatingReaction(emoji, senderName) {
    const bubble = document.createElement('div');
    bubble.className = 'reaction-bubble';
    const leftOffset = Math.floor(Math.random() * 55);
    bubble.style.right = `${leftOffset}px`;

    const emo = document.createElement('span');
    emo.textContent = emoji;
    const who = document.createElement('small');
    who.textContent = senderName || '';

    bubble.appendChild(emo);
    bubble.appendChild(who);
    el.floatingReactions.appendChild(bubble);
    setTimeout(() => bubble.remove(), 2700);
  }

  // ---- MODALS ----
  function openSourceModal() {
    el.sourceModal.classList.remove('hidden');
  }
  function closeSourceModal() {
    el.sourceModal.classList.add('hidden');
  }

  // ---- EVENT LISTENERS ----
  el.createRoomBtn.addEventListener('click', () => {
    const chosen = extractRoomCode(el.createRoomInput.value) || randomRoomCode();
    enterRoom(chosen, true);
  });

  el.joinRoomBtn.addEventListener('click', () => {
    enterRoom(el.joinRoomInput.value, false);
  });

  el.joinRoomInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') enterRoom(el.joinRoomInput.value, false);
  });

  el.copyInviteBtn.addEventListener('click', async () => {
    const link = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(state.roomId)}`;
    try {
      await navigator.clipboard.writeText(link);
      showToast(`Invite link copied for room ${state.roomId}!`);
    } catch {
      showToast(`Share this link: ${link}`, 5000);
    }
  });

  el.remoteHelpBtn.addEventListener('click', () => {
    el.remoteModal.classList.remove('hidden');
  });
  el.closeRemoteModalBtn.addEventListener('click', () => {
    el.remoteModal.classList.add('hidden');
  });
  el.remoteModal.addEventListener('click', (e) => {
    if (e.target === el.remoteModal) el.remoteModal.classList.add('hidden');
  });

  el.leaveRoomBtn.addEventListener('click', () => {
    cleanupCurrentMovie(true);
    webrtc.destroy();
    audioEngine.destroy();
    if (state.ws) {
      state.ws.close();
      state.ws = null;
    }
    state.roomId = null;
    state.peerId = null;
    el.theaterView.classList.add('hidden');
    el.lobbyView.classList.remove('hidden');
  });

  // Independent Movie Volume (NEVER touched by voice chat)
  el.movieVolumeSlider.addEventListener('input', () => {
    const val = Number(el.movieVolumeSlider.value);
    state.movieVolume = val / 100;
    state.movieMuted = val === 0;
    el.movieVolValue.textContent = `${val}%`;
    el.movieMuteBtn.classList.toggle('muted', state.movieMuted);
    applyMovieVolumeToPlayer();
  });

  el.movieMuteBtn.addEventListener('click', () => {
    state.movieMuted = !state.movieMuted;
    el.movieMuteBtn.classList.toggle('muted', state.movieMuted);
    el.movieVolValue.textContent = state.movieMuted
      ? 'Muted'
      : `${Math.round(state.movieVolume * 100)}%`;
    applyMovieVolumeToPlayer();
  });

  // Independent Voice Chat Boost (0% - 300%)
  el.voiceVolumeSlider.addEventListener('input', () => {
    const val = Number(el.voiceVolumeSlider.value);
    el.voiceVolValue.textContent = `${val}%`;
    audioEngine.setMasterVoiceVolume(val);
    if (val > 0 && audioEngine.voiceOutputMuted) {
      audioEngine.setVoiceOutputMuted(false);
      el.voiceOutputMuteBtn.classList.remove('muted');
    }
  });

  el.voiceOutputMuteBtn.addEventListener('click', () => {
    const nextMuted = !audioEngine.voiceOutputMuted;
    audioEngine.setVoiceOutputMuted(nextMuted);
    el.voiceOutputMuteBtn.classList.toggle('muted', nextMuted);
    el.voiceVolValue.textContent = nextMuted
      ? 'Muted'
      : `${el.voiceVolumeSlider.value}%`;
  });

  el.unlockAudioBtn.addEventListener('click', async () => {
    await audioEngine.ensureResumed();
    el.movieVideo.play().catch(() => {});
    el.audioUnlockBanner.classList.add('hidden');
  });

  // Mic & PTT
  el.micToggleBtn.addEventListener('click', () => {
    if (state.pttMode) {
      showToast('Push-to-Talk is ON — hold Spacebar or "Hold to Talk".');
      return;
    }
    toggleMicrophone();
  });

  el.pttModeBtn.addEventListener('click', async () => {
    state.pttMode = !state.pttMode;
    el.pttModeBtn.textContent = `PTT: ${state.pttMode ? 'On' : 'Off'}`;
    el.pttModeBtn.classList.toggle('active', state.pttMode);
    el.pttBanner.classList.toggle('hidden', !state.pttMode);
    if (state.pttMode) {
      // Ensure mic stream is acquired and ready, then mute until key/button held
      if (!audioEngine.localStream) {
        await toggleMicrophone(false);
      } else {
        toggleMicrophone(false);
      }
    }
  });

  function startPttTalk() {
    if (!state.pttMode || state.pttPressed) return;
    state.pttPressed = true;
    toggleMicrophone(true);
  }

  function stopPttTalk() {
    if (!state.pttMode || !state.pttPressed) return;
    state.pttPressed = false;
    toggleMicrophone(false);
  }

  el.pttHoldBtn.addEventListener('pointerdown', startPttTalk);
  el.pttHoldBtn.addEventListener('pointerup', stopPttTalk);
  el.pttHoldBtn.addEventListener('pointerleave', stopPttTalk);

  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (state.roomId && e.code === 'KeyM' && !state.pttMode) {
      toggleMicrophone();
    }
    if (state.roomId && state.pttMode && e.code === 'Space') {
      e.preventDefault();
      startPttTalk();
    }
  });

  window.addEventListener('keyup', (e) => {
    if (state.roomId && state.pttMode && e.code === 'Space') {
      e.preventDefault();
      stopPttTalk();
    }
  });

  // Source Selection
  el.changeMovieBtn.addEventListener('click', openSourceModal);
  el.closeSourceModalBtn.addEventListener('click', closeSourceModal);
  el.sourceModal.addEventListener('click', (e) => {
    if (e.target === el.sourceModal) closeSourceModal();
  });

  el.pickTabShareBtn.addEventListener('click', startTabScreenShare);
  el.modalTabShareBtn.addEventListener('click', startTabScreenShare);
  el.reshareWithAudioBtn.addEventListener('click', startTabScreenShare);

  el.streamQualitySelect.addEventListener('change', (e) => {
    applyStreamQualitySelection(e.target.value);
  });
  el.liveQualitySelect.addEventListener('change', (e) => {
    applyStreamQualitySelection(e.target.value);
    showToast(`Stream target quality set to ${getSelectedQualityPreset().label}`);
  });
  el.movieVideo.addEventListener('resize', updateStreamTelemetry);
  el.movieVideo.addEventListener('loadedmetadata', updateStreamTelemetry);

  el.pickLocalFileBtn.addEventListener('click', () => el.localFileInput.click());
  el.modalLocalFileBtn.addEventListener('click', () => el.localFileInput.click());
  el.localFileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) startLocalFileStream(file);
    e.target.value = '';
  });

  el.pickUrlBtn.addEventListener('click', () => {
    openSourceModal();
    el.movieUrlInput.focus();
  });

  el.urlSourceForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    await audioEngine.ensureResumed();
    const url = el.movieUrlInput.value.trim();
    if (!url) return;
    const ytId = parseYouTubeId(url);
    const mode = ytId ? 'youtube' : 'url';
    const title = el.movieTitleInput.value.trim() || (ytId ? 'YouTube Watch Party' : 'Synced Video');

    closeSourceModal();
    sendWs({
      type: 'movie-set-source',
      mode,
      url,
      title,
      playing: true,
      currentTime: 0,
    });
  });

  el.stopShareBtn.addEventListener('click', stopStreamingMovie);

  // Playback Controls (for URL / YouTube / Local Stream Host)
  el.playPauseBtn.addEventListener('click', () => {
    if (!canControlMovie()) {
      showToast('Only the Host can control playback right now.');
      return;
    }
    if (state.movie.mode === 'url' || (state.movie.mode === 'local-stream' && state.movie.sharerId === state.peerId)) {
      const willPlay = el.movieVideo.paused;
      if (willPlay) el.movieVideo.play().catch(() => {});
      else el.movieVideo.pause();
      state.movie.playing = willPlay;
      updatePlaybackBarMeta();
      emitMovieSync(willPlay, el.movieVideo.currentTime || 0, willPlay ? 'play' : 'pause');
    } else if (state.movie.mode === 'youtube' && state.ytPlayer && state.ytReady) {
      const ytState = state.ytPlayer.getPlayerState();
      const willPlay = ytState !== 1;
      if (willPlay) state.ytPlayer.playVideo();
      else state.ytPlayer.pauseVideo();
      state.movie.playing = willPlay;
      updatePlaybackBarMeta();
      emitMovieSync(willPlay, state.ytPlayer.getCurrentTime() || 0, willPlay ? 'play' : 'pause');
    }
  });

  el.seekSlider.addEventListener('change', () => {
    if (!canControlMovie()) return;
    const target = Number(el.seekSlider.value) || 0;
    if (state.movie.mode === 'url' || (state.movie.mode === 'local-stream' && state.movie.sharerId === state.peerId)) {
      el.movieVideo.currentTime = target;
      emitMovieSync(!el.movieVideo.paused, target, 'seek');
    } else if (state.movie.mode === 'youtube' && state.ytPlayer && state.ytReady) {
      state.ytPlayer.seekTo(target, true);
      emitMovieSync(state.ytPlayer.getPlayerState() === 1, target, 'seek');
    }
  });

  el.guestControlCheckbox.addEventListener('change', () => {
    sendWs({
      type: 'room-settings',
      allowGuestControl: el.guestControlCheckbox.checked,
    });
  });

  el.fullscreenBtn.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      el.stageSection.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  });

  // Sidebar & Chat
  el.toggleSidebarBtn.addEventListener('click', () => {
    state.sidebarOpen = !state.sidebarOpen;
    el.sidebar.classList.toggle('hidden', !state.sidebarOpen);
    if (state.sidebarOpen) {
      state.unreadCount = 0;
      el.unreadBadge.classList.add('hidden');
    }
  });

  el.chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = el.chatInput.value.trim();
    if (!text) return;
    sendWs({ type: 'chat-message', text });
    el.chatInput.value = '';
  });

  document.querySelectorAll('.react-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const emoji = btn.dataset.emoji;
      if (emoji) sendWs({ type: 'reaction', emoji });
    });
  });

  // Init
  initFromUrl();
})();
