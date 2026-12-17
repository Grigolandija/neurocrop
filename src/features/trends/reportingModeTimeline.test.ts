import { describe, expect, it } from 'vitest'
import { buildReportingModeLane } from './reportingModeTimeline'

const minute = (value: number) => value * 60_000
const at = (value: number) => new Date(minute(value)).toISOString()

describe('reporting mode lane', () => {
  it('distinguishes time outside the area from missing telemetry after a move', () => {
    const lane = buildReportingModeLane(
      [{ occurredAt: at(10), mode: 'normal' }, { occurredAt: at(45), mode: 'normal' }],
      [{ occurredAt: at(5), assigned: false, initial: true }, { occurredAt: at(40), assigned: true, initial: false }],
      minute(10), minute(60),
    )
    expect(lane.assignmentTimes).toEqual([minute(40)])
    expect(lane.segments).toEqual([
      { start: minute(10), end: minute(40), mode: 'outside' },
      { start: minute(40), end: minute(45), mode: 'unknown' },
      { start: minute(45), end: minute(60), mode: 'normal' },
    ])
  })

  it('keeps unknown before the first sample when assignment history is unavailable', () => {
    expect(buildReportingModeLane([{ occurredAt: at(20), mode: 'normal' }], [], minute(10), minute(40))).toEqual({
      assignmentTimes: [],
      segments: [
        { start: minute(10), end: minute(20), mode: 'unknown' },
        { start: minute(20), end: minute(40), mode: 'normal' },
      ],
    })
  })

  it('accepts telemetry at the instant a node returns to the area', () => {
    const lane = buildReportingModeLane(
      [{ occurredAt: at(10), mode: 'normal' }, { occurredAt: at(30), mode: 'intensive' }],
      [
        { occurredAt: at(5), assigned: true, initial: true },
        { occurredAt: at(20), assigned: false, initial: false },
        { occurredAt: at(30), assigned: true, initial: false },
      ],
      minute(10), minute(40),
    )
    expect(lane.assignmentTimes).toEqual([minute(30)])
    expect(lane.segments.map(segment => segment.mode)).toEqual(['normal', 'outside', 'intensive'])
  })
})
