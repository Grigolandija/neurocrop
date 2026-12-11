import type { HeatmapMetricDefinition } from '../model'

export function parseHex(hex: string) {
  const value = hex.replace('#', '')
  return [Number.parseInt(value.slice(0, 2), 16), Number.parseInt(value.slice(2, 4), 16), Number.parseInt(value.slice(4, 6), 16)]
}

export function colorAt(value: number, min: number, max: number, colors: readonly string[]) {
  const t = Math.max(0, Math.min(1, (value - min) / Math.max(max - min, 1e-6)))
  const position = t * Math.max(1, colors.length - 1)
  const lowerIndex = Math.min(colors.length - 1, Math.floor(position))
  const upperIndex = Math.min(colors.length - 1, lowerIndex + 1)
  const mix = position - lowerIndex
  const lower = parseHex(colors[lowerIndex])
  const upper = parseHex(colors[upperIndex])
  return lower.map((channel, index) =>
    Math.round(channel + (upper[index] - channel) * mix),
  ) as [number, number, number]
}

export function colorAtStops(value: number, stops: ReadonlyArray<{ value: number; color: string }>): [number, number, number] {
  if (!stops.length) return [128, 128, 128]
  if (value <= stops[0].value) return parseHex(stops[0].color) as [number, number, number]
  const last = stops.at(-1)!
  if (value >= last.value) return parseHex(last.color) as [number, number, number]
  const upperIndex = stops.findIndex((stop) => stop.value >= value)
  const lower = stops[upperIndex - 1]
  const upper = stops[upperIndex]
  const amount = (value - lower.value) / Math.max(upper.value - lower.value, 1e-6)
  const lowerColor = parseHex(lower.color)
  const upperColor = parseHex(upper.color)
  return lowerColor.map((channel, index) =>
    Math.round(channel + (upperColor[index] - channel) * amount),
  ) as [number, number, number]
}

type SemanticScaleDefinition = Pick<HeatmapMetricDefinition, 'bounds' | 'colors' | 'colorStops'>
export type HeatmapColorMode = 'condition' | 'contrast'

const SPATIAL_CONTRAST_COLORS = ['#38256f', '#305f99', '#21918c', '#69c765', '#f2df45'] as const

export function semanticColorAt(value: number, definition: SemanticScaleDefinition, _observedRange?: [number, number]): [number, number, number] {
  // A value must keep the same semantic colour in Live and every History frame.
  // The observed range controls legend labels and contours, never the meaning
  // of the palette itself.
  void _observedRange
  return definition.colorStops?.length
    ? colorAtStops(value, definition.colorStops)
    : colorAt(value, definition.bounds[0], definition.bounds[1], definition.colors)
}

export function spatialContrastColorAt(value: number, observedRange?: [number, number]): [number, number, number] {
  if (!observedRange || !Number.isFinite(observedRange[0]) || !Number.isFinite(observedRange[1])) {
    return colorAt(.5, 0, 1, SPATIAL_CONTRAST_COLORS)
  }
  if (observedRange[1] - observedRange[0] < 1e-6) return colorAt(.5, 0, 1, SPATIAL_CONTRAST_COLORS)
  return colorAt(value, observedRange[0], observedRange[1], SPATIAL_CONTRAST_COLORS)
}

export function heatmapColorAt(value: number, definition: SemanticScaleDefinition, observedRange: [number, number] | undefined, mode: HeatmapColorMode): [number, number, number] {
  return mode === 'contrast'
    ? spatialContrastColorAt(value, observedRange)
    : semanticColorAt(value, definition)
}

export function scaleGradient(displayMin: number, displayMax: number, definition: SemanticScaleDefinition, observedRange?: [number, number], mode: HeatmapColorMode = 'condition', orientation: 'horizontal' | 'vertical' = 'horizontal'): string {
  const range = Math.max(displayMax - displayMin, 1e-6)
  const sampleCount = 32
  const stops = Array.from({ length: sampleCount + 1 }, (_, index) => {
    const value = displayMin + range * index / sampleCount
    const [red, green, blue] = heatmapColorAt(value, definition, observedRange, mode)
    return `rgb(${red} ${green} ${blue}) ${index / sampleCount * 100}%`
  })
  return `linear-gradient(${orientation === 'vertical' ? '0deg' : '90deg'}, ${stops.join(', ')})`
}
