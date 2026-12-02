//! Bounded background production; the output device never calls this module.
use super::{
    mixer::mix_stereo, resample::BlockResampler, stretch::HalfSpeedStretch, DspProcessor,
    PlaybackMode, SourceInfo, DSP_VERSION, MAX_BLOCK_FRAMES,
};
use crate::{
    error::{AppError, Result},
    model::{PlaybackMix, SpectralEdit},
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackRate {
    #[default]
    Normal,
    Half,
}
impl PlaybackRate {
    fn duration_factor(self) -> u64 {
        match self {
            Self::Normal => 1,
            Self::Half => 2,
        }
    }
}

pub struct AudioChunk {
    pub samples: Vec<f32>,
    pub positions: Vec<u64>,
}
pub struct RenderOptions {
    pub mix: PlaybackMix,
    pub volume: f32,
    pub device_rate: u32,
    pub start: u64,
    pub looping: bool,
}
pub struct Renderer {
    dsp: DspProcessor,
    mix: PlaybackMix,
    volume: f32,
    device_rate: u32,
    looping: bool,
    rate: PlaybackRate,
    stretch: Option<HalfSpeedStretch>,
    resampler: BlockResampler,
    cursor: u64,
    cycle_start: u64,
    produced: u64,
    finished: bool,
}
impl Renderer {
    pub fn new(
        info: SourceInfo,
        mode: PlaybackMode,
        edits: &[SpectralEdit],
        options: RenderOptions,
    ) -> Result<Self> {
        Self::new_with_rate(info, mode, edits, options, PlaybackRate::Normal)
    }

    pub fn new_with_rate(
        info: SourceInfo,
        mode: PlaybackMode,
        edits: &[SpectralEdit],
        options: RenderOptions,
        rate: PlaybackRate,
    ) -> Result<Self> {
        let RenderOptions {
            mix,
            volume,
            device_rate,
            start,
            looping,
        } = options;
        // A selection is already mono from its original region.channelIndex.
        // Mixing that output must not reinterpret that stable source index as index zero.
        let mix = if matches!(mode, PlaybackMode::Selection { .. }) {
            PlaybackMix::default()
        } else {
            mix
        };
        let dsp = DspProcessor::new(info, DSP_VERSION, mode, edits)?;
        let stretched_frames = dsp.frame_count() * rate.duration_factor();
        if (stretched_frames as u128 * device_rate as u128 + dsp.sample_rate() as u128 / 2)
            / dsp.sample_rate() as u128
            == 0
        {
            return Err(AppError::invalid(
                "选区小于一个输出设备采样帧，请扩大时间范围",
            ));
        }
        let start = start.clamp(
            dsp.source_start_frame(),
            dsp.source_start_frame() + dsp.frame_count(),
        );
        let start = if looping && start == dsp.source_start_frame() + dsp.frame_count() {
            dsp.source_start_frame()
        } else {
            start
        };
        let cursor = start - dsp.source_start_frame();
        let (stretch, resampler) = Self::stream(
            dsp.sample_rate(),
            device_rate,
            dsp.frame_count() - cursor,
            rate,
        )?;
        Ok(Self {
            dsp,
            mix,
            volume,
            device_rate,
            looping,
            rate,
            stretch,
            resampler,
            cursor,
            cycle_start: start,
            produced: 0,
            finished: false,
        })
    }

    fn stream(
        source_rate: u32,
        device_rate: u32,
        source_frames: u64,
        rate: PlaybackRate,
    ) -> Result<(Option<HalfSpeedStretch>, BlockResampler)> {
        let resampler = BlockResampler::new(
            source_rate,
            device_rate,
            2,
            source_frames * rate.duration_factor(),
        )?;
        let stretch =
            (rate == PlaybackRate::Half).then(|| HalfSpeedStretch::new(source_rate, source_frames));
        Ok((stretch, resampler))
    }

    pub fn bounds(&self) -> (u64, u64) {
        (
            self.dsp.source_start_frame(),
            self.dsp.source_start_frame() + self.dsp.frame_count(),
        )
    }
    pub fn next(
        &mut self,
        mut read: impl FnMut(u64, usize) -> Result<Vec<f32>>,
    ) -> Result<Option<AudioChunk>> {
        loop {
            if self.finished {
                if !self.looping {
                    return Ok(None);
                }
                // The full loop was validated to produce at least one device
                // frame, even if the initial seek remainder rounds to zero.
                (self.stretch, self.resampler) = Self::stream(
                    self.dsp.sample_rate(),
                    self.device_rate,
                    self.dsp.frame_count(),
                    self.rate,
                )?;
                self.cursor = 0;
                self.cycle_start = self.dsp.source_start_frame();
                self.produced = 0;
                self.finished = false;
            }

            let samples = if self.cursor < self.dsp.frame_count() {
                let count =
                    (self.dsp.frame_count() - self.cursor).min(MAX_BLOCK_FRAMES as u64) as usize;
                let samples = self.dsp.read_frames(self.cursor, count, &mut read)?;
                self.cursor += count as u64;
                // The half-speed stretcher applies valid media volume after
                // synthesis. Leave invalid values for the usual mix validation.
                let mix_volume = if self.stretch.is_some() && (0.0..=1.0).contains(&self.volume) {
                    1.0
                } else {
                    self.volume
                };
                let mixed = mix_stereo(&samples, self.dsp.channel_count(), &self.mix, mix_volume)?;
                if let Some(stretch) = &mut self.stretch {
                    let stretched = stretch.push(&mixed, self.volume);
                    let mut adapted = Vec::new();
                    for block in stretched.chunks(MAX_BLOCK_FRAMES * 2) {
                        adapted.extend(self.resampler.push(block)?);
                    }
                    adapted
                } else {
                    self.resampler.push(&mixed)?
                }
            } else {
                self.finished = true;
                self.resampler.finish()?
            };
            if samples.is_empty() {
                continue;
            }
            let end = self.bounds().1;
            let count = samples.len() / 2;
            let expected = self.resampler.output_frame_count();
            let device_frames_per_source_second =
                self.device_rate as u128 * self.rate.duration_factor() as u128;
            let positions = (1..=count)
                .map(|i| {
                    let consumed = self.produced + i as u64;
                    if consumed >= expected {
                        end
                    } else {
                        (self.cycle_start
                            + (consumed as u128 * self.dsp.sample_rate() as u128
                                / device_frames_per_source_second)
                                as u64)
                            .min(end)
                    }
                })
                .collect::<Vec<_>>();
            self.produced += count as u64;
            return Ok(Some(AudioChunk { samples, positions }));
        }
    }
}
