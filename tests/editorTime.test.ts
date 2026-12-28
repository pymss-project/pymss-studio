import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  correctTransportAnchor,
  extrapolateTransportPosition,
  formatTimecodeMs,
  parseTimecode,
  resolveRulerScrubTime,
  rulerEdgeScrollRate,
  snapRulerTime,
} from '../src/features/editor/utils/editorTime.ts'

describe('native transport position', () => {
  const anchor = { position: 10, duration: 60, at: 1000 }

  it('advances by the time elapsed since the last report', () => {
    assert.equal(extrapolateTransportPosition(anchor, 1000, false), 10)
    assert.equal(extrapolateTransportPosition(anchor, 3500, false), 12.5)
  })

  it('tracks the source timeline at the reported tempo, including loop wrap', () => {
    assert.equal(extrapolateTransportPosition({ ...anchor, rate: 0.5 }, 3000, false), 11)
    assert.equal(extrapolateTransportPosition({ ...anchor, rate: 2 }, 27000, true), 2)
  })

  it('never moves before the reported position', () => {
    assert.equal(extrapolateTransportPosition(anchor, 900, false), 10)
  })

  it('stops at the end of the project without looping', () => {
    assert.equal(extrapolateTransportPosition(anchor, 1000 + 55_000, false), 60)
  })

  it('wraps to the start of the project while looping', () => {
    assert.equal(extrapolateTransportPosition(anchor, 1000 + 55_000, true), 5)
  })

  it('advances without a limit when the duration is unknown', () => {
    assert.equal(extrapolateTransportPosition({ ...anchor, duration: 0 }, 1000 + 55_000, true), 65)
  })
})

describe('editable timecodes', () => {
  it('formats seconds with millisecond precision', () => {
    assert.equal(formatTimecodeMs(0), '0:00.000')
    assert.equal(formatTimecodeMs(246.30886), '4:06.309')
    assert.equal(formatTimecodeMs(3725.5), '1:02:05.500')
    assert.equal(formatTimecodeMs(-1), '0:00.000')
  })

  it('parses timecodes and plain seconds', () => {
    assert.equal(parseTimecode('4:06.309'), 246.309)
    assert.equal(parseTimecode('1:02:05.5'), 3725.5)
    assert.equal(parseTimecode('12.5'), 12.5)
    assert.equal(parseTimecode('0,25'), 0.25)
    for (const value of ['', 'abc', '1:75', '1.5:20', '1:2:3:4', '-3']) assert.equal(parseTimecode(value), null)
  })
})

describe('correctTransportAnchor', () => {
  const report = (position: number, at: number, rate = 1) => ({ position, at, rate, duration: 60 })

  it('advances steadily through jittered reports and converges on the host clock', () => {
    let anchor = correctTransportAnchor(null, report(10, 0), false)
    assert.equal(anchor.position, 10)
    let largest = 0
    for (let index = 1; index <= 120; index++) {
      const at = index * 33
      const reported = 10.02 + at / 1000 + (index % 2 ? 0.005 : -0.005)
      const predicted = extrapolateTransportPosition(anchor, at, false)
      anchor = correctTransportAnchor(anchor, report(reported, at), false)
      if (index > 40) largest = Math.max(largest, Math.abs(anchor.position - predicted))
    }
    assert.ok(largest < 0.0015, `visible correction of ${largest} s`)
    assert.ok(Math.abs(anchor.position - (10.02 + 3.96)) < 0.002)
  })

  it('follows loop wraps, device stalls and rate changes immediately', () => {
    assert.equal(correctTransportAnchor(report(59.98, 0), report(0.5, 33), false).position, 0.5)
    assert.equal(correctTransportAnchor(report(10, 0), report(10, 100), false).position, 10)
    assert.equal(correctTransportAnchor(report(10, 0), report(10.03, 33, 2), false).position, 10.03)
  })
})

describe('ruler scrubbing helpers', () => {
  it('resolves pointer coordinates to clamped timeline seconds and respects viewport bounds while dragging', () => {
    assert.equal(resolveRulerScrubTime({ clientX: 250, rulerLeft: 100, pixelsPerSecond: 10, duration: 60 }), 15)
    assert.equal(resolveRulerScrubTime({ clientX: 50, rulerLeft: 100, pixelsPerSecond: 10, duration: 60 }), 0)
    assert.equal(resolveRulerScrubTime({ clientX: 900, rulerLeft: 100, pixelsPerSecond: 10, duration: 60 }), 60)
    // Scrolled right by 200px (rulerLeft = -100 while visible lane is [100, 500]):
    // dragging past the left header clamps to viewportLeft (100 -> 20s) until auto-scroll catches up.
    assert.equal(resolveRulerScrubTime({
      clientX: 40, rulerLeft: -100, pixelsPerSecond: 10, duration: 60, viewportLeft: 100, viewportRight: 500,
    }), 20)
    assert.equal(resolveRulerScrubTime({
      clientX: 620, rulerLeft: -100, pixelsPerSecond: 10, duration: 60, viewportLeft: 100, viewportRight: 500,
    }), 60)
  })

  it('computes continuous edge auto-scroll velocity inside and past lane edges', () => {
    assert.equal(rulerEdgeScrollRate(300, 100, 500, 40), 0)
    assert.equal(rulerEdgeScrollRate(120, 100, 500, 40), -0.5)
    assert.equal(rulerEdgeScrollRate(480, 100, 500, 40), 0.5)
    assert.equal(rulerEdgeScrollRate(40, 100, 500, 40), -1)
    assert.equal(rulerEdgeScrollRate(600, 100, 500, 40), 1)
  })

  it('snaps ruler time to nearby targets only within tolerance', () => {
    assert.deepEqual(snapRulerTime(12.2, [0, 12.5, 30], 0.5), { time: 12.5, snapTime: 12.5 })
    assert.deepEqual(snapRulerTime(10, [0, 12.5, 30], 0.5), { time: 10, snapTime: null })
  })
})
