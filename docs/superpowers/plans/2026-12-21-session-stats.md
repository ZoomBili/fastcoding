# Session Stats Line Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Compute DeepSeek-Harness-style session statistics (turns, steps, tok/s, total tokens, cache hit, context %) by folding the durable event log, and show them in a compact line under the composer.

**Architecture:** The Claude protocol emits replayable `step_start` / `step_end` bus events carrying per-step usage; the actor injects turn/step indices and the broadcaster stamps live events with `ts`. A pure frontend fold module mirrors dsh's `sessionStats` / `tokenUsage` / `contextPressure` projections, feeds `SessionStore`, and renders one line inside `PromptInput`.

**Tech Stack:** Rust (axum backend, serde BusEvent), SvelteKit 2 / Svelte 5 runes / TypeScript, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-21-session-stats-design.md`

**Working directory:** `/vol1` is currently force-remounted read-only by btrfs errors. Edit, test and commit in `/root/ocv-build` (ext4 copy synced from `/vol1`; `safe.directory` already configured).

## Global Constraints

- Rust `BusEvent` and `src/lib/types.ts` are hand-synced; run `bash scripts/check-serde-sync.sh`.
- New events are A-class (persisted, replayed) and added to `REPLAY_TYPES` in `src-tauri/src/storage/events.rs`.
- Live bus events must carry the same `ts` that replay injects.
- Svelte 5 runes only; all user-visible strings via `t()`; update both `messages/en.json` and `messages/zh-CN.json`; run `npm run i18n:check`.
- Do not reuse existing store stats fields (`userTurnCount`, `turnUsages`, `cumulativeTokens`, `contextUtilization`) for the new line.
- Rust build uses `PATH=/root/.cargo/bin:$PATH`, `rustup run 1.99.0`, `CARGO_TARGET_DIR=/root/oc-target`; never write build artifacts under `/vol1`.
- Commit only files changed by this plan; the working tree already has unrelated uncommitted edits (`README.md`, `package*.json`, `Cargo.*`, `commands/runs.rs`, `chat/+page.svelte`) — stage paths explicitly.

## Review Focus

- A `message_start` that is interrupted before any `message_delta`/`message_stop` (process killed or new step starts): next `step_start` replaces the open step without corrupting totals or double-counting turns.
- Codex app-server repeats the same cumulative `usage_update` totals: totals must replace, not accumulate, and per-turn `usage_update` (with `turn_index`) must accumulate across turns.
- Deltas with `parent_tool_use_id` or empty text must not mark the main step's first token or accrue tool time.
- All-zero provider usage on a step still counts the step and `llmMs`, but contributes zero decode tokens and zero cache pressure (not `null`/NaN).
- Cache hit just below 100% (e.g. 9996/10000) must render `99.9`-style text, never `100`.

---

### Task 1: Rust step lifecycle events + Claude protocol parsing

**Files:**
- Modify: `src-tauri/src/models.rs` (BusEvent enum, near `MessageDelta`/`MessageComplete`)
- Modify: `src-tauri/src/agent/claude_protocol.rs` (`ProtocolState`, `map_event` arms, tests)
- Modify: `src-tauri/src/storage/events.rs:10-39` (`REPLAY_TYPES`)

**Interfaces:**
- Produces:
  - `pub struct StepUsage { pub input_tokens: u64, pub output_tokens: u64, pub cache_read_tokens: u64, pub cache_write_tokens: u64 }`
  - `BusEvent::StepStart { run_id: String, turn_index: Option<u32>, step_index: Option<u32>, parent_tool_use_id: Option<String>, message_id: Option<String> }`
  - `BusEvent::StepEnd { run_id: String, turn_index: Option<u32>, step_index: Option<u32>, parent_tool_use_id: Option<String>, usage: Option<StepUsage>, stop_reason: Option<String> }`
  - Serialized tags `step_start` / `step_end` via existing `#[serde(tag = "type", rename_all = "snake_case")]`.
  - `Option` fields use `#[serde(default, skip_serializing_if = "Option::is_none")]`.

- [ ] **Step 1: Add failing protocol tests** in `claude_protocol.rs` `mod tests` (use a `match` on events with `panic!` for other variants; `RUN` const is already defined):
  - `message_start` with `message.id = "msg_1"` and `message.usage = {"input_tokens":100,"cache_read_input_tokens":50,"output_tokens":0,"cache_creation_input_tokens":0}` emits `StepStart { message_id: Some("msg_1"), .. }`.
  - Then `message_delta` with `delta.stop_reason = "tool_use"` and `usage = {"output_tokens":20,"input_tokens":100,"cache_read_input_tokens":50}` emits `StepEnd { usage: Some(StepUsage { input_tokens:100, output_tokens:20, cache_read_tokens:50, cache_write_tokens:0 }), stop_reason: Some("tool_use"), .. }`.
  - `message_start` followed by `message_stop` (no `message_delta`) emits `StepEnd { usage: Some(...start usage...), stop_reason: None }`.
  - `message_start` then `result` (any result payload) emits `StepEnd` with start usage before `UsageUpdate`; existing `test_message_stop_no_op` (no start) must still see zero events.
  - `message_start` with `parent_tool_use_id: "parent-1"` emits `StepStart { parent_tool_use_id: Some("parent-1"), .. }`; matching `message_delta` with the same parent emits `StepEnd` with the same parent. Main and subagent open steps must be tracked independently (interleave main start + sub start + sub delta + main delta).
- [ ] **Step 2: Run tests to verify failure**: `cd /root/ocv-build && PATH=/root/.cargo/bin:$PATH CARGO_TARGET_DIR=/root/oc-target rustup run 1.99.0 cargo test --offline --manifest-path src-tauri/Cargo.toml claude_protocol::tests::step` → compile error (variants missing).
- [ ] **Step 3: Implement**
  - Add `StepUsage` (derive `Debug, Clone, PartialEq, Serialize, Deserialize`) and the two `BusEvent` variants in `models.rs`.
  - In `ProtocolState` add `pending_steps: HashMap<Option<String>, OpenStep>` with private `struct OpenStep { message_id: Option<String>, usage: Option<StepUsage> }`; init empty in `new()`.
  - Add helper `fn merge_step_usage(target: &mut Option<StepUsage>, usage: &Value)` that updates only keys present in the usage object: `input_tokens`, `output_tokens`, `cache_read_input_tokens` → `cache_read_tokens`, `cache_creation_input_tokens` → `cache_write_tokens`; create zeroed `StepUsage` when target is `None` and at least one key exists.
  - Match arms in `map_event` before the `_ =>` fallback:
    - `"message_start"`: read `message.id` and `message.usage` (fallback `raw` if no `message`), merge usage, insert into `pending_steps` keyed by `parent_tool_use_id.clone()`, push `StepStart`.
    - `"message_delta"`: read `raw.usage` and `raw.delta.stop_reason`; remove `pending_steps` for the key; if entry exists merge usage, push `StepEnd { usage, stop_reason, .. }`; if no entry push nothing.
    - `"message_stop"`: remove entry for key; if exists push `StepEnd { usage: entry.usage, stop_reason: None, .. }`; else no event.
    - `"result"`: at the very start of the arm, drain `pending_steps` (push a `StepEnd` per open entry with its usage, `stop_reason: None`), preserving parent field; then existing result parsing runs (`UsageUpdate` follows).
  - `REPLAY_TYPES` add `"step_start"`, `"step_end"` (after `"thinking_delta"`).
- [ ] **Step 4: Run tests to verify pass**: same cargo test command → all pass; also `cargo test --offline --manifest-path src-tauri/Cargo.toml claude_protocol` passes.
- [ ] **Step 5: Commit**:
  ```bash
  git add src-tauri/src/models.rs src-tauri/src/agent/claude_protocol.rs src-tauri/src/storage/events.rs
  git commit -m "feat: emit step_start/step_end bus events from Claude stream"
  ```

---

### Task 2: Rust actor step indexing + live event timestamps

**Files:**
- Modify: `src-tauri/src/agent/session_actor.rs` (`SessionActor` fields, `start_user_turn` ~761, `start_ralph_turn` ~920, fallback event branch ~2248)
- Modify: `src-tauri/src/web_server/broadcaster.rs` (`persist_and_emit` ~84, `event_type_name` ~157)
- Any other exhaustive `match` on `BusEvent` reported by the compiler (fix by adding `StepStart`/`StepEnd` arms, e.g. event-name tables).

**Interfaces:**
- Consumes: `BusEvent::StepStart`, `BusEvent::StepEnd` from Task 1.
- Produces: persisted events with `turn_index: Some(u32)` and `step_index: Some(u32)` for main-session steps; live A-class payloads include top-level `"ts"` string.

- [ ] **Step 1: Add a failing broadcaster helper test** in `broadcaster.rs` `#[cfg(test)]` for `fn with_event_ts(payload: Value, ts: &str) -> Value` asserting an object payload gains `"ts": "2026-01-01T00:00:00Z"` and non-object values are returned unchanged (plus `event_type_name(&BusEvent::StepStart{..}) == "step_start"` / `StepEnd` == `"step_end"`). Design the constructor fields matching Task 1.
- [ ] **Step 2: Run test to verify failure**: `PATH=/root/.cargo/bin:$PATH CARGO_TARGET_DIR=/root/oc-target rustup run 1.99.0 cargo test --offline --manifest-path src-tauri/Cargo.toml with_event_ts` → compile error.
- [ ] **Step 3: Implement**
  - `SessionActor` add field `active_step_index: u32`, init `0` at spawn near `next_turn_index`. Reset to `0` at the start of `start_user_turn` and `start_ralph_turn`.
  - In the `handle_event` fallback branch (where `UsageUpdate` gets `turn_index` injected), add arms for `BusEvent::StepStart` / `BusEvent::StepEnd`:
    - If `parent_tool_use_id.is_some()` or `self.active_turn` is `None`: emit unchanged.
    - `StepStart`: increment `self.active_step_index`, inject `turn_index = Some(turn.turn_index)` and `step_index = Some(self.active_step_index)`, store nothing else, emit.
    - `StepEnd`: inject `turn_index = Some(turn.turn_index)` and `step_index = Some(self.active_step_index.max(1))`, emit.
  - In `broadcaster.rs`: extract `with_event_ts`, call it in `persist_and_emit` using the same `ts` written to the event file; add `StepStart`/`StepEnd` to `event_type_name`.
- [ ] **Step 4: Verify**: `PATH=/root/.cargo/bin:$PATH CARGO_TARGET_DIR=/root/oc-target rustup run 1.99.0 cargo test --offline --manifest-path src-tauri/Cargo.toml step` and `... broadcaster` pass; `rustup run 1.99.0 cargo check --offline --manifest-path src-tauri/Cargo.toml` succeeds.
- [ ] **Step 5: Commit**:
  ```bash
  git add src-tauri/src/agent/session_actor.rs src-tauri/src/web_server/broadcaster.rs
  git commit -m "feat: index steps per turn and timestamp live bus events"
  ```

---

### Task 3: Frontend types + dsh-style fold module

**Files:**
- Modify: `src/lib/types.ts` (BusEvent union near `message_delta` ~1043)
- Create: `src/lib/utils/session-stats.ts`
- Test: `src/lib/utils/__tests__/session-stats.test.ts`

**Interfaces:**
- Produces (exported from `src/lib/utils/session-stats.ts`):
  - `interface SessionStatsState { stats: SessionStatsTotals; openStep: { turn: number; step: number; startTime: number; firstTokenTime: number | null } | null; lastTurn: number | null; pendingCalls: Record<string, number>; tokenUsage: { totals: TokenUsageBuckets; last: { turn: number; step: number; buckets: TokenUsageBuckets } | null }; codexCumulative: TokenUsageBuckets | null; context: { pressureTokens?: number; contextWindow?: number }; fallbackTurn: number; fallbackStep: number }`
  - `interface SessionStatsTotals { turns: number; steps: number; llmMs: number; toolMs: number; ttftMs: number; ttftSteps: number; decodeMs: number; decodeTokens: number }`
  - `interface TokenUsageBuckets { uncachedInputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }`
  - `createSessionStatsState(): SessionStatsState`
  - `applySessionStatsEvent(state: SessionStatsState, event: BusEvent, agent?: string): SessionStatsState`
  - `sessionStatsView(state): { turns: number; steps: number; tokensPerSecond: number | null }`
  - `tokenUsageView(state): TokenUsageBuckets`
  - `contextPressureView(state): { usedTokens: number | null; contextWindow: number | null; percent: number | null }`
  - Formatting (port dsh exactly): `formatCompactTokens(value: number): string`, `formatTokensPerSecond(tps: number): string`, `formatCacheHitPercent(cacheReadTokens: number, promptTokens: number, decimalPlaces?: 0 | 1): string | null`, `cacheHitPercentFor(usage: TokenUsageBuckets): string | null`.

- [ ] **Step 1: Add TS types** in `types.ts`:
  ```ts
  export interface StepUsage {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
  }
  | { type: "step_start"; run_id: string; turn_index?: number; step_index?: number; parent_tool_use_id?: string; message_id?: string }
  | { type: "step_end"; run_id: string; turn_index?: number; step_index?: number; parent_tool_use_id?: string; usage?: StepUsage; stop_reason?: string }
  ```
- [ ] **Step 2: Write failing Vitest tests** covering spec rules:
  - Fold: events with explicit `ts` and indices: `step_start` t=1000 → `thinking_delta` t=1100 → `message_delta` t=1300 → `step_end` t=1500 usage {input:100, output:20, cacheRead:50, cacheWrite:0}. Views: turns=1, steps=1, llmMs=500, ttftMs=100, ttftSteps=1, decodeMs=400, decodeTokens=20, tokensPerSecond=50, totalTokens=170, cacheHit "33" (50/150=33.33→33), contextPercent 67 (150/contextWindow 225? use window=1000 → 15).
  - Second step same turn then new turn via `user_message`; turns=2, steps=3; duplicate `step_end` for closed step ignored.
  - Interrupted step: `step_start` then another `step_start` replaces open step; totals not corrupted; `step_end` without open step ignored.
  - `message_delta` empty text and any delta with `parent_tool_use_id` do not set firstTokenTime; tool_start/tool_end with parent ignored; matched main tool adds toolMs.
  - Step with all-zero `usage` (`input_tokens:0, output_tokens:0, cache_read_tokens:0, cache_write_tokens:0`): steps/llmMs increment, `tokenUsageView` stays zero, `cacheHitPercentFor` returns null, decodeTokens stays 0.
  - Codex: `usage_update` with `turn_index` undefined: repeated identical cumulative totals `{input:100,output:10,cache_read_tokens:80}` twice stay `uncached=20, cacheRead=80, output=10` (not doubled); a newer cumulative `{input:150,output:20,cache_read_tokens:100}` replaces to `uncached=50, cacheRead=100, output=20`; then per-turn `usage_update` with `turn_index: 1` twice accumulates (`turn_index` defined path) into `tokenUsage.totals`; pass `agent: "codex"`.
  - Formatting: compact tokens `517→"517"`, `12250→"12.2K"`, `517000→"517K"`, `1200000→"1.2M"`; tps `9.94→"9.9"`, `12.4→"12"`; cache hit `0/0→null`, `9996/10000` starts with `"99.9"` and not `"100"`, `10000/10000→"100"`, `1/2→"50"`; context clamp >100% → 100, window 0 → null.
- [ ] **Step 3: Run tests to verify failure**: `cd /root/ocv-build && npx vitest run src/lib/utils/__tests__/session-stats.test.ts` → module missing.
- [ ] **Step 4: Implement `session-stats.ts`** with the event mapping from the spec:
  - `step_start` (skip `parent_tool_use_id`): use `ev.turn_index ?? (state.fallbackTurn || 1)`, `ev.step_index ?? state.fallbackStep + 1`; set `openStep` with `startTime: eventTime(ev)`, `firstTokenTime: null`; update fallback counters when indices absent.
  - First token: on main-session non-empty `message_delta`, `thinking_delta`, `tool_input_delta`, or `tool_start`, if `openStep && firstTokenTime === null` set to `eventTime(ev)`.
  - `step_end` (skip subagent): if no `openStep`, return state unchanged. `t = eventTime(ev)`; `llmMs += max(0, t - start)`; if `firstTokenTime !== null`: `ttftMs += max(0, first - start)`, `ttftSteps += 1`, and if `ev.usage` exists: `decodeMs += max(0, t - first)`, `decodeTokens += usage.output_tokens`; if `ev.usage` exists build buckets (`uncachedInputTokens: input_tokens`, cache fields, output), replace totals via `addReplacing(totals, lastSameKey, buckets)` where key is `(openStep.turn, openStep.step)`, set `tokenUsage.last`, set `context.pressureTokens = uncached + cacheRead + cacheWrite`; `steps += 1`, `turns += lastTurn === turn ? 0 : 1`, `lastTurn = turn`, `openStep = null`.
  - `tool_start`/`tool_end` (skip subagent): `pendingCalls[tool_use_id]` start/end; use `Object.prototype.hasOwnProperty` before reading; add `Math.max(0, t - start)` to `toolMs`.
  - `user_message`: clear `pendingCalls` and `openStep`; increment `fallbackTurn`, reset `fallbackStep = 0`.
  - `run_state` with state in `idle|completed|failed|stopped`: clear `pendingCalls` and `openStep`.
  - `usage_update`: update `context.contextWindow` from max `model_usage[*].context_window` when present; if `agent === "codex"`: buckets = `{uncachedInputTokens: max(0, input_tokens - (cache_read_tokens ?? 0)), outputTokens, cacheReadTokens: cache_read_tokens ?? 0, cacheWriteTokens: 0}`; `turn_index == null` → set `codexCumulative = buckets`; else replace/accumulate per `(turn_index, 0)` in `tokenUsage` with `addReplacing`.
  - `tokenUsageView` returns `state.codexCumulative ?? state.tokenUsage.totals`.
  - Port `formatCacheHitPercent` and `roundedPercentUnits` from dsh's `token-format.ts` exactly.
- [ ] **Step 5: Run tests to verify pass**: `npx vitest run src/lib/utils/__tests__/session-stats.test.ts` → all pass; `npx tsc --noEmit` or `npm run check` later.
- [ ] **Step 6: Commit**:
  ```bash
  git add src/lib/types.ts src/lib/utils/session-stats.ts src/lib/utils/__tests__/session-stats.test.ts
  git commit -m "feat: add dsh-style session stats event fold"
  ```

---

### Task 4: Integrate fold into SessionStore + snapshot cache

**Files:**
- Modify: `src/lib/stores/session-store.svelte.ts` (`ReduceCtx`, `_createReduceCtx`, `_reduce`, `_commitReduceCtx`, `_clearContentState`, `_buildSnapshot`, `_tryApplySnapshot`, imports)
- Modify: `src/lib/utils/snapshot-cache.ts:21` (`SNAPSHOT_VERSION = 3`)
- Test: `src/lib/stores/session-store.test.ts` (new test block)

**Interfaces:**
- Consumes: `createSessionStatsState`, `applySessionStatsEvent`, `SessionStatsState` from Task 3.
- Produces: public `store.stats: SessionStatsState` reactive field.

- [ ] **Step 1: Write failing store test** in `session-store.test.ts` (follow existing store setup in that file): create store/run for a Claude run, `applyEventBatch` with `step_start` (turn 1, step 1, ts), `message_delta` (text, ts), `step_end` (usage and ts); assert `store.stats.stats.steps === 1` and `store.stats.tokenUsage.totals.outputTokens === <usage.output>`; then `_clearContentState` via `reset()` (or public reset path) resets `store.stats.stats.steps === 0`.
- [ ] **Step 2: Run test to verify failure**: `npx vitest run src/lib/stores/session-store.test.ts -t "session stats"` → fails (stats undefined).
- [ ] **Step 3: Implement**
  - Import fold functions/types. Add `stats: SessionStatsState = $state(createSessionStatsState());`.
  - `ReduceCtx` add `stats: SessionStatsState`; `_createReduceCtx` copies `stats: this.stats`; `_commitReduceCtx` assigns `this.stats = ctx.stats`.
  - At the very top of `_reduce`: `const nextStats = applySessionStatsEvent(ctx ? ctx.stats : this.stats, ev, this.run?.agent ?? this.agent); if (ctx) ctx.stats = nextStats; else this.stats = nextStats;`.
  - `_clearContentState`: `this.stats = createSessionStatsState();`.
  - `_buildSnapshot`: add `sessionStats: this.stats`; `_tryApplySnapshot`: restore `this.stats = isSessionStatsState(obj.sessionStats) ? obj.sessionStats : createSessionStatsState()` (add a small guard checking `stats` object + `tokenUsage` object; fall back on missing/malformed).
  - `SNAPSHOT_VERSION = 3`.
- [ ] **Step 4: Run tests**: `npx vitest run src/lib/stores/session-store.test.ts` and `npx vitest run src/lib/utils/__tests__/session-stats.test.ts` pass.
- [ ] **Step 5: Commit**:
  ```bash
  git add src/lib/stores/session-store.svelte.ts src/lib/utils/snapshot-cache.ts src/lib/stores/session-store.test.ts
  git commit -m "feat: fold session stats in store and snapshot cache"
  ```

---

### Task 5: Stats line UI + i18n wiring

**Files:**
- Create: `src/lib/components/SessionStatsLine.svelte`
- Modify: `src/lib/components/PromptInput.svelte` (props destructure/type near lines 79-128; template after the unified input container closing tag ~line 2590)
- Modify: `src/routes/chat/+page.svelte` (PromptInput block ~5787: add `sessionStats={store.stats}`)
- Modify: `messages/zh-CN.json`, `messages/en.json` (new keys near `statusbar_` keys)
- Test: component logic covered via fold tests; optional render test if an existing component test setup exists.

**Interfaces:**
- Consumes: `SessionStatsState`, `sessionStatsView`, `tokenUsageView`, `contextPressureView`, formatting helpers from Task 3; `store.stats` from Task 4.
- Produces: `SessionStatsLine.svelte` with prop `stats?: SessionStatsState | null`.

i18n keys (add both locales):
- `sessionStats_turnsSteps`: zh `"{turns} 轮 {steps} 步"`, en `"{turns} turns {steps} steps"`
- `sessionStats_speed`: zh `"{tps} tok/s"`, en `"{tps} tok/s"`
- `sessionStats_totalTokens`: zh `"{tokens} tok"`, en `"{tokens} tok"`
- `sessionStats_cacheHit`: zh `"缓存命中 {percent}%"`, en `"cache hit {percent}%"`
- `sessionStats_context`: zh `"上下文 {percent}%"`, en `"ctx {percent}%"`

- [ ] **Step 1: Add i18n keys** to both locale files. Verify `npm run i18n:check`.
- [ ] **Step 2: Create `SessionStatsLine.svelte`**
  - Props `let { stats = null }: { stats?: SessionStatsState | null } = $props();`
  - `$derived.by` compute: activity view, usage buckets, context view, `total = billedInput + output`, `cacheHit = cacheHitPercentFor(usage)`, `speedText = tokensPerSecond !== null ? formatTokensPerSecond(...) : null`, `totalText = formatCompactTokens(total)`.
  - Render nothing when `activity.steps === 0 && total === 0` (also if `!stats`).
  - Markup: a `div` with `mt-1.5 flex flex-wrap items-center gap-x-1.5 text-[11px] leading-none text-muted-foreground/80 tabular-nums`:
    - if `steps > 0`: `t("sessionStats_turnsSteps", { turns, steps })`; if speedText: `· {t("sessionStats_speed", { tps: speedText })}`
    - if `total > 0`: `{t("sessionStats_totalTokens", { tokens: totalText })}`
    - if `cacheHit !== null`: `· {t("sessionStats_cacheHit", { percent: cacheHit })}`
    - if `context.percent !== null`: `{t("sessionStats_context", { percent: context.percent })}`
  - Use `data-session-stats` attribute for testability; no hover dialogs.
- [ ] **Step 3: Wire into `PromptInput.svelte` and `chat/+page.svelte`**
  - Add prop `sessionStats = null` with type `SessionStatsState | null`, import component/type.
  - Render `<SessionStatsLine stats={sessionStats} />` after the unified input container closes, before `{#if modeDropdownOpen}`.
  - Pass `sessionStats={store.stats}` in chat page.
- [ ] **Step 4: Verify**: `npm run check` (use `NODE_OPTIONS=--max-old-space-size=2048` if segfault), `npm run i18n:check`, `npx vitest run src/lib/utils/__tests__/session-stats.test.ts`, `npm run lint`, `npm run format:check` (run `npm run format` / prettier on changed files if needed).
- [ ] **Step 5: Commit**:
  ```bash
  git add src/lib/components/SessionStatsLine.svelte src/lib/components/PromptInput.svelte src/routes/chat/+page.svelte messages/zh-CN.json messages/en.json
  git commit -m "feat: show session stats line under composer"
  ```

---

### Task 6: Full verification

**Files:** none (fix issues in place if any).

- [ ] **Step 1: Run frontend suite**:
  ```bash
  cd /root/ocv-build
  npm run lint && npm run format:check && npm run check && npm run i18n:check && npm test
  ```
  Expected: all pass.
- [ ] **Step 2: Run Rust checks/tests**:
  ```bash
  export PATH=/root/.cargo/bin:$PATH
  bash scripts/check-serde-sync.sh
  rustup run 1.99.0 cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
  CARGO_TARGET_DIR=/root/oc-target rustup run 1.99.0 cargo test --offline --manifest-path src-tauri/Cargo.toml
  CARGO_TARGET_DIR=/root/oc-target rustup run 1.99.0 cargo clippy --offline --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
  ```
  Expected: all pass. If `icu_properties_data` 1.99 hard-error occurs on a clean build, apply the temporary `: ty!` → `: ty` edit documented in `CLAUDE.md` and restore with `cp -p` after.
- [ ] **Step 3: Build frontend** (needed to embed into Rust before server build): `npm run build`; expected success. If a clean build is required for verification, note `/root/ocv-build` is the ext4 workspace.
- [ ] **Step 4: Report** changed files, test output, and the `/vol1` read-only caveat (changes live in `/root/ocv-build`).
