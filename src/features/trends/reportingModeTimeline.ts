export type ReportingModeSample = { occurredAt: string; mode: string }
export type ReportingModeAssignment = { occurredAt: string; assigned: boolean; initial: boolean }
type Segment = { start: number; end: number; mode: string }

export function buildReportingModeLane(
  records: ReportingModeSample[],
  assignments: ReportingModeAssignment[],
  from: number,
  to: number,
) {
  const events = [
    ...assignments.map(event => ({ time: Date.parse(event.occurredAt), assignment: event } as const)),
    ...records.map(event => ({ time: Date.parse(event.occurredAt), mode: event.mode } as const)),
  ].filter(event => Number.isFinite(event.time) && event.time <= to)
    .sort((left, right) => left.time - right.time)
  const segments: Segment[] = []
  const assignmentTimes: number[] = []
  let assigned: boolean | undefined
  let mode = 'unknown'
  let cursor = from

  function append(end: number) {
    if (end <= cursor) return
    const displayedMode = assigned === false ? 'outside' : mode
    const previous = segments.at(-1)
    if (previous?.mode === displayedMode) previous.end = end
    else segments.push({ start: cursor, end, mode: displayedMode })
    cursor = end
  }

  for (const event of events) {
    append(event.time)
    if ('assignment' in event) {
      const assignment = event.assignment
      if (assignment.assigned !== assigned && (!assignment.initial || assigned === false)) mode = 'unknown'
      assigned = assignment.assigned
      if (assigned && !assignment.initial && event.time >= from) assignmentTimes.push(event.time)
    } else if (assigned !== false) {
      mode = event.mode
    }
  }
  append(to)
  return { segments, assignmentTimes }
}
