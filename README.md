<p align="center">
  <img src="assets/banner.png" alt="Decky Add-Dict — Add dictation to the Steam Deck keyboard" width="760" />
</p>

# Decky Add-Dict

> *"Y'all got any more of that local dictation?"*

**Decky Add-Dict** is a lightweight [Decky Loader](https://decky.xyz/) plugin that adds an **iOS/iPadOS-style inline microphone key** directly into the Steam On-Screen Keyboard—powered by fast, 100% offline local speech-to-text on **SteamOS** and **Bazzite**.

## Features

- **Native Inline Keyboard Key:** Dynamically patches the Steam OSK layout in memory (non-destructive, zero Steam files modified) to add a microphone key in the bottom-right row with full touchscreen, D-pad, thumbstick focus inversion, and dual-trackpad support.
- **Hybrid Tap-to-Talk & Press-and-Hold:**
  - **Quick tap** (or tap **Menu / Start** / **L3** while the keyboard is open): starts listening and auto-stops on silence.
  - **Press & hold**: starts listening immediately and transcribes the instant you release—zero waiting for silence.
- **Ultra-Fast Local CPU Speech-to-Text (`sherpa-onnx`):**
  - **Moonshine Tiny EN (28 MB)** — ~34× faster than real-time on Steam Deck CPU (sub-second dictation).
  - **Moonshine Base EN (106 MB)** — higher accuracy English.
  - **Parakeet TDT v3 (465 MB)** — high-accuracy English + 25 European languages.
  - **0 MB RAM during gameplay:** runs on demand and exits cleanly after each utterance.
- **Steam Library Game Matching:** Recognizes games in your own Steam library so when you say `"Brotato"` it matches the game instead of `"Bro Tato"`.
- **Toggleable Sound Cues:** Subtle audio chimes when dictation starts and stops.
- **Broad Linux Compatibility:** Non-root and immutable-OS safe. Tested on **Bazzite** and designed for **SteamOS**—should work on any x86_64 Linux Decky-compatible OS.

## Install from URL (SteamOS & Bazzite)

1. Open **Decky Settings** (`...` → Gear icon) → **General** and enable **Developer Mode**.
2. Go to **Developer** → **Install Plugin from URL**.
3. Paste the latest release `.zip` URL:
   ```text
   https://github.com/gtoast/decky-add-dict/releases/latest/download/decky-add-dict.zip
   ```
4. Open **Decky Add-Dict** in the Quick Access Menu and click **Download & Install Selected Model** (one-time ~67 MB download for `sherpa-onnx` + Moonshine Tiny EN).
5. Open any text box (`STEAM + X`), press **Menu / Start** (or tap the **microphone key** in the bottom-right row), wait for the ready chime, and speak!

## Build & Development

```bash
npm install
npm run typecheck
npm run build
npm run package    # produces decky-add-dict.zip
```

### SSH Hot-Deploy
```bash
DECK_HOST=<username>@<your-deck-ip> npm run deploy
```

## License

MIT — see [LICENSE](LICENSE).
