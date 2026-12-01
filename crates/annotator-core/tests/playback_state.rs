use annotator_core::audio::engine::{OutputBuffer, PlaybackState, TransportState};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};

fn buffer() -> (Arc<AtomicU64>, OutputBuffer) {
    let epoch = Arc::new(AtomicU64::new(1));
    let out = OutputBuffer::new(8, epoch.clone(), 1, 20);
    (epoch, out)
}
#[test]
fn counted_device_clock_only_advances_on_consumption() {
    let (_, out) = buffer();
    out.push([0.5, -0.5], 21);
    out.push([0.2, -0.2], 22);
    assert_eq!(out.position(), 20);
    out.set_playing(true);
    assert_eq!(out.consume(), [0.5, -0.5]);
    assert_eq!(out.position(), 21);
    assert_eq!(out.consumed(), 1);
}
#[test]
fn pause_retains_buffer_and_clock() {
    let (_, out) = buffer();
    out.push([1.0, 1.0], 21);
    assert_eq!(out.consume(), [0.0; 2]);
    assert_eq!(out.position(), 20);
    out.set_playing(true);
    assert_eq!(out.consume(), [1.0; 2]);
    out.set_playing(false);
    out.consume();
    assert_eq!(out.consumed(), 1);
}
#[test]
fn obsolete_generation_never_outputs_queued_audio() {
    let (epoch, out) = buffer();
    out.push([1.0; 2], 21);
    out.set_playing(true);
    epoch.store(2, Ordering::Release);
    assert_eq!(out.consume(), [0.0; 2]);
    assert_eq!(out.consumed(), 0);
}
#[test]
fn underrun_does_not_advance_source_clock() {
    let (_, out) = buffer();
    out.set_playing(true);
    out.consume();
    out.consume();
    assert_eq!(out.underruns(), 2);
    assert_eq!(out.position(), 20);
    out.finish();
    out.consume();
    assert_eq!(out.underruns(), 2);
    assert!(out.ended());
}
#[test]
fn ring_is_bounded_and_reuses_consumed_slots() {
    let (_, out) = buffer();
    for i in 0..8 {
        assert!(out.push([0.25; 2], i));
    }
    assert!(!out.push([1.0; 2], 99));
    out.set_playing(true);
    out.consume();
    assert!(out.push([0.5; 2], 9));
}
#[test]
fn nonfinite_is_sanitized_and_finite_headroom_preserved() {
    let (_, out) = buffer();
    out.push([f32::NAN, 2.0], 21);
    out.set_playing(true);
    assert_eq!(out.consume(), [0.0, 2.0]);
}
#[test]
fn play_pause_resume_stop_preserves_session_start() {
    let mut s = PlaybackState::new(10, 100, 10);
    s.seek(30);
    s.play();
    s.consumed(50);
    s.pause();
    s.play();
    s.consumed(60);
    s.stop();
    assert_eq!(s.position, 30);
    assert_eq!(s.state, TransportState::Stopped);
}
#[test]
fn seek_clamps_to_exact_selection_bounds() {
    let mut s = PlaybackState::new(10, 100, 10);
    s.seek(0);
    assert_eq!(s.position, 10);
    s.seek(1000);
    assert_eq!(s.position, 100);
}
#[test]
fn natural_end_stays_at_end_and_replay_starts_at_beginning() {
    let mut s = PlaybackState::new(10, 100, 10);
    s.play();
    s.consumed(100);
    s.end();
    assert_eq!(s.position, 100);
    assert_eq!(s.state, TransportState::Ended);
    s.play();
    assert_eq!(s.position, 10);
}
#[test]
fn selection_loop_clock_retains_original_source_coordinates() {
    for _source in ["original", "processed"] {
        let (_, out) = buffer();
        out.push([0.1; 2], 99);
        out.push([0.2; 2], 20);
        out.set_playing(true);
        out.consume();
        assert_eq!(out.position(), 99);
        out.consume();
        assert_eq!(out.position(), 20);
    }
}
#[test]
fn switching_source_cancels_old_buffer_before_new_source_is_ready() {
    let (epoch, out) = buffer();
    out.push([1.0; 2], 25);
    out.set_playing(true);
    epoch.fetch_add(1, Ordering::AcqRel);
    let new = OutputBuffer::new(8, epoch, 2, 400);
    assert_eq!(out.consume(), [0.0; 2]);
    assert_eq!(new.position(), 400);
}
#[test]
fn ring_exhaustion_does_not_mean_device_presentation() {
    let (_, out) = buffer();
    out.push([0.1; 2], 30);
    out.finish();
    assert!(!out.ended());
    out.set_playing(true);
    out.consume();
    assert!(
        !out.ended(),
        "the callback has not submitted or presented its last frame yet"
    );
    assert_eq!(out.position(), 30);
}
#[test]
fn delayed_output_sink_keeps_stream_until_the_nonzero_tail_is_presented() {
    use annotator_core::audio::engine::{OutputTiming, PresentationTracker, SubmittedTail};
    let (_, out) = buffer();
    out.push([0.25, -0.25], 21);
    out.push([0.5, -0.5], 22);
    out.push([0.75, -0.75], 23);
    out.finish();
    out.set_playing(true);
    let mut tracker = PresentationTracker::default();
    let mut live = true;
    let mut scheduled = Vec::<(u64, [f32; 2])>::new();
    let mut presented = Vec::new();
    // This sink's presentation clock is independent of the callback consuming PCM.
    for (now, playback) in [
        (0, 20_000_000),
        (10_000_000, 30_000_000),
        (22_999_999, 42_999_999),
        (23_000_000, 43_000_000),
    ] {
        for (_, sample) in scheduled.extract_if(.., |(deadline, _)| *deadline <= now) {
            presented.push(sample);
        }
        let mut tail = None;
        for frame in 0..8 {
            if let Some(sample) = out.consume_frame() {
                scheduled.push((playback + (frame + 1) * 1_000_000, sample));
                tail = Some(SubmittedTail {
                    frame_end: (frame + 1) as usize,
                    non_silent: sample != [0.0; 2],
                });
            }
        }
        tracker.record(
            &out,
            OutputTiming {
                callback_nanos: now,
                playback_nanos: playback,
            },
            8,
            1000,
            tail,
        );
        if out.ended() {
            assert_eq!(presented.last(), Some(&[0.75, -0.75]));
            live = false;
        }
        assert_eq!(live, now < 23_000_000);
    }
    let proof = out.presentation();
    assert!(proof.drained);
    assert!(proof.tail_non_silent);
    assert_eq!(proof.tail_nanos, Some(23_000_000));
    assert_eq!(proof.ring_exhausted_nanos, Some(0));
    assert_eq!(proof.pending_tail_frames, 0);
    assert_eq!(out.consumed(), 3);
    assert_eq!(out.underruns(), 0);
}
#[test]
fn wasapi_padding_and_retired_frames_bound_the_scheduled_tail() {
    use annotator_core::audio::engine::{OutputTiming, PresentationTracker, SubmittedTail};
    let (_, out) = buffer();
    let mut tracker = PresentationTracker::default();
    // WASAPI's first empty-client callback exposes all eight device-buffer frames.
    tracker.record(
        &out,
        OutputTiming {
            callback_nanos: 0,
            playback_nanos: 8_000_000,
        },
        8,
        1000,
        None,
    );
    out.push([0.5; 2], 21);
    out.push([0.75; 2], 22);
    out.finish();
    out.set_playing(true);
    out.consume();
    out.consume();
    // Later only two frames are writable: six frames remain ahead of this tail.
    // CPAL 0.15.3 predicts playback using writable frames; retain the padding bound too.
    tracker.record(
        &out,
        OutputTiming {
            callback_nanos: 20_000_000,
            playback_nanos: 22_000_000,
        },
        2,
        1000,
        Some(SubmittedTail {
            frame_end: 2,
            non_silent: true,
        }),
    );
    assert_eq!(out.presentation().tail_nanos, Some(28_000_000));
    assert!(!out.ended());
    for (now, pending) in [
        (40_000_000, 6),
        (42_000_000, 4),
        (44_000_000, 2),
        (46_000_000, 0),
    ] {
        tracker.record(
            &out,
            OutputTiming {
                callback_nanos: now,
                playback_nanos: now + 2_000_000,
            },
            2,
            1000,
            None,
        );
        assert_eq!(out.presentation().pending_tail_frames, pending);
        assert_eq!(out.ended(), pending == 0);
    }
}
#[test]
fn callback_timestamp_publication_is_required_even_after_ring_exhaustion() {
    use annotator_core::audio::engine::{OutputTiming, PresentationTracker, SubmittedTail};
    let (_, out) = buffer();
    let mut tracker = PresentationTracker::default();
    out.push([0.5; 2], 21);
    out.finish();
    out.set_playing(true);
    out.consume();
    assert!(!out.ended());
    tracker.record(
        &out,
        OutputTiming {
            callback_nanos: 0,
            playback_nanos: 8_000_000,
        },
        8,
        1000,
        Some(SubmittedTail {
            frame_end: 1,
            non_silent: true,
        }),
    );
    assert!(!out.ended());
    assert_eq!(out.presentation().scheduled_frames, 1);
    tracker.record(
        &out,
        OutputTiming {
            callback_nanos: 9_000_000,
            playback_nanos: 17_000_000,
        },
        8,
        1000,
        None,
    );
    assert!(out.ended());
}
#[test]
fn resampled_renderer_finishes_at_exact_source_frame_and_seeks_without_old_filter_tail() {
    use annotator_core::{
        audio::{renderer::Renderer, PlaybackMode, SourceInfo},
        model::PlaybackMix,
    };
    let make = |start| {
        Renderer::new(
            SourceInfo {
                media_id: "m".into(),
                sample_rate: 48000,
                frame_count: 10001,
                channel_count: 1,
            },
            PlaybackMode::Original,
            &[],
            annotator_core::audio::renderer::RenderOptions {
                mix: PlaybackMix::default(),
                volume: 1.0,
                device_rate: 44100,
                start,
                looping: false,
            },
        )
        .unwrap()
    };
    for start in [0, 9000] {
        let mut r = make(start);
        let mut positions = Vec::new();
        while let Some(c) = r.next(|_, n| Ok(vec![0.25; n])).unwrap() {
            positions.extend(c.positions);
        }
        assert_eq!(positions.last(), Some(&10001));
    }
}
#[test]
fn real_selection_renderer_loops_both_sources_on_original_channel_and_exact_bounds() {
    use annotator_core::{
        audio::{renderer::Renderer, PlaybackMode, SelectionSource, SourceInfo},
        model::{PlaybackMix, Region, SpectralEdit},
    };
    let region = Region {
        media_id: "m".into(),
        channel_index: 1,
        start_seconds: 0.01,
        end_seconds: 0.03,
        low_hz: 500.0,
        high_hz: 2000.0,
    };
    let edit = SpectralEdit {
        id: "e".into(),
        region: Region {
            start_seconds: 0.0,
            end_seconds: 0.1,
            ..region.clone()
        },
        enabled: true,
        processing_version: 2,
        operation: annotator_core::model::EditOperation::Mask,
    };
    let mut energies = Vec::new();
    for source in [SelectionSource::Original, SelectionSource::Processed] {
        let mut r = Renderer::new(
            SourceInfo {
                media_id: "m".into(),
                sample_rate: 48000,
                frame_count: 4800,
                channel_count: 2,
            },
            PlaybackMode::Selection {
                region: region.clone(),
                source,
            },
            std::slice::from_ref(&edit),
            annotator_core::audio::renderer::RenderOptions {
                mix: PlaybackMix {
                    solo_channels: vec![1],
                    muted_channels: vec![0],
                },
                volume: 1.0,
                device_rate: 48000,
                start: 480,
                looping: true,
            },
        )
        .unwrap();
        let read = |start: u64, n: usize| {
            Ok((start..start + n as u64)
                .flat_map(|i| {
                    [
                        0.0,
                        (std::f64::consts::TAU * 1000.0 * i as f64 / 48000.0).sin() as f32 * 0.3,
                    ]
                })
                .collect())
        };
        let a = r.next(read).unwrap().unwrap();
        let b = r.next(read).unwrap().unwrap();
        assert_eq!(a.samples, b.samples);
        assert_eq!(a.positions, b.positions);
        assert_eq!(a.positions.len(), 960);
        assert_eq!(a.positions.last(), Some(&1440));
        assert!(a.samples.as_chunks::<2>().0.iter().all(|f| f[0] == f[1]));
        energies.push(a.samples.iter().map(|v| v * v).sum::<f32>());
    }
    assert!(energies[0] > 1.0);
    assert!(energies[1] < energies[0] * 0.001);
}
#[test]
fn sub_device_frame_loop_is_rejected_without_infinite_production() {
    use annotator_core::{
        audio::{renderer::Renderer, PlaybackMode, SourceInfo},
        model::PlaybackMix,
    };
    assert!(Renderer::new(
        SourceInfo {
            media_id: "m".into(),
            sample_rate: 48000,
            frame_count: 1,
            channel_count: 1
        },
        PlaybackMode::Original,
        &[],
        annotator_core::audio::renderer::RenderOptions {
            mix: PlaybackMix::default(),
            volume: 1.0,
            device_rate: 8000,
            start: 0,
            looping: true,
        }
    )
    .is_err());
}

#[test]
fn finite_headroom_survives_mixer_resampler_and_ring() {
    use annotator_core::{
        audio::{mixer::mix_stereo, resample::BlockResampler},
        model::PlaybackMix,
    };
    let scalar = 10.0_f32.powf(24.0 / 20.0);
    let mixed = mix_stereo(
        &[0.4 * scalar, -0.2 * scalar],
        2,
        &PlaybackMix::default(),
        1.0,
    )
    .unwrap();
    for rate in [48000, 44100] {
        let mut resampler = BlockResampler::new(48000, rate, 2, 4000).unwrap();
        let mut output = resampler.push(&mixed.repeat(4000)).unwrap();
        output.extend(resampler.finish().unwrap());
        let (_, out) = buffer();
        let middle = &output[2000..2002];
        out.push([middle[0], middle[1]], 21);
        out.set_playing(true);
        let frame = out.consume();
        assert!((frame[0] / scalar - 0.4).abs() < 0.001, "{rate}: {frame:?}");
        assert!((frame[1] / scalar + 0.2).abs() < 0.001);
    }
}

fn half_speed_renderer(
    frame_count: u64,
    mode: annotator_core::audio::PlaybackMode,
    channels: usize,
    device_rate: u32,
    start: u64,
    looping: bool,
) -> annotator_core::error::Result<annotator_core::audio::renderer::Renderer> {
    use annotator_core::{
        audio::{
            renderer::{RenderOptions, Renderer},
            PlaybackRate, SourceInfo,
        },
        model::PlaybackMix,
    };
    Renderer::new_with_rate(
        SourceInfo {
            media_id: "m".into(),
            sample_rate: 44100,
            frame_count,
            channel_count: channels,
        },
        mode,
        &[],
        RenderOptions {
            mix: PlaybackMix::default(),
            volume: 0.5,
            device_rate,
            start,
            looping,
        },
        PlaybackRate::Half,
    )
}

#[test]
fn half_speed_preserves_stereo_pitch_and_exact_source_time_at_both_device_rates() {
    use annotator_core::audio::PlaybackMode;
    let phase = |i: u64| std::f64::consts::TAU * 437.23 * i as f64 / 44100.0;
    let read = |start: u64, count: usize| {
        Ok((start..start + count as u64)
            .flat_map(|i| [phase(i).sin() as f32, phase(i).cos() as f32 * 0.5])
            .collect())
    };
    let source_end = 44101;
    for device_rate in [44100, 48000] {
        let mut renderer =
            half_speed_renderer(source_end, PlaybackMode::Original, 2, device_rate, 0, false)
                .unwrap();
        let mut samples = Vec::new();
        let mut positions = Vec::new();
        while let Some(chunk) = renderer.next(read).unwrap() {
            assert_eq!(chunk.samples.len(), 2 * chunk.positions.len());
            samples.extend(chunk.samples);
            positions.extend(chunk.positions);
        }
        let expected = (2 * source_end * u64::from(device_rate) + 22050) / 44100;
        assert_eq!(positions.len() as u64, expected);
        for (index, &source_frame) in positions.iter().enumerate() {
            let consumed = index as u64 + 1;
            let expected_source = if consumed == expected {
                source_end
            } else {
                consumed * 44100 / (2 * u64::from(device_rate))
            };
            assert_eq!(source_frame, expected_source);
        }
        let frames = samples.as_chunks::<2>().0;
        let quarter = device_rate as usize / 4;
        for span in frames[quarter..frames.len() - quarter].chunks_exact(quarter) {
            let upward_crossings = span
                .windows(2)
                .filter(|w| w[0][0] <= 0.0 && w[1][0] > 0.0)
                .count();
            let hz = upward_crossings as f64 * f64::from(device_rate) / quarter as f64;
            assert!((hz / 437.23 - 1.0).abs() < 0.02, "{device_rate}: {hz} Hz");
            assert!(
                span.iter().all(|&[left, right]| {
                    let squared_amplitude = (left * 2.0).powi(2) + (right * 4.0).powi(2);
                    (0.85..=1.02).contains(&squared_amplitude)
                }),
                "{device_rate}: stereo quadrature lost in interior"
            );
        }
    }
}

#[test]
fn half_speed_short_selection_uses_its_original_channel_and_nonzero_bounds() {
    use annotator_core::{
        audio::{PlaybackMode, SelectionSource},
        model::Region,
    };
    let mut renderer = half_speed_renderer(
        1000,
        PlaybackMode::Selection {
            region: Region {
                media_id: "m".into(),
                channel_index: 1,
                start_seconds: 99.5 / 44100.0,
                end_seconds: 103.5 / 44100.0,
                low_hz: 500.0,
                high_hz: 1500.0,
            },
            source: SelectionSource::Original,
        },
        2,
        44100,
        101,
        false,
    )
    .unwrap();
    assert_eq!(renderer.bounds(), (100, 104));
    let mut positions = Vec::new();
    while let Some(chunk) = renderer
        .next(|start, count| {
            Ok((start..start + count as u64)
                .flat_map(|i| {
                    [
                        0.0,
                        (std::f64::consts::TAU * 1000.0 * i as f64 / 44100.0).sin() as f32,
                    ]
                })
                .collect())
        })
        .unwrap()
    {
        assert!(chunk
            .samples
            .as_chunks::<2>()
            .0
            .iter()
            .all(|f| f[0] == f[1]));
        assert!(chunk.samples.iter().any(|sample| sample.abs() > 0.01));
        positions.extend(chunk.positions);
    }
    assert_eq!(positions, [101, 102, 102, 103, 103, 104]);
}

#[test]
fn half_speed_loop_restarts_stretch_and_device_filter_after_partial_cycle() {
    use annotator_core::audio::PlaybackMode;
    let frame_count = 4021;
    let read = |start: u64, count: usize| {
        Ok((start..start + count as u64)
            .map(|i| (i as f32 * 0.17).sin() * (i as f32 / frame_count as f32))
            .collect())
    };
    let mut renderer =
        half_speed_renderer(frame_count, PlaybackMode::Original, 1, 48000, 711, true).unwrap();
    let mut cycle = || {
        let mut pcm = Vec::new();
        let mut positions = Vec::new();
        while positions.last() != Some(&frame_count) {
            let chunk = renderer.next(read).unwrap().unwrap();
            pcm.extend(chunk.samples);
            positions.extend(chunk.positions);
        }
        (pcm, positions)
    };
    let partial = cycle();
    let full = cycle();
    let second_full = cycle();
    assert_eq!(partial.1.first(), Some(&711));
    assert_eq!(full.1.first(), Some(&0));
    assert_eq!(
        full.1.len() as u64,
        (2 * frame_count * 48000 + 22050) / 44100
    );
    assert_eq!(full, second_full);

    let mut fresh =
        half_speed_renderer(frame_count, PlaybackMode::Original, 1, 48000, 0, false).unwrap();
    let mut fresh_pcm = Vec::new();
    while let Some(chunk) = fresh.next(read).unwrap() {
        fresh_pcm.extend(chunk.samples);
    }
    assert_eq!(full.0, fresh_pcm);
}

#[test]
fn half_speed_empty_and_sub_device_remainders_terminate_or_wrap() {
    use annotator_core::audio::PlaybackMode;
    let mut empty = half_speed_renderer(110, PlaybackMode::Original, 1, 8000, 9999, false).unwrap();
    assert!(empty
        .next(|_, _| panic!("nothing remains to read"))
        .unwrap()
        .is_none());
    let mut looping = half_speed_renderer(110, PlaybackMode::Original, 1, 8000, 109, true).unwrap();
    let chunk = looping
        .next(|_, count| Ok(vec![0.25; count]))
        .unwrap()
        .unwrap();
    assert_eq!(chunk.positions.len(), 40);
    assert_eq!(chunk.positions.last(), Some(&110));
    assert!(half_speed_renderer(1, PlaybackMode::Original, 1, 8000, 0, true).is_err());

    // Stretching can also make a source shorter than one normal-speed device
    // frame playable, so the zero-output check must use the selected rate.
    let mut one = half_speed_renderer(2, PlaybackMode::Original, 1, 8000, 0, false).unwrap();
    let chunk = one.next(|_, count| Ok(vec![0.25; count])).unwrap().unwrap();
    assert_eq!(chunk.positions, [2]);
    assert!(one
        .next(|_, _| panic!("nothing remains to read"))
        .unwrap()
        .is_none());
}

#[test]
fn half_speed_keeps_the_dominant_pitch_of_low_audible_tones() {
    use annotator_core::audio::PlaybackMode;
    use rustfft::{num_complex::Complex, FftPlanner};

    let sample_rate = 44100;
    let source_frames = 2 * u64::from(sample_rate);
    let fft_length = 1 << 17;
    let fft = FftPlanner::new().plan_fft_forward(fft_length);
    let mut errors = Vec::new();
    for hz in [20.0, 24.0, 30.0, 40.0] {
        let angular_frequency = std::f64::consts::TAU * hz / f64::from(sample_rate);
        let mut renderer = half_speed_renderer(
            source_frames,
            PlaybackMode::Original,
            2,
            sample_rate,
            0,
            false,
        )
        .unwrap();
        let mut left = Vec::new();
        while let Some(chunk) = renderer
            .next(|start, count| {
                Ok((start..start + count as u64)
                    .flat_map(|i| {
                        let phase = angular_frequency * i as f64;
                        [phase.sin() as f32, phase.cos() as f32]
                    })
                    .collect())
            })
            .unwrap()
        {
            left.extend(
                chunk
                    .samples
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|frame| frame[0]),
            );
        }
        assert_eq!(left.len() as u64, 2 * source_frames);
        let middle = (left.len() - fft_length) / 2;
        let mut spectrum: Vec<_> = left[middle..middle + fft_length]
            .iter()
            .enumerate()
            .map(|(i, &sample)| {
                let window =
                    0.5 - 0.5 * (std::f64::consts::TAU * i as f64 / fft_length as f64).cos();
                Complex::new(f64::from(sample) * window, 0.0)
            })
            .collect();
        fft.process(&mut spectrum);
        let peak = (1..fft_length / 2)
            .max_by(|&a, &b| spectrum[a].norm_sqr().total_cmp(&spectrum[b].norm_sqr()))
            .unwrap();
        let peak_hz = peak as f64 * f64::from(sample_rate) / fft_length as f64;
        if (peak_hz / hz - 1.0).abs() >= 0.02 {
            errors.push((hz, peak_hz));
        }
    }
    assert!(errors.is_empty(), "expected and measured pitch: {errors:?}");
}

#[test]
fn half_speed_keeps_high_frequency_carrier_energy() {
    use annotator_core::{
        audio::{
            renderer::{RenderOptions, Renderer},
            PlaybackMode, PlaybackRate, SourceInfo,
        },
        model::PlaybackMix,
    };

    let mut attenuated = Vec::new();
    for (sample_rate, hz) in [(22050, 5512.5), (44100, 16537.5)] {
        let angular_frequency = std::f64::consts::TAU * hz / f64::from(sample_rate);
        let mut renderer = Renderer::new_with_rate(
            SourceInfo {
                media_id: "m".into(),
                sample_rate,
                frame_count: u64::from(sample_rate),
                channel_count: 2,
            },
            PlaybackMode::Original,
            &[],
            RenderOptions {
                mix: PlaybackMix::default(),
                volume: 1.0,
                device_rate: sample_rate,
                start: 0,
                looping: false,
            },
            PlaybackRate::Half,
        )
        .unwrap();

        let mut samples = Vec::new();
        while let Some(chunk) = renderer
            .next(|start, count| {
                Ok((start..start + count as u64)
                    .flat_map(|i| {
                        let sample = (angular_frequency * i as f64 + 0.713).sin() as f32;
                        [sample; 2]
                    })
                    .collect())
            })
            .unwrap()
        {
            samples.extend(
                chunk
                    .samples
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|frame| frame[0]),
            );
        }
        let seconds = sample_rate as usize;
        assert_eq!(samples.len(), 2 * seconds);
        let (mut in_phase, mut quadrature) = (0.0, 0.0);
        for (i, &sample) in samples[seconds / 2..seconds / 2 + seconds]
            .iter()
            .enumerate()
        {
            let (sin, cos) = (angular_frequency * i as f64).sin_cos();
            in_phase += f64::from(sample) * cos;
            quadrature += f64::from(sample) * sin;
        }
        let amplitude = 2.0 * in_phase.hypot(quadrature) / f64::from(sample_rate);
        if amplitude < 0.95 {
            attenuated.push((sample_rate, hz, amplitude));
        }
    }
    assert!(attenuated.is_empty(), "carrier amplitude: {attenuated:?}");
}

#[test]
fn half_speed_renders_each_isolated_stereo_impact_once_at_its_source_time() {
    use annotator_core::audio::PlaybackMode;

    let source_frames = 44100;
    let mut errors = Vec::new();
    for impacts in [&[4095, 4295][..], &[22117], &[43332], &[44070]] {
        let mut renderer =
            half_speed_renderer(source_frames, PlaybackMode::Original, 2, 44100, 0, false).unwrap();
        let mut left_hits = Vec::new();
        let mut right_hits = Vec::new();
        let mut produced = 0;
        while let Some(chunk) = renderer
            .next(|start, count| {
                Ok((start..start + count as u64)
                    .flat_map(|frame| {
                        [
                            if impacts.contains(&frame) { 0.8 } else { 0.0 },
                            if frame > 0 && impacts.contains(&(frame - 1)) {
                                -0.6
                            } else {
                                0.0
                            },
                        ]
                    })
                    .collect())
            })
            .unwrap()
        {
            for (frame, &position) in chunk
                .samples
                .as_chunks::<2>()
                .0
                .iter()
                .zip(&chunk.positions)
            {
                if frame[0].abs() > 0.04 {
                    left_hits.push((produced, position, frame[0]));
                }
                if frame[1].abs() > 0.04 {
                    right_hits.push((produced, position, frame[1]));
                }
                produced += 1;
            }
        }
        assert_eq!(produced, 2 * source_frames);
        let expected_left: Vec<_> = impacts
            .iter()
            .map(|&frame| (2 * frame, frame, 0.4))
            .collect();
        let expected_right: Vec<_> = impacts
            .iter()
            .map(|&frame| (2 * frame + 1, frame + 1, -0.3))
            .collect();
        if left_hits != expected_left || right_hits != expected_right {
            errors.push((impacts, left_hits, right_hits));
        }
    }
    assert!(errors.is_empty(), "rendered impacts: {errors:?}");
}

#[test]
fn half_speed_keeps_a_short_windowed_burst_as_one_event() {
    use annotator_core::audio::PlaybackMode;

    let source_frames = 44100;
    let burst_start = 42037;
    let burst_frames = 221;
    let mut renderer =
        half_speed_renderer(source_frames, PlaybackMode::Original, 2, 44100, 0, false).unwrap();
    let mut produced = 0;
    let mut audible = Vec::new();
    while let Some(chunk) = renderer
        .next(|start, count| {
            Ok((start..start + count as u64)
                .flat_map(|frame| {
                    let mut sample = 0.0;
                    if (burst_start..burst_start + burst_frames).contains(&frame) {
                        let local = (frame - burst_start) as f64;
                        let window = (1.0
                            - (std::f64::consts::TAU * local / burst_frames as f64).cos())
                            / 2.0;
                        sample = (window * (std::f64::consts::TAU * 2500.0 * local / 44100.0).sin())
                            as f32;
                    }
                    [sample, -sample * 0.75]
                })
                .collect())
        })
        .unwrap()
    {
        for &[left, right] in chunk.samples.as_chunks::<2>().0 {
            if left.abs() > 0.025 {
                assert!((right + 0.75 * left).abs() < 0.000001);
                audible.push((produced, left.abs()));
            }
            produced += 1;
        }
    }
    assert_eq!(produced, 2 * source_frames);
    let (first, _) = *audible.first().expect("the burst should remain audible");
    let (last, _) = *audible.last().unwrap();
    assert!(
        first.abs_diff(2 * burst_start) < 44,
        "first audible frame {first}"
    );
    assert!(
        last - first <= burst_frames,
        "burst spans {} frames",
        last - first
    );
    assert!(audible.iter().any(|&(_, amplitude)| amplitude > 0.45));
}

#[test]
fn half_speed_short_selection_retains_one_impact_at_the_original_position() {
    use annotator_core::{
        audio::{PlaybackMode, SelectionSource},
        model::Region,
    };

    let (first, end) = (2000, 2264);
    let impact = first + 100;
    let mode = PlaybackMode::Selection {
        region: Region {
            media_id: "m".into(),
            channel_index: 0,
            start_seconds: (first as f64 - 0.5) / 44100.0,
            end_seconds: (end as f64 - 0.5) / 44100.0,
            low_hz: 0.0,
            high_hz: 22050.0,
        },
        source: SelectionSource::Original,
    };
    let mut renderer = half_speed_renderer(44100, mode, 1, 44100, first, false).unwrap();
    assert_eq!(renderer.bounds(), (first, end));

    let mut frames = 0;
    let mut hits = Vec::new();
    while let Some(chunk) = renderer
        .next(|start, count| {
            Ok((start..start + count as u64)
                .map(|frame| if frame == impact { 0.8 } else { 0.0 })
                .collect())
        })
        .unwrap()
    {
        for (&position, &[left, right]) in
            chunk.positions.iter().zip(chunk.samples.as_chunks::<2>().0)
        {
            if left.abs() > 0.02 {
                assert_eq!(left, right);
                hits.push((frames, position));
            }
            frames += 1;
        }
    }
    assert_eq!(frames, 2 * (end - first));
    assert_eq!(hits, [(2 * (impact - first), impact)]);
}

#[test]
fn half_speed_impact_alignment_is_independent_of_media_volume() {
    use annotator_core::{
        audio::{
            renderer::{RenderOptions, Renderer},
            PlaybackMode, PlaybackRate, SourceInfo,
        },
        model::PlaybackMix,
    };

    let impact = 5000;
    let render = |volume| {
        let mut renderer = Renderer::new_with_rate(
            SourceInfo {
                media_id: "m".into(),
                sample_rate: 44100,
                frame_count: 10000,
                channel_count: 1,
            },
            PlaybackMode::Original,
            &[],
            RenderOptions {
                mix: PlaybackMix::default(),
                volume,
                device_rate: 44100,
                start: 0,
                looping: false,
            },
            PlaybackRate::Half,
        )
        .unwrap();
        let mut left = Vec::new();
        while let Some(chunk) = renderer
            .next(|start, count| {
                Ok((start..start + count as u64)
                    .map(|frame| if frame == impact { 0.75 } else { 0.0 })
                    .collect())
            })
            .unwrap()
        {
            left.extend(
                chunk
                    .samples
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|frame| frame[0]),
            );
        }
        left
    };

    let baseline = render(1.0);
    assert_eq!(baseline[2 * impact as usize], 0.75);
    for volume in [0.01, 0.001, 0.0] {
        let scaled = render(volume);
        assert_eq!(scaled.len(), baseline.len());
        let mismatches = scaled
            .iter()
            .zip(&baseline)
            .filter(|&(&actual, &expected)| (actual - expected * volume).abs() > 0.000001)
            .count();
        assert_eq!(mismatches, 0, "volume {volume}");
    }
}
