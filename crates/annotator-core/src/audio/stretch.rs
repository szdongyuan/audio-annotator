//! Waveform-similarity overlap-add for fixed 2:1 output duration.
use super::MAX_BLOCK_FRAMES;
use std::collections::VecDeque;

pub(super) struct HalfSpeedStretch {
    source_frames: u64,
    hop: usize,
    search: usize,
    fade_in: Vec<f64>,
    input: Vec<[f32; 2]>,
    input_start: u64,
    overlap: Vec<[f32; 2]>,
    produced: u64,
    transients: IsolatedTransients,
}

impl HalfSpeedStretch {
    pub(super) fn new(source_rate: u32, source_frames: u64) -> Self {
        // 40 ms grain with 50% overlap. A search radius of half the period
        // of a 20 Hz tone lets the alignment preserve even the lowest audible
        // pitch. Cap the retained input at extreme source rates.
        let hop = u64::from(source_rate / 50)
            .clamp(1, (MAX_BLOCK_FRAMES / 2) as u64)
            .min((source_frames / 2).max(1)) as usize;
        let search = (source_rate as usize)
            .div_ceil(40)
            .min(3 * MAX_BLOCK_FRAMES);
        let fade_in = (1..=hop)
            .map(|i| (1.0 - (std::f64::consts::PI * i as f64 / (hop + 1) as f64).cos()) / 2.0)
            .collect();
        Self {
            source_frames,
            hop,
            search,
            fade_in,
            input: Vec::new(),
            input_start: 0,
            overlap: Vec::with_capacity(hop),
            produced: 0,
            transients: IsolatedTransients::new(source_rate),
        }
    }

    /// Accepts only bounded, validated stereo mixer blocks. Retain the next
    /// search window and the preceding grain's overlap across calls.
    pub(super) fn push(&mut self, samples: &[f32], volume: f32) -> Vec<f32> {
        // Apply media volume only to synthesized PCM. Grain alignment and
        // transient detection always see the same unity-gain signal.
        let volume = f64::from(volume);
        let apply_volume = |&sample: &f32| (f64::from(sample) * volume) as f32;
        if self.source_frames == 1 {
            return samples
                .iter()
                .cycle()
                .take(samples.len() * 2)
                .map(apply_volume)
                .collect();
        }
        self.input.extend_from_slice(samples.as_chunks::<2>().0);
        let received = self.input_start + self.input.len() as u64;
        let ready = self.transients.capture(
            &mut self.input,
            self.input_start,
            received == self.source_frames,
        );
        let output_start = self.produced;
        let target = 2 * self.source_frames;
        let grain = (2 * self.hop) as u64;
        let mut output = Vec::new();
        while self.produced < target {
            let remaining = target - self.produced;
            // Anchor the closing grain to the actual endpoint. Its synthesis
            // span is between one hop and a full grain, so it can be flushed
            // without padding or dropping real samples at the original end.
            let (first, center, last, needed) = if remaining <= grain {
                let start = self.source_frames - remaining;
                (start, start, start, remaining)
            } else if self.produced == 0 {
                (0, 0, 0, grain)
            } else {
                let max_start = self.source_frames - grain;
                let center = (self.produced / 2).min(max_start);
                let first = center.saturating_sub(self.search as u64);
                let last = (center + self.search as u64).min(max_start);
                (first, center, last, grain)
            };

            if ready < last + needed {
                // Earlier input can no longer be selected. The tail anchor
                // cannot precede the start of the last full source grain.
                let discard = (first.min(ready) - self.input_start) as usize;
                self.input.drain(..discard);
                self.input_start += discard as u64;
                break;
            }

            let offset = |frame| (frame - self.input_start) as usize;
            let start = self.align(offset(first), offset(center), offset(last));
            let next = &self.input[start..start + needed as usize];
            let (head, tail) = next.split_at(self.hop);
            if self.overlap.is_empty() {
                output.extend(head.iter().flatten().map(apply_volume));
            } else {
                for ((previous, current), &weight) in
                    self.overlap.iter().zip(head).zip(&self.fade_in)
                {
                    for channel in 0..2 {
                        let blended = f64::from(previous[channel]) * (1.0 - weight)
                            + f64::from(current[channel]) * weight;
                        output.push((blended * volume) as f32);
                    }
                }
            }

            self.produced += self.hop as u64;
            self.overlap.clear();
            if remaining <= grain {
                output.extend(tail.iter().flatten().map(apply_volume));
                self.produced += tail.len() as u64;
                self.input.clear();
            } else {
                self.overlap.extend_from_slice(tail);
            }
        }
        self.transients
            .restore(output_start, output.as_chunks_mut::<2>().0, volume);
        output
    }

    fn align(&self, first: usize, center: usize, last: usize) -> usize {
        if first == last {
            return center;
        }
        // Score both channels together so panned and out-of-phase content
        // shares one alignment. Coarse comparisons sample short contiguous
        // runs, so a carrier cannot collapse to a single sampled phase.
        let score = |start: usize, stride: usize| {
            let candidate = &self.input[start..start + self.hop];
            let (mut dot, mut previous_energy, mut current_energy) = (0.0, 0.0, 0.0);
            for (previous, current) in self.overlap.chunks(stride).zip(candidate.chunks(stride)) {
                for (previous, current) in previous.iter().zip(current).take(4) {
                    for channel in 0..2 {
                        let a = f64::from(previous[channel]);
                        let b = f64::from(current[channel]);
                        dot += a * b;
                        previous_energy += a * a;
                        current_energy += b * b;
                    }
                }
            }
            let normalization = (previous_energy * current_energy).sqrt();
            let similarity = if normalization == 0.0 {
                0.0
            } else {
                dot / normalization
            };
            // Break near ties in favor of the nominal analysis time.
            similarity - start.abs_diff(center) as f64 / self.search as f64 * 0.001
        };
        let best = |positions: &mut dyn Iterator<Item = usize>, stride: usize| {
            positions
                .map(|start| (start, score(start, stride)))
                .max_by(|(_, left), (_, right)| left.total_cmp(right))
                .unwrap()
                .0
        };
        // Limit coarse comparisons and narrow unusually wide candidate gaps
        // with another coarse pass before the full-resolution scoring.
        let search = |first: usize, center: usize, last: usize, step: usize| {
            best(&mut (first..=last).step_by(step).chain([center, last]), 16)
        };
        let step = (last - first).div_ceil(256).max(4);
        let coarse = search(first, center, last, step);
        let radius = (step - 1).max(4);
        let from = first.max(coarse.saturating_sub(radius));
        let to = last.min(coarse + radius);
        let (from, to) = if step > 16 {
            let step = radius.div_ceil(8).max(4);
            let refined = search(from, coarse, to, step);
            let radius = (step - 1).max(4);
            (
                from.max(refined.saturating_sub(radius)),
                to.min(refined + radius),
            )
        } else {
            (from, to)
        };
        best(&mut (from..=to), 4)
    }
}

/// Very short, high-contrast bursts between quiet regions sound like separate
/// events if copied into several grains. Save these bursts before matching
/// grains and put them back once, at the corresponding source time.
struct IsolatedTransients {
    quiet_needed: usize,
    burst_limit: usize,
    checked: u64,
    quiet_frames: usize,
    pending: VecDeque<(u64, Vec<[f32; 2]>)>,
}

impl IsolatedTransients {
    fn new(source_rate: u32) -> Self {
        // Require 4 ms of quiet on each side of a burst up to 6 ms long.
        // Beyond a known playback scope boundary, the signal is silent.
        // Cap look-ahead and retain no waveform beyond the unrendered events.
        let frames = |milliseconds: u64| {
            (u64::from(source_rate) * milliseconds)
                .div_ceil(1000)
                .min(MAX_BLOCK_FRAMES as u64) as usize
        };
        let quiet_needed = frames(4);
        Self {
            quiet_needed,
            burst_limit: frames(6),
            checked: 0,
            quiet_frames: quiet_needed,
            pending: VecDeque::new(),
        }
    }

    fn capture(&mut self, input: &mut [[f32; 2]], start: u64, complete: bool) -> u64 {
        // Don't give a grain samples that may still belong to a burst. The
        // undecided suffix needs at most one burst and one quiet margin.
        let check_end = if complete {
            input.len()
        } else {
            input
                .len()
                .saturating_sub(self.burst_limit + self.quiet_needed)
        };
        let mut i = (self.checked - start) as usize;
        while i < check_end {
            if Self::is_quiet(&input[i]) {
                self.quiet_frames = (self.quiet_frames + 1).min(self.quiet_needed);
                i += 1;
                continue;
            }

            if self.quiet_frames == self.quiet_needed {
                if let Some(end) = self.isolated_end(input, i, complete) {
                    let burst = &mut input[i..end];
                    self.pending
                        .push_back((2 * (start + i as u64), burst.to_vec()));
                    burst.fill([0.0; 2]);
                    i = end - 1;
                }
            }
            self.quiet_frames = 0;
            i += 1;
        }
        self.checked = start + i as u64;
        self.checked
    }

    fn isolated_end(&self, input: &[[f32; 2]], start: usize, complete: bool) -> Option<usize> {
        let strong = |frame: &[f32; 2]| frame.iter().any(|sample| sample.abs() >= 0.02);
        let mut has_peak = strong(&input[start]);
        let mut end = start + 1;
        let limit = start + self.burst_limit;
        let visible = (limit + self.quiet_needed).min(input.len());
        for (offset, frame) in input[start + 1..visible].iter().enumerate() {
            let i = start + 1 + offset;
            if Self::is_quiet(frame) {
                // Short zero crossings belong to the burst. A full quiet
                // margin ends it before the next event can be grouped in.
                if i + 1 - end == self.quiet_needed {
                    return has_peak.then_some(end);
                }
            } else {
                if i >= limit {
                    return None;
                }
                end = i + 1;
                has_peak |= strong(frame);
            }
        }
        (complete && visible == input.len() && has_peak).then_some(end)
    }

    fn is_quiet(frame: &[f32; 2]) -> bool {
        frame.iter().all(|sample| sample.abs() <= 0.001)
    }

    fn restore(&mut self, start: u64, output: &mut [[f32; 2]], volume: f64) {
        let end = start + output.len() as u64;
        while let Some((first, burst)) = self.pending.front() {
            if *first >= end {
                break;
            }
            let last = *first + burst.len() as u64;
            for frame in (*first).max(start)..last.min(end) {
                let source = &burst[(frame - first) as usize];
                let target = &mut output[(frame - start) as usize];
                for (sample, original) in target.iter_mut().zip(source) {
                    *sample = (f64::from(*sample) + f64::from(*original) * volume)
                        .clamp(-(f32::MAX as f64), f32::MAX as f64)
                        as f32;
                }
            }
            if last > end {
                break;
            }
            self.pending.pop_front();
        }
    }
}
