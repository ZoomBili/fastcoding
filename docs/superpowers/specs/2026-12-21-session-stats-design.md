# 输入框下方会话统计行（对齐 DeepSeek Harness）

日期：2026-12-21
状态：已批准

## 背景与问题

用户希望在对话框（输入框）下方展示一行类似 DeepSeek Harness（dsh）的会话统计：

```
x 轮 x 步 · x tok/s  xM tok · 缓存命中 x% 上下文 x%
```

dsh 的统计不是从界面现成的累计字段推导，而是对**会话事件日志**做纯函数 fold，得到
`sessionStats`、`tokenUsage`、`contextPressure` 三个投影，再由客户端拼出同一套读数。
OpenCovibe 已有 `userTurnCount`、`turnUsages`、`cumulativeTokens`、`contextUtilization`
等界面口径字段，但它们的语义（turn 定义、step 数、耗时、缓存命中分母、上下文口径）
与 dsh 不一致，直接复用无法得到 dsh 同样的统计。

## 目标

1. 在 Claude 会话流中补齐 dsh 统计所需的最小 step 生命周期事件，使统计数据能从事件日志
   实时折叠、回放重建。
2. 前端实现与 dsh 同规则的纯函数 fold（sessionStats / tokenUsage / contextPressure），
   不复用现有 store 派生统计字段。
3. 在输入框下方显示一行统计，格式和舍入规则对齐 dsh；无数据时隐藏对应段或整行。

## 非目标

- 不做 dsh 的点击弹窗、工具耗时/TTFT 详情面板、ContextMeter 环和图例。
- 不统计子代理（`parent_tool_use_id != null`）的 step / token / 工具耗时——dsh 中它们是独立会话。
- 不为旧 run 回填 step 事件；旧会话没有 `step_start` / `step_end` 时，新统计行只显示能折叠出的部分
  （通常为空，不显示）。
- 不为 Codex 补齐逐 step usage 的后端采集；Codex 先做累计 token 的替换式折叠适配。
- 不把统计投影持久化到磁盘或后端；前端从可重放事件重建。

## 约束

- Rust `BusEvent` 与 `src/lib/types.ts` 手工同步；改动后需通过 `scripts/check-serde-sync.sh`。
- 事件分 A 类（持久化、可重放、带 seq）和 B 类。step 事件必须是 A 类并加入 `REPLAY_TYPES`。
- 实时事件当前不带时间戳，回放时由 `list_bus_events` 把 envelope `ts` 注入事件；需给实时广播
  也注入同一 `ts`，否则实时与回放的耗时统计不一致。
- 前端只用 Svelte 5 runes；所有用户可见文案走 `t()`，同步更新 `messages/en.json` 和
  `messages/zh-CN.json`，并通过 `npm run i18n:check`。
- 本机 `/vol1` 当前因 btrfs 错误被内核强制只读；实际编辑与构建在 `/root/ocv-build`（ext4 副本）
  进行，Rust 使用 `rustup run 1.99.0` 与 `CARGO_TARGET_DIR=/root/oc-target`。

## 方案（已选定）

对比过：

- **A. 复用现有 store 字段近似计算（不采用）**：`userTurnCount`、timeline assistant 数、
  `turnUsages` 的 `duration_api_ms`、`cumulativeTokens`。无法得到 dsh 的 step 定义
  （工具调用型回复没有 assistant 时间线条目）、TTFT/decode 时间（首 token 到消息完成）和
  per-step usage 替换语义。
- **B. 后端补 step 事件 + 前端 dsh 同款事件 fold（选定）**：Claude 协议的流事件里
  `message_start` / `message_delta` 已经携带 step 边界与该步真实 usage（实测一个 9 轮 run
  每步 `message_delta` 的 usage 合计与 `result` 的 usage 完全相等），但当前被当作 Raw 丢弃且
  不重放。把它们转成紧凑的 `step_start` / `step_end` 事件后，前端可以忠实移植 dsh 的 fold。

### dsh 统计规则（移植基准）

- `sessionStats`
  - `turns`：至少闭合过一个 step 的轮数。
  - `steps`：闭合 step 数。
  - `llmMs`：`step/start → assistant/message` 的 wall time。
  - `ttftMs` / `ttftSteps`：`step/start → 首个非空 delta` 的耗时和 step 数。
  - `decodeMs` / `decodeTokens`：仅对“有首 token 且带有效 usage”的 step，累加
    `首 token → assistant/message` 耗时与 provider `output_tokens`。
  - `tok/s` = `decodeTokens / (decodeMs / 1000)`。
  - `toolMs`：按 call id 配对的 `tool/call → tool/result` 耗时和。
- `tokenUsage`
  - 每次 assistant 消息 usage 拆成 `uncachedInputTokens` / `outputTokens` /
    `cacheReadTokens` / `cacheWriteTokens` 四桶。
  - 以 `(turn, step)` 为键：同一步重复样本按差值替换，不重复累加。
  - 总量 `total = uncachedInput + cacheRead + cacheWrite + output`。
  - 缓存命中率 `cacheRead / (uncachedInput + cacheRead + cacheWrite)`；无 prompt 输入时为 null。
  - 舍入：普通按 0 位小数；若部分命中会四舍五入成 100%，提高精度显示成 `99.9…%`，
    全命中才是 `100`。
- `contextPressure`
  - `pressureTokens` = 最近一次请求 usage 的 `input + cacheRead + cacheWrite`（不含 output）。
  - `contextWindow` 来自请求上下文记录。
  - `上下文 x%` = `round(min(100, used / contextWindow * 100))`。
- 显示格式
  - `tokensPerSecond`：`>= 10` 取整数，否则保留 1 位小数。
  - 紧凑 token 数：`<1000` 原样；`<1M` 用 `K`；`>=1M` 用 `M`；数值 `>=100` 取整，否则 1 位小数。
  - 文案组合：`x 轮 x 步 · x tok/s  xM tok · 缓存命中 x% 上下文 x%`（缺项时省略对应段）。

### 1. 后端：Claude 流事件 → step 生命周期事件

- `src-tauri/src/models.rs` 新增两个 `BusEvent` 变体（A 类，tag 为 `step_start` / `step_end`）：
  - `StepStart { run_id, turn_index: Option<u32>, step_index: Option<u32>,
    parent_tool_use_id: Option<String>, message_id: Option<String> }`
  - `StepEnd { run_id, turn_index: Option<u32>, step_index: Option<u32>,
    parent_tool_use_id: Option<String>, usage: Option<StepUsage>,
    stop_reason: Option<String> }`
  - `StepUsage { input_tokens, output_tokens, cache_read_tokens, cache_write_tokens }`，
    `usage = None` 表示该步没有 provider usage（step 仍计数，但不计入 token/decode）。
- `src-tauri/src/agent/claude_protocol.rs`
  - 为解包后的流事件 `message_start` 与 `message_delta` 增加分支，不再落到 `Raw`：
    - `message_start`：记录 `message.id` 与 `message.usage`（Anthropic 流式规范里 input/cache
      桶在 message_start，output 在 message_delta；实测代理两端都给全量），发出 `StepStart`。
    - `message_delta`：合并 `message_start` 保存的 usage 与本事件的 `usage`（本事件字段覆盖/补齐），
      发出 `StepEnd`（带 `stop_reason`、合并后的 `usage`），并清空当前 step 缓存。
    - 同一 step 若收到多次 `message_delta` 只有带 usage/stop_reason 的终结事件发 `StepEnd`；
      在 `message_stop` 处兜底：若该 step 尚未发 `StepEnd`，发出无 usage 的 `StepEnd`。
  - `parent_tool_use_id` 沿用现有解包逻辑透传。
- `src-tauri/src/agent/session_actor.rs`
  - 在 `active_turn` 上增加轮内 step 计数：主会话（`parent_tool_use_id` 为空）收到 `StepStart`
    时递增并注入 `turn_index` / `step_index`；`StepEnd` 注入相同的 `turn_index` / `step_index`。
  - 新一轮开始（`start_user_turn` / Ralph 轮）重置 step 计数；step 序号与 turn index 都在
    actor 端权威生成，与现有 `UsageUpdate` 的 `turn_index` 注入方式一致。
- `src-tauri/src/web_server/broadcaster.rs`
  - `persist_and_emit` 在序列化 A 类事件后把本次持久化用的 `ts` 一并写入 payload，使实时
    bus-event 也带 `ts`，与回放注入的 `ts` 一致。
- `src-tauri/src/storage/events.rs`：`REPLAY_TYPES` 增加 `"step_start"`、`"step_end"`。
- `src/lib/types.ts`：新增对应 TS 联合类型（`step_start` / `step_end` / `StepUsage`）。

### 2. 前端：dsh 同款事件 fold

- 新增 `src/lib/utils/session-stats.ts`，纯函数：
  - `createSessionStatsState(agent: "claude" | "codex"): SessionStatsState`
  - `applySessionStatsEvent(state, event): SessionStatsState`
  - 视图派生：`sessionStatsView(state)`、`tokenUsageView(state)`、`contextPressureView(state)`。
  - fold 状态包含 dsh 的八个 totals、`lastTurn`、`openStep { turn, step, startTime, firstTokenTime }`、
    `pendingCalls`、tokenUsage 的 `totals + last(turn,step,buckets)`、`pressureTokens` / `contextWindow`。
  - 事件映射：
    - `step_start`（主会话）→ 打开 `openStep`，记录 start 时间。
    - 首 token：`step_start` 后首个主会话 `message_delta` / `thinking_delta` /
      `tool_input_delta` / `tool_start`（非空文本）时间。
    - `step_end`（主会话）→ 关闭 step：累计 llmMs / ttft / decode，按 `(turn, step)` 折叠
      tokenUsage（重试/重复样本用替换），`pressureTokens = input + cacheRead + cacheWrite`，
      steps++ 且新 turn 时 turns++，清空 openStep。
    - `tool_start` / `tool_end`（主会话）→ 按 `tool_use_id` 配对累计 toolMs。
    - `usage_update` → 只取 `model_usage` 里的最大 `context_window` 作为 `contextWindow`；
      Claude 的 token totals 不从这里取。
    - `user_message` 与终态 `run_state` → 清理残留 `pendingCalls` / `openStep`（对齐 dsh 的
      `turn/end` 清理）。
    - Codex 适配：没有 `step_end` 时，把 `usage_update` 视为线程累计总量，按差值/替换方式
      写入 tokenUsage（`uncachedInput = input - cached`，Codex 的 `input_tokens` 已含 cached），
      不伪造步数与 decode 速度；`contextWindow` 若事件中无则新行不显示上下文段。
  - 时间取 `eventTsMs` 相同口径（事件 `ts`，缺省 `Date.now()`），保证回放与实时一致。
- `src/lib/stores/session-store.svelte.ts`
  - 新增 `stats = $state(createSessionStatsState(agent))`，在 `applyEvent` / `applyEventBatch`
    统一入口调用 `applySessionStatsEvent`；`loadRun` / `_clearContentState` 等重置路径重建状态；
    agent 切换时按新 agent 重建。仅用于新统计行，不改动现有字段语义。
  - 导出派生 getter 或让页面通过 `$derived` 读取 fold 状态。
- 新增 `src/lib/components/SessionStatsLine.svelte`（或在 `PromptInput.svelte` 内联同一组件）：
  - 接收 fold 视图，渲染在输入框圆角容器下方、`PromptInput` 根容器内；小号 `text-[11px]
    text-muted-foreground`、`tabular-nums`、窄屏自动换行。
  - 空会话（steps=0 且无 token 数据）不渲染；缺项省略对应段。
  - 新增 i18n key（中英同步），如 `sessionStats_activity`（`{turns} 轮 {steps} 步`）、
    `sessionStats_speed`（`{tps} tok/s`）、`sessionStats_total`（`{tokens} tok`）、
    `sessionStats_cacheHit`（`缓存命中 {percent}%`）、`sessionStats_context`（`上下文 {percent}%`）。
- 格式化函数放进 `session-stats.ts` 或 `src/lib/utils/format.ts`：紧凑 token、tok/s、
  防 100% 误舍入的缓存命中率、上下文百分比，均按 dsh 规则并配单测。

### 3. 验证

- Rust：`claude_protocol` 单测覆盖 message_start/message_delta → step_start/step_end 及
  usage 合并、无 usage 兜底、subagent 字段；`cargo test --locked`、`cargo clippy`、`cargo fmt`。
- 前端：`session-stats` 单测覆盖 dsh fold 规则（turns/steps 定义、首 token/TTFT/decode、
  tool 配对、usage 替换、缓存命中防 100%、上下文 clamp）；`npx vitest run`。
- 全量：`npm run lint && npm run format:check && npm run check && npm run i18n:check &&
  npm test && npm run build`，以及 `bash scripts/check-serde-sync.sh`。

## Builder check 后的决定

- **快照缓存**：fold 状态随现有 IndexedDB 快照缓存一起序列化并提升 `SNAPSHOT_VERSION`，
  快照命中时直接恢复；这属于客户端缓存，不是权威持久化，权威来源仍是可重放事件。
- **Codex usage_update 口径**：`turn_index == null` 视为 app-server 的线程累计总量，替换 token
  桶；`turn_index != null` 视为 pipe/导入路径的逐轮 usage，按轮次相加。两者都把
  `input_tokens` 视为已含 `cached_input_tokens`（`uncached = input - cached`）。
- **fork**：不把 `step_start` / `step_end` 加入 `copy_bus_events` 的复制列表（它们带父会话的
  turn/step 序号）；fork 后的统计只计新产生的事件，继承的历史对话不计入。
- **被取消/失败的 step**：`message_stop` 时若尚未发 `StepEnd`，发无 usage 的 `StepEnd` 兜底；
  `result` 事件到达时若仍有未闭合 step，也补发无 usage 的 `StepEnd`。进程被强杀的路径不补发。
- **Codex rewind / truncate**：统计按事件日志口径，不随内存时间线回退；重新加载后仍显示完整日志统计。
- **toolMs 起点**：直接配对现有 `tool_start` / `tool_end`，不重新锚定到 assistant message；
  `toolMs` 不在本次展示行中渲染。

## 遗留的决定

- 状态重置放在 SessionStore 的哪些现有方法内（需要对照 `_clearContentState`、`loadRun`、
  `reset`、fork/rewind/truncate 路径）。
- `StepUsage` 用独立结构体还是内联字段；Rust/TS 字段名通过 serde 保持一致。
- 新组件是否独立成文件；`PromptInput` 通过 props 接收视图还是通过 snippet 渲染。
- 旧 run 无 step 事件时，Codex 适配是否同样保持统计行为空白。
