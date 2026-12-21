/**
 * Browser alert sounds for finished / failed / approval-waiting turns.
 *
 * Complements desktop notifications (which need permission and HTTPS): sounds
 * are synthesized with the Web Audio API, need no asset files, and work on
 * plain HTTP LAN deployments where the Notification API is unavailable.
 *
 * Design notes:
 * - Device-local settings live in `localStorage` (volume / sound taste is per
 *   device, just like notification permission).
 * - Server-side notification settings still gate which events may alert, so
 *   muting the master switch or an event in Settings silences both channels.
 * - Playback is best-effort: browsers may keep the AudioContext suspended until
 *   a user gesture; `unlockAlertSound()` resumes it on the first interaction.
 */
import type { BusEvent, NotificationSettings } from "$lib/types";
import {
  DEDUP_MS,
  classifyBusEvent,
  eventAllowed,
  getCachedNotificationSettings,
  isActivelyViewing,
  type DesktopNotifyKind,
} from "$lib/utils/desktop-notifications";
import { dbg, dbgWarn } from "$lib/utils/debug";

export type AlertSoundId = "chime" | "bell" | "pulse" | "alert";

export interface AlertSoundSettings {
  enabled: boolean;
  sound: AlertSoundId;
  /** Playback volume, 0–100. */
  volume: number;
  /** Stay quiet while this tab is focused and visible. */
  onlyWhenAway: boolean;
}

export const ALERT_SOUND_STORAGE_KEY = "ocv:alert-sound";
export const ALERT_SOUND_IDS: AlertSoundId[] = ["chime", "bell", "pulse", "alert"];

export const DEFAULT_ALERT_SOUND_SETTINGS: AlertSoundSettings = {
  enabled: false,
  sound: "chime",
  volume: 70,
  onlyWhenAway: true,
};

export interface ToneNote {
  freq: number;
  /** Offset from the start of the sequence, in seconds. */
  start: number;
  /** Note length in seconds. */
  duration: number;
  wave: OscillatorType;
  /** Relative gain before the master volume is applied. */
  gain: number;
}

/**
 * Short, recognizable tone sequences. Kept pure data so tests can assert the
 * profiles without needing a Web Audio implementation.
 */
export const SOUND_PROFILES: Record<AlertSoundId, ToneNote[]> = {
  // Rising three-note chime: pleasant default for completed turns.
  chime: [
    { freq: 783.99, start: 0, duration: 0.32, wave: "sine", gain: 0.9 },
    { freq: 1046.5, start: 0.1, duration: 0.34, wave: "sine", gain: 0.9 },
    { freq: 1318.51, start: 0.2, duration: 0.45, wave: "sine", gain: 0.8 },
  ],
  // Soft bell with a harmonic partial: approval / completion.
  bell: [
    { freq: 880, start: 0, duration: 0.75, wave: "triangle", gain: 0.8 },
    { freq: 1318.51, start: 0, duration: 0.55, wave: "sine", gain: 0.35 },
    { freq: 1760, start: 0.04, duration: 0.4, wave: "sine", gain: 0.2 },
  ],
  // Two quick pings: attention without being alarming.
  pulse: [
    { freq: 987.77, start: 0, duration: 0.14, wave: "sine", gain: 0.9 },
    { freq: 987.77, start: 0.2, duration: 0.14, wave: "sine", gain: 0.9 },
  ],
  // Brighter triple beep: failures and approval prompts.
  alert: [
    { freq: 880, start: 0, duration: 0.11, wave: "triangle", gain: 0.9 },
    { freq: 880, start: 0.16, duration: 0.11, wave: "triangle", gain: 0.9 },
    { freq: 1108.73, start: 0.32, duration: 0.2, wave: "triangle", gain: 0.9 },
  ],
};

function isSoundId(value: unknown): value is AlertSoundId {
  return typeof value === "string" && (ALERT_SOUND_IDS as string[]).includes(value);
}

/** Coerce persisted/partial data into a valid settings object. */
export function normalizeAlertSoundSettings(raw: unknown): AlertSoundSettings {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<AlertSoundSettings>;
  const volumeRaw = Number(input.volume);
  const volume = Number.isFinite(volumeRaw)
    ? Math.min(100, Math.max(0, Math.round(volumeRaw)))
    : DEFAULT_ALERT_SOUND_SETTINGS.volume;
  return {
    enabled: input.enabled === true,
    sound: isSoundId(input.sound) ? input.sound : DEFAULT_ALERT_SOUND_SETTINGS.sound,
    volume,
    onlyWhenAway:
      typeof input.onlyWhenAway === "boolean"
        ? input.onlyWhenAway
        : DEFAULT_ALERT_SOUND_SETTINGS.onlyWhenAway,
  };
}

export function loadAlertSoundSettings(): AlertSoundSettings {
  if (typeof window === "undefined") return { ...DEFAULT_ALERT_SOUND_SETTINGS };
  try {
    const raw = window.localStorage.getItem(ALERT_SOUND_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_ALERT_SOUND_SETTINGS };
    return normalizeAlertSoundSettings(JSON.parse(raw));
  } catch (e) {
    dbgWarn("alert-sound", "load settings failed", e);
    return { ...DEFAULT_ALERT_SOUND_SETTINGS };
  }
}

export function saveAlertSoundSettings(settings: AlertSoundSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      ALERT_SOUND_STORAGE_KEY,
      JSON.stringify(normalizeAlertSoundSettings(settings)),
    );
  } catch (e) {
    dbgWarn("alert-sound", "persist settings failed", e);
  }
}

export interface AlertDecision {
  supported: boolean;
  settings: AlertSoundSettings;
  serverSettings: NotificationSettings | null;
  kind: DesktopNotifyKind;
  visible: boolean;
  now: number;
  lastPlayedAt?: number;
}

/**
 * Pure gate in front of sound synthesis. Mirrors desktop notifications:
 * master + per-event switches apply, and the same run/kind is not repeated
 * within `DEDUP_MS` unless `force` (the settings test button) is set.
 */
export function shouldPlayAlert(d: AlertDecision, force = false): boolean {
  if (!d.supported || !d.settings.enabled) return false;
  if (d.settings.volume <= 0) return false;
  if (!eventAllowed(d.serverSettings, d.kind)) return false;
  if (force) return true;
  if (d.settings.onlyWhenAway && d.visible) return false;
  if (d.lastPlayedAt !== undefined && d.now - d.lastPlayedAt < DEDUP_MS) return false;
  return true;
}

type AudioContextCtor = typeof AudioContext;

function audioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as typeof window & { webkitAudioContext?: AudioContextCtor };
  return (w.AudioContext ?? w.webkitAudioContext ?? null) as AudioContextCtor | null;
}

export function isAlertSoundSupported(): boolean {
  return audioContextCtor() !== null;
}

let sharedContext: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  const Ctor = audioContextCtor();
  if (!Ctor) return null;
  try {
    if (!sharedContext || sharedContext.state === "closed") {
      sharedContext = new Ctor();
    }
    if (sharedContext.state === "suspended") {
      void sharedContext.resume().catch(() => undefined);
    }
    return sharedContext;
  } catch (e) {
    dbgWarn("alert-sound", "AudioContext unavailable", e);
    return null;
  }
}

/**
 * Play one of the built-in tone profiles. Returns false when Web Audio is not
 * available or the context is still blocked by autoplay policy.
 */
export function playToneSequence(
  sound: AlertSoundId,
  volume: number,
  options?: { context?: AudioContext; now?: number },
): boolean {
  const audio = options?.context ?? getAudioContext();
  if (!audio) return false;
  const level = Math.min(100, Math.max(0, volume)) / 100;
  if (level <= 0) return false;
  const notes = SOUND_PROFILES[sound] ?? SOUND_PROFILES.chime;
  const base = (options?.now ?? audio.currentTime) + 0.02;

  try {
    for (const note of notes) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = note.wave;
      osc.frequency.setValueAtTime(note.freq, base + note.start);
      const peak = Math.max(0.0001, 0.24 * note.gain * level);
      const start = base + note.start;
      const end = start + note.duration;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(peak, start + Math.min(0.02, note.duration / 4));
      gain.gain.exponentialRampToValueAtTime(0.0001, end);
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(start);
      osc.stop(end + 0.03);
    }
    return true;
  } catch (e) {
    dbgWarn("alert-sound", "playback failed", e);
    return false;
  }
}

/** Call from a click handler so the browser allows later automatic tones. */
export function unlockAlertSound(): void {
  getAudioContext();
}

/** Settings-page preview: plays the draft sound immediately, ignoring gates. */
export function playAlertPreview(settings: AlertSoundSettings): boolean {
  if (!isAlertSoundSupported()) return false;
  return playToneSequence(settings.sound, Math.max(settings.volume, 1));
}

const lastPlayed = new Map<string, number>();

function pageIsVisible(): boolean {
  if (typeof document === "undefined") return false;
  return isActivelyViewing(
    document.visibilityState,
    typeof document.hasFocus === "function" ? document.hasFocus() : true,
  );
}

function isBrowserEventAllowed(
  ev: BusEvent,
  settings: AlertSoundSettings,
  force: boolean,
): boolean {
  const kind = classifyBusEvent(ev);
  if (!kind) return false;
  const now = Date.now();
  const key = `${ev.run_id}:${kind}`;
  const allowed = shouldPlayAlert(
    {
      supported: isAlertSoundSupported(),
      settings,
      serverSettings: getCachedNotificationSettings(),
      kind,
      visible: pageIsVisible(),
      now,
      lastPlayedAt: lastPlayed.get(key),
    },
    force,
  );
  if (!allowed) return false;
  if (!force) lastPlayed.set(key, now);
  return true;
}

/** Event-middleware hook: play the configured sound when a live event matches. */
export function notifyAlertSound(ev: BusEvent): void {
  const settings = loadAlertSoundSettings();
  if (!settings.enabled) return;
  if (!isBrowserEventAllowed(ev, settings, false)) return;
  const ok = playToneSequence(settings.sound, settings.volume);
  dbg("alert-sound", "played", { sound: settings.sound, ok });
}

/**
 * Install one-shot listeners that unlock Web Audio on the first gesture.
 * Returns a cleanup function (for tests/HMR); safe to call once at startup.
 */
export function initAlertSoundUnlock(): () => void {
  if (typeof window === "undefined") return () => {};
  let done = false;
  const unlock = () => {
    if (done) return;
    done = true;
    unlockAlertSound();
    window.removeEventListener("pointerdown", unlock, true);
    window.removeEventListener("keydown", unlock, true);
  };
  window.addEventListener("pointerdown", unlock, true);
  window.addEventListener("keydown", unlock, true);
  return () => {
    window.removeEventListener("pointerdown", unlock, true);
    window.removeEventListener("keydown", unlock, true);
  };
}

/** Test seam: forget dedupe history between tests/HMR. */
export function resetAlertSoundState(): void {
  lastPlayed.clear();
  sharedContext = null;
}
