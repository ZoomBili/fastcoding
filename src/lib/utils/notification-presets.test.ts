import { describe, expect, it } from "vitest";
import {
  HTTP_NOTIFICATION_PRESETS,
  detectHttpPreset,
  presetToHttpForm,
} from "./notification-presets";

const SAMPLE: Record<string, string> = {
  event: "run_completed",
  title: 'OpenCovibe · "Fix" \\ login',
  status: "completed",
  status_label: "Task completed",
  run_id: "run-1",
  run_name: "Fix login",
  session: "Fix login",
  turn: "Turn 3",
  turn_preview: "Fix login API error",
  project: "app",
  cwd: "/work/app",
  agent: "claude",
  message: "Done",
  duration: "3 min",
  tokens_m: "1.28M",
  run_url: "https://example.com/chat?run=run-1",
  time: "2026-01-02 03:04:05",
  text: "🤖 AI Coding\nDone",
  text_body: "Done",
};

/** Mimic backend substitution: values are JSON-escaped inside quoted templates. */
function renderJsonTemplate(template: string): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    if (!(key in SAMPLE)) return match;
    return JSON.stringify(SAMPLE[key]).slice(1, -1);
  });
}

describe("HTTP notification presets", () => {
  it("have unique ids and produce valid JSON bodies after placeholder rendering", () => {
    const ids = new Set<string>();
    for (const preset of HTTP_NOTIFICATION_PRESETS) {
      expect(ids.has(preset.id)).toBe(false);
      ids.add(preset.id);
      expect(preset.method).toBe("POST");
      expect(preset.url.startsWith("https://")).toBe(true);
      expect(preset.nameKey.startsWith("settings_notifications_")).toBe(true);
      expect(preset.hintKey.startsWith("settings_notifications_")).toBe(true);
      const rendered = renderJsonTemplate(preset.bodyTemplate);
      expect(() => JSON.parse(rendered), `${preset.id}: ${rendered}`).not.toThrow();
    }
    expect(ids.size).toBeGreaterThanOrEqual(6);
  });

  it("embed the right service endpoints", () => {
    const byId = Object.fromEntries(HTTP_NOTIFICATION_PRESETS.map((p) => [p.id, p]));
    expect(byId.bark.url).toContain("api.day.app");
    expect(byId.ntfy.url).toContain("ntfy.sh");
    expect(byId.feishu.url).toContain("open.feishu.cn");
    expect(byId.dingtalk.url).toContain("oapi.dingtalk.com");
    expect(byId.slack.url).toContain("hooks.slack.com");
    expect(byId.discord.url).toContain("discord.com/api/webhooks");
    // Each body mentions at least one dynamic placeholder.
    for (const preset of HTTP_NOTIFICATION_PRESETS) {
      expect(/\{(text|text_body|title)\}/.test(preset.bodyTemplate)).toBe(true);
    }
  });

  it("detects the preset matching current form values", () => {
    for (const preset of HTTP_NOTIFICATION_PRESETS) {
      const form = presetToHttpForm(preset);
      const detected = detectHttpPreset(form);
      expect(detected?.id).toBe(preset.id);
      // Extra custom headers should not break detection.
      expect(
        detectHttpPreset({
          ...form,
          headers: [{ key: "X-Custom", value: "1" }],
        })?.id,
      ).toBe(preset.id);
      // Windows line endings / surrounding whitespace are tolerated.
      expect(
        detectHttpPreset({
          ...form,
          body_template: `\n${form.body_template.replace(/\n/g, "\r\n")}\n`,
        })?.id,
      ).toBe(preset.id);
    }
  });

  it("returns null for a modified or empty request", () => {
    const bark = HTTP_NOTIFICATION_PRESETS[0];
    const form = presetToHttpForm(bark);
    expect(detectHttpPreset({ ...form, url: `${form.url}?x=1` })).toBeNull();
    expect(detectHttpPreset({ ...form, method: "GET" })).toBeNull();
    expect(detectHttpPreset({ ...form, body_template: '{"text":"{text}"}' })).toBeNull();
    expect(detectHttpPreset({ url: "", body_template: "" })).toBeNull();
    expect(detectHttpPreset(undefined)).toBeNull();
  });

  it("returns copies of preset headers so editing the form cannot mutate presets", () => {
    const preset = HTTP_NOTIFICATION_PRESETS.find((p) => p.id === "slack")!;
    const form = presetToHttpForm(preset);
    form.headers.push({ key: "X-Test", value: "1" });
    expect(preset.headers).toHaveLength(0);
  });
});
