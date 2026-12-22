<script lang="ts">
  import { t } from "$lib/i18n/index.svelte";
  import { fmtNumber } from "$lib/i18n/format";
  import { formatDuration } from "$lib/utils/format";
  import {
    cacheHitPercentFor,
    contextPressureView,
    formatCompactTokens,
    formatTokensPerSecond,
    sessionStatsView,
    tokenUsageView,
    totalTokens,
    type SessionStatsState,
  } from "$lib/utils/session-stats";

  let { stats = null }: { stats?: SessionStatsState | null } = $props();

  type DialogKind = "activity" | "usage" | "context";
  const PANEL_WIDTH = 320;
  const PANEL_MARGIN = 12;

  let dialog = $state<{
    kind: DialogKind;
    left: number;
    top: number | null;
    bottom: number | null;
  } | null>(null);

  let view = $derived.by(() => {
    if (!stats) return null;
    const activity = sessionStatsView(stats);
    const usage = tokenUsageView(stats);
    const context = contextPressureView(stats);
    const total = totalTokens(usage);
    const speed = activity.tokensPerSecond;
    return {
      activity,
      context,
      total,
      totalText: formatCompactTokens(total),
      totalExact: fmtNumber(total),
      speedText: speed !== null ? formatTokensPerSecond(speed) : null,
      cacheHit: cacheHitPercentFor(usage),
      llmMs: stats.stats.llmMs,
      toolMs: stats.stats.toolMs,
      ttftAvgMs: stats.stats.ttftSteps > 0 ? stats.stats.ttftMs / stats.stats.ttftSteps : null,
      uncachedInput: usage.uncachedInputTokens,
      cacheRead: usage.cacheReadTokens,
      cacheWrite: usage.cacheWriteTokens,
      output: usage.outputTokens,
      usedText: context.usedTokens !== null ? formatCompactTokens(context.usedTokens) : "",
      windowText: context.contextWindow !== null ? formatCompactTokens(context.contextWindow) : "",
    };
  });

  let visible = $derived(!!view && (view.activity.steps > 0 || view.total > 0));
  let hasActivity = $derived(!!view && view.activity.steps > 0);
  let hasUsage = $derived(!!view && view.total > 0);
  let hasContext = $derived(!!view && view.context.percent !== null);

  const TRACK = 2 * Math.PI * 5.5;

  function openDialog(kind: DialogKind, e: MouseEvent) {
    if (dialog?.kind === kind) {
      dialog = null;
      return;
    }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const panelW = Math.min(PANEL_WIDTH, window.innerWidth - PANEL_MARGIN * 2);
    const left = Math.max(
      PANEL_MARGIN,
      Math.min(rect.left, window.innerWidth - panelW - PANEL_MARGIN),
    );
    const above = rect.top > 220;
    dialog = {
      kind,
      left,
      top: above ? null : rect.bottom + 8,
      bottom: above ? window.innerHeight - rect.top + 8 : null,
    };
  }

  function closeDialog() {
    dialog = null;
  }

  const pillClass =
    "inline-flex items-center gap-1.5 rounded-md border-0 bg-transparent px-2 py-1 text-[11px] leading-none text-muted-foreground/80 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer";
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === "Escape") dialog = null;
  }}
/>

{#if visible && view}
  <div data-session-stats class="mt-1.5 flex flex-wrap items-center gap-x-1 gap-y-0.5 tabular-nums">
    {#if hasActivity}
      <button
        type="button"
        class="{pillClass} {dialog?.kind === 'activity' ? 'bg-accent text-foreground' : ''}"
        aria-haspopup="dialog"
        aria-expanded={dialog?.kind === "activity"}
        onclick={(e) => openDialog("activity", e)}
      >
        <svg
          class="h-3.5 w-3.5 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="m12 14 4-4" /><path d="M3.34 19a10 10 0 1 1 17.32 0" />
        </svg>
        <span class="whitespace-nowrap">
          {t("sessionStats_turnsSteps", {
            turns: String(view.activity.turns),
            steps: String(view.activity.steps),
          })}{#if view.speedText !== null}<span class="mx-1 text-muted-foreground/50">·</span>{t(
              "sessionStats_speed",
              { tps: view.speedText },
            )}{/if}
        </span>
      </button>
    {/if}

    {#if hasUsage}
      <button
        type="button"
        class="{pillClass} {dialog?.kind === 'usage' ? 'bg-accent text-foreground' : ''}"
        aria-haspopup="dialog"
        aria-expanded={dialog?.kind === "usage"}
        onclick={(e) => openDialog("usage", e)}
      >
        <svg
          class="h-3.5 w-3.5 shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14a9 3 0 0 0 18 0V5" /><path
            d="M3 12a9 3 0 0 0 18 0"
          />
        </svg>
        <span class="whitespace-nowrap">
          {t("sessionStats_totalTokens", {
            tokens: view.totalText,
          })}{#if view.cacheHit !== null}<span class="mx-1 text-muted-foreground/50">·</span>{t(
              "sessionStats_cacheHit",
              { percent: view.cacheHit },
            )}{/if}
        </span>
      </button>
    {/if}

    {#if hasContext && view.context.percent !== null}
      <button
        type="button"
        class="{pillClass} {dialog?.kind === 'context' ? 'bg-accent text-foreground' : ''}"
        aria-haspopup="dialog"
        aria-expanded={dialog?.kind === "context"}
        onclick={(e) => openDialog("context", e)}
      >
        <svg class="h-3.5 w-3.5 shrink-0" viewBox="0 0 14 14" aria-hidden="true">
          <circle
            cx="7"
            cy="7"
            r="5.5"
            fill="none"
            stroke="currentColor"
            stroke-opacity="0.2"
            stroke-width="2"
          />
          <circle
            cx="7"
            cy="7"
            r="5.5"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-dasharray="{((TRACK * view.context.percent) / 100).toFixed(2)} {TRACK.toFixed(
              2,
            )}"
            transform="rotate(-90 7 7)"
          />
        </svg>
        <span class="whitespace-nowrap"
          >{t("sessionStats_context", { percent: String(view.context.percent) })}</span
        >
      </button>
    {/if}
  </div>

  {#if dialog}
    <button
      type="button"
      class="fixed inset-0 z-40 cursor-default"
      aria-label={t("sessionStats_close")}
      onclick={closeDialog}
    ></button>
    <div
      role="dialog"
      aria-label={dialog.kind === "activity"
        ? t("sessionStats_dialogTitle")
        : dialog.kind === "usage"
          ? t("sessionStats_usageTitle")
          : t("sessionStats_context", { percent: String(view.context.percent ?? 0) })}
      class="fixed z-50 box-border w-[min(320px,calc(100vw-24px))] rounded-lg border bg-popover p-4 text-xs leading-[18px] text-muted-foreground shadow-lg"
      style="left: {dialog.left}px; {dialog.top !== null
        ? `top: ${dialog.top}px;`
        : `bottom: ${dialog.bottom}px;`}"
    >
      {#if dialog.kind === "activity"}
        <div class="mb-2 flex justify-between gap-4 font-medium text-foreground">
          <span class="inline-flex items-center gap-1.5">
            <svg
              class="h-3.5 w-3.5 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="m12 14 4-4" /><path d="M3.34 19a10 10 0 1 1 17.32 0" />
            </svg>
            {t("sessionStats_dialogTitle")}
          </span>
          <span class="tabular-nums"
            >{t("sessionStats_turnsSteps", {
              turns: String(view.activity.turns),
              steps: String(view.activity.steps),
            })}</span
          >
        </div>
        <div class="mb-2.5 border-t border-border"></div>
        <dl class="grid grid-cols-[minmax(76px,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5">
          {#if view.llmMs > 0}
            <dt>{t("sessionStats_llmTime")}</dt>
            <dd class="text-right tabular-nums text-foreground/80">
              {formatDuration(view.llmMs)}
            </dd>
          {/if}
          {#if view.toolMs > 0}
            <dt>{t("sessionStats_toolTime")}</dt>
            <dd class="text-right tabular-nums text-foreground/80">
              {formatDuration(view.toolMs)}
            </dd>
          {/if}
          {#if view.ttftAvgMs !== null}
            <dt>{t("sessionStats_ttft")}</dt>
            <dd class="text-right tabular-nums text-foreground/80">
              {formatDuration(view.ttftAvgMs)}
            </dd>
          {/if}
          {#if view.speedText !== null}
            <dt>{t("sessionStats_speedLabel")}</dt>
            <dd class="text-right tabular-nums text-foreground/80">
              {t("sessionStats_speed", { tps: view.speedText })}
            </dd>
          {/if}
        </dl>
      {:else if dialog.kind === "usage"}
        <div class="mb-2 flex justify-between gap-4 font-medium text-foreground">
          <span class="inline-flex items-center gap-1.5">
            <svg
              class="h-3.5 w-3.5 shrink-0"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14a9 3 0 0 0 18 0V5" /><path
                d="M3 12a9 3 0 0 0 18 0"
              />
            </svg>
            {t("sessionStats_usageTitle")}
          </span>
          <span class="tabular-nums">{view.totalExact}</span>
        </div>
        <div class="mb-2.5 border-t border-border"></div>
        <dl class="grid grid-cols-[minmax(76px,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5">
          {#if view.cacheHit !== null}
            <dt>{t("sessionStats_cacheHitLabel")}</dt>
            <dd class="text-right tabular-nums text-foreground/80">{view.cacheHit}%</dd>
          {/if}
          <dt>{t("statusbar_inputLabel")}</dt>
          <dd class="text-right tabular-nums text-foreground/80">
            {fmtNumber(view.uncachedInput)}
          </dd>
          <dt>{t("statusbar_cacheReadLabel")}</dt>
          <dd class="text-right tabular-nums text-foreground/80">{fmtNumber(view.cacheRead)}</dd>
          {#if view.cacheWrite > 0}
            <dt>{t("statusbar_cacheWriteLabel")}</dt>
            <dd class="text-right tabular-nums text-foreground/80">
              {fmtNumber(view.cacheWrite)}
            </dd>
          {/if}
          <dt>{t("statusbar_outputLabel")}</dt>
          <dd class="text-right tabular-nums text-foreground/80">{fmtNumber(view.output)}</dd>
        </dl>
      {:else}
        <div class="flex items-center gap-1.5">
          <span class="font-medium text-foreground"
            >{t("sessionStats_contextUsed", {
              percent: String(view.context.percent ?? 0),
            })}</span
          >
          <span class="ml-auto font-medium tabular-nums text-foreground"
            >{t("sessionStats_contextFigures", {
              used: view.usedText,
              window: view.windowText,
            })}</span
          >
        </div>
        <div class="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div
            class="h-full rounded-full bg-foreground/60"
            style="width: {view.context.percent ?? 0}%"
          ></div>
        </div>
      {/if}
    </div>
  {/if}
{/if}
