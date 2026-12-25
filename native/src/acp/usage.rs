//! ACP gives cumulative billing counts per prompt. DSH consumes one delta per
//! step, with a separate upper bound for live occupancy.
use napi_derive::napi;

#[derive(Debug, Clone, Copy)]
struct Counts {
    prompt: [f64; 3], // uncached input, cache read, cache write
    output: f64,
    reasoning: f64,
}

fn count(x: f64) -> f64 {
    if x.is_finite() && x >= 0.0 {
        x.round().min(9_007_199_254_740_991.0)
    } else {
        0.0
    }
}

impl Counts {
    fn new(input: f64, output: f64, read: f64, write: f64, reasoning: f64) -> Self {
        Self {
            prompt: [input, read, write].map(count),
            output: count(output),
            reasoning: count(reasoning),
        }
    }

    fn delta(mut self, prev: Option<Self>, ceiling: f64) -> Option<[f64; 6]> {
        if let Some(prev) = prev
            && self.output >= prev.output
            && self
                .prompt
                .iter()
                .zip(prev.prompt)
                .all(|(&now, old)| now >= old)
        {
            for (now, old) in self.prompt.iter_mut().zip(prev.prompt) {
                *now -= old;
            }
            self.output -= prev.output;
            self.reasoning = (self.reasoning - prev.reasoning).max(0.0);
            if self.output == 0.0 && self.prompt == [0.0; 3] {
                return None;
            }
        }

        let total: f64 = self.prompt.iter().sum();
        if ceiling.is_finite() && ceiling > 0.0 && total > ceiling.round() {
            let mut target = ceiling.round();
            if target > self.output {
                target -= self.output;
            }
            // Match JS's stable, descending-by-original allocation of rounding
            // residue. Tied buckets retain their input/read/write precedence.
            let orig = self.prompt;
            let ratio = target / total;
            self.prompt = orig.map(|n| (n * ratio).floor());
            let mut left = target - self.prompt.iter().sum::<f64>();
            let mut order = [0, 1, 2];
            order.sort_by(|&a, &b| orig[b].total_cmp(&orig[a]));
            for i in order {
                if left > 0.0 && orig[i] > 0.0 {
                    self.prompt[i] += 1.0;
                    left -= 1.0;
                }
            }
        }
        let [input, read, write] = self.prompt;
        Some([
            input,
            self.output,
            read,
            write,
            self.reasoning.min(self.output),
            input + read + write + self.output,
        ])
    }
}

/// Per-conversation state. A new prompt resets *both* cumulative snapshots,
/// while a tool hop only advances the already-emitted snapshot.
#[napi]
#[derive(Default)]
pub struct AcpUsage {
    observed: Option<Counts>,
    emitted: Option<Counts>,
}

#[napi]
impl AcpUsage {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    #[napi]
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    #[napi]
    pub fn observe(&mut self, input: f64, output: f64, read: f64, write: f64, reasoning: f64) {
        self.observed = Some(Counts::new(input, output, read, write, reasoning));
    }

    /// A terminal usage record overrides the last notification for this
    /// step only. Advance the cumulative counter in the same N-API call.
    #[napi]
    pub fn finish(
        &mut self,
        input: f64,
        output: f64,
        read: f64,
        write: f64,
        reasoning: f64,
        ceiling: f64,
    ) -> Option<[f64; 6]> {
        let now = Counts::new(input, output, read, write, reasoning);
        now.delta(self.emitted.replace(now), ceiling)
    }

    #[napi]
    pub fn take(&mut self, ceiling: f64) -> Option<[f64; 6]> {
        let now = self.observed?;
        now.delta(self.emitted.replace(now), ceiling)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cumulative_tool_hops_reset_and_clamp() {
        let mut meter = AcpUsage::new();
        assert!(meter.take(1.0).is_none());
        meter.observe(3858.0, 127.0, 0.0, 0.0, 95.0);
        assert_eq!(meter.take(0.0).unwrap()[5], 3985.0);
        meter.observe(7096.0, 178.0, 1619.0, 0.0, 114.0);
        assert_eq!(
            meter.take(4908.0).unwrap(),
            [3238.0, 51.0, 1619.0, 0.0, 19.0, 4908.0]
        );
        assert!(meter.take(4908.0).is_none());
        meter.observe(10., 2., 10., 10., 9.);
        assert_eq!(meter.take(13.).unwrap(), [4., 2., 4., 3., 2., 13.]);
        meter.reset();
        assert!(meter.take(13.).is_none());
    }
    #[test]
    fn malformed_counts_do_not_leak_to_dsh() {
        let now = Counts::new(f64::INFINITY, -12., f64::NAN, 8.5, 42.);
        assert_eq!(now.delta(None, f64::NAN).unwrap(), [0., 0., 0., 9., 0., 9.]);
    }
}
