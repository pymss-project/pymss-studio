use crate::graph::BLOCK;
use crate::output::Frame;
use rtrb::Producer;
use std::num::{NonZeroU16, NonZeroU32};
use wsola::TimeStretch;

/// Stretch the mixed stereo signal on the render thread. The device consumes
/// ordinary PCM frames tagged with positions on the original project timeline.
pub(crate) struct PreviewTempo {
    dsp: TimeStretch,
    rate: f64,
    start: u64,
    emitted: u64,
    pub last_frame_queued: bool,
    hop: Vec<f32>,
    offset: usize,
}

impl PreviewTempo {
    pub fn new(sample_rate: u32, rate: f64, start: u64) -> Self {
        let mut dsp = TimeStretch::new(
            NonZeroU32::new(sample_rate).expect("audio device sample rate"),
            NonZeroU16::new(2).unwrap(),
        )
        .expect("valid stereo stretch configuration");
        dsp.set_tempo(rate as f32);
        let hop = vec![0.0; dsp.min_output_buff_size()];
        Self {
            dsp,
            rate,
            start,
            emitted: 0,
            last_frame_queued: false,
            offset: hop.len(),
            hop,
        }
    }

    pub fn reset(&mut self, start: u64) {
        self.dsp.reset();
        self.start = start;
        self.emitted = 0;
        self.last_frame_queued = false;
        self.offset = self.hop.len();
    }

    pub fn push(&mut self, left: &[f32], right: &[f32]) {
        let mut stereo = [0.0; BLOCK * 2];
        for (sample, (&l, &r)) in stereo.chunks_exact_mut(2).zip(left.iter().zip(right)) {
            sample.copy_from_slice(&[l, r]);
        }
        self.dsp.push(&stereo[..2 * left.len()]);
    }

    pub fn pad_end(&mut self) {
        // WSOLA needs lookahead even for a clip shorter than an analysis
        // window. Zero-extend the input, then trim to the exact output length.
        self.dsp.push(&[0.0; BLOCK * 2]);
    }

    pub fn drain(
        &mut self,
        output: &mut Producer<Frame>,
        end: u64,
        duration: u64,
        generation: u64,
        looping: bool,
    ) -> bool {
        let total = (end.saturating_sub(self.start) as f64 / self.rate).ceil() as u64;
        while self.emitted < total && output.slots() > 0 {
            if self.offset == self.hop.len() {
                // Exactly one synthesis hop per pull. The next hop may need
                // more input, or this hop may span several device writes.
                if self.dsp.pull(&mut self.hop).is_err() {
                    break;
                }
                self.offset = 0;
            }
            let samples = [self.hop[self.offset], self.hop[self.offset + 1]];
            self.offset += 2;
            self.emitted += 1;
            let position = self.start + (self.emitted as f64 * self.rate).round() as u64;
            self.last_frame_queued = !looping && self.emitted == total;
            output
                .push(Frame {
                    samples,
                    position: position.min(end).min(duration),
                    generation,
                    last: self.last_frame_queued,
                })
                .expect("reserved device ring slot");
        }
        self.emitted >= total
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tempo_changes_duration_without_transposing_or_desynchronizing_stereo() {
        const SAMPLE_RATE: u32 = 48000;
        const FRAMES: usize = SAMPLE_RATE as usize;
        let start = 3719;
        let end = start + FRAMES as u64;
        let left: Vec<_> = (0..FRAMES)
            .map(|i| (std::f32::consts::TAU * 440.0 * i as f32 / SAMPLE_RATE as f32).sin())
            .collect();
        let right: Vec<_> = left.iter().map(|sample| -sample).collect();

        for rate in [0.5, 0.75, 1.35, 2.0] {
            let mut tempo = PreviewTempo::new(SAMPLE_RATE, rate, start);
            // Smaller than a synthesis hop to exercise partial device writes.
            let (mut producer, mut consumer) = rtrb::RingBuffer::new(83);
            let mut samples = Vec::new();
            let mut pos = 0;
            let mut completed = false;
            for _ in 0..4000 {
                let done = tempo.drain(&mut producer, end, end, 3, false);
                let filled = producer.slots() == 0;
                while let Ok(frame) = consumer.pop() {
                    samples.push(frame.samples[0]);
                    assert!((frame.samples[0] + frame.samples[1]).abs() < 1e-6);
                    let expected = start + (samples.len() as f64 * rate).round() as u64;
                    assert_eq!(frame.position, expected.min(end));
                    assert_eq!(frame.generation, 3);
                    assert_eq!(
                        frame.last,
                        samples.len() == (FRAMES as f64 / rate).ceil() as usize
                    );
                }
                if done {
                    completed = true;
                    break;
                }
                if !filled {
                    if pos == FRAMES {
                        tempo.pad_end();
                    } else {
                        let next = (pos + BLOCK).min(FRAMES);
                        tempo.push(&left[pos..next], &right[pos..next]);
                        pos = next;
                    }
                }
            }
            assert!(completed);
            assert_eq!(samples.len(), (FRAMES as f64 / rate).ceil() as usize);
            // Estimate frequency away from the leading and trailing windows.
            let middle = &samples[samples.len() / 5..4 * samples.len() / 5];
            let crossings = middle
                .windows(2)
                .filter(|s| s[0] <= 0.0 && s[1] > 0.0)
                .count();
            let hz = crossings as f64 * SAMPLE_RATE as f64 / middle.len() as f64;
            assert!((hz - 440.0).abs() < 4.0, "{rate}x yielded {hz} Hz");
        }
    }
}
