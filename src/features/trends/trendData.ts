export type MeasuredPoint = { observedAt: string; value: number }
export type NormalizedTrendPoint = MeasuredPoint & { rawMaximum?: MeasuredPoint }

export function numericTrendValue(value: unknown) {
  if (value === null || value === undefined || typeof value === 'boolean'
    || (typeof value === 'string' && !value.trim())) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function normalizeTrendPoints(items: Array<Record<string, unknown>>): NormalizedTrendPoint[] {
  return items.flatMap((point) => {
    const observedAt = String(point.observedAt || point.receivedAt || point.time || '')
    const timestamp = new Date(observedAt).getTime()
    const value = numericTrendValue(point.value)
    // NaN is an internal missing-value sentinel; renderers emit JSON null for it.
    const raw = point.rawMaximum as Partial<MeasuredPoint> | undefined
    const maximum = numericTrendValue(raw?.value)
    const rawMaximum = raw?.observedAt && Number.isFinite(Date.parse(raw.observedAt)) && maximum !== null
      ? { observedAt: raw.observedAt, value: maximum } : undefined
    return observedAt && Number.isFinite(timestamp)
      ? [{ observedAt, value: value ?? NaN, ...(rawMaximum && { rawMaximum }) }] : []
  }).sort((left, right) => new Date(left.observedAt).getTime() - new Date(right.observedAt).getTime())
}
