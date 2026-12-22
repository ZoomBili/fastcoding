import { describe, it, expect } from "vitest";
import type { BusEvent } from "$lib/types";
import {
  applySessionStatsEvent,
  billedInputTokens,
  cacheHitPercentFor,
  contextPressureView,
  createSessionStatsState,
  formatCacheHitPercent,
  formatCompactTokens,
  formatTokensPerSecond,
  sessionStatsView,
  tokenUsageView,
  totalTokens,
  type SessionStatsState,
} from "../session-stats";

const TS = (ms: number) => new Date(ms).toISOString();

function ev(e: Record<string, unknown>): BusEvent {
  return { run_id: "r", ...e } as unknown as BusEvent;
}

function feed(state: SessionStatsState, events: BusEvent[], agent = "claude"): SessionStatsState {
  return events.reduce((s, e) => applySessionStatsEvent(s, e, agent), state);
}

const zeroUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
};

describe("session stats fold", () => {
  it("folds a step's model/TTFT/decode times and usage buckets", () => {
    const events = [
      ev({ type: "step_start", turn_index: 1, step_index: 1, ts: TS(1000) }),
      ev({ type: "thinking_delta", text: "think", ts: TS(1100) }),
      ev({ type: "message_delta", text: "hi", ts: TS(1300) }),
      ev({
        type: "step_end",
        turn_index: 1,
        step_index: 1,
        ts: TS(1500),
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_tokens: 50,
          cache_write_tokens: 0,
        },
      }),
      ev({
        type: "usage_update",
        input_tokens: 100,
        output_tokens: 20,
        cache_read_tokens: 50,
        total_cost_usd: 0,
        model_usage: {
          m: {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_tokens: 50,
            cache_write_tokens: 0,
            web_search_requests: 0,
            cost_usd: 0,
            context_window: 1000,
          },
        },
      }),
    ];
    const state = feed(createSessionStatsState(), events);
    expect(state.stats).toEqual({
      turns: 1,
      steps: 1,
      llmMs: 500,
      toolMs: 0,
      ttftMs: 100,
      ttftSteps: 1,
      decodeMs: 400,
      decodeTokens: 20,
    });
    expect(sessionStatsView(state)).toEqual({ turns: 1, steps: 1, tokensPerSecond: 50 });
    expect(tokenUsageView(state)).toEqual({
      uncachedInputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 50,
      cacheWriteTokens: 0,
    });
    expect(totalTokens(tokenUsageView(state))).toBe(170);
    expect(cacheHitPercentFor(tokenUsageView(state))).toBe("33");
    expect(contextPressureView(state)).toEqual({
      usedTokens: 150,
      contextWindow: 1000,
      percent: 15,
    });
  });

  it("counts distinct turns and ignores duplicate step_end", () => {
    const events = [
      ev({ type: "step_start", turn_index: 1, step_index: 1, ts: TS(1000) }),
      ev({ type: "step_end", turn_index: 1, step_index: 1, ts: TS(1100), usage: zeroUsage }),
      ev({ type: "step_end", turn_index: 1, step_index: 1, ts: TS(1200), usage: zeroUsage }),
      ev({ type: "step_start", turn_index: 1, step_index: 2, ts: TS(2000) }),
      ev({ type: "step_end", turn_index: 1, step_index: 2, ts: TS(2100), usage: zeroUsage }),
      ev({ type: "user_message", text: "next" }),
      ev({ type: "step_start", turn_index: 2, step_index: 1, ts: TS(3000) }),
      ev({ type: "step_end", turn_index: 2, step_index: 1, ts: TS(3100), usage: zeroUsage }),
    ];
    const state = feed(createSessionStatsState(), events);
    expect(state.stats.turns).toBe(2);
    expect(state.stats.steps).toBe(3);
  });

  it("a new step_start replaces an interrupted open step without corrupting totals", () => {
    const events = [
      ev({ type: "step_start", turn_index: 1, step_index: 1, ts: TS(100) }),
      ev({ type: "step_start", turn_index: 1, step_index: 2, ts: TS(200) }),
      ev({
        type: "step_end",
        turn_index: 1,
        step_index: 2,
        ts: TS(300),
        usage: {
          input_tokens: 1,
          output_tokens: 3,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
        },
      }),
      // duplicate close without open step is ignored
      ev({ type: "step_end", turn_index: 1, step_index: 2, ts: TS(400), usage: zeroUsage }),
    ];
    const state = feed(createSessionStatsState(), events);
    expect(state.stats.steps).toBe(1);
    expect(state.stats.llmMs).toBe(100);
    expect(tokenUsageView(state).outputTokens).toBe(3);
  });

  it("ignores subagent and empty deltas when picking the first token", () => {
    const events = [
      ev({ type: "step_start", turn_index: 1, step_index: 1, ts: TS(1000) }),
      ev({ type: "message_delta", text: "", ts: TS(1050) }),
      ev({ type: "message_delta", text: "sub", parent_tool_use_id: "p", ts: TS(1100) }),
      ev({ type: "thinking_delta", text: "sub", parent_tool_use_id: "p", ts: TS(1150) }),
      ev({
        type: "tool_start",
        tool_use_id: "sub-tool",
        tool_name: "Bash",
        input: {},
        parent_tool_use_id: "p",
        ts: TS(1200),
      }),
      ev({ type: "message_delta", text: "main", ts: TS(1400) }),
      ev({ type: "step_end", turn_index: 1, step_index: 1, ts: TS(1600), usage: zeroUsage }),
      ev({ type: "tool_start", tool_use_id: "t1", tool_name: "Bash", input: {}, ts: TS(1700) }),
      ev({
        type: "tool_end",
        tool_use_id: "t1",
        tool_name: "Bash",
        output: {},
        status: "done",
        ts: TS(1900),
      }),
      ev({
        type: "tool_end",
        tool_use_id: "missing",
        tool_name: "Bash",
        output: {},
        status: "done",
        ts: TS(2000),
      }),
    ];
    const state = feed(createSessionStatsState(), events);
    expect(state.stats.ttftMs).toBe(400);
    expect(state.stats.toolMs).toBe(200);
  });

  it("counts a step with all-zero usage but adds no tokens or cache hit", () => {
    const events = [
      ev({ type: "step_start", turn_index: 1, step_index: 1, ts: TS(100) }),
      ev({ type: "message_delta", text: "x", ts: TS(150) }),
      ev({ type: "step_end", turn_index: 1, step_index: 1, ts: TS(200), usage: zeroUsage }),
    ];
    const state = feed(createSessionStatsState(), events);
    expect(state.stats.steps).toBe(1);
    expect(state.stats.llmMs).toBe(100);
    expect(state.stats.decodeMs).toBe(50);
    expect(state.stats.decodeTokens).toBe(0);
    expect(sessionStatsView(state).tokensPerSecond).toBe(0);
    expect(billedInputTokens(tokenUsageView(state))).toBe(0);
    expect(cacheHitPercentFor(tokenUsageView(state))).toBeNull();
    expect(state.context.pressureTokens).toBe(0);
  });

  it("replaces Codex cumulative totals and accumulates per-turn Codex usage", () => {
    const cumulative = {
      input_tokens: 100,
      output_tokens: 10,
      cache_read_tokens: 80,
      total_cost_usd: 0,
    };
    const same = { type: "usage_update", ...cumulative };
    const next = {
      type: "usage_update",
      input_tokens: 150,
      output_tokens: 20,
      cache_read_tokens: 100,
      total_cost_usd: 0,
    };
    let state = feed(createSessionStatsState(), [ev(same), ev(same), ev(next)], "codex");
    expect(tokenUsageView(state)).toEqual({
      uncachedInputTokens: 50,
      outputTokens: 20,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
    });

    const turn = (input: number, output: number, cached: number) =>
      ev({
        type: "usage_update",
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: cached,
        turn_index: 1,
        total_cost_usd: 0,
      });
    const turn2 = ev({
      type: "usage_update",
      input_tokens: 40,
      output_tokens: 5,
      cache_read_tokens: 10,
      turn_index: 2,
      total_cost_usd: 0,
    });
    state = feed(createSessionStatsState(), [turn(30, 5, 10), turn(30, 5, 10), turn2], "codex");
    expect(tokenUsageView(state)).toEqual({
      uncachedInputTokens: 50,
      outputTokens: 10,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
    });
  });

  it("uses Codex context_window and pressure_tokens for context pressure", () => {
    const state = feed(
      createSessionStatsState(),
      [
        ev({
          type: "usage_update",
          input_tokens: 500,
          output_tokens: 10,
          total_cost_usd: 0,
          context_window: 2000,
          pressure_tokens: 500,
        }),
      ],
      "codex",
    );
    expect(contextPressureView(state)).toEqual({
      usedTokens: 500,
      contextWindow: 2000,
      percent: 25,
    });
  });

  it("clamps context percent and hides it without a window", () => {
    const state = createSessionStatsState();
    state.context = { pressureTokens: 1200, contextWindow: 1000 };
    expect(contextPressureView(state).percent).toBe(100);
    state.context = { pressureTokens: 10, contextWindow: 0 };
    expect(contextPressureView(state).percent).toBeNull();
    state.context = {};
    expect(contextPressureView(state).percent).toBeNull();
  });
});

describe("session stats formatting", () => {
  it("formats compact tokens with K/M", () => {
    expect(formatCompactTokens(517)).toBe("517");
    expect(formatCompactTokens(12_240)).toBe("12.2K");
    expect(formatCompactTokens(517_000)).toBe("517K");
    expect(formatCompactTokens(1_200_000)).toBe("1.2M");
  });

  it("formats tok/s with integer at >=10 and one decimal below", () => {
    expect(formatTokensPerSecond(9.94)).toBe("9.9");
    expect(formatTokensPerSecond(12.4)).toBe("12");
    expect(formatTokensPerSecond(-3)).toBe("0");
  });

  it("formats cache hit without rounding partial hits up to 100%", () => {
    expect(formatCacheHitPercent(0, 0)).toBeNull();
    expect(formatCacheHitPercent(10_000, 10_000)).toBe("100");
    expect(formatCacheHitPercent(1, 2)).toBe("50");
    expect(formatCacheHitPercent(9_996, 10_000)).toBe("99.96");
    expect(formatCacheHitPercent(9_996, 10_000)).not.toBe("100");
  });
});
