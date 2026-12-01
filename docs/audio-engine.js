(function () {
  class VoiceAudioEngine {
    constructor() {
      this.ctx = null;
      this.masterVoiceGainValue = 1.6; // 160% default loud clear boost
      this.voiceOutputMuted = false;
      this.remotePeers = new Map(); // peerId -> { stream, audioEl, source, highpass, compressor, gainNode, analyser, peerGain, muted }
      this.localStream = null;
      this.localSource = null;
      this.localAnalyser = null;
      this.localSpeaking = false;
      this.onLocalSpeakingChange = null;
      this.onRemoteSpeakingChange = null;
      this.onAudioContextState = null;
      this._meterInterval = null;
    }

    initContext() {
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        this.ctx = new AudioCtx({ latencyHint: 'interactive' });
        this.ctx.onstatechange = () => {
          if (this.onAudioContextState) {
            this.onAudioContextState(this.ctx.state);
          }
        };
      }
      this._startMeterLoop();
      return this.ctx;
    }

    async ensureResumed() {
      const ctx = this.initContext();
      if (!ctx) return false;
      if (ctx.state === 'suspended') {
        try {
          await ctx.resume();
        } catch {
          return false;
        }
      }
      if (this.onAudioContextState) {
        this.onAudioContextState(ctx.state);
      }
      return ctx.state === 'running';
    }

    async startMicrophone(enabled = true) {
      await this.ensureResumed();
      if (!this.localStream) {
        this.localStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
          video: false,
        });
        this._attachLocalMeter(this.localStream);
      }
      this.setMicrophoneEnabled(enabled);
      return this.localStream;
    }

    setMicrophoneEnabled(enabled) {
      if (!this.localStream) return;
      for (const track of this.localStream.getAudioTracks()) {
        track.enabled = Boolean(enabled);
      }
      if (!enabled && this.localSpeaking) {
        this.localSpeaking = false;
        if (this.onLocalSpeakingChange) this.onLocalSpeakingChange(false);
      }
    }

    stopMicrophone() {
      if (this.localSource) {
        try { this.localSource.disconnect(); } catch {}
        this.localSource = null;
      }
      this.localAnalyser = null;
      if (this.localStream) {
        for (const track of this.localStream.getTracks()) {
          track.stop();
        }
        this.localStream = null;
      }
      if (this.localSpeaking) {
        this.localSpeaking = false;
        if (this.onLocalSpeakingChange) this.onLocalSpeakingChange(false);
      }
    }

    _attachLocalMeter(stream) {
      const ctx = this.initContext();
      if (!ctx) return;
      if (this.localSource) {
        try { this.localSource.disconnect(); } catch {}
      }
      this.localSource = ctx.createMediaStreamSource(stream);
      this.localAnalyser = ctx.createAnalyser();
      this.localAnalyser.fftSize = 256;
      this.localSource.connect(this.localAnalyser);
    }

    addRemoteVoiceStream(peerId, stream) {
      this.removeRemoteVoiceStream(peerId);
      const ctx = this.initContext();

      // Hidden muted <audio> keeps Chromium WebRTC jitter buffer flowing cleanly
      const audioEl = document.createElement('audio');
      audioEl.autoplay = true;
      audioEl.playsInline = true;
      audioEl.muted = Boolean(ctx);
      audioEl.srcObject = stream;
      audioEl.style.display = 'none';
      document.body.appendChild(audioEl);
      audioEl.play().catch(() => {});

      const entry = {
        stream,
        audioEl,
        source: null,
        highpass: null,
        compressor: null,
        gainNode: null,
        analyser: null,
        peerGain: 1.0,
        muted: false,
        speaking: false,
      };

      if (ctx) {
        try {
          const source = ctx.createMediaStreamSource(stream);

          // Remove low-end rumble / mic pop without hurting voice clarity
          const highpass = ctx.createBiquadFilter();
          highpass.type = 'highpass';
          highpass.frequency.value = 85;

          // Speech compressor: boosts quiet words & prevents clipping at high gain
          const compressor = ctx.createDynamicsCompressor();
          compressor.threshold.value = -24;
          compressor.knee.value = 18;
          compressor.ratio.value = 6;
          compressor.attack.value = 0.003;
          compressor.release.value = 0.16;

          const gainNode = ctx.createGain();
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;

          source.connect(highpass);
          highpass.connect(compressor);
          compressor.connect(gainNode);
          gainNode.connect(analyser);
          analyser.connect(ctx.destination);

          entry.source = source;
          entry.highpass = highpass;
          entry.compressor = compressor;
          entry.gainNode = gainNode;
          entry.analyser = analyser;
        } catch {
          // Fallback to native <audio> element if Web Audio fails
          audioEl.muted = false;
        }
      }

      this.remotePeers.set(peerId, entry);
      this._applyPeerGain(peerId);
      this.ensureResumed();
    }

    removeRemoteVoiceStream(peerId) {
      const entry = this.remotePeers.get(peerId);
      if (!entry) return;
      if (entry.source) {
        try { entry.source.disconnect(); } catch {}
      }
      if (entry.highpass) {
        try { entry.highpass.disconnect(); } catch {}
      }
      if (entry.compressor) {
        try { entry.compressor.disconnect(); } catch {}
      }
      if (entry.gainNode) {
        try { entry.gainNode.disconnect(); } catch {}
      }
      if (entry.analyser) {
        try { entry.analyser.disconnect(); } catch {}
      }
      if (entry.audioEl) {
        entry.audioEl.srcObject = null;
        entry.audioEl.remove();
      }
      this.remotePeers.delete(peerId);
    }

    setMasterVoiceVolume(percent) {
      this.masterVoiceGainValue = Math.max(0, Math.min(3, Number(percent) / 100));
      for (const peerId of this.remotePeers.keys()) {
        this._applyPeerGain(peerId);
      }
    }

    setVoiceOutputMuted(muted) {
      this.voiceOutputMuted = Boolean(muted);
      for (const peerId of this.remotePeers.keys()) {
        this._applyPeerGain(peerId);
      }
    }

    setPeerVoiceGain(peerId, percent) {
      const entry = this.remotePeers.get(peerId);
      if (!entry) return;
      entry.peerGain = Math.max(0, Math.min(3, Number(percent) / 100));
      this._applyPeerGain(peerId);
    }

    setPeerMuted(peerId, muted) {
      const entry = this.remotePeers.get(peerId);
      if (!entry) return;
      entry.muted = Boolean(muted);
      this._applyPeerGain(peerId);
    }

    _applyPeerGain(peerId) {
      const entry = this.remotePeers.get(peerId);
      if (!entry) return;
      const effectiveGain =
        this.voiceOutputMuted || entry.muted
          ? 0
          : this.masterVoiceGainValue * entry.peerGain;

      if (entry.gainNode && this.ctx) {
        entry.gainNode.gain.setTargetAtTime(effectiveGain, this.ctx.currentTime, 0.02);
      } else if (entry.audioEl) {
        entry.audioEl.volume = Math.min(1, effectiveGain);
        entry.audioEl.muted = effectiveGain === 0;
      }
    }

    _computeRms(analyser) {
      if (!analyser) return 0;
      const buf = new Uint8Array(analyser.frequencyBinCount);
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) {
        const norm = (buf[i] - 128) / 128;
        sum += norm * norm;
      }
      return Math.sqrt(sum / buf.length);
    }

    _startMeterLoop() {
      if (this._meterInterval) return;
      this._meterInterval = setInterval(() => {
        // Local mic speaking state
        if (this.localAnalyser && this.localStream) {
          const track = this.localStream.getAudioTracks()[0];
          const active = Boolean(track && track.enabled);
          const speaking = active && this._computeRms(this.localAnalyser) > 0.022;
          if (speaking !== this.localSpeaking) {
            this.localSpeaking = speaking;
            if (this.onLocalSpeakingChange) this.onLocalSpeakingChange(speaking);
          }
        }

        // Remote speaking states
        for (const [peerId, entry] of this.remotePeers.entries()) {
          if (!entry.analyser) continue;
          const speaking = !entry.muted && !this.voiceOutputMuted && this._computeRms(entry.analyser) > 0.015;
          if (speaking !== entry.speaking) {
            entry.speaking = speaking;
            if (this.onRemoteSpeakingChange) this.onRemoteSpeakingChange(peerId, speaking);
          }
        }
      }, 120);
    }

    destroy() {
      if (this._meterInterval) {
        clearInterval(this._meterInterval);
        this._meterInterval = null;
      }
      this.stopMicrophone();
      for (const peerId of Array.from(this.remotePeers.keys())) {
        this.removeRemoteVoiceStream(peerId);
      }
      if (this.ctx) {
        this.ctx.close().catch(() => {});
        this.ctx = null;
      }
    }
  }

  window.VoiceAudioEngine = VoiceAudioEngine;
})();
