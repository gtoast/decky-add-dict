import { DICTATE_KEY, OSK_CSS, STYLE_ID } from "./styles";

export type DictationVisualState = "idle" | "listening" | "processing" | "error";

export type ShortcutButton = "START" | "L3" | "OFF";

// Values from @decky/ui GamepadButton enum (verified forwarded by Steam's OSK Action Set)
const SHORTCUT_TO_GAMEPAD_BUTTON: Record<Exclude<ShortcutButton, "OFF">, number> = {
  START: 14, // Menu / Start
  L3: 15, // LSTICK_CLICK
};

export interface OskPatchDiagnostics {
  enabled: boolean;
  layoutApiFound: boolean;
  patchedLayoutCount: number;
  keyboardDetected: boolean;
  keyboardOpen: boolean;
  inlineKeyMounted: boolean;
  lastError: string | null;
}

interface KeySpec {
  key: string;
  label?: string;
  type?: number;
  strLocDescription?: string;
  [k: string]: unknown;
}

interface LayoutObject {
  rgLayout: ((opts?: unknown) => KeySpec[][]) & {
    __deckyDictateOrig?: (opts?: unknown) => KeySpec[][];
  };
  rgKeycodes?: (number[][] & { __deckyDictateOrig?: number[][] });
}

interface KeyboardInstance {
  m_keyboardDiv?: HTMLElement | null;
  props?: {
    VirtualKeyboardManager?: {
      m_bIsVirtualKeyboardShowing?: { Value?: boolean };
    };
  };
  state?: {
    standardLayout?: LayoutObject;
  };
  HandleTrackpadClick?: (...args: unknown[]) => unknown;
  TypeKeyInternal?: ((spec: { strKey?: string; [k: string]: unknown }) => unknown) & {
    __deckyDictateOrig?: (spec: { strKey?: string; [k: string]: unknown }) => unknown;
  };
  forceUpdate?: () => void;
}

interface SteamWindow {
  BrowserWindow?: Window;
}

interface SteamUIStore {
  ActiveWindowInstance?: SteamWindow;
  WindowStore?: {
    SteamUIWindows?: SteamWindow[];
  };
}

interface VgpButtonEvent extends Event {
  detail?: {
    button?: number;
    is_repeat?: boolean;
  };
}

const META_KEY_TYPE = 4;

const DICTATE_KEY_SPEC: KeySpec = {
  key: DICTATE_KEY,
  label: "Mic",
  type: META_KEY_TYPE,
  strLocDescription: "Dictate",
};

const POLL_MS = 350;

export class InlineOskPatch {
  private enabled = true;
  private running = false;
  private pollTimer: number | null = null;
  private patchedLayouts = new Set<LayoutObject>();
  private patchedProtos = new Set<object>();
  private injectedDocs = new Set<Document>();
  private boundWindows = new Set<Window>();
  private pointerBoundEls = new WeakSet<HTMLElement>();
  private visualState: DictationVisualState = "idle";
  private audioLevel = 0;
  private wasOpen = false;
  private lastError: string | null = null;
  private shortcutButton: ShortcutButton = "START";
  private shortcutDown = false;
  private lastPointerInteractionMs = 0;

  private readonly onPressDown: () => void;
  private readonly onPressUp: () => void;
  private readonly onToggle: () => void;
  private readonly onKeyboardClosed: () => void;

  constructor(opts: {
    onPressDown: () => void;
    onPressUp: () => void;
    onToggle: () => void;
    onKeyboardClosed: () => void;
  }) {
    this.onPressDown = opts.onPressDown;
    this.onPressUp = opts.onPressUp;
    this.onToggle = opts.onToggle;
    this.onKeyboardClosed = opts.onKeyboardClosed;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.tick();
    this.pollTimer = window.setInterval(() => this.tick(), POLL_MS);
  }

  public stop(): void {
    this.running = false;
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.detachWindowListeners();
    this.restoreAll();
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.restoreAll();
    } else if (this.running) {
      this.tick();
    }
  }

  public setShortcutButton(button: ShortcutButton): void {
    this.shortcutButton = button;
    this.shortcutDown = false;
  }

  public setVisualState(state: DictationVisualState): void {
    this.visualState = state;
    this.syncDomVisuals();
  }

  public setAudioLevel(level: number): void {
    this.audioLevel = Math.max(0, Math.min(1, level));
    this.syncDomVisuals();
  }

  public reapply(): void {
    this.lastError = null;
    if (this.enabled) {
      this.tick();
    }
  }

  public getDiagnostics(): OskPatchDiagnostics {
    const docs = this.getDocuments();
    let keyboardDetected = false;
    let keyboardOpen = false;
    let inlineKeyMounted = false;

    for (const doc of docs) {
      const kb = this.findKeyboard(doc);
      if (kb) {
        keyboardDetected = true;
        if (this.isKeyboardOpen(kb)) keyboardOpen = true;
      }
      if (doc.querySelector(`[data-key="${DICTATE_KEY}"]`)) {
        inlineKeyMounted = true;
      }
    }

    return {
      enabled: this.enabled,
      layoutApiFound: this.patchedLayouts.size > 0,
      patchedLayoutCount: this.patchedLayouts.size,
      keyboardDetected,
      keyboardOpen,
      inlineKeyMounted,
      lastError: this.lastError,
    };
  }

  private isBottomRow(row: KeySpec[]): boolean {
    return row.some((entry) => {
      const items = Array.isArray(entry) ? entry : [entry];
      return items.some((k) => k && typeof k === "object" && k.key === " ");
    });
  }

  private getInsertIndex(bottomRow: KeySpec[]): number {
    for (let i = bottomRow.length - 1; i >= 0; i--) {
      const k = bottomRow[i];
      const keyName = typeof k?.key === "string" ? k.key.toLowerCase() : "";
      if (keyName.includes("hide") || keyName.includes("dismiss") || keyName.includes("close")) {
        return i;
      }
    }
    return bottomRow.length;
  }

  private patchLayoutObject(layout: LayoutObject | undefined): boolean {
    if (!layout || typeof layout.rgLayout !== "function") return false;
    if (layout.rgLayout.__deckyDictateOrig) return false;

    const origRgLayout = layout.rgLayout;
    const self = this;

    const wrappedRgLayout = function (this: unknown, opts?: unknown): KeySpec[][] {
      const rows = origRgLayout.call(this, opts);
      if (!self.enabled || !Array.isArray(rows) || rows.length < 2) return rows;

      const lastIdx = rows.length - 1;
      const bottomRow = rows[lastIdx];
      if (!Array.isArray(bottomRow) || !self.isBottomRow(bottomRow)) return rows;
      if (bottomRow.some((k) => k?.key === DICTATE_KEY)) return rows;

      const insertAt = self.getInsertIndex(bottomRow);
      const nextBottom = [
        ...bottomRow.slice(0, insertAt),
        DICTATE_KEY_SPEC,
        ...bottomRow.slice(insertAt),
      ];

      return [...rows.slice(0, lastIdx), nextBottom];
    } as LayoutObject["rgLayout"];

    wrappedRgLayout.__deckyDictateOrig = origRgLayout;
    layout.rgLayout = wrappedRgLayout;

    if (Array.isArray(layout.rgKeycodes) && !layout.rgKeycodes.__deckyDictateOrig) {
      const origCodes = layout.rgKeycodes;
      const nextCodes = origCodes.map((r) => (Array.isArray(r) ? [...r] : r)) as NonNullable<
        LayoutObject["rgKeycodes"]
      >;
      const lastIdx = nextCodes.length - 1;
      if (lastIdx >= 1 && Array.isArray(nextCodes[lastIdx])) {
        const insertAt = Math.max(0, nextCodes[lastIdx].length - 1);
        nextCodes[lastIdx].splice(insertAt, 0, 0);
      }
      nextCodes.__deckyDictateOrig = origCodes;
      layout.rgKeycodes = nextCodes;
    }

    this.patchedLayouts.add(layout);
    return true;
  }

  private patchKeyboardProto(kb: KeyboardInstance): boolean {
    const proto = Object.getPrototypeOf(kb) as KeyboardInstance | null;
    if (!proto || typeof proto.TypeKeyInternal !== "function") return false;
    if (proto.TypeKeyInternal.__deckyDictateOrig) return false;

    const origTypeKeyInternal = proto.TypeKeyInternal;
    const self = this;

    const wrappedTypeKey = function (
      this: KeyboardInstance,
      spec: { strKey?: string; [k: string]: unknown },
    ) {
      if (self.enabled && spec?.strKey === DICTATE_KEY) {
        // If touch pointerdown/pointerup just handled this press, don't double-toggle on Steam's synthetic click.
        if (performance.now() - self.lastPointerInteractionMs < 450) {
          return;
        }
        try {
          self.onToggle();
        } catch (e) {
          self.lastError = `onToggle error: ${String(e)}`;
        }
        return;
      }
      return origTypeKeyInternal.call(this, spec);
    } as NonNullable<KeyboardInstance["TypeKeyInternal"]>;

    wrappedTypeKey.__deckyDictateOrig = origTypeKeyInternal;
    proto.TypeKeyInternal = wrappedTypeKey;
    this.patchedProtos.add(proto);
    return true;
  }

  private getDocuments(): Document[] {
    const docs = new Set<Document>();
    const store = (window as unknown as { SteamUIStore?: SteamUIStore }).SteamUIStore;
    const add = (win?: SteamWindow) => {
      try {
        if (win?.BrowserWindow?.document) docs.add(win.BrowserWindow.document);
      } catch {
        // Ignore cross-window access errors
      }
    };
    add(store?.ActiveWindowInstance);
    try {
      for (const w of store?.WindowStore?.SteamUIWindows ?? []) add(w);
    } catch {
      // Ignore
    }
    if (document) docs.add(document);
    return [...docs];
  }

  private findKeyboard(doc: Document): KeyboardInstance | null {
    const keyEl = doc.querySelector("[data-key]");
    if (!keyEl) return null;
    const fiberKey = Object.keys(keyEl).find((k) => k.startsWith("__reactFiber"));
    if (!fiberKey) return null;

    let fiber = (keyEl as unknown as Record<string, { stateNode?: unknown; return?: unknown }>)[
      fiberKey
    ];
    while (fiber) {
      const node = fiber.stateNode as KeyboardInstance | null | undefined;
      if (node && typeof node.HandleTrackpadClick === "function") {
        return node;
      }
      fiber = fiber.return as typeof fiber;
    }
    return null;
  }

  private isKeyboardOpen(kb: KeyboardInstance): boolean {
    if (!kb.m_keyboardDiv?.isConnected) return false;
    if (kb.m_keyboardDiv.ownerDocument?.visibilityState === "hidden") return false;
    return kb.props?.VirtualKeyboardManager?.m_bIsVirtualKeyboardShowing?.Value !== false;
  }

  private isAnyKeyboardOpen(): boolean {
    for (const doc of this.getDocuments()) {
      const kb = this.findKeyboard(doc);
      if (kb && this.isKeyboardOpen(kb)) return true;
    }
    return false;
  }

  private readonly handleVgpButtonDown = (ev: Event): void => {
    if (!this.enabled || this.shortcutButton === "OFF") return;
    const e = ev as VgpButtonEvent;
    const targetCode = SHORTCUT_TO_GAMEPAD_BUTTON[this.shortcutButton];
    if (e.detail?.button !== targetCode) return;
    if (!this.isAnyKeyboardOpen()) return;

    e.stopImmediatePropagation();
    e.preventDefault();
    if (e.detail?.is_repeat || this.shortcutDown) return;

    this.shortcutDown = true;
    try {
      this.onPressDown();
    } catch (err) {
      this.lastError = `shortcut down error: ${String(err)}`;
    }
  };

  private readonly handleVgpButtonUp = (ev: Event): void => {
    if (!this.enabled || this.shortcutButton === "OFF") return;
    const e = ev as VgpButtonEvent;
    const targetCode = SHORTCUT_TO_GAMEPAD_BUTTON[this.shortcutButton];
    if (e.detail?.button !== targetCode) return;
    if (!this.shortcutDown) return;

    e.stopImmediatePropagation();
    e.preventDefault();
    this.shortcutDown = false;
    try {
      this.onPressUp();
    } catch (err) {
      this.lastError = `shortcut up error: ${String(err)}`;
    }
  };

  /**
   * Attaches capture-phase vgp_onbuttondown / vgp_onbuttonup listeners to Steam's Big Picture
   * BrowserWindow so R3/L3/R4/L4/Start work reliably while the OSK is open.
   */
  private ensureWindowListeners(doc: Document): void {
    const win = doc.defaultView;
    if (!win || this.boundWindows.has(win)) return;
    try {
      win.addEventListener("vgp_onbuttondown", this.handleVgpButtonDown, true);
      win.addEventListener("vgp_onbuttonup", this.handleVgpButtonUp, true);
      this.boundWindows.add(win);
    } catch (e) {
      this.lastError = `window listener error: ${String(e)}`;
    }
  }

  private detachWindowListeners(): void {
    for (const win of this.boundWindows) {
      try {
        win.removeEventListener("vgp_onbuttondown", this.handleVgpButtonDown, true);
        win.removeEventListener("vgp_onbuttonup", this.handleVgpButtonUp, true);
      } catch {
        // Ignore closed windows
      }
    }
    this.boundWindows.clear();
    this.shortcutDown = false;
  }

  /**
   * Binds direct pointerdown/pointerup listeners to the inline mic key so touchscreen
   * press-and-hold starts listening immediately on touch and transcribes on release.
   */
  private bindPointerHandlers(el: HTMLElement): void {
    if (this.pointerBoundEls.has(el)) return;
    this.pointerBoundEls.add(el);

    el.addEventListener("pointerdown", () => {
      if (!this.enabled) return;
      this.lastPointerInteractionMs = performance.now();
      this.onPressDown();
    });

    const handleRelease = () => {
      if (!this.enabled) return;
      this.lastPointerInteractionMs = performance.now();
      this.onPressUp();
    };

    el.addEventListener("pointerup", handleRelease);
    el.addEventListener("pointercancel", handleRelease);
  }

  private ensureStyles(doc: Document): void {
    if (doc.getElementById(STYLE_ID)) return;
    const style = doc.createElement("style");
    style.id = STYLE_ID;
    style.textContent = OSK_CSS;
    doc.head?.appendChild(style);
    this.injectedDocs.add(doc);
  }

  private syncDomVisuals(): void {
    for (const doc of this.getDocuments()) {
      const el = doc.querySelector<HTMLElement>(`[data-key="${DICTATE_KEY}"]`);
      if (!el) continue;
      this.bindPointerHandlers(el);
      el.setAttribute("data-dictate-state", this.visualState);
      el.style.setProperty("--dictate-level", this.audioLevel.toFixed(3));
    }
  }

  private tick(): void {
    if (!this.enabled) return;

    try {
      let anyOpen = false;

      for (const doc of this.getDocuments()) {
        this.ensureWindowListeners(doc);
        const kb = this.findKeyboard(doc);
        if (!kb) continue;

        this.ensureStyles(doc);
        const layoutChanged = this.patchLayoutObject(kb.state?.standardLayout);
        const protoChanged = this.patchKeyboardProto(kb);
        const keyPresent = Boolean(kb.m_keyboardDiv?.querySelector(`[data-key="${DICTATE_KEY}"]`));

        if (layoutChanged || protoChanged || !keyPresent) {
          kb.forceUpdate?.();
        }

        if (this.isKeyboardOpen(kb)) {
          anyOpen = true;
        }
      }

      this.syncDomVisuals();

      if (this.wasOpen && !anyOpen) {
        this.shortcutDown = false;
        this.onKeyboardClosed();
      }
      this.wasOpen = anyOpen;
    } catch (e) {
      this.lastError = `tick error: ${String(e)}`;
      console.error("[SteamDictation] OSK patch tick error:", e);
    }
  }

  private restoreAll(): void {
    for (const layout of this.patchedLayouts) {
      if (layout.rgLayout?.__deckyDictateOrig) {
        layout.rgLayout = layout.rgLayout.__deckyDictateOrig;
      }
      if (layout.rgKeycodes?.__deckyDictateOrig) {
        layout.rgKeycodes = layout.rgKeycodes.__deckyDictateOrig;
      }
    }
    this.patchedLayouts.clear();

    for (const proto of this.patchedProtos) {
      const p = proto as KeyboardInstance;
      if (p.TypeKeyInternal?.__deckyDictateOrig) {
        p.TypeKeyInternal = p.TypeKeyInternal.__deckyDictateOrig;
      }
    }
    this.patchedProtos.clear();

    for (const doc of this.injectedDocs) {
      try {
        doc.getElementById(STYLE_ID)?.remove();
      } catch {
        // Ignore detached docs
      }
    }
    this.injectedDocs.clear();

    for (const doc of this.getDocuments()) {
      const kb = this.findKeyboard(doc);
      kb?.forceUpdate?.();
    }
  }
}
