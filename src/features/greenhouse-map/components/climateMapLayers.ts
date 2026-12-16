import { METRICS, type GreenhouseMap, type GreenhouseObject, type MetricKey } from '../model'
import { getMetricMeasurementTime, getMetricMeasurementValue } from '../heatmap/heatmapMetrics'
import { createContourPaths } from '../heatmap/contourLines'
import type { HeatmapGrid } from '../heatmap/heatmapTypes'
import { drawFloorFootprints, type FloorLine } from './floorFootprints'

export const MIN_HEATMAP_SENSOR_COUNT = 3

export function mapSensorPoints(objects: GreenhouseObject[], metric: MetricKey, soilEcDepthCm?: number) {
  return objects.flatMap((object) => {
    const sensor = object.metadata.sensor
    const value = getMetricMeasurementValue(sensor?.measurements, metric, soilEcDepthCm)
    if (object.type !== 'sensor-node' || !sensor) return []
    const inactive = ['offline', 'stale', 'unassigned'].includes(sensor.status)
    return [{
      id: object.id,
      name: sensor.displayName || object.name,
      value: !inactive && typeof value === 'number' && Number.isFinite(value) ? value : null,
      xM: object.xM + object.widthM / 2,
      yM: object.yM + object.lengthM / 2,
      measuredAt: getMetricMeasurementTime(sensor.measurements, metric) || sensor.lastSeenAt,
      status: sensor.status,
      batteryPercent: sensor.batteryPercent,
      rssi: sensor.rssi,
      snr: sensor.snr,
      soilEcByDepth: sensor.measurements?.soilEcByDepth ?? [],
    }]
  })
}

export function mapContourPaths(grid: HeatmapGrid, interval: number, dimensions: GreenhouseMap['dimensions']) {
  return createContourPaths(grid, interval).map((path) => ({
    ...path,
    points: path.points.map((coordinate, index) => index % 2 === 0
      ? coordinate / (grid.width - 1) * dimensions.widthM
      : coordinate / (grid.height - 1) * dimensions.lengthM),
  }))
}

export function composeMapLayer(map: GreenhouseMap, objects: GreenhouseObject[], raster: HTMLCanvasElement | null, contourPaths: ReturnType<typeof mapContourPaths>, resolution: number) {
  const { widthM, lengthM } = map.dimensions
  const canvas = document.createElement('canvas')
  const pixelsPerMetre = resolution / Math.max(widthM, lengthM)
  canvas.width = Math.max(1, Math.round(widthM * pixelsPerMetre))
  canvas.height = Math.max(1, Math.round(lengthM * pixelsPerMetre))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D unavailable')
  if (raster) ctx.drawImage(raster, 0, 0, canvas.width, canvas.height)
  const { decimals, unit } = METRICS[map.heatmapSettings.metric]
  const lines: FloorLine[] = contourPaths.map(path => ({
    kind: path.confidence < .35 ? 'uncertain' : 'contour',
    points: path.points,
    label: `${Number(path.level.toFixed(decimals))} ${unit}`,
  }))
  lines.push(...drawFloorFootprints(ctx, map, objects))
  return { canvas, lines }
}
