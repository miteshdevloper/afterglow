export type NativePlaybackState = {
  id: string;
  title: string;
  artist: string;
  playing: boolean;
  position: number;
  duration: number;
  canNext: boolean;
  canPrev: boolean;
  artwork: string;
};

type NativeBridge = {
  update?: (state: string) => void;
  haptic?: (kind: string) => void;
  keepAwake?: (awake: boolean) => void;
};

declare global {
  interface Window {
    AfterGlowNative?: NativeBridge;
    __afterglowNative?: { command: (command: string, value?: number) => void };
    __afterglowBack?: () => boolean;
  }
}

export const nativeShell = typeof window !== 'undefined' && !!window.AfterGlowNative;

let lastState = '';
let started = false;

/** Push lock-screen/notification state. Android owns the foreground service. */
export function pushNativeState(state: NativePlaybackState | null) {
  const bridge = window.AfterGlowNative;
  if (!bridge?.update) return;
  // Do not spin up a foreground service before the first track is selected.
  if (!state && !started) return;
  started = !!state;
  // Whole-second resolution keeps the lock-screen scrubber accurate without
  // crossing the JS/Java bridge on every playback tick.
  const payload = state
    ? { ...state, position: Math.round(state.position), duration: Math.round(state.duration) }
    : { id: '' };
  const json = JSON.stringify(payload);
  if (json === lastState) return;
  lastState = json;
  try { bridge.update(json); } catch { /* The shell is optional. */ }
}

export function nativeHaptic(kind: 'light' | 'medium' = 'light') {
  try { window.AfterGlowNative?.haptic?.(kind); } catch { /* Desktop and browsers have no bridge. */ }
}

export function nativeKeepAwake(awake: boolean) {
  try { window.AfterGlowNative?.keepAwake?.(awake); } catch { /* The shell is optional. */ }
}
