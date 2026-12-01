# CineSync — Watch Movies Together with Boosted Voice & Live Chat

CineSync lets two or more people in different places watch the same movie together in real time, talk loudly and clearly over voice chat **without lowering or disturbing the movie's volume**, and chat via live text & reactions.

## Features

- **Stream Any Website / Browser Tab (`getDisplayMedia`)**: Play a movie on another website in a browser tab and stream both video and tab audio live to everyone in your room via WebRTC.
- **Synced URL & YouTube Playback**: Paste a YouTube link or direct `.mp4` / `.webm` / `.m3u8` URL for synchronized play, pause, and seek across all participants.
- **Stream Local Movie Files**: Pick a video file from your computer and stream it live to your friends without them having to download it.
- **Loud, Independent Voice Chat (Up to 300% Voice Boost)**:
  - Dedicated Web Audio API pipeline (`High-Pass Filter` + `DynamicsCompressor` + `GainNode` up to `300%`) keeps voices crisp and loud.
  - **Zero Movie Disturbance**: Movie audio runs on a completely separate channel with its own independent **Movie Vol** slider (`0%–100%`) and is never automatically ducked or interrupted when people speak.
  - Supports Open Mic (`M` shortcut), Push-to-Talk (`Space` hold), and per-person volume sliders (`0%–300%`).
- **Live Text Chat & Floating Reactions**: Real-time chat feed with host badges, system updates, and floating emoji reactions.

## Quick Start

```bash
npm install
npm start
```

Open `http://localhost:3000` in your browser.

## Watching with Friends in Different Places

1. **Public Hosting**: Deploy this Node.js app to Render, Railway, Fly.io, or any VPS with HTTPS, then click **Copy Link** inside a room and send the link to your friends.
2. **Instant Tunnel from Your PC**: If running locally on port `3000`, expose it over HTTPS in one command:
   ```bash
   npx cloudflared tunnel --url http://localhost:3000
   ```
   Share the generated `https://...trycloudflare.com` link with your friends (HTTPS is required by browsers for microphone & screen/tab sharing on non-localhost URLs).
3. **Optional TURN Server**: For strict corporate/symmetric NAT networks, set environment variables `TURN_URL`, `TURN_USER`, and `TURN_PASS` before starting `server.js`.
