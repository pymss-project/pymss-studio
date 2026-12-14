// SPDX-License-Identifier: LGPL-3.0-or-later
// Copyright (c) 2026 Sucial
//
// Streaming adaptation of the Radius time-domain engine from radius-rs 0.3.0
// (https://github.com/SUC-DriverOld/radius-rs). Modified for Pymss Studio:
// tempo changes only, bounded buffers, several stereo tracks sharing one set of
// splices, and periods chosen by matching waveforms instead of a whitened
// autocorrelation, which detuned low notes.

use std::f64::consts::PI;

/// Pre-emphasis for waveform matching, so that loud bass does not decide alone.
const EMPHASIS: f32 = 0.9;

/// Pitch-synchronous overlap-add over any number of stereo tracks.
///
/// Each step estimates the local period of the summed tracks, then repeats or skips
/// whole periods so that splices stay aligned with the waveform. Every track is
/// spliced at the same frames, which keeps them in phase with each other.
pub(crate) struct TimeStretch {
    /// Output frames per input frame.
    ratio: f64,
    /// Longest period in frames; the shortest is half of it.
    longest: usize,
    /// Search stride, which keeps the matching cost independent of sample rate.
    stride: usize,
    /// Interleaved samples per frame.
    channels: usize,
    /// Stereo sum of all tracks from the current read position onwards.
    mix: Vec<f32>,
    /// Audio of all tracks from the current read position onwards.
    input: Vec<f32>,
    /// Synthesized audio from the current write position onwards.
    tail: Vec<f32>,
    /// Finished audio, of which `taken` frames were already pulled.
    output: Vec<f32>,
    taken: usize,
    /// Output frames owed to the requested duration; negative when ahead.
    debt: f64,
    skip: bool,
}

impl TimeStretch {
    pub fn new(sample_rate: u32, tempo: f64, tracks: usize) -> Self {
        let longest = (sample_rate as f64 * 0.02775) as usize;
        Self {
            ratio: 1.0 / tempo,
            longest,
            stride: (sample_rate as usize / 12000).max(1),
            channels: tracks * 2,
            mix: Vec::new(),
            input: Vec::new(),
            tail: Vec::new(),
            output: Vec::new(),
            taken: 0,
            debt: 0.0,
            skip: false,
        }
    }

    pub fn reset(&mut self) {
        self.mix.clear();
        self.input.clear();
        self.tail.clear();
        self.output.clear();
        self.taken = 0;
        self.debt = 0.0;
        self.skip = false;
    }

    /// Append one block of planar stereo audio per track.
    pub fn push(&mut self, tracks: &[Vec<Vec<f32>>], frames: usize) {
        for frame in 0..frames {
            let mut sum = [0.0; 2];
            for track in tracks {
                for (sum, channel) in sum.iter_mut().zip(track) {
                    *sum += channel[frame];
                    self.input.push(channel[frame]);
                }
            }
            self.mix.extend_from_slice(&sum);
        }
    }

    /// Fill every track with the next stretched frames. Returns false, without
    /// consuming anything, when more input is required.
    pub fn pull(&mut self, tracks: &mut [Vec<Vec<f32>>], frames: usize) -> bool {
        while self.output.len() < (self.taken + frames) * self.channels {
            if !self.process() {
                return false;
            }
        }
        let ready = &self.output[self.taken * self.channels..];
        for (index, channel) in tracks.iter_mut().flatten().enumerate() {
            for (sample, frame) in channel[..frames].iter_mut().zip(ready.chunks_exact(self.channels)) {
                *sample = frame[index];
            }
        }
        self.taken += frames;
        true
    }

    /// Process one period, which may be skipped. Returns false when more input is required.
    fn process(&mut self) -> bool {
        if self.mix.len() < self.longest * 4 {
            return false;
        }
        self.output.drain(..self.taken * self.channels);
        self.taken = 0;
        let period = self.find_period();
        if self.skip {
            self.debt += self.ratio * period as f64;
        } else {
            self.emit(period);
            self.debt += (self.ratio - 1.0) * period as f64;
            while self.ratio > 1.0 && 2.0 * self.debt > period as f64 {
                self.emit(period);
                self.debt -= period as f64;
            }
        }
        self.skip = self.ratio < 1.0 && 2.0 * self.debt < -(period as f64);
        self.mix.drain(..period * 2);
        self.input.drain(..period * self.channels);
        true
    }

    /// The lag at which the next stretch of audio best repeats the current one.
    fn find_period(&self) -> usize {
        let best_of = |lags: &mut dyn Iterator<Item = usize>| {
            lags.map(|lag| (lag, self.similarity(lag)))
                .fold((self.longest / 2, f32::MIN), |best, next| if next.1 > best.1 { next } else { best })
                .0
        };
        let coarse = best_of(&mut (self.longest / 2..self.longest).step_by(self.stride));
        best_of(&mut ((coarse + 1 - self.stride).max(self.longest / 2)
            ..(coarse + self.stride).min(self.longest)))
    }

    fn similarity(&self, lag: usize) -> f32 {
        let emphasized = |i: usize| self.mix[i] - EMPHASIS * self.mix[i - 2];
        let (mut current, mut next, mut product) = (0.0, 0.0, 0.0);
        for frame in (1..self.longest).step_by(self.stride) {
            for i in [frame * 2, frame * 2 + 1] {
                let (a, b) = (emphasized(i), emphasized(i + lag * 2));
                current += a * a;
                next += b * b;
                product += a * b;
            }
        }
        product / (current * next + f32::MIN_POSITIVE).sqrt()
    }

    /// Crossfade the audio at the read position into the tail, then release one period.
    fn emit(&mut self, period: usize) {
        let channels = self.channels;
        let source = &self.input[..self.longest * 2 * channels];
        if self.tail.is_empty() {
            self.tail.extend_from_slice(source);
        }
        for frame in 0..period {
            let gain = (0.5 - 0.5 * (PI * (frame as f64 + 0.5) / period as f64).cos()) as f32;
            for i in frame * channels..(frame + 1) * channels {
                self.tail[i] += (source[i] - self.tail[i]) * gain;
            }
        }
        self.output.extend_from_slice(&self.tail[..period * channels]);
        // The next crossfade starts from what follows this period in the source.
        self.tail.clear();
        self.tail.extend_from_slice(&source[period * channels..]);
        self.tail.resize(source.len(), 0.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_RATE: u32 = 48000;

    fn sine(hz: f32, frames: usize) -> Vec<f32> {
        (0..frames)
            .map(|i| (std::f32::consts::TAU * hz * i as f32 / SAMPLE_RATE as f32).sin())
            .collect()
    }

    /// Stretch in blocks of 256 input and 100 output frames.
    fn stretch(tracks: &[Vec<Vec<f32>>], rate: f64, frames: usize) -> Vec<Vec<Vec<f32>>> {
        let mut dsp = TimeStretch::new(SAMPLE_RATE, rate, tracks.len());
        let mut output = vec![vec![Vec::new(); 2]; tracks.len()];
        let mut block = vec![vec![vec![0.0; 256]; 2]; tracks.len()];
        let mut position = 0;
        while output[0][0].len() < frames {
            if dsp.pull(&mut block, 100) {
                for (output, block) in output.iter_mut().flatten().zip(block.iter().flatten()) {
                    output.extend_from_slice(&block[..100]);
                }
                continue;
            }
            for (input, block) in tracks.iter().flatten().zip(block.iter_mut().flatten()) {
                block.copy_from_slice(&input[position..position + 256]);
            }
            dsp.push(&block, 256);
            position += 256;
        }
        // Only a short lookahead is buffered, so the tempo is exact.
        let expected = output[0][0].len() as f64 * rate;
        assert!((position as f64 - expected).abs() < SAMPLE_RATE as f64 * 0.1);
        output
    }

    #[test]
    fn tempo_keeps_pitch_in_both_channel_phases() {
        for hz in [41.2, 55.0, 82.4, 440.0] {
            let left = sine(hz, SAMPLE_RATE as usize * 3);
            for phase in [1.0, -1.0] {
                let right = left.iter().map(|sample| sample * phase).collect();
                let tracks = [vec![left.clone(), right]];
                for rate in [0.5, 0.75, 1.35, 2.0] {
                    let output = stretch(&tracks, rate, SAMPLE_RATE as usize);
                    let samples = &output[0][0];
                    for (left, right) in samples.iter().zip(&output[0][1]) {
                        assert!((left * phase - right).abs() < 1e-5);
                    }
                    let rising: Vec<_> = (1..samples.len())
                        .filter(|&i| samples[i - 1] <= 0.0 && samples[i] > 0.0)
                        .collect();
                    let span = rising[rising.len() - 1] - rising[0];
                    let measured = (rising.len() - 1) as f32 * SAMPLE_RATE as f32 / span as f32;
                    assert!((measured / hz - 1.0).abs() < 0.005, "{hz} Hz at {rate}x became {measured} Hz");
                }
            }
        }
    }

    #[test]
    fn tracks_stay_in_phase_with_each_other() {
        let frames = SAMPLE_RATE as usize * 3;
        let first = sine(197.0, frames);
        let second = sine(311.0, frames);
        // The third track cancels the first two wherever all splices coincide.
        let third: Vec<_> = first.iter().zip(&second).map(|(a, b)| -0.5 * (a + b)).collect();
        let tracks = [first, second, third].map(|samples| vec![samples.clone(), samples]);
        for rate in [0.5, 1.5] {
            let output = stretch(&tracks, rate, SAMPLE_RATE as usize);
            for i in 0..SAMPLE_RATE as usize {
                let residue = 0.5 * (output[0][0][i] + output[1][0][i]) + output[2][0][i];
                assert!(residue.abs() < 1e-5);
            }
        }
    }
}
