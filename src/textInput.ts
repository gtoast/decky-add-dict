interface SteamInputClient {
  ControllerKeyboardSendText?: (text: string) => void;
}

interface SteamClientGlobal {
  Input?: SteamInputClient;
}

function getSteamInput(): SteamInputClient | undefined {
  return (window as unknown as { SteamClient?: SteamClientGlobal }).SteamClient?.Input;
}

const delay = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/**
 * Types dictated text directly into the currently focused SteamOS / Gamescope text field
 * using Steam's native CEF ControllerKeyboardSendText API (works on SteamOS & Bazzite
 * without root, uinput, ydotool, or xdotool).
 */
export async function injectText(text: string): Promise<boolean> {
  const cleaned = text.trim();
  if (!cleaned) return false;

  const input = getSteamInput();
  if (!input?.ControllerKeyboardSendText) {
    console.warn("[SteamDictation] SteamClient.Input.ControllerKeyboardSendText unavailable");
    return false;
  }

  // Send in small chunks / characters with tiny pacing to avoid dropped keystrokes
  // in Gamescope XWayland games while still feeling instantaneous.
  for (const ch of cleaned) {
    input.ControllerKeyboardSendText(ch);
    await delay(4);
  }
  return true;
}
