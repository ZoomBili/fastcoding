/**
 * One-click templates for the "Custom HTTP" notification channel.
 *
 * OpenCovibe already ships a generic templated HTTP sender; that is powerful
 * but forces every user to learn the placeholder syntax and each provider's
 * payload shape. These presets fill in a working request for popular push
 * services — users only replace the placeholder credentials.
 *
 * Every placeholder used here must stay inside JSON string quotes so the
 * backend's `render_template` produces valid JSON.
 */
import type { MessageKey } from "$lib/i18n/types";

export type HttpPresetId =
  | "bark"
  | "ntfy"
  | "feishu"
  | "dingtalk"
  | "slack"
  | "discord"
  | "pushplus";

export interface NotificationHeaderDef {
  key: string;
  value: string;
}

export interface HttpNotificationPreset {
  id: HttpPresetId;
  method: "POST";
  url: string;
  headers: NotificationHeaderDef[];
  bodyTemplate: string;
  /** i18n keys for the chip label and the setup hint under the preset row. */
  nameKey: MessageKey;
  hintKey: MessageKey;
}

export interface HttpConfigLike {
  url?: string;
  method?: string;
  headers?: NotificationHeaderDef[];
  body_template?: string;
}

export const HTTP_NOTIFICATION_PRESETS: HttpNotificationPreset[] = [
  {
    id: "bark",
    method: "POST",
    url: "https://api.day.app/push",
    headers: [],
    bodyTemplate: `{
  "device_key": "YOUR_BARK_KEY",
  "title": "{title}",
  "body": "{text_body}",
  "url": "{run_url}",
  "group": "OpenCovibe",
  "level": "active"
}`,
    nameKey: "settings_notifications_presetBark",
    hintKey: "settings_notifications_presetBarkHint",
  },
  {
    id: "ntfy",
    method: "POST",
    url: "https://ntfy.sh",
    headers: [],
    bodyTemplate: `{
  "topic": "YOUR_TOPIC",
  "title": "{title}",
  "message": "{text_body}",
  "click": "{run_url}",
  "tags": ["robot"]
}`,
    nameKey: "settings_notifications_presetNtfy",
    hintKey: "settings_notifications_presetNtfyHint",
  },
  {
    id: "feishu",
    method: "POST",
    url: "https://open.feishu.cn/open-apis/bot/v2/hook/YOUR_WEBHOOK_TOKEN",
    headers: [],
    bodyTemplate: `{
  "msg_type": "text",
  "content": {
    "text": "{text}"
  }
}`,
    nameKey: "settings_notifications_presetFeishu",
    hintKey: "settings_notifications_presetFeishuHint",
  },
  {
    id: "dingtalk",
    method: "POST",
    url: "https://oapi.dingtalk.com/robot/send?access_token=YOUR_ACCESS_TOKEN",
    headers: [],
    bodyTemplate: `{
  "msgtype": "text",
  "text": {
    "content": "{text}"
  }
}`,
    nameKey: "settings_notifications_presetDingtalk",
    hintKey: "settings_notifications_presetDingtalkHint",
  },
  {
    id: "slack",
    method: "POST",
    url: "https://hooks.slack.com/services/YOUR_WORKSPACE/YOUR_CHANNEL/YOUR_TOKEN",
    headers: [],
    bodyTemplate: `{
  "text": "{text}"
}`,
    nameKey: "settings_notifications_presetSlack",
    hintKey: "settings_notifications_presetSlackHint",
  },
  {
    id: "discord",
    method: "POST",
    url: "https://discord.com/api/webhooks/YOUR_WEBHOOK_ID/YOUR_WEBHOOK_TOKEN",
    headers: [],
    bodyTemplate: `{
  "content": "{text}"
}`,
    nameKey: "settings_notifications_presetDiscord",
    hintKey: "settings_notifications_presetDiscordHint",
  },
  {
    id: "pushplus",
    method: "POST",
    url: "https://www.pushplus.plus/send",
    headers: [],
    bodyTemplate: `{
  "token": "YOUR_PUSHPLUS_TOKEN",
  "title": "{title}",
  "content": "{text_body}",
  "template": "markdown"
}`,
    nameKey: "settings_notifications_presetPushplus",
    hintKey: "settings_notifications_presetPushplusHint",
  },
];

/** Normalize line endings/whitespace so pasted templates still match. */
function normalizeBody(value: string | undefined): string {
  return (value ?? "").replace(/\r\n/g, "\n").trim();
}

function normalizeUrl(value: string | undefined): string {
  return (value ?? "").trim().replace(/\/+$/, "");
}

/**
 * Find the preset matching the current HTTP form values, or null for a custom
 * request. Matching ignores custom headers so adding e.g. a Content-Type header
 * does not lose the preset hint.
 */
export function detectHttpPreset(
  config: HttpConfigLike | undefined,
): HttpNotificationPreset | null {
  if (!config) return null;
  const method = (config.method ?? "POST").trim().toUpperCase();
  const url = normalizeUrl(config.url);
  const body = normalizeBody(config.body_template);
  if (!url || !body) return null;
  for (const preset of HTTP_NOTIFICATION_PRESETS) {
    if (
      preset.method === method &&
      normalizeUrl(preset.url) === url &&
      normalizeBody(preset.bodyTemplate) === body
    ) {
      return preset;
    }
  }
  return null;
}

/** Values to merge into the HTTP form when a preset chip is clicked. */
export function presetToHttpForm(preset: HttpNotificationPreset): {
  method: string;
  url: string;
  headers: NotificationHeaderDef[];
  body_template: string;
} {
  return {
    method: preset.method,
    url: preset.url,
    headers: preset.headers.map((header) => ({ ...header })),
    body_template: preset.bodyTemplate,
  };
}
