(function () {
  class WebRTCManager {
    constructor({ sendSignal, onRemoteVoiceStream, onRemoteMovieStream, onMovieStreamEnded }) {
      this.sendSignal = sendSignal;
      this.onRemoteVoiceStream = onRemoteVoiceStream;
      this.onRemoteMovieStream = onRemoteMovieStream;
      this.onMovieStreamEnded = onMovieStreamEnded;

      this.myId = null;
      this.iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];

      // Map<"voice:peerId" | "movie:peerId", PeerState>
      this.peers = new Map();
      this.localVoiceStream = null;
      this.localMovieStream = null;
    }

    setIdentity(myId, iceServers) {
      this.myId = myId;
      if (Array.isArray(iceServers) && iceServers.length > 0) {
        this.iceServers = iceServers;
      }
    }

    _key(channel, peerId) {
      return `${channel}:${peerId}`;
    }

    _getOrCreatePeer(channel, remoteId, isInitiatorHint = false) {
      const key = this._key(channel, remoteId);
      let state = this.peers.get(key);
      if (state) return state;

      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      const polite = channel === 'movie' ? !isInitiatorHint : this.myId < remoteId;

      state = {
        key,
        channel,
        remoteId,
        pc,
        polite,
        makingOffer: false,
        ignoreOffer: false,
        pendingCandidates: [],
        voiceSender: null,
        remoteStream: new MediaStream(),
      };

      pc.onicecandidate = ({ candidate }) => {
        if (candidate) {
          this.sendSignal({
            type: 'rtc-signal',
            to: remoteId,
            channel,
            candidate,
          });
        }
      };

      pc.onnegotiationneeded = async () => {
        try {
          state.makingOffer = true;
          await pc.setLocalDescription();
          this.sendSignal({
            type: 'rtc-signal',
            to: remoteId,
            channel,
            description: pc.localDescription,
          });
        } catch (err) {
          console.warn(`[WebRTC ${key}] negotiationneeded error:`, err);
        } finally {
          state.makingOffer = false;
        }
      };

      pc.ontrack = ({ track, streams }) => {
        if (channel === 'voice') {
          const stream = streams && streams[0] ? streams[0] : state.remoteStream;
          if (!streams || !streams[0]) {
            state.remoteStream.addTrack(track);
          }
          if (this.onRemoteVoiceStream) {
            this.onRemoteVoiceStream(remoteId, stream);
          }
        } else if (channel === 'movie') {
          const stream = streams && streams[0] ? streams[0] : state.remoteStream;
          if (!streams || !streams[0]) {
            state.remoteStream.addTrack(track);
          }
          if (this.onRemoteMovieStream) {
            this.onRemoteMovieStream(remoteId, stream);
          }
          track.onended = () => {
            if (this.onMovieStreamEnded) this.onMovieStreamEnded(remoteId);
          };
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed') {
          pc.restartIce();
        }
      };

      this.peers.set(key, state);
      return state;
    }

    ensureVoiceConnection(remoteId, shouldOffer = false) {
      if (!this.myId || remoteId === this.myId) return;
      const state = this._getOrCreatePeer('voice', remoteId, shouldOffer);
      const { pc } = state;

      // Ensure we can always receive remote voice even before local mic is enabled
      const hasAudioTransceiver = pc.getTransceivers().some(
        (t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio'
      );

      if (this.localVoiceStream) {
        const audioTrack = this.localVoiceStream.getAudioTracks()[0];
        if (audioTrack && !state.voiceSender) {
          state.voiceSender = pc.addTrack(audioTrack, this.localVoiceStream);
        }
      } else if (!hasAudioTransceiver && shouldOffer) {
        pc.addTransceiver('audio', { direction: 'recvonly' });
      }
    }

    attachLocalVoiceStream(stream) {
      this.localVoiceStream = stream;
      const audioTrack = stream ? stream.getAudioTracks()[0] : null;
      if (!audioTrack) return;

      for (const state of this.peers.values()) {
        if (state.channel !== 'voice') continue;
        if (state.voiceSender) {
          state.voiceSender.replaceTrack(audioTrack).catch(() => {});
        } else {
          // Check if there is an existing recvonly transceiver we can upgrade
          const recvTransceiver = state.pc
            .getTransceivers()
            .find((t) => t.sender && t.sender.track === null && t.receiver.track?.kind === 'audio');
          if (recvTransceiver) {
            recvTransceiver.direction = 'sendrecv';
            recvTransceiver.sender.replaceTrack(audioTrack).catch(() => {});
            state.voiceSender = recvTransceiver.sender;
          } else {
            state.voiceSender = state.pc.addTrack(audioTrack, stream);
          }
        }
      }
    }

    startMovieBroadcast(stream, peerIds) {
      this.stopMovieBroadcast();
      this.localMovieStream = stream;
      for (const peerId of peerIds) {
        if (peerId !== this.myId) {
          this.sendMovieStreamToViewer(peerId);
        }
      }
    }

    sendMovieStreamToViewer(viewerId) {
      if (!this.localMovieStream || viewerId === this.myId) return;
      this.closePeerChannel('movie', viewerId);
      const state = this._getOrCreatePeer('movie', viewerId, true);

      for (const track of this.localMovieStream.getTracks()) {
        if (track.kind === 'video' && 'contentHint' in track) {
          track.contentHint = 'motion';
        }
        const sender = state.pc.addTrack(track, this.localMovieStream);
        // Hint higher video bitrate for crisp movie playback
        if (track.kind === 'video' && sender.getParameters) {
          try {
            const params = sender.getParameters();
            if (!params.encodings || params.encodings.length === 0) {
              params.encodings = [{}];
            }
            params.encodings[0].maxBitrate = 4_500_000;
            sender.setParameters(params).catch(() => {});
          } catch {}
        }
      }
    }

    stopMovieBroadcast() {
      this.localMovieStream = null;
      for (const key of Array.from(this.peers.keys())) {
        if (key.startsWith('movie:')) {
          const remoteId = key.slice('movie:'.length);
          this.closePeerChannel('movie', remoteId);
        }
      }
    }

    closePeerChannel(channel, remoteId) {
      const key = this._key(channel, remoteId);
      const state = this.peers.get(key);
      if (!state) return;
      try {
        state.pc.onicecandidate = null;
        state.pc.onnegotiationneeded = null;
        state.pc.ontrack = null;
        state.pc.close();
      } catch {}
      this.peers.delete(key);
    }

    removePeer(remoteId) {
      this.closePeerChannel('voice', remoteId);
      this.closePeerChannel('movie', remoteId);
    }

    async handleSignal({ from, channel, description, candidate }) {
      if (!from || from === this.myId) return;
      const ch = channel === 'movie' ? 'movie' : 'voice';
      const state = this._getOrCreatePeer(ch, from, false);
      const { pc } = state;

      // Ensure local voice track is attached if responding to a voice offer
      if (ch === 'voice' && this.localVoiceStream && !state.voiceSender) {
        const audioTrack = this.localVoiceStream.getAudioTracks()[0];
        if (audioTrack) {
          state.voiceSender = pc.addTrack(audioTrack, this.localVoiceStream);
        }
      }

      try {
        if (description) {
          const offerCollision =
            description.type === 'offer' &&
            (state.makingOffer || pc.signalingState !== 'stable');

          state.ignoreOffer = !state.polite && offerCollision;
          if (state.ignoreOffer) return;

          await pc.setRemoteDescription(description);

          // Flush queued ICE candidates
          while (state.pendingCandidates.length > 0) {
            const c = state.pendingCandidates.shift();
            await pc.addIceCandidate(c).catch(() => {});
          }

          if (description.type === 'offer') {
            await pc.setLocalDescription();
            this.sendSignal({
              type: 'rtc-signal',
              to: from,
              channel: ch,
              description: pc.localDescription,
            });
          }
        } else if (candidate) {
          if (!pc.remoteDescription) {
            state.pendingCandidates.push(candidate);
          } else {
            try {
              await pc.addIceCandidate(candidate);
            } catch (err) {
              if (!state.ignoreOffer) console.warn(`[WebRTC ${state.key}] ICE err:`, err);
            }
          }
        }
      } catch (err) {
        console.warn(`[WebRTC ${state.key}] signal error:`, err);
      }
    }

    destroy() {
      for (const state of this.peers.values()) {
        try { state.pc.close(); } catch {}
      }
      this.peers.clear();
      this.localVoiceStream = null;
      this.localMovieStream = null;
    }
  }

  window.WebRTCManager = WebRTCManager;
})();
