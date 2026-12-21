import { afterEach, describe, expect, it, vi } from "vitest";
import type { NotificationSettings } from "$lib/types";
import {
  ALERT_SOUND_IDS,
  ALERT_SOUND_STORAGE_KEY,
  DEFAULT_ALERT_SOUND_SETTINGS,
  SOUND_PROFILES,
  loadAlertSoundSettings,
  normalizeAlertSoundSettings,
  playToneSequence,
  saveAlertSoundSettings,
  shouldPlayAlert,
  type AlertDecision,
  type AlertSoundSettings,
} from "./notification-sound";

const serverSettings = (over: Partial<NotificationSettings> = {}): NotificationSettings => ({
  enabled: true,
  on_complete: true,
  on_error: true,
  on_permission: true,
  language: "zh-CN",
  project_path_mode: "basename",
  wecom: { enabled: false, webhook_url: "" },
  http: { enabled: false, url: "", method: "POST" },
  ...over,
});

const soundSettings = (over: Partial<AlertSoundSettings> = {}): AlertSoundSettings => ({
  ...DEFAULT_ALERT_SOUND_SETTINGS,
  enabled: true,
  ...over,
});

const decision = (over: Partial<AlertDecision> = {}): AlertDecision => ({
  supported: true,
  settings: soundSettings(),
  serverSettings: serverSettings(),
  kind: "complete",
  visible: false,
  now: 100_000,
  ...over,
});

describe("normalizeAlertSoundSettings", () => {
  it("returns safe defaults for missing or malformed input", () => {
    expect(normalizeAlertSoundSettings(null)).toEqual(DEFAULT_ALERT_SOUND_SETTINGS);
    expect(normalizeAlertSoundSettings("nope")).toEqual(DEFAULT_ALERT_SOUND_SETTINGS);
    expect(
      normalizeAlertSoundSettings({
        enabled: "yes",
        sound: "siren",
        volume: "loud",
        onlyWhenAway: 1,
      }),
    ).toEqual(DEFAULT_ALERT_SOUND_SETTINGS);
  });

  it("clamps volume and accepts known sounds only", () => {
    expect(normalizeAlertSoundSettings({ sound: "bell", volume: 250 }).volume).toBe(100);
    expect(normalizeAlertSoundSettings({ sound: "bell", volume: -10 }).volume).toBe(0);
    expect(normalizeAlertSoundSettings({ sound: "bell", volume: 42.6 }).volume).toBe(43);
    expect(normalizeAlertSoundSettings({ sound: "alert" }).sound).toBe("alert");
    expect(normalizeAlertSoundSettings({ sound: "unknown" }).sound).toBe("chime");
    expect(normalizeAlertSoundSettings({ onlyWhenAway: false }).onlyWhenAway).toBe(false);
  });
});

describe("shouldPlayAlert", () => {
  it("requires the device switch, supported audio and non-zero volume", () => {
    expect(shouldPlayAlert(decision({ settings: soundSettings({ enabled: false }) }))).toBe(false);
    expect(shouldPlayAlert(decision({ supported: false }))).toBe(false);
    expect(shouldPlayAlert(decision({ settings: soundSettings({ volume: 0 }) }))).toBe(false);
  });

  it("reuses server-side master and per-event switches", () => {
    expect(shouldPlayAlert(decision({ serverSettings: null }))).toBe(false);
    expect(shouldPlayAlert(decision({ serverSettings: serverSettings({ enabled: false }) }))).toBe(
      false,
    );
    expect(
      shouldPlayAlert(
        decision({ kind: "error", serverSettings: serverSettings({ on_error: false }) }),
      ),
    ).toBe(false);
    expect(
      shouldPlayAlert(
        decision({ kind: "permission", serverSettings: serverSettings({ on_permission: false }) }),
      ),
    ).toBe(false);
  });

  it("stays quiet while actively viewing unless onlyWhenAway is off", () => {
    expect(shouldPlayAlert(decision({ visible: true }))).toBe(false);
    expect(
      shouldPlayAlert(
        decision({ visible: true, settings: soundSettings({ onlyWhenAway: false }) }),
      ),
    ).toBe(true);
    expect(shouldPlayAlert(decision({ visible: false }))).toBe(true);
  });

  it("dedupes the same run/kind inside the cooldown window", () => {
    expect(shouldPlayAlert(decision({ now: 100_000, lastPlayedAt: 95_000 }))).toBe(false);
    expect(shouldPlayAlert(decision({ now: 100_000, lastPlayedAt: 80_000 }))).toBe(true);
  });

  it("force bypasses visibility and dedupe but not the server switches", () => {
    expect(
      shouldPlayAlert(decision({ visible: true, now: 100_000, lastPlayedAt: 99_999 }), true),
    ).toBe(true);
    expect(
      shouldPlayAlert(decision({ serverSettings: serverSettings({ enabled: false }) }), true),
    ).toBe(false);
    expect(shouldPlayAlert(decision({ settings: soundSettings({ enabled: false }) }), true)).toBe(
      false,
    );
  });
});

describe("sound profiles", () => {
  it("defines a non-empty valid profile for every selectable sound", () => {
    for (const id of ALERT_SOUND_IDS) {
      const notes = SOUND_PROFILES[id];
      expect(notes.length).toBeGreaterThan(0);
      for (const note of notes) {
        expect(note.freq).toBeGreaterThan(100);
        expect(note.freq).toBeLessThan(5000);
        expect(note.duration).toBeGreaterThan(0);
        expect(note.start).toBeGreaterThanOrEqual(0);
        expect(note.gain).toBeGreaterThan(0);
      }
    }
  });
});

describe("playToneSequence", () => {
  function fakeContext() {
    const oscStarts: number[] = [];
    const oscStops: number[] = [];
    const oscTypes: string[] = [];
    const gainRamps: number[] = [];
    const ctx = {
      currentTime: 10,
      destination: {},
      createOscillator: () => ({
        type: "sine",
        frequency: { setValueAtTime: () => undefined },
        connect: () => undefined,
        start: (t: number) => {
          oscStarts.push(t);
        },
        stop: (t: number) => {
          oscStops.push(t);
        },
      }),
      createGain: () => ({
        gain: {
          setValueAtTime: () => undefined,
          linearRampToValueAtTime: (v: number) => gainRamps.push(v),
          exponentialRampToValueAtTime: () => undefined,
        },
        connect: () => undefined,
      }),
    };
    return { ctx, oscStarts, oscStops, oscTypes, gainRamps };
  }

  it("schedules every note of the chosen profile", () => {
    const fake = fakeContext();
    const ok = playToneSequence("pulse", 50, {
      context: fake.ctx as unknown as AudioContext,
    });
    expect(ok).toBe(true);
    expect(fake.oscStarts).toHaveLength(SOUND_PROFILES.pulse.length);
    expect(fake.oscStops.length).toBe(fake.oscStarts.length);
    // First note starts just after the context's current time.
    expect(fake.oscStarts[0]).toBeCloseTo(10.02, 5);
    // Peak gain scales with volume (50% → 0.12 * relative gain).
    expect(fake.gainRamps[0]).toBeLessThan(0.24);
    expect(fake.gainRamps[0]).toBeGreaterThan(0);
  });

  it("refuses to play at zero volume or without an audio context", () => {
    const fake = fakeContext();
    expect(playToneSequence("chime", 0, { context: fake.ctx as unknown as AudioContext })).toBe(
      false,
    );
    expect(fake.oscStarts).toHaveLength(0);
    expect(playToneSequence("chime", 70)).toBe(false);
  });
});

describe("localStorage persistence", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("round-trips device-local settings", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
      },
    });
    expect(loadAlertSoundSettings()).toEqual(DEFAULT_ALERT_SOUND_SETTINGS);

    saveAlertSoundSettings({
      enabled: true,
      sound: "bell",
      volume: 55,
      onlyWhenAway: false,
    });
    expect(store.has(ALERT_SOUND_STORAGE_KEY)).toBe(true);
    expect(loadAlertSoundSettings()).toEqual({
      enabled: true,
      sound: "bell",
      volume: 55,
      onlyWhenAway: false,
    });

    store.set(ALERT_SOUND_STORAGE_KEY, "{not json");
    expect(loadAlertSoundSettings()).toEqual(DEFAULT_ALERT_SOUND_SETTINGS);
  });
});
