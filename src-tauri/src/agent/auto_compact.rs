//! dsh-style automatic compaction trigger policy.
//!
//! OpenCovibe wraps Claude/Codex CLIs whose request loop performs the actual model
//! calls. We can't intercept `agent/pre-step` to rewrite the request history, so this
//! module implements dsh's pressure *policy* (context window, output reserve, headroom,
//! threshold ratio and retention budget) and decides WHEN to ask the CLI's own
//! compaction command to run. The CLI still produces the summary and replacement.

use crate::models::{BusEvent, StepUsage};

/// dsh compaction-basic defaults.
const THRESHOLD_NUMERATOR: u64 = 4; // 0.8
const THRESHOLD_DENOMINATOR: u64 = 5;
const RETAIN_NUMERATOR: u64 = 4; // 0.16
const RETAIN_DENOMINATOR: u64 = 25;
pub const HEADROOM_TOKENS: u64 = 65_536;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AutoCompactSpec {
    pub context_window: u64,
    pub reserved_output_tokens: u64,
    pub headroom_tokens: u64,
    pub threshold_tokens: u64,
    /// Verbatim recent-tail budget in dsh. Logged for parity; the wrapped CLI owns
    /// the actual replacement policy.
    pub retain_tokens: u64,
}

/// Resolve dsh's pressure policy for one model route.
///
/// `threshold = floor(min(W * 0.8, W - O - headroom))`, `retain = floor((W - O) * 0.16)`.
/// Returns `None` when the model cannot fit an output reserve + headroom or when the
/// retention budget is not below the threshold (dsh rejects that configuration).
pub fn resolve_auto_compact_spec(
    context_window: u64,
    reserved_output_tokens: u64,
) -> Option<AutoCompactSpec> {
    if context_window == 0 {
        return None;
    }
    let message_budget = context_window.checked_sub(reserved_output_tokens)?;
    if message_budget == 0 {
        return None;
    }
    let pressure_budget = message_budget.checked_sub(HEADROOM_TOKENS)?;
    if pressure_budget == 0 {
        return None;
    }
    let ratio_cap = ((context_window as u128 * THRESHOLD_NUMERATOR as u128)
        / THRESHOLD_DENOMINATOR as u128) as u64;
    let threshold_tokens = ratio_cap.min(pressure_budget);
    let retain_tokens =
        ((message_budget as u128 * RETAIN_NUMERATOR as u128) / RETAIN_DENOMINATOR as u128) as u64;
    if threshold_tokens == 0 || retain_tokens >= threshold_tokens {
        return None;
    }
    Some(AutoCompactSpec {
        context_window,
        reserved_output_tokens,
        headroom_tokens: HEADROOM_TOKENS,
        threshold_tokens,
        retain_tokens,
    })
}

/// Prompt-side pressure of one reported request: input + cache traffic, no output.
fn prompt_pressure(usage: &StepUsage) -> u64 {
    usage
        .input_tokens
        .saturating_add(usage.cache_read_tokens)
        .saturating_add(usage.cache_write_tokens)
}

/// Tracks measured pressure and one-shot-per-pressure-generation trigger state.
#[derive(Debug, Default)]
pub struct AutoCompactTracker {
    pressure_tokens: u64,
    context_window: u64,
    reserved_output_tokens: u64,
    pressure_generation: u64,
    attempted_generation: Option<u64>,
    in_flight: bool,
}

impl AutoCompactTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Observe a durable bus event. Main-session Claude steps report prompt pressure;
    /// Codex token-usage updates report the target window and last-request pressure.
    pub fn observe_event(&mut self, event: &BusEvent) {
        match event {
            BusEvent::StepEnd {
                parent_tool_use_id: None,
                usage: Some(usage),
                ..
            } => {
                let pressure = prompt_pressure(usage);
                if pressure > 0 {
                    self.record_pressure(pressure);
                }
            }
            BusEvent::UsageUpdate {
                model_usage,
                context_window,
                pressure_tokens,
                ..
            } => {
                if let Some(usage) = model_usage {
                    let mut best: Option<(u64, u64)> = None;
                    for entry in usage.values() {
                        let window = entry.context_window.unwrap_or(0);
                        if window == 0 {
                            continue;
                        }
                        if best.is_none_or(|(current, _)| window >= current) {
                            best = Some((window, entry.max_output_tokens.unwrap_or(0)));
                        }
                    }
                    if let Some((window, max_output)) = best {
                        self.context_window = window;
                        self.reserved_output_tokens = max_output;
                    }
                }
                if let Some(window) = context_window {
                    if *window > 0 {
                        self.context_window = *window;
                    }
                }
                if let Some(pressure) = pressure_tokens {
                    if *pressure > 0 {
                        self.record_pressure(*pressure);
                    }
                }
            }
            _ => {}
        }
    }

    fn record_pressure(&mut self, pressure: u64) {
        self.pressure_tokens = pressure;
        self.pressure_generation = self.pressure_generation.wrapping_add(1);
    }

    /// Returns the policy spec when pressure crossed the threshold and this pressure
    /// generation hasn't already triggered a compaction attempt.
    pub fn pending_spec(&self) -> Option<AutoCompactSpec> {
        if self.in_flight || self.pressure_tokens == 0 || self.context_window == 0 {
            return None;
        }
        if self.attempted_generation == Some(self.pressure_generation) {
            return None;
        }
        let spec = resolve_auto_compact_spec(self.context_window, self.reserved_output_tokens)?;
        (self.pressure_tokens >= spec.threshold_tokens).then_some(spec)
    }

    /// Reserve the current generation before sending the CLI command.
    pub fn mark_started(&mut self) {
        self.attempted_generation = Some(self.pressure_generation);
        self.in_flight = true;
    }

    /// The command could not be sent: release the flight flag but keep the generation
    /// marked so a tight dispatch loop cannot spam attempts.
    pub fn mark_start_failed(&mut self) {
        self.in_flight = false;
    }

    /// The CLI reported completion (or the watchdog expired).
    pub fn finish(&mut self) {
        self.in_flight = false;
    }

    pub fn is_in_flight(&self) -> bool {
        self.in_flight
    }

    pub fn pressure_tokens(&self) -> u64 {
        self.pressure_tokens
    }

    pub fn context_window(&self) -> u64 {
        self.context_window
    }

    pub fn reserved_output_tokens(&self) -> u64 {
        self.reserved_output_tokens
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::StepUsage;

    fn step_end(input: u64, cache_read: u64, cache_write: u64) -> BusEvent {
        BusEvent::StepEnd {
            run_id: "r".into(),
            turn_index: Some(1),
            step_index: Some(1),
            parent_tool_use_id: None,
            usage: Some(StepUsage {
                input_tokens: input,
                output_tokens: 0,
                cache_read_tokens: cache_read,
                cache_write_tokens: cache_write,
            }),
            stop_reason: None,
        }
    }

    #[test]
    fn spec_matches_dsh_default_formula() {
        let one_m = resolve_auto_compact_spec(1_000_000, 32_000).unwrap();
        // min(800k, 1M - 32k - 65536 = 902464) = 800k
        assert_eq!(one_m.threshold_tokens, 800_000);
        assert_eq!(one_m.retain_tokens, (968_000u64 * 4) / 25);

        let two_hundred_k = resolve_auto_compact_spec(200_000, 32_000).unwrap();
        // min(160k, 200k - 32k - 65536 = 102464) = 102464
        assert_eq!(two_hundred_k.threshold_tokens, 102_464);
        assert_eq!(two_hundred_k.retain_tokens, (168_000u64 * 4) / 25);

        let no_reserve = resolve_auto_compact_spec(200_000, 0).unwrap();
        // min(160k, 134464) = 134464
        assert_eq!(no_reserve.threshold_tokens, 134_464);
    }

    #[test]
    fn spec_rejects_unusable_windows() {
        assert!(resolve_auto_compact_spec(0, 0).is_none());
        assert!(resolve_auto_compact_spec(60_000, 0).is_none());
        assert!(resolve_auto_compact_spec(100_000, 100_000).is_none());
        assert!(resolve_auto_compact_spec(100_000, 120_000).is_none());
    }

    #[test]
    fn tracker_triggers_at_threshold_not_below() {
        let mut t = AutoCompactTracker::new();
        t.observe_event(&BusEvent::UsageUpdate {
            run_id: "r".into(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: None,
            cache_write_tokens: None,
            total_cost_usd: 0.0,
            turn_index: None,
            model_usage: Some(std::collections::HashMap::from([(
                "m".to_string(),
                crate::models::ModelUsageEntry {
                    input_tokens: 0,
                    output_tokens: 0,
                    cache_read_tokens: 0,
                    cache_write_tokens: 0,
                    web_search_requests: 0,
                    cost_usd: 0.0,
                    context_window: Some(200_000),
                    max_output_tokens: Some(32_000),
                },
            )])),
            duration_api_ms: None,
            duration_ms: None,
            num_turns: None,
            stop_reason: None,
            service_tier: None,
            speed: None,
            web_fetch_requests: None,
            cache_creation_5m: None,
            cache_creation_1h: None,
            context_window: None,
            pressure_tokens: None,
        });
        t.observe_event(&step_end(102_463, 0, 0));
        assert!(t.pending_spec().is_none());
        t.observe_event(&step_end(50_000, 52_464, 0));
        let spec = t.pending_spec().expect("threshold reached");
        assert_eq!(spec.threshold_tokens, 102_464);
    }

    #[test]
    fn tracker_marks_one_attempt_per_pressure_generation() {
        let mut t = AutoCompactTracker::new();
        t.observe_event(&step_end(900_000, 0, 0));
        // No window yet -> cannot decide.
        assert!(t.pending_spec().is_none());
        t.observe_event(&BusEvent::UsageUpdate {
            run_id: "r".into(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: None,
            cache_write_tokens: None,
            total_cost_usd: 0.0,
            turn_index: None,
            model_usage: None,
            duration_api_ms: None,
            duration_ms: None,
            num_turns: None,
            stop_reason: None,
            service_tier: None,
            speed: None,
            web_fetch_requests: None,
            cache_creation_5m: None,
            cache_creation_1h: None,
            context_window: Some(1_000_000),
            pressure_tokens: None,
        });
        assert!(t.pending_spec().is_some());
        t.mark_started();
        assert!(t.is_in_flight());
        assert!(t.pending_spec().is_none());
        t.finish();
        // Same generation does not retrigger after completion.
        assert!(t.pending_spec().is_none());
        // New measured pressure re-arms.
        t.observe_event(&step_end(850_000, 0, 0));
        assert!(t.pending_spec().is_some());
    }

    #[test]
    fn tracker_ignores_subagent_steps_and_uses_codex_fields() {
        let mut t = AutoCompactTracker::new();
        let subagent = BusEvent::StepEnd {
            run_id: "r".into(),
            turn_index: Some(1),
            step_index: Some(1),
            parent_tool_use_id: Some("parent".into()),
            usage: Some(StepUsage {
                input_tokens: 900_000,
                output_tokens: 0,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
            }),
            stop_reason: None,
        };
        t.observe_event(&subagent);
        assert_eq!(t.pressure_tokens(), 0);
        t.observe_event(&BusEvent::UsageUpdate {
            run_id: "r".into(),
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: None,
            cache_write_tokens: None,
            total_cost_usd: 0.0,
            turn_index: None,
            model_usage: None,
            duration_api_ms: None,
            duration_ms: None,
            num_turns: None,
            stop_reason: None,
            service_tier: None,
            speed: None,
            web_fetch_requests: None,
            cache_creation_5m: None,
            cache_creation_1h: None,
            context_window: Some(200_000),
            pressure_tokens: Some(150_000),
        });
        assert_eq!(t.pressure_tokens(), 150_000);
        // dsh default for 200k with no output reserve: min(160k, 134464) = 134464.
        assert_eq!(t.pending_spec().unwrap().threshold_tokens, 134_464);
    }
}
