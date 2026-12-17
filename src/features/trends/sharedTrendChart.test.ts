import { describe, expect, it } from 'vitest'
import { metricDefinitions } from '../../domain/metricRegistry'
import {
  buildNightIntervals,
  buildTrendChartOption,
  getTrendAxisDomain,
  withTrendGaps,
  type TrendMetric,
} from './sharedTrendChart'

const temperature: TrendMetric = {
  key: 'airTemp',
  label: 'Air temperature',
  short: 'Temperature',
  unit: '°C',
  decimals: 1,
}

const point = (hour: number, value: number) => ({
  observedAt: `2026-07-26T${String(hour).padStart(2, '0')}:00:00.000Z`,
  value,
})

describe('shared trend chart', () => {
  it('joins normal CO2 cadence but still breaks at a missed report', () => {
    const minute = 60_000
    const points: Array<[number, number]> = [[0, 511], [30 * minute, 516], [70 * minute, 520], [130 * minute, 525]]
    expect(withTrendGaps(points, 10, 'co2')).toEqual([
      points[0], points[1], points[2], [80 * minute, null], points[3],
    ])
    expect(withTrendGaps(points.slice(0, 2), 10, 'airTemp')).toEqual([points[0], [10 * minute, null], points[1]])
  })

  it('draws every isolated sample when gaps are inserted between valid buckets', () => {
    const option = buildTrendChartOption({
      metric: temperature, series: [{ name: 'Node', points: [point(10, 20), point(11, 21), point(12, 20)] }],
      rangeKey: '24h', stepMinutes: 10, target: null,
    })
    const series = option?.series[0]
    expect(series?.showSymbol).toBe(true)
    expect(series?.data.map(point => point[1])).toEqual([20, null, 21, null, 20])
    expect(series?.data.map((_, dataIndex) => series.symbolSize(undefined, { dataIndex }))).toEqual([7, 0, 7, 0, 7])
  })

  it.each([
    ['airTemp', '3.2'], ['leafTemp', '3.2'], ['soilTemp', '3.2'], ['waterTemp', '3.2'],
    ['humidity', '3.2'], ['soilMoisture', '3.2'], ['ppfd', '3.2'],
    ['co2', '3'], ['lux', '3'], ['batteryLevel', '3'],
    ['vpd', '3.23'], ['ec', '3.23'], ['soilEc', '3.23'], ['ph', '3.23'],
  ])('uses the right display precision for %s and keeps axis labels distinct', (key, formatted) => {
    const { label, unit, decimals } = metricDefinitions[key]
    const observed = point(10, 3.234)
    const option = buildTrendChartOption({
      metric: { key, label, unit, decimals },
      rangeKey: '24h', target: null, series: [{ name: 'Node', points: [observed, point(11, 3.239)] }],
    })!
    const axis = option.yAxis
    expect(axis.axisLabel.formatter(observed.value)).toBe(formatted)
    expect(axis.axisPointer.label.formatter({ value: observed.value })).toBe(formatted)
    expect(option.tooltip.formatter({ value: [Date.parse(observed.observedAt), observed.value] })).toContain(`${formatted} ${unit}`)
    const labels = Array.from({ length: Math.round((axis.max - axis.min) / axis.interval) + 1 },
      (_, index) => axis.axisLabel.formatter(axis.min + index * axis.interval))
    expect(new Set(labels).size).toBe(labels.length)
    expect(option.series[0].data[0][1]).toBe(observed.value)
  })

  it('shows tenths of a percent on the humidity axis and in the hover tooltip', () => {
    const samples = [point(10, 36.74), point(11, 37.04), point(12, 36.57)]
    const option = buildTrendChartOption({
      metric: { key: 'humidity', label: 'Relative humidity', unit: '%', decimals: 0 },
      rangeKey: '24h', target: null, series: [{ name: 'Node', points: samples }],
    })
    expect(option?.yAxis.axisLabel.formatter(36)).toBe('36.0')
    expect(option?.yAxis.axisPointer?.label.formatter({ value: 36.74 })).toBe('36.7')
    expect(option?.tooltip.formatter({ value: [Date.parse(samples[1].observedAt), samples[1].value] })).toContain('37.0 %')
    expect(option?.series[0].data[0][1]).toBe(36.74)
  })

  it('breaks the line when a ten-minute bucket is missing', () => {
    expect(withTrendGaps([[0, 20], [600_000, 21], [1_800_000, 22]], 10))
      .toEqual([[0, 20], [600_000, 21], [1_200_000, null], [1_800_000, 22]])
  })

  it('keeps the full requested day when a Node has only a short run of readings', () => {
    const end = Date.parse('2026-07-26T20:08:00.000Z')
    const start = end - 24 * 60 * 60 * 1000
    const points = [{ observedAt: '2026-07-26T19:50:00.000Z', value: 19.7 }, point(20, 20)]
    const option = buildTrendChartOption({
      metric: temperature, rangeKey: '24h', target: null, timeBounds: [start, end],
      series: [{ name: 'NSN-000006', points }],
    })
    expect(option?.xAxis).toMatchObject({ min: start, max: end })
    expect(option?.series[0].data).toEqual(points.map(sample => [Date.parse(sample.observedAt), sample.value, sample.value]))
  })

  it('keeps an isolated reading visible before a long gap and preserves the partial first bucket', () => {
    const start = Date.parse('2026-07-26T10:03:00.000Z')
    const option = buildTrendChartOption({
      metric: temperature, rangeKey: '24h', target: null, timeBounds: [start, start + 86400000],
      series: [{ name: 'NSN-000006', points: [point(10, 19), point(11, NaN), point(19, 19.7), point(20, 20)] }],
    })
    expect(option?.series[0].data[0]).toEqual([start, 19, 19])
    expect(option?.series[0].showSymbol).toBe(true)
    expect(option?.series[0].symbolSize(undefined, { dataIndex: 0 })).toBe(7)
    expect(option?.series[0].symbolSize(undefined, { dataIndex: 2 })).toBe(0)
  })

  it('keeps the interval mean on the curve and labels the highest reading at the raw timestamp and value', () => {
    const peak = { observedAt: '2026-12-07T06:43:51Z', value: 5.171 }
    const bucket = { observedAt: '2026-12-07T06:40:00Z', value: 4.5205 }
    const input = {
      metric: { key: 'soilEc', label: 'Soil EC', unit: 'mS/cm', decimals: 2 },
      rangeKey: '24h', stepMinutes: 10, target: null,
    } as const
    const option = buildTrendChartOption({ ...input, series: [{ name: 'ROOT-R07', points: [{ ...bucket, rawMaximum: peak }] }] })
    expect(option?.series[0].data[0][1]).toBe(bucket.value)
    expect(option?.series[0].markPoint?.data[0].coord).toEqual([Date.parse(peak.observedAt), peak.value])
    expect(option?.series[0].markPoint?.data[0].label.formatter).toBe('Highest reading\n5.17 mS/cm')
    const withLowerInterval = buildTrendChartOption({
      ...input,
      series: [{ name: 'ROOT-R07', points: [{ ...bucket, rawMaximum: peak }, { observedAt: '2026-12-07T06:50:00Z', value: 3.2 }] }],
    })
    expect(withLowerInterval?.series[0].markPoint?.data[1].label.formatter).toBe('Lowest 10 min average\n3.20 mS/cm')
    expect(option?.yAxis.max).toBeGreaterThan(peak.value)
    expect(option?.xAxis.max).toBe(Date.parse(peak.observedAt))
    expect(buildTrendChartOption({ ...input, series: [{ name: 'ROOT-R07', points: [bucket] }] })?.series[0].markPoint).toBeUndefined()
  })

  it('draws a single real EC value, including zero, and skips an empty bucket', () => {
    const input = {
      metric: { key: 'soilEc', label: 'Soil EC', unit: 'mS/cm', decimals: 2 },
      rangeKey: '30d', target: null,
    } as const
    const option = buildTrendChartOption({ ...input, series: [{ name: 'ROOT-R07', points: [point(10, 0)] }] })
    expect(option?.series[0]).toMatchObject({ showSymbol: true, data: [[Date.parse(point(10, 0).observedAt), 0, 0]] })
    expect(buildTrendChartOption({ ...input, series: [{ name: 'ROOT-R07', points: [point(10, NaN)] }] })).toBeNull()
  })
  it('preserves an outage marker and never formats it as a zero reading', () => {
    const option = buildTrendChartOption({
      metric: temperature, rangeKey: '24h', stepMinutes: 60, target: null,
      series: [{ name: 'Node', points: [point(10, 20), point(11, NaN), point(12, 22)] }],
    }) as unknown as {
      series: Array<{ connectNulls: boolean; data: unknown[][] }>
      tooltip: { formatter: (items: unknown) => string }
    }
    expect(option.series[0].connectNulls).toBe(false)
    expect(option.series[0].data[1]).toEqual([Date.parse(point(11, 0).observedAt), null, null])
    expect(option.tooltip.formatter([{ value: option.series[0].data[1], seriesName: 'Node' }])).toContain('—')
    expect(option.tooltip.formatter([{ value: option.series[0].data[1], seriesName: 'Node' }])).not.toContain('0.0 °C')
  })
  it('keeps each Node series independent', () => {
    const option = buildTrendChartOption({
      metric: temperature,
      rangeKey: '24h',
      stepMinutes: 60,
      target: [18, 22],
      series: [
        { name: 'NSN-000003', points: [point(10, 27.1), point(11, 27.8)] },
        { name: 'NSN-000004', points: [point(10, 19.6), point(11, 20.4)] },
        { name: 'NSN-000006', points: [point(10, 18.9), point(11, 17.2)] },
      ],
    }) as unknown as { series: Array<{ name: string; data: Array<[number, number]> }> }

    expect(option.series.map((series) => series.name)).toEqual(['NSN-000003', 'NSN-000004', 'NSN-000006'])
    expect(option.series.map((series) => series.data.map((entry) => entry[1]))).toEqual([
      [27.1, 27.8],
      [19.6, 20.4],
      [18.9, 17.2],
    ])
  })

  it('does not flatten a measured curve to include a distant target', () => {
    const [minimum, maximum] = getTrendAxisDomain([26.1, 26.4, 26.8], temperature, [18, 22])

    expect(minimum).toBeGreaterThan(25)
    expect(maximum).toBeLessThan(28)
  })

  it('keeps the battery axis fixed to its physical percentage range', () => {
    expect(getTrendAxisDomain([63, 61], { ...temperature, key: 'batteryLevel', unit: '%' }, [20, 100]))
      .toEqual([0, 100])
  })

  it('drops invalid points without merging values between series', () => {
    const option = buildTrendChartOption({
      metric: temperature,
      rangeKey: '24h',
      stepMinutes: 30,
      target: null,
      series: [{
        name: 'NSN-000003',
        points: [
          point(10, 20),
          { observedAt: 'invalid', value: 999 },
          { observedAt: '2026-07-26T10:30:00.000Z', value: null as unknown as number },
          point(11, 21),
        ],
      }],
    }) as unknown as { series: Array<{ data: Array<[number, number, number]>; smooth: number; smoothMonotone: 'x'; connectNulls: boolean }> }

    expect(option.series[0].data.map((entry) => entry[2])).toEqual([20, null, 21])
  })

  it('rounds the line without changing the measured values', () => {
    const option = buildTrendChartOption({
      metric: temperature,
      rangeKey: '24h',
      stepMinutes: 60,
      target: [18, 22],
      series: [{ name: 'Section', points: [point(10, 16.1), point(11, 15.6), point(12, 15.2)] }],
    }) as unknown as { series: Array<{ data: Array<[number, number, number]>; smooth: number; smoothMonotone: 'x'; connectNulls: boolean }> }

    expect(option.series[0].data.map((entry) => entry[1])).toEqual([16.1, 15.6, 15.2])
    expect(option.series[0].data.map((entry) => entry[2])).toEqual([16.1, 15.6, 15.2])
    expect(option.series[0]).toMatchObject({ smooth: 0.22, smoothMonotone: 'x', connectNulls: false })
  })

  it('builds separate grey night intervals around the configured daytime', () => {
    const start = Date.parse('2026-07-26T00:00:00.000Z')
    const end = Date.parse('2026-07-27T00:00:00.000Z')
    expect(buildNightIntervals(start, end, {
      dayStartsAt: '06:00',
      dayEndsAt: '22:00',
      timeZone: 'UTC',
    })).toEqual([
      [start, Date.parse('2026-07-26T06:00:00.000Z')],
      [Date.parse('2026-07-26T22:00:00.000Z'), end],
    ])
  })

  it('adds night shading to the chart without removing the crop target band', () => {
    const option = buildTrendChartOption({
      metric: temperature,
      rangeKey: '24h',
      target: [18, 22],
      dayNightSchedule: {
        dayStartsAt: '06:00',
        dayEndsAt: '22:00',
        timeZone: 'UTC',
      },
      series: [{
        name: 'Section',
        points: [
          { observedAt: '2026-07-26T00:00:00.000Z', value: 20 },
          { observedAt: '2026-07-27T00:00:00.000Z', value: 21 },
        ],
      }],
    }) as unknown as { series: Array<{ markArea: { data: Array<Array<Record<string, unknown>>> } }> }

    expect(option.series[0].markArea.data).toHaveLength(3)
    expect(option.series[0].markArea.data[0][0]).toMatchObject({ name: 'Night', xAxis: Date.parse('2026-07-26T00:00:00.000Z') })
    expect(option.series[0].markArea.data[2][0]).toHaveProperty('yAxis')
  })
})
