/**
 * DeepSeek Harness–style session statistics folded from the durable bus-event log.
 *
 * Mirrors dsh's pure projection units:
 * - sessionStats: closed turns/steps plus model/tool/TTFT/decode wall times.
 * - tokenUsage: four provider usage buckets folded per (turn, step) with replacement.
 * - contextPressure: latest request prompt-side tokens over the reported context window.
 *
 * Timing comes from event `ts` (live broadcasts are stamped by the backend with the
 * same timestamp persisted in events.jsonl, so live and replay agree).
 */
import type { BusEvent, StepUsage } from "$lib/types";

export interface SessionStatsTotals {
  turns: number;
  steps: number;
  llmMs: number;
  toolMs: number;
  ttftMs: number;
  ttftSteps: number;
  decodeMs: number;
  decodeTokens: number;
}

export interface TokenUsageBuckets {
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface SessionStatsState {
  stats: SessionStatsTotals;
  openStep: { turn: number; step: number; startTime: number; firstTokenTime: number | null } | null;
  lastTurn: number | null;
  pendingCalls: Record<string, number>;
  tokenUsage: {
    totals: TokenUsageBuckets;
    last: { turn: number; step: number; buckets: TokenUsageBuckets } | null;
  };
  /** Codex app-server reports thread-cumulative totals; last value replaces. */
  codexCumulative: TokenUsageBuckets | null;
  context: { pressureTokens?: number; contextWindow?: number };
  fallbackTurn: number;
  fallbackStep: number;
}

const zeroBuckets = (): TokenUsageBuckets => ({
  uncachedInputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

const bucketsEqual = (a: TokenUsageBuckets, b: TokenUsageBuckets): boolean =>
  a.uncachedInputTokens === b.uncachedInputTokens &&
  a.outputTokens === b.outputTokens &&
  a.cacheReadTokens === b.cacheReadTokens &&
  a.cacheWriteTokens === b.cacheWriteTokens;

/** Replace the previous sample for a key instead of accumulating it (dsh semantics). */
const addReplacing = (
  totals: TokenUsageBuckets,
  previous: TokenUsageBuckets | undefined,
  next: TokenUsageBuckets,
): TokenUsageBuckets => ({
  uncachedInputTokens:
    totals.uncachedInputTokens - (previous?.uncachedInputTokens ?? 0) + next.uncachedInputTokens,
  outputTokens: totals.outputTokens - (previous?.outputTokens ?? 0) + next.outputTokens,
  cacheReadTokens: totals.cacheReadTokens - (previous?.cacheReadTokens ?? 0) + next.cacheReadTokens,
  cacheWriteTokens:
    totals.cacheWriteTokens - (previous?.cacheWriteTokens ?? 0) + next.cacheWriteTokens,
});

export function createSessionStatsState(): SessionStatsState {
  return {
    stats: {
      turns: 0,
      steps: 0,
      llmMs: 0,
      toolMs: 0,
      ttftMs: 0,
      ttftSteps: 0,
      decodeMs: 0,
      decodeTokens: 0,
    },
    openStep: null,
    lastTurn: null,
    pendingCalls: {},
    tokenUsage: { totals: zeroBuckets(), last: null },
    codexCumulative: null,
    context: {},
    fallbackTurn: 0,
    fallbackStep: 0,
  };
}

/** Read event time (backend stamps `ts` on both live and replayed bus events). */
function eventTime(ev: BusEvent): number {
  const r = ev as Record<string, unknown>;
  const raw = r.ts ?? r.timestamp;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : Date.now();
  if (typeof raw === "string") {
    const ms = new Date(raw).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

function isSubagent(ev: BusEvent): boolean {
  return !!(ev as { parent_tool_use_id?: string }).parent_tool_use_id;
}

function bucketsFromStepUsage(usage: StepUsage): TokenUsageBuckets {
  return {
    uncachedInputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_tokens,
    cacheWriteTokens: usage.cache_write_tokens,
  };
}

function markFirstToken(state: SessionStatsState, ev: BusEvent): SessionStatsState {
  if (!state.openStep || state.openStep.firstTokenTime !== null) return state;
  return {
    ...state,
    openStep: { ...state.openStep, firstTokenTime: eventTime(ev) },
  };
}

/** Pure fold: feed every durable bus event in order (live and replay alike). */
export function applySessionStatsEvent(
  state: SessionStatsState,
  ev: BusEvent,
  agent = "claude",
): SessionStatsState {
  switch (ev.type) {
    case "step_start": {
      if (isSubagent(ev)) return state;
      let fallbackTurn = state.fallbackTurn;
      let fallbackStep = state.fallbackStep;
      let turn = ev.turn_index;
      if (turn === undefined) {
        if (fallbackTurn === 0) fallbackTurn = 1;
        turn = fallbackTurn;
      }
      let step = ev.step_index;
      if (step === undefined) {
        fallbackStep += 1;
        step = fallbackStep;
      } else {
        fallbackStep = step;
      }
      return {
        ...state,
        openStep: {
          turn,
          step,
          startTime: eventTime(ev),
          firstTokenTime: null,
        },
        fallbackTurn,
        fallbackStep,
      };
    }

    case "message_delta":
      if (isSubagent(ev) || !ev.text) return state;
      return markFirstToken(state, ev);

    case "thinking_delta":
      if (isSubagent(ev) || !ev.text) return state;
      return markFirstToken(state, ev);

    case "tool_input_delta":
      if (isSubagent(ev) || !ev.partial_json) return state;
      return markFirstToken(state, ev);

    case "step_end": {
      if (isSubagent(ev) || !state.openStep) return state;
      const open = state.openStep;
      const t = eventTime(ev);
      const stats = { ...state.stats };
      stats.llmMs += Math.max(0, t - open.startTime);
      if (open.firstTokenTime !== null) {
        stats.ttftMs += Math.max(0, open.firstTokenTime - open.startTime);
        stats.ttftSteps += 1;
        if (ev.usage) {
          stats.decodeMs += Math.max(0, t - open.firstTokenTime);
          stats.decodeTokens += ev.usage.output_tokens;
        }
      }
      stats.steps += 1;
      if (state.lastTurn !== open.turn) stats.turns += 1;

      let tokenUsage = state.tokenUsage;
      let context = state.context;
      if (ev.usage) {
        const buckets = bucketsFromStepUsage(ev.usage);
        const prev =
          tokenUsage.last &&
          tokenUsage.last.turn === open.turn &&
          tokenUsage.last.step === open.step
            ? tokenUsage.last.buckets
            : undefined;
        tokenUsage = {
          totals: addReplacing(tokenUsage.totals, prev, buckets),
          last: { turn: open.turn, step: open.step, buckets },
        };
        context = {
          ...context,
          pressureTokens:
            buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens,
        };
      }
      return {
        ...state,
        stats,
        openStep: null,
        lastTurn: open.turn,
        tokenUsage,
        context,
      };
    }

    case "tool_start": {
      if (isSubagent(ev) || !ev.tool_use_id) return state;
      return {
        ...state,
        pendingCalls: { ...state.pendingCalls, [ev.tool_use_id]: eventTime(ev) },
      };
    }

    case "tool_end": {
      if (isSubagent(ev) || !ev.tool_use_id) return state;
      if (!Object.hasOwn(state.pendingCalls, ev.tool_use_id)) return state;
      const start = state.pendingCalls[ev.tool_use_id];
      const pendingCalls = { ...state.pendingCalls };
      delete pendingCalls[ev.tool_use_id];
      return {
        ...state,
        pendingCalls,
        stats: {
          ...state.stats,
          toolMs: state.stats.toolMs + Math.max(0, eventTime(ev) - start),
        },
      };
    }

    case "user_message": {
      return {
        ...state,
        openStep: null,
        pendingCalls: {},
        fallbackTurn: state.fallbackTurn + 1,
        fallbackStep: 0,
      };
    }

    case "run_state": {
      if (!["idle", "completed", "failed", "stopped", "error"].includes(ev.state)) return state;
      if (!state.openStep && Object.keys(state.pendingCalls).length === 0) return state;
      return { ...state, openStep: null, pendingCalls: {} };
    }

    case "usage_update": {
      let next = state;
      if (ev.context_window && ev.context_window > 0) {
        if (ev.context_window !== next.context.contextWindow) {
          next = { ...next, context: { ...next.context, contextWindow: ev.context_window } };
        }
      }
      if (ev.pressure_tokens && ev.pressure_tokens > 0) {
        if (ev.pressure_tokens !== next.context.pressureTokens) {
          next = { ...next, context: { ...next.context, pressureTokens: ev.pressure_tokens } };
        }
      }
      if (ev.model_usage) {
        let max = 0;
        for (const entry of Object.values(ev.model_usage)) {
          if (entry.context_window && entry.context_window > max) max = entry.context_window;
        }
        if (max > 0 && max !== next.context.contextWindow) {
          next = { ...next, context: { ...next.context, contextWindow: max } };
        }
      }
      if (agent === "codex") {
        // Codex input_tokens already include cached_input_tokens.
        const input = ev.input_tokens ?? 0;
        const cached = ev.cache_read_tokens ?? 0;
        const buckets: TokenUsageBuckets = {
          uncachedInputTokens: Math.max(0, input - cached),
          outputTokens: ev.output_tokens ?? 0,
          cacheReadTokens: cached,
          cacheWriteTokens: 0,
        };
        if (ev.turn_index == null) {
          // app-server thread/tokenUsage/updated: cumulative thread total (replace).
          if (!next.codexCumulative || !bucketsEqual(next.codexCumulative, buckets)) {
            next = { ...next, codexCumulative: buckets };
          }
        } else {
          // pipe_exec / imported Codex sessions: per-turn usage (accumulate by turn).
          const prev =
            next.tokenUsage.last &&
            next.tokenUsage.last.turn === ev.turn_index &&
            next.tokenUsage.last.step === 0
              ? next.tokenUsage.last.buckets
              : undefined;
          if (!prev || !bucketsEqual(prev, buckets)) {
            next = {
              ...next,
              tokenUsage: {
                totals: addReplacing(next.tokenUsage.totals, prev, buckets),
                last: { turn: ev.turn_index, step: 0, buckets },
              },
            };
          }
        }
      }
      return next;
    }

    default:
      return state;
  }
}

/** Shape guard for IndexedDB snapshot restore. */
export function isSessionStatsState(v: unknown): v is SessionStatsState {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    !!o.stats &&
    typeof o.stats === "object" &&
    !!o.tokenUsage &&
    typeof o.tokenUsage === "object" &&
    !!o.pendingCalls &&
    typeof o.pendingCalls === "object"
  );
}

// ── Views ──

export interface SessionStatsView {
  turns: number;
  steps: number;
  tokensPerSecond: number | null;
}

export function sessionStatsView(state: SessionStatsState): SessionStatsView {
  const { turns, steps, decodeMs, decodeTokens } = state.stats;
  return {
    turns,
    steps,
    tokensPerSecond: decodeMs > 0 ? decodeTokens / (decodeMs / 1000) : null,
  };
}

export function tokenUsageView(state: SessionStatsState): TokenUsageBuckets {
  return state.codexCumulative ?? state.tokenUsage.totals;
}

export interface ContextPressureView {
  usedTokens: number | null;
  contextWindow: number | null;
  percent: number | null;
}

export function contextPressureView(state: SessionStatsState): ContextPressureView {
  const usedTokens = state.context.pressureTokens ?? null;
  const contextWindow = state.context.contextWindow ?? null;
  const percent =
    usedTokens !== null && contextWindow !== null && contextWindow > 0
      ? Math.min(100, Math.round((usedTokens / contextWindow) * 100))
      : null;
  return { usedTokens, contextWindow, percent };
}

export function billedInputTokens(usage: TokenUsageBuckets): number {
  return usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

export function totalTokens(usage: TokenUsageBuckets): number {
  return billedInputTokens(usage) + usage.outputTokens;
}

// ── Formatting (ported from dsh token-format.ts / message-chrome.ts) ──

/** Compact token count: 517 / 12.2K / 517K / 1.2M. */
export function formatCompactTokens(value: number): string {
  const n = Math.max(0, value);
  const scaled = (candidate: number): string =>
    candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10);
  if (n < 1_000) return String(n);
  if (n < 1_000_000) return `${scaled(n / 1_000)}K`;
  return `${scaled(n / 1_000_000)}M`;
}

/** >=10 rounds to integer, otherwise one decimal. */
export function formatTokensPerSecond(tps: number): string {
  const clamped = Math.max(0, tps);
  return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10);
}

/** Round a cache-read ratio to exact percentage units, with positive ties rounded up. */
function roundedPercentUnits(
  cacheReadTokens: number,
  denominator: number,
  decimalPlaces: 0 | 1,
): number {
  const unitsPerPercent = decimalPlaces === 0 ? 1 : 10;
  const scale = unitsPerPercent * 100;
  const doubledScale = scale * 2;
  const denominatorQuotient = Math.floor(denominator / doubledScale);
  const denominatorRemainder = denominator % doubledScale;
  let lower = 0;
  let upper = scale;
  while (lower < upper) {
    const candidate = Math.floor((lower + upper + 1) / 2);
    const factor = candidate * 2 - 1;
    const threshold =
      factor * denominatorQuotient + Math.ceil((factor * denominatorRemainder) / doubledScale);
    if (cacheReadTokens >= threshold) lower = candidate;
    else upper = candidate - 1;
  }
  return lower;
}

function displayPercentUnits(units: number, decimalPlaces: 0 | 1): string {
  if (decimalPlaces === 0) return String(units);
  const whole = Math.floor(units / 10);
  const tenths = units % 10;
  return tenths === 0 ? String(whole) : `${whole}.${tenths}`;
}

/**
 * Display-ready cache-hit share without rounding a partial hit to 100%.
 * Returns null when there was no prompt input.
 */
export function formatCacheHitPercent(
  cacheReadTokens: number,
  promptTokens: number,
  decimalPlaces: 0 | 1 = 0,
): string | null {
  if (promptTokens === 0) return null;
  const missedInputTokens = promptTokens - cacheReadTokens;
  if (missedInputTokens === 0) return "100";

  const roundedUnits = roundedPercentUnits(cacheReadTokens, promptTokens, decimalPlaces);
  const fullHitUnits = decimalPlaces === 0 ? 100 : 1_000;
  if (roundedUnits < fullHitUnits) return displayPercentUnits(roundedUnits, decimalPlaces);

  let distinguishingPlaces = 1;
  let scaledDoubleGap = missedInputTokens * 200;
  const denominatorTens = Math.floor(promptTokens / 10);
  while (scaledDoubleGap <= denominatorTens) {
    scaledDoubleGap *= 10;
    distinguishingPlaces += 1;
  }
  const denominatorOnes = promptTokens % 10;
  let roundedLoss = 5;
  for (let loss = 1; loss < 5; loss += 1) {
    const factor = loss * 2 + 1;
    const threshold = factor * denominatorTens + Math.floor((factor * denominatorOnes) / 10);
    if (scaledDoubleGap <= threshold) {
      roundedLoss = loss;
      break;
    }
  }
  return `99.${"9".repeat(distinguishingPlaces - 1)}${10 - roundedLoss}`;
}

export function cacheHitPercentFor(usage: TokenUsageBuckets): string | null {
  return formatCacheHitPercent(usage.cacheReadTokens, billedInputTokens(usage));
}
