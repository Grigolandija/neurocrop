import { getMetricDefinition } from '../../domain/metricRegistry'
import { installEChartsEngine } from '../../vendor/echartsEngine'
import { numericTrendValue, type MeasuredPoint } from './trendData'

export type TrendRangeKey = '24h' | '7d' | '14d' | '30d'

// Time-monotone curves round the joints without overshooting between readings.
export const trendLineShape = { smooth: 0.22, smoothMonotone: 'x', connectNulls: false } as const

export type TrendPoint = {
  observedAt: string
  rawMaximum?: MeasuredPoint
  receivedAt?: string
  value: number
}

export type TrendMetric = {
  key: string
  label: string
  short?: string
  unit: string
  decimals: number
}

export type TrendSeries = {
  name: string
  color?: string
  points: TrendPoint[]
}

export type TrendDayNightSchedule = {
  dayStartsAt: string
  dayEndsAt: string
  timeZone: string
}

export type TrendChartInput = {
  metric: TrendMetric
  series: TrendSeries[]
  target: [number, number] | null
  stepMinutes?: number
  rangeKey: TrendRangeKey
  timeBounds?: readonly [number, number]
  dayNightSchedule?: TrendDayNightSchedule
  eventTime?: string
}

export type TrendChartInstance = {
  resize: () => void
  dispose: () => void
}

type EChartsEngine = {
  init?: (element: HTMLElement) => {
    setOption: (option: Record<string, unknown>, settings?: Record<string, unknown>) => void
    resize: () => void
    dispose: () => void
  }
}

const defaultSeriesColors = ['#287f70', '#d87655', '#507ea2', '#b18a35', '#845f8e', '#68746f']
const NIGHT_SHADE = 'rgba(91, 99, 95, .11)'
const metricColorTokens: Record<string, [string, string]> = {
  airTemp: ['--chart-temperature', '#d36c5b'],
  leafTemp: ['--chart-temperature', '#d36c5b'],
  soilTemp: ['--chart-temperature', '#d36c5b'],
  humidity: ['--chart-humidity', '#4c82b8'],
  vpd: ['--chart-vpd', '#8a6bbe'],
  co2: ['--chart-co2', '#7a6f64'],
  lux: ['--chart-light', '#d6a436'],
  ec: ['--chart-ec', '#b45f87'],
  soilEc: ['--chart-ec', '#b45f87'],
  ph: ['--chart-ph', '#6c70c9'],
  waterTemp: ['--chart-water', '#2c91a3'],
  soilMoisture: ['--chart-water', '#2c91a3'],
  batteryLevel: ['--chart-battery', '#738e95'],
}

function finiteExtent(values: Iterable<number>): [number, number] | null {
  let minimum = Infinity
  let maximum = -Infinity
  for (const rawValue of values) {
    const value = Number(rawValue)
    if (!Number.isFinite(value)) continue
    if (value < minimum) minimum = value
    if (value > maximum) maximum = value
  }
  return minimum === Infinity ? null : [minimum, maximum]
}

function translate(value: string) {
  return translateInterfaceText(value)
}

function locale() {
  return getInterfaceLanguage() === 'lt' ? 'lt-LT' : 'en-GB'
}

function trendChartDecimals(metric: TrendMetric) {
  return metric.key === 'humidity' || metric.key === 'soilMoisture' ? 1 : metric.decimals
}

export function createTrendNumberFormatter(metric: TrendMetric) {
  const decimals = trendChartDecimals(metric)
  return new Intl.NumberFormat(locale(), {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format
}

function colorWithAlpha(color: string, alpha: number) {
  if (color.startsWith('rgba(')) return color.replace(/rgba\(([^)]+),\s*[\d.]+\)/, `rgba($1, ${alpha})`)
  if (color.startsWith('rgb(')) return color.replace(/^rgb\(([^)]+)\)$/, `rgba($1, ${alpha})`)
  if (color.startsWith('#')) {
    const source = color.slice(1)
    const hex = source.length === 3 ? [...source].map((part) => `${part}${part}`).join('') : source
    if (/^[\da-f]{6}$/i.test(hex)) {
      return `rgba(${Number.parseInt(hex.slice(0, 2), 16)}, ${Number.parseInt(hex.slice(2, 4), 16)}, ${Number.parseInt(hex.slice(4, 6), 16)}, ${alpha})`
    }
  }
  return color
}

function cssColor(token: string, fallback: string) {
  if (typeof document === 'undefined') return fallback
  return window.getComputedStyle?.(document.documentElement).getPropertyValue(token).trim() || fallback
}

function seriesColor(series: TrendSeries, metric: TrendMetric, index: number, count: number) {
  if (series.color) return series.color
  if (count === 1 && metricColorTokens[metric.key]) {
    const [token, fallback] = metricColorTokens[metric.key]
    return cssColor(token, fallback)
  }
  return defaultSeriesColors[index % defaultSeriesColors.length]
}

function normalizedPoints(points: TrendPoint[]) {
  return points.flatMap((point) => {
    const timestamp = new Date(point.observedAt || point.receivedAt || '').getTime()
    const value = numericTrendValue(point.value)
    return Number.isFinite(timestamp) ? [{ timestamp, value: value ?? NaN }] : []
  })
    .sort((left, right) => left.timestamp - right.timestamp)
}

function clockMinutes(value: string) {
  const match = /^(\d{2}):(\d{2})$/.exec(value)
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  return hours <= 23 && minutes <= 59 ? hours * 60 + minutes : null
}

function localMinutes(timestamp: number, timeZone: string) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(timestamp))
    const hour = Number(parts.find((part) => part.type === 'hour')?.value)
    const minute = Number(parts.find((part) => part.type === 'minute')?.value)
    return Number.isFinite(hour) && Number.isFinite(minute) ? hour * 60 + minute : null
  } catch {
    return null
  }
}

export function buildNightIntervals(
  rangeStart: number,
  rangeEnd: number,
  schedule: TrendDayNightSchedule,
) {
  const dayStart = clockMinutes(schedule.dayStartsAt)
  const dayEnd = clockMinutes(schedule.dayEndsAt)
  if (!Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd <= rangeStart
    || dayStart === null || dayEnd === null || dayStart === dayEnd) return [] as Array<[number, number]>
  const isNight = (timestamp: number) => {
    const minute = localMinutes(timestamp, schedule.timeZone)
    if (minute === null) return false
    const isDay = dayStart < dayEnd
      ? minute >= dayStart && minute < dayEnd
      : minute >= dayStart || minute < dayEnd
    return !isDay
  }
  const step = 15 * 60_000
  const intervals: Array<[number, number]> = []
  let previousNight = isNight(rangeStart)
  let intervalStart = previousNight ? rangeStart : null
  const firstBoundary = Math.ceil(rangeStart / step) * step
  for (let timestamp = firstBoundary; timestamp <= rangeEnd; timestamp += step) {
    const currentNight = isNight(timestamp)
    if (currentNight === previousNight) continue
    if (previousNight && intervalStart !== null) intervals.push([intervalStart, timestamp])
    intervalStart = currentNight ? timestamp : null
    previousNight = currentNight
  }
  if (previousNight && intervalStart !== null) intervals.push([intervalStart, rangeEnd])
  return intervals.filter(([start, end]) => end > start)
}

export function nightMarkAreaData(intervals: Array<[number, number]>) {
  return intervals.map(([start, end]) => [
    { name: 'Night', xAxis: start, itemStyle: { color: NIGHT_SHADE }, label: { show: false } },
    { xAxis: end },
  ])
}

function escapeHtml(value: unknown) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

export function getTrendAxisDomain(values: number[], metric: TrendMetric, target: [number, number] | null) {
  if (metric.key === 'batteryLevel') return [0, 100] as const
  const extent = finiteExtent(values)
  if (!extent) return target || [0, 1]

  const [dataMinimum, dataMaximum] = extent
  const precisionStep = 10 ** -trendChartDecimals(metric)
  const minimumSpan = Math.max(precisionStep * 4, Math.max(Math.abs(dataMinimum), Math.abs(dataMaximum), 1) * .02)
  const dataSpan = Math.max(dataMaximum - dataMinimum, minimumSpan)
  const padding = dataSpan * .18
  let minimum = dataMinimum - padding
  let maximum = dataMaximum + padding

  // A distant crop target must not flatten the measured curve. Nearby limits
  // are included, while an off-screen target is still explained in the labels.
  if (target) {
    const nearbyLimit = dataSpan * .5
    target.forEach((limit) => {
      if (limit >= dataMinimum - nearbyLimit && limit <= dataMaximum + nearbyLimit) {
        minimum = Math.min(minimum, limit - padding)
        maximum = Math.max(maximum, limit + padding)
      }
    })
  }
  return [minimum, maximum] as const
}

export function getTrendAxisScale([minimum, maximum]: readonly [number, number], metric: TrendMetric, splitCount: number) {
  // Choose ticks in display units so two positions never show the same number.
  const scale = 10 ** trendChartDecimals(metric)
  const desiredStep = Math.max(1, (maximum - minimum) * scale / splitCount)
  const magnitude = 10 ** Math.floor(Math.log10(desiredStep))
  const multiplier = [1, 2, 2.5, 5, 10].find(candidate => candidate * magnitude >= desiredStep) ?? 10
  const step = Math.ceil(multiplier * magnitude)
  const firstTick = Math.floor(minimum * scale / step)
  const lastTick = Math.max(firstTick + 1, Math.ceil(maximum * scale / step))
  return { min: firstTick * step / scale, max: lastTick * step / scale, interval: step / scale }
}

export function aggregationLabel(minutes: number, metricKey: string) {
  const lt = getInterfaceLanguage() === 'lt'
  const duration = minutes % 60 === 0
    ? `${minutes / 60} ${lt ? 'val.' : 'h'}` : `${minutes} ${lt ? 'min.' : 'min'}`
  if (metricKey === 'lux') return `${duration} ${lt ? 'maksimumas' : 'peak'}`
  return `${duration} ${lt ? 'vidurkis' : 'average'}`
}

export function withTrendGaps<T extends [number, ...(number | null)[]]>(points: T[], stepMinutes: number, metricKey = '') {
  const bucketMs = stepMinutes * 60_000
  const expectedMs = (getMetricDefinition(metricKey)?.intervalSec ?? 0) * 1000
  // Empty buckets are expected when a probe reports less often than we aggregate.
  const maximumGap = Math.max(bucketMs, expectedMs) * 1.5
  const line: Array<T | [number, null]> = []
  for (const point of points) {
    const previous = line.at(-1)
    if (previous && point[0] - previous[0] > maximumGap) line.push([previous[0] + bucketMs, null])
    line.push(point)
  }
  return line
}

export function isolatedTrendPointIndexes(data: readonly (readonly [number, ...(number | null)[]])[]) {
  return new Set(data.flatMap((point, index) =>
    point[1] != null && data[index - 1]?.[1] == null && data[index + 1]?.[1] == null ? [index] : [],
  ))
}

export function maximumMarker(peak: MeasuredPoint | undefined, metric: TrendMetric, color: string, rightHalf: boolean) {
  if (!peak) return undefined
  const title = getInterfaceLanguage() === 'lt' ? 'Didžiausias matavimas' : 'Highest reading'
  const value = `${createTrendNumberFormatter(metric)(peak.value)} ${metric.unit}`.trim()
  const label = `${title}\n${value}`
  return {
    symbol: 'diamond', symbolSize: 12, itemStyle: { color },
    label: { position: 'top', align: rightHalf ? 'right' : 'left', formatter: label, color, fontWeight: 600 },
    data: [{ name: label, value: peak.value, coord: [Date.parse(peak.observedAt), peak.value],
      label: { formatter: label },
      tooltip: { formatter: () => `${title} · ${value} · ${new Date(peak.observedAt).toLocaleString(locale())}` },
    }],
  }
}

export function buildTrendChartOption(input: TrendChartInput) {
  const prepared = input.series
    .map((series) => ({ ...series, normalized: normalizedPoints(series.points), peak: series.points.find(point => point.rawMaximum)?.rawMaximum }))
    .filter((series) => series.normalized.some((point) => Number.isFinite(point.value)))
  if (!prepared.length) return null

  const { metric, target, rangeKey } = input
  const stepMinutes = input.stepMinutes ?? ({ '24h': 10, '7d': 60, '14d': 60, '30d': 240 })[rangeKey]
  const intervalLabel = aggregationLabel(stepMinutes, metric.key)
  const minimumTitle = getInterfaceLanguage() === 'lt' ? `Mažiausias ${intervalLabel}` : `Lowest ${intervalLabel}`
  // The line retains the bucket values. A measured maximum can sit above it.
  const displayed = prepared.map((series) => series.normalized.map((point) => point.value))
  const colors = prepared.map((series, index) => seriesColor(series, metric, index, prepared.length))
  const peaks = prepared.flatMap(series => series.peak ? [series.peak] : [])
  const allValues = displayed.flat().concat(peaks.map(peak => peak.value))
  const allTimestamps = prepared.flatMap((series) => series.normalized.map((point) => point.timestamp))
  const timestampExtent = input.timeBounds ?? finiteExtent([...allTimestamps, ...peaks.map(peak => Date.parse(peak.observedAt)), Date.parse(input.eventTime ?? '')])
  const nightAreas = input.dayNightSchedule && timestampExtent
    ? nightMarkAreaData(buildNightIntervals(
        timestampExtent[0],
        timestampExtent[1],
        input.dayNightSchedule,
      ))
    : []
  const axisScale = getTrendAxisScale(getTrendAxisDomain(allValues, metric, target), metric, 4)
  const targetVisible = target
    ? [Math.max(target[0], axisScale.min), Math.min(target[1], axisScale.max)] as const
    : null
  const hasVisibleTargetBand = Boolean(targetVisible && targetVisible[0] < targetVisible[1])
  const dateFormatter = new Intl.DateTimeFormat(locale(), {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
  const formatNumber = createTrendNumberFormatter(metric)
  const valueLabel = (value: number) => `${formatNumber(value)} ${metric.unit}`.trim()
  const targetBelow = Boolean(target && target[1] < axisScale.min)
  const targetAbove = Boolean(target && target[0] > axisScale.max)
  const offscreenTargetLabel = target && (targetBelow || targetAbove)
    ? `${translate('Target')} ${valueLabel(target[0])}–${valueLabel(target[1])} ${targetBelow ? '↓' : '↑'}`
    : ''

  return {
    animation: false,
    color: colors,
    textStyle: { fontFamily: 'Inter, sans-serif', color: '#202522' },
    aria: {
      enabled: true,
      label: { description: `${translate(metric.label)}, ${rangeKey} ${translate('trend')}` },
    },
    grid: { left: 88, right: 36, top: prepared.length > 1 ? 68 : 46, bottom: 58 },
    legend: {
      show: prepared.length > 1,
      top: 10,
      left: 88,
      right: 36,
      type: 'scroll',
      itemWidth: 18,
      itemHeight: 3,
      icon: 'roundRect',
      textStyle: { color: '#5d655f', fontSize: 12, fontWeight: 500 },
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      renderMode: 'html',
      backgroundColor: 'rgba(37, 43, 41, .97)',
      borderColor: 'rgba(255, 255, 255, .22)',
      borderWidth: 1,
      padding: [10, 12],
      textStyle: { color: '#fff', fontFamily: 'Inter, sans-serif', fontSize: 12 },
      axisPointer: {
        type: 'cross',
        lineStyle: { color: 'rgba(32, 37, 34, .38)', width: 1 },
        crossStyle: { color: 'rgba(32, 37, 34, .38)', width: 1 },
        label: { backgroundColor: '#252b29', color: '#fff' },
      },
      formatter: (rawParams: unknown) => {
        const params = (Array.isArray(rawParams) ? rawParams : [rawParams]) as Array<{
          axisValue?: number
          seriesName?: string
          value?: number[]
          color?: string
        }>
        const first = params.find((param) => Array.isArray(param.value))
        if (!first?.value) return ''
        const timestamp = dateFormatter.format(new Date(Number(first.value[0])))
        const rows = params.filter((param) => Array.isArray(param.value)).map((param) => {
          const displayedValue = numericTrendValue(param.value?.[1])
          return `<div style="display:flex;align-items:center;justify-content:space-between;gap:18px;margin-top:6px;"><span style="display:flex;align-items:center;gap:7px;"><i style="width:8px;height:8px;border-radius:50%;background:${escapeHtml(param.color || '#287f70')}"></i>${escapeHtml(param.seriesName || metric.label)}</span><strong>${escapeHtml(displayedValue === null ? '—' : valueLabel(displayedValue))}</strong></div>`
        }).join('')
        return `<div style="font-weight:500;color:rgba(255,255,255,.72)">${escapeHtml(timestamp)}</div>${rows}`
      },
    },
    xAxis: {
      type: 'time',
      boundaryGap: false,
      min: input.timeBounds?.[0],
      max: timestampExtent && timestampExtent[1] > timestampExtent[0] ? timestampExtent[1] : undefined,
      name: `${translate('Time')} (${rangeKey}) · ${intervalLabel}`,
      nameLocation: 'middle',
      nameGap: 34,
      axisLine: { show: true, lineStyle: { color: 'rgba(32, 37, 34, .30)', width: 1.2 } },
      axisTick: { show: true, lineStyle: { color: 'rgba(32, 37, 34, .30)' } },
      axisLabel: {
        color: '#5d655f',
        fontSize: 11,
        fontWeight: 500,
        hideOverlap: true,
        formatter: (value: number) => dateFormatter.format(new Date(value)),
      },
      nameTextStyle: { color: '#5d655f', fontSize: 11, fontWeight: 600 },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      ...axisScale,
      name: `${translate(metric.short || metric.label)} (${metric.unit})`,
      nameLocation: 'middle',
      nameGap: 56,
      axisLine: { show: true, lineStyle: { color: colors[0], width: 1.2 } },
      axisTick: { show: true, lineStyle: { color: colors[0] } },
      axisLabel: {
        color: colors[0],
        fontSize: 12,
        fontWeight: 500,
        margin: 12,
        formatter: formatNumber,
      },
      axisPointer: { label: { formatter: ({ value }: { value: number }) => formatNumber(value) } },
      nameTextStyle: { color: colors[0], fontSize: 12, fontWeight: 600 },
      splitLine: { lineStyle: { color: 'rgba(216, 219, 215, .72)', width: 1 } },
    },
    series: prepared.map((item, index) => {
      const rawValues = item.normalized.map((point) => point.value)
      const values = displayed[index]
      const data = withTrendGaps(item.normalized.map((point, pointIndex): [number, number | null, number | null] => [
        Math.max(point.timestamp, input.timeBounds?.[0] ?? point.timestamp), Number.isFinite(values[pointIndex]) ? values[pointIndex] : null, Number.isFinite(rawValues[pointIndex]) ? rawValues[pointIndex] : null,
      ]), stepMinutes, metric.key)
      const isolated = isolatedTrendPointIndexes(data)
      const rightHalf = Boolean(item.peak && timestampExtent && Date.parse(item.peak.observedAt) >= (timestampExtent[0] + timestampExtent[1]) / 2)
      const color = colors[index]
      const firstSeries = index === 0
      const maximum = maximumMarker(item.peak, metric, color, rightHalf)
      const extent = finiteExtent(values)
      const minIndex = extent ? values.indexOf(extent[0]) : -1
      const minimum = prepared.length === 1 && extent && extent[0] !== extent[1] && minIndex >= 0
        ? [{ name: minimumTitle, coord: [item.normalized[minIndex].timestamp, extent[0]], symbol: 'circle', symbolSize: 8,
          label: { formatter: `${minimumTitle}\n${valueLabel(extent[0])}`, position: 'bottom',
            align: timestampExtent && item.normalized[minIndex].timestamp > (timestampExtent[0] + timestampExtent[1]) / 2 ? 'right' : 'left' },
        }] : []
      const markers = [...(maximum?.data || []), ...minimum]
      return {
        name: item.name,
        type: 'line',
        showSymbol: isolated.size > 0,
        symbol: 'circle',
        symbolSize: (_value: unknown, parameters: { dataIndex: number }) => isolated.has(parameters.dataIndex) ? 7 : 0,
        ...trendLineShape,
        animation: false,
        lineStyle: { width: 2, cap: 'round', join: 'round' },
        emphasis: { focus: prepared.length > 1 ? 'series' : 'none' },
        data,
        markArea: firstSeries && (nightAreas.length || hasVisibleTargetBand) ? {
          silent: true,
          data: [
            ...nightAreas,
            ...(hasVisibleTargetBand
              ? [[
                  { yAxis: targetVisible?.[0], itemStyle: { color: colorWithAlpha(color, .09) }, label: { show: false } },
                  { yAxis: targetVisible?.[1] },
                ]]
              : []),
          ],
        } : undefined,
        markLine: firstSeries && (target || input.eventTime) ? {
          silent: true,
          symbol: ['none', 'none'],
          lineStyle: { color, width: 1.25, type: 'dashed', opacity: .72 },
          label: {
            show: true,
            position: 'insideStartTop',
            color,
            fontSize: 11,
            fontWeight: 600,
            backgroundColor: 'rgba(255, 255, 255, .92)',
            borderColor: 'rgba(216, 219, 215, .75)',
            borderWidth: 1,
            borderRadius: 8,
            padding: [4, 7],
          },
          data: [
            input.eventTime ? { xAxis: Date.parse(input.eventTime), lineStyle: {color:'#a34c1a', width:2}, label: {formatter:getInterfaceLanguage() === 'lt' ? 'Jutiklio įvykis' : 'Sensor event', position:'insideEndTop'} } : null,
            target && target[0] >= axisScale.min && target[0] <= axisScale.max
              ? { yAxis: target[0], label: { formatter: `${translate('Selected target min')} ${valueLabel(target[0])}` } }
              : null,
            target && target[1] >= axisScale.min && target[1] <= axisScale.max
              ? { yAxis: target[1], label: { formatter: `${translate('Selected target max')} ${valueLabel(target[1])}` } }
              : null,
            offscreenTargetLabel
              ? {
                  yAxis: targetBelow ? axisScale.min : axisScale.max,
                  lineStyle: { type: 'dotted', opacity: .48 },
                  label: {
                    formatter: offscreenTargetLabel,
                    position: targetBelow ? 'insideStartBottom' : 'insideStartTop',
                  },
                }
              : null,
          ].filter(Boolean),
        } : undefined,
        markPoint: markers.length ? { ...maximum, data: markers } : undefined,
      }
    }),
  }
}

export function renderTrendChart(element: HTMLElement, input: TrendChartInput): TrendChartInstance | null {
  installEChartsEngine()
  const option = buildTrendChartOption(input)
  const engine = window.echarts as EChartsEngine | undefined
  if (!option || !engine?.init) return null
  const chart = engine.init(element)
  chart.setOption(option, { notMerge: true })
  let disposed = false
  const resizeFrame = window.requestAnimationFrame(() => {
    if (!disposed) chart.resize()
  })
  return {
    resize: () => {
      if (!disposed) chart.resize()
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      window.cancelAnimationFrame(resizeFrame)
      chart.dispose()
    },
  }
}
import { getInterfaceLanguage, translateInterfaceText } from '../../i18n'
