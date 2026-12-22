export const DICTATE_KEY = "__decky_dictate__";
export const STYLE_ID = "decky-dictation-osk-styles";

// Clean iOS/iPadOS-inspired microphone glyph as an inline SVG data URI.
// Rendered via CSS mask-image with `currentColor` on the inner key element so it
// automatically inverts on thumbstick/D-pad focus (`.gpfocus`) and respects all Steam keyboard themes.
const MIC_SVG = encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">` +
    `<rect x="9" y="2.5" width="6" height="11.5" rx="3" fill="black" stroke="none"/>` +
    `<path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/>` +
    `<line x1="12" y1="18" x2="12" y2="21.5"/>` +
    `<line x1="9" y1="21.5" x2="15" y2="21.5"/>` +
    `</svg>`,
);

export const OSK_CSS = `
[data-key="${DICTATE_KEY}"] {
  --dictate-level: 0;
}

[data-key="${DICTATE_KEY}"] > div {
  position: relative;
}

/* Hide fallback label text inside our custom key */
[data-key="${DICTATE_KEY}"] span {
  font-size: 0 !important;
  color: transparent !important;
}

/* Crisp centered microphone icon using currentColor so focus inversion works natively */
[data-key="${DICTATE_KEY}"] > div::after {
  content: "";
  position: absolute;
  inset: 0;
  margin: auto;
  width: 22px;
  height: 22px;
  pointer-events: none;
  background-color: currentColor;
  -webkit-mask-image: url("data:image/svg+xml,${MIC_SVG}");
  mask-image: url("data:image/svg+xml,${MIC_SVG}");
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-position: center;
  mask-position: center;
  -webkit-mask-size: contain;
  mask-size: contain;
  transition: transform 120ms ease, background-color 120ms ease, opacity 150ms ease;
}

/* Listening state: iOS/Steam blue highlight + subtle voice-reactive pulse */
[data-key="${DICTATE_KEY}"][data-dictate-state="listening"] > div {
  background: rgba(26, 159, 255, 0.92) !important;
  color: #ffffff !important;
  box-shadow:
    inset 0 0 0 2px rgba(255, 255, 255, 0.85),
    0 0 calc(10px + var(--dictate-level, 0) * 14px) rgba(26, 159, 255, 0.75) !important;
  animation: decky-dictate-pulse 1.35s ease-in-out infinite;
}

[data-key="${DICTATE_KEY}"][data-dictate-state="listening"] > div::after {
  transform: scale(calc(1.04 + var(--dictate-level, 0) * 0.16));
}

/* Processing state: subtle shimmer while local STT finishes */
[data-key="${DICTATE_KEY}"][data-dictate-state="processing"] > div {
  background: rgba(26, 159, 255, 0.35) !important;
  color: #ffffff !important;
  box-shadow: inset 0 0 0 1.5px rgba(26, 159, 255, 0.75) !important;
}

[data-key="${DICTATE_KEY}"][data-dictate-state="processing"] > div::after {
  animation: decky-dictate-breathe 0.85s ease-in-out infinite;
}

/* Error state: brief red ring */
[data-key="${DICTATE_KEY}"][data-dictate-state="error"] > div {
  background: rgba(255, 69, 58, 0.85) !important;
  color: #ffffff !important;
  box-shadow: inset 0 0 0 2px rgba(255, 255, 255, 0.7) !important;
}

@keyframes decky-dictate-pulse {
  0%, 100% {
    filter: brightness(1);
  }
  50% {
    filter: brightness(1.14);
  }
}

@keyframes decky-dictate-breathe {
  0%, 100% {
    opacity: 0.45;
    transform: scale(0.95);
  }
  50% {
    opacity: 1;
    transform: scale(1.05);
  }
}
`;

/**
 * Play a subtle iOS-like dictation chime using Web Audio (zero external assets).
 */
export function playChime(kind: "start" | "stop" | "error", enabled: boolean): void {
  if (!enabled) return;
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const playTone = (freq: number, startOffset: number, duration: number, gainPeak: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + startOffset);
      gain.gain.setValueAtTime(0.0001, now + startOffset);
      gain.gain.exponentialRampToValueAtTime(gainPeak, now + startOffset + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + duration + 0.01);
    };

    if (kind === "start") {
      // Gentle rising two-note chime
      playTone(587.33, 0, 0.09, 0.07); // D5
      playTone(880.0, 0.065, 0.12, 0.08); // A5
    } else if (kind === "stop") {
      // Gentle falling two-note chime
      playTone(783.99, 0, 0.08, 0.06); // G5
      playTone(523.25, 0.06, 0.11, 0.06); // C5
    } else {
      // Short muted low tone
      playTone(260, 0, 0.14, 0.07);
    }

    window.setTimeout(() => {
      ctx.close().catch(() => undefined);
    }, 350);
  } catch {
    // Audio feedback is strictly best-effort
  }
}
