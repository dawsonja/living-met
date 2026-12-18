# Living Met — Talking 3D Sculptures & Portraits

Transform Greek marble statues, Roman bronzes, Egyptian pharaohs, and European master portraits from **The Metropolitan Museum of Art** Open Access collection into living, talking, 3D **GNM-v4** heads right in your browser.

## What It Does

- **Curated Masterpieces + Live Met Search:** Browse 10 iconic public-domain sculptures and portraits (*Greek Athlete*, *Epikouros*, *Athena*, *Herodotos*, *Emperor Caligula*, *Pharaoh Hatshepsut*, *Tarentine Woman*, *Vermeer*, *Rembrandt*, *Van Gogh*), search The Met's full Open Access collection via `/public/collection/v1.1/search`, or upload your own sculpture/portrait image.
- **Photo-to-3D GNM-v4 Reconstruction & Surface Projection:** Detects 68 3D facial landmarks on the artwork photograph, fits the sculpture's facial geometry directly into Google's **GNM-v4** OpenXR 3D head model, and projects the artwork surface onto the 3D mesh with smooth blending into sculpted marble, aged bronze, terracotta, or oil canvas around the skull and neck.
- **Voice, AI Conversation & 3D Lip-Sync:** Ask any artwork a question by microphone or text (or type any line and click **Recite**). Drives GNM-v4's 68 OpenXR blendshapes (`jaw_drop`, `lip_funneler`, `lip_pucker`, `lip_stretcher`, `lips_toward`, `tongue_up/out`, eyebrows, blinking, and speaking head nods) in sync with spoken audio. Works out of the box with a built-in historical persona engine, and optionally accepts a session-only **Gemini API key** for open-ended Gemini 2.5 Flash dialogue.
- **Webcam Eye-Contact & Puppet Modes:** Turn on **Eye-Contact Mode** so the Greek statue tracks your position and looks right at you while speaking, or switch to **Become the Artwork** to mirror your live expressions, head pose, and tongue directly onto the sculpture!
- **3D Export:** Download any reconstructed 3D artwork head as a Wavefront `.OBJ` file.

## Run Locally

Requires **Node.js 22+** (or Bun).

```bash
npm install
npm start
```

Open **http://localhost:8080** in your browser.

## Attribution & License

- Artwork metadata & imagery via **The Metropolitan Museum of Art Open Access Collection API** (CC0 Public Domain).
- 3D head geometry powered by Google's **GNM-v4** ([github.com/google/GNM](https://github.com/google/GNM), Apache 2.0), **MediaPipe Face Landmarker** (Apache 2.0), and **Three.js** (MIT).
