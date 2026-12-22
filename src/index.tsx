import {
  ButtonItem,
  DropdownItem,
  Field,
  PanelSection,
  PanelSectionRow,
  ToggleField,
  staticClasses,
} from "@decky/ui";
import {
  addEventListener,
  callable,
  definePlugin,
  removeEventListener,
  toaster,
} from "@decky/api";
import { useEffect, useState } from "react";
import { FaMicrophone } from "react-icons/fa";
import { matchSteamGameTitle } from "./gameNames";
import {
  DictationVisualState,
  InlineOskPatch,
  OskPatchDiagnostics,
  ShortcutButton,
} from "./oskPatch";
import { playChime } from "./styles";
import { injectText } from "./textInput";

interface PluginSettings {
  enabled: boolean;
  mock_mode: boolean;
  sound_cues: boolean;
  auto_stop_silence: boolean;
  silence_timeout_sec: number;
  strip_trailing_period: boolean;
  match_game_names: boolean;
  shortcut_button: ShortcutButton;
  active_model: string;
}

interface ModelInfo {
  id: string;
  name: string;
  kind: string;
  size_mb: number;
}

interface BackendStatus {
  recording: boolean;
  installing: boolean;
  recorder: string | null;
  engine_installed: boolean;
  active_model: string;
  active_model_installed: boolean;
  installed_models: string[];
  models: ModelInfo[];
  user: string;
}

interface SetupProgress {
  busy: boolean;
  stage: string;
  percent: number;
  detail: string;
}

const getSettings = callable<[], PluginSettings>("get_settings");
const updateSettings = callable<[patch: Partial<PluginSettings>], PluginSettings>("update_settings");
const getStatus = callable<[], BackendStatus>("get_status");
const installStt = callable<[model_id?: string], { ok: boolean; error?: string }>("install_stt");
const deleteModel = callable<[model_id: string], { ok: boolean; error?: string }>("delete_model");
const startDictation = callable<[], { ok: boolean; error?: string }>("start_dictation");
const stopDictation = callable<[], { ok: boolean; error?: string }>("stop_dictation");
const cancelDictation = callable<[], { ok: boolean }>("cancel_dictation");

const DEFAULT_SETTINGS: PluginSettings = {
  enabled: true,
  mock_mode: false,
  sound_cues: true,
  auto_stop_silence: true,
  silence_timeout_sec: 1.8,
  strip_trailing_period: true,
  match_game_names: true,
  shortcut_button: "START",
  active_model: "moonshine-tiny-en",
};

const HOLD_THRESHOLD_MS = 350;

const SHORTCUT_OPTIONS: { data: ShortcutButton; label: string }[] = [
  { data: "START", label: "Menu / Start (Recommended)" },
  { data: "L3", label: "L3 (Left Stick Click)" },
  { data: "OFF", label: "Disabled (Inline Key Only)" },
];

function Content({
  patch,
  settingsRef,
}: {
  patch: InlineOskPatch;
  settingsRef: { current: PluginSettings };
}) {
  const [settings, setSettings] = useState<PluginSettings>(settingsRef.current);
  const [status, setStatus] = useState<BackendStatus | null>(null);
  const [diag, setDiag] = useState<OskPatchDiagnostics>(() => patch.getDiagnostics());
  const [setupProgress, setSetupProgress] = useState<SetupProgress | null>(null);

  const refresh = async () => {
    setDiag(patch.getDiagnostics());
    try {
      const [s, st] = await Promise.all([getSettings(), getStatus()]);
      settingsRef.current = s;
      setSettings(s);
      setStatus(st);
    } catch (e) {
      console.error("[DeckyAddDict] Failed to refresh QAM state:", e);
    }
  };

  useEffect(() => {
    void refresh();
    const id = window.setInterval(() => {
      setDiag(patch.getDiagnostics());
    }, 1500);

    const progressListener = addEventListener<[progress: SetupProgress]>(
      "dictation_setup_progress",
      (progress) => {
        setSetupProgress(progress);
        if (!progress.busy) {
          void refresh();
        }
      },
    );

    return () => {
      window.clearInterval(id);
      removeEventListener("dictation_setup_progress", progressListener);
    };
  }, []);

  const setField = async <K extends keyof PluginSettings>(key: K, value: PluginSettings[K]) => {
    const next = await updateSettings({ [key]: value });
    settingsRef.current = next;
    setSettings(next);
    if (key === "enabled") {
      patch.setEnabled(Boolean(value));
      setDiag(patch.getDiagnostics());
    }
    if (key === "shortcut_button") {
      patch.setShortcutButton(value as ShortcutButton);
    }
    if (key === "active_model") {
      void refresh();
    }
  };

  const handleInstall = async () => {
    setSetupProgress({
      busy: true,
      stage: "downloading",
      percent: 0,
      detail: "Starting download...",
    });
    const res = await installStt(settings.active_model);
    if (!res.ok) {
      toaster.toast({
        title: "Decky Add-Dict Setup Failed",
        body: res.error ?? "Download failed",
      });
    } else {
      toaster.toast({
        title: "Decky Add-Dict Ready",
        body: "Local speech-to-text installed!",
      });
    }
    await refresh();
  };

  const handleDeleteModel = async () => {
    const res = await deleteModel(settings.active_model);
    if (!res.ok) {
      toaster.toast({
        title: "Delete Failed",
        body: res.error ?? "Could not delete model",
      });
    } else {
      toaster.toast({
        title: "Model Removed",
        body: `Deleted ${settings.active_model} from disk.`,
      });
    }
    await refresh();
  };

  const modelOptions = (status?.models ?? []).map((m) => ({
    data: m.id,
    label: status?.installed_models.includes(m.id) ? `${m.name} [Installed]` : m.name,
  }));

  const isBusy = Boolean(setupProgress?.busy || status?.installing);
  const selectedModelInstalled = Boolean(status?.active_model_installed);
  const readyForLocalStt = Boolean(status?.engine_installed && selectedModelInstalled);

  return (
    <>
      <PanelSection title="Local Speech-to-Text">
        {modelOptions.length > 0 && (
          <PanelSectionRow>
            <DropdownItem
              label="Dictation Model"
              rgOptions={modelOptions}
              selectedOption={settings.active_model}
              onChange={(opt) => void setField("active_model", String(opt.data))}
              disabled={isBusy}
            />
          </PanelSectionRow>
        )}
        <PanelSectionRow>
          <Field label="Status">
            {isBusy
              ? `${setupProgress?.detail ?? "Installing..."} (${setupProgress?.percent ?? 0}%)`
              : readyForLocalStt
                ? "Ready (Local CPU)"
                : "Not downloaded yet"}
          </Field>
        </PanelSectionRow>
        {!readyForLocalStt ? (
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              disabled={isBusy}
              onClick={() => void handleInstall()}
            >
              {isBusy ? "Downloading..." : "Download & Install Selected Model"}
            </ButtonItem>
          </PanelSectionRow>
        ) : (
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              disabled={isBusy || status?.recording}
              onClick={() => void handleDeleteModel()}
            >
              Delete Selected Model
            </ButtonItem>
          </PanelSectionRow>
        )}
      </PanelSection>

      <PanelSection title="Keyboard Dictation">
        <PanelSectionRow>
          <ToggleField
            label="Inline Keyboard Button"
            description="Adds a microphone key to the bottom-right of the Steam keyboard."
            checked={settings.enabled}
            onChange={(val) => void setField("enabled", val)}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <DropdownItem
            label="Keyboard Shortcut"
            description="Tap to toggle or press & hold to talk while the keyboard is open."
            rgOptions={SHORTCUT_OPTIONS}
            selectedOption={settings.shortcut_button}
            onChange={(opt) => void setField("shortcut_button", opt.data as ShortcutButton)}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ToggleField
            label="Match Steam Game Names"
            description="Snaps phrases like 'Bro Tato' to titles in your Steam library (0 MB)."
            checked={settings.match_game_names}
            onChange={(val) => void setField("match_game_names", val)}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ToggleField
            label="Strip Trailing Period"
            description="Removes a final '.' so search queries stay clean."
            checked={settings.strip_trailing_period}
            onChange={(val) => void setField("strip_trailing_period", val)}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ToggleField
            label="Auto-Stop on Silence"
            description="Automatically stops listening after a short pause (tap mode)."
            checked={settings.auto_stop_silence}
            onChange={(val) => void setField("auto_stop_silence", val)}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ToggleField
            label="Sound Cues"
            description="Play subtle iOS-style chimes when dictation starts and stops."
            checked={settings.sound_cues}
            onChange={(val) => void setField("sound_cues", val)}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ToggleField
            label="Test Mode (Mock STT)"
            description="Bypass local STT and type a test phrase instead."
            checked={settings.mock_mode}
            onChange={(val) => void setField("mock_mode", val)}
          />
        </PanelSectionRow>
      </PanelSection>

      <PanelSection title="Diagnostics">
        <PanelSectionRow>
          <Field label="Keyboard Patch">
            {diag.layoutApiFound
              ? `Active (${diag.patchedLayoutCount} layout${diag.patchedLayoutCount === 1 ? "" : "s"})`
              : "Open keyboard to activate"}
          </Field>
        </PanelSectionRow>
        <PanelSectionRow>
          <Field label="Audio Capture">
            {status?.recorder ?? "Checking..."}
          </Field>
        </PanelSectionRow>
        {diag.lastError && (
          <PanelSectionRow>
            <Field label="Last Error">{diag.lastError}</Field>
          </PanelSectionRow>
        )}
        <PanelSectionRow>
          <ButtonItem
            layout="below"
            onClick={() => {
              patch.reapply();
              void refresh();
            }}
          >
            Re-apply Keyboard Patch
          </ButtonItem>
        </PanelSectionRow>
      </PanelSection>
    </>
  );
}

export default definePlugin(() => {
  const settingsRef = { current: { ...DEFAULT_SETTINGS } };
  let currentState: DictationVisualState = "idle";
  let pressStartedAtMs: number | null = null;
  let startedByCurrentPress = false;

  const beginListening = async () => {
    const res = await startDictation();
    if (!res.ok) {
      startedByCurrentPress = false;
      pressStartedAtMs = null;
      playChime("error", settingsRef.current.sound_cues);
      patch.setVisualState("error");
      toaster.toast({
        title: "Decky Add-Dict",
        body: res.error ?? "Unable to start microphone recording.",
      });
      window.setTimeout(() => patch.setVisualState("idle"), 1000);
    }
  };

  const finishListening = async () => {
    await stopDictation();
  };

  // Hybrid Tap-to-Toggle + Hold-to-Talk (for both controller shortcut and touch)
  const handlePressDown = async () => {
    if (currentState === "processing") return;

    if (currentState === "listening") {
      // Tapping again while listening stops immediately
      startedByCurrentPress = false;
      pressStartedAtMs = null;
      await finishListening();
      return;
    }

    pressStartedAtMs = performance.now();
    startedByCurrentPress = true;
    await beginListening();
  };

  const handlePressUp = async () => {
    if (!startedByCurrentPress || pressStartedAtMs === null) return;
    const heldMs = performance.now() - pressStartedAtMs;
    startedByCurrentPress = false;
    pressStartedAtMs = null;

    // If the user held the button while speaking, stop & transcribe immediately on release!
    // If it was a quick tap (< 350ms), leave it listening until silence or next tap.
    if (heldMs >= HOLD_THRESHOLD_MS && currentState === "listening") {
      await finishListening();
    }
  };

  // Used for D-pad / Trackpad + A click on the inline key
  const handleToggle = async () => {
    if (currentState === "processing") return;
    if (currentState === "listening") {
      await finishListening();
    } else {
      await beginListening();
    }
  };

  const patch = new InlineOskPatch({
    onPressDown: () => {
      void handlePressDown();
    },
    onPressUp: () => {
      void handlePressUp();
    },
    onToggle: () => {
      void handleToggle();
    },
    onKeyboardClosed: () => {
      startedByCurrentPress = false;
      pressStartedAtMs = null;
      if (currentState === "listening") {
        void cancelDictation();
      }
    },
  });

  const stateListener = addEventListener<[state: DictationVisualState]>(
    "dictation_state",
    (nextState) => {
      currentState = nextState;
      patch.setVisualState(nextState);
    },
  );

  const levelListener = addEventListener<[level: number]>(
    "dictation_audio_level",
    (level) => {
      patch.setAudioLevel(level);
    },
  );

  const resultListener = addEventListener<[text: string]>(
    "dictation_result",
    (text) => {
      if (!text || !text.trim()) return;
      const finalText = settingsRef.current.match_game_names
        ? matchSteamGameTitle(text)
        : text;
      void injectText(finalText);
    },
  );

  const errorListener = addEventListener<[message: string]>(
    "dictation_error",
    (message) => {
      playChime("error", settingsRef.current.sound_cues);
      toaster.toast({
        title: "Decky Add-Dict Error",
        body: message,
      });
    },
  );

  void getSettings()
    .then((loaded) => {
      settingsRef.current = loaded;
      patch.setEnabled(loaded.enabled);
      patch.setShortcutButton(loaded.shortcut_button ?? "START");
      patch.start();
    })
    .catch((err) => {
      console.error("[DeckyAddDict] Initial getSettings failed, using defaults:", err);
      patch.start();
    });

  return {
    name: "Decky Add-Dict",
    titleView: <div className={staticClasses.Title}>Decky Add-Dict</div>,
    content: <Content patch={patch} settingsRef={settingsRef} />,
    icon: <FaMicrophone />,
    onDismount() {
      removeEventListener("dictation_state", stateListener);
      removeEventListener("dictation_audio_level", levelListener);
      removeEventListener("dictation_result", resultListener);
      removeEventListener("dictation_error", errorListener);
      patch.stop();
      void cancelDictation();
    },
  };
});
