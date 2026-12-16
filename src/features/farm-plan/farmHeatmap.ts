import { savedAreaPositions } from '../greenhouse-map/savedAreaPositions'
import { getAdaptiveContourInterval } from '../greenhouse-map/heatmap/contourLines'
import { createMeasurementGrid } from '../greenhouse-map/heatmap/createMeasurementGrid'
import { getStableScale, getValidMeasurementPoints } from '../greenhouse-map/heatmap/heatmapMetrics'
import { renderHeatmapCanvas } from '../greenhouse-map/heatmap/renderHeatmapCanvas'
import { composeMapLayer, mapContourPaths, mapSensorPoints, MIN_HEATMAP_SENSOR_COUNT } from '../greenhouse-map/components/climateMapLayers'
import type { FloorLine } from '../greenhouse-map/components/floorFootprints'
import type { MapSensorPoint, SensorDisplay } from '../greenhouse-map/components/MapSensorDetails'
import type { AreaMapContext } from '../greenhouse-map/services/areaMapRepository'
import { METRICS, type GreenhouseMap, type MetricKey } from '../greenhouse-map/model'
import { zoneBounds } from '../living-greenhouse/siteDemoModel'
import { planToScene } from '../living-greenhouse/sceneMath'
import { farmEditorMap } from './farmLayoutData'
import type { FarmLayout, FarmPlanDocument } from './farmPlanData'
import type { FloorTextureRegion } from './farmSceneGeometry'

export type FarmMapTile = SensorDisplay & {
  lines: FloorLine[]
  region: FloorTextureRegion
  sensors: MapSensorPoint[]
  hasHeatmap: boolean
  caption: string
}

export type FarmHeatmap = {
  image: ImageData
  areas: Map<string, FarmMapTile>
  measuredRange: [number, number] | null
}

/** Match telemetry to saved positions. Layout snapshots supply geometry even when monitoring is unavailable. */
function liveMap(map: GreenhouseMap, context: AreaMapContext | undefined, metric: MetricKey) {
  const nodes = new Map(context?.nodes.filter(node => node.devEui).map(node => [node.devEui!.toLowerCase(), node]))
  const objects = map.objects.filter(object => object.type !== 'section-zone').map(object => {
    const saved = object.metadata.sensor
    if (!saved) return object
    const node = nodes.get(saved.devEui?.toLowerCase() || '')
    const sensor = { ...saved, ...node, status: node?.status ?? 'offline' as const,
      measurements: node?.measurements, lastSeenAt: node?.lastSeenAt,
      rssi: node?.rssi, snr: node?.snr, batteryPercent: node?.batteryPercent }
    return { ...object, metadata: { ...object.metadata, sensor } }
  })
  return { ...map, objects, heatmapSettings: { ...map.heatmapSettings, metric, opacity: Math.max(.95, map.heatmapSettings.opacity) } }
}

export function buildFarmHeatmap(plan: FarmPlanDocument, layouts: FarmLayout[], contexts: Record<string, AreaMapContext>,
  failed: string[], metric: MetricKey, now: number, language: 'lt' | 'en'): FarmHeatmap | null {
  if (!plan.areas.length) return null
  const columns = Math.ceil(Math.sqrt(plan.areas.length))
  const rows = Math.ceil(plan.areas.length / columns)
  const size = Math.min(768, Math.floor(2048 / columns))
  const atlas = document.createElement('canvas')
  atlas.width = columns * size
  atlas.height = rows * size
  const ctx = atlas.getContext('2d')
  if (!ctx) return null
  const savedMaps = Object.fromEntries(layouts.map(layout => [layout.areaId, layout.map]))
  const areas = new Map<string, FarmMapTile>()
  let minimum = Infinity
  let maximum = -Infinity
  const lt = language === 'lt'
  const { decimals, unit } = METRICS[metric]
  const formatter = new Intl.NumberFormat(lt ? 'lt-LT' : 'en-GB', { maximumFractionDigits: decimals })
  plan.areas.forEach((area, index) => {
    const context = contexts[area.id]
    const source = context?.map ?? savedMaps[area.id]
    const layout = farmEditorMap(plan, area.id, source ? { [area.id]: source } : {})
    const current = failed.includes(area.id) ? undefined : context
    const positions = savedAreaPositions(layout, current?.nodes || [], area.id)
    const map = liveMap(positions.map, current, metric)
    const maxAge = map.heatmapSettings.maxReadingAgeMinutes * 60000
    const points = getValidMeasurementPoints(map, metric).filter(point => point.observedAtMs !== undefined
      && now - point.observedAtMs <= maxAge && point.observedAtMs <= now + 60000)
    const values = points.map(point => point.value)
    const grid = points.length >= MIN_HEATMAP_SENSOR_COUNT
      ? createMeasurementGrid(points, map, metric, getStableScale(values, metric), now) : null
    const covered = grid && grid.dataCellCount > 0 ? grid : null
    let caption: string
    if (covered) {
      const low = Math.min(...values), high = Math.max(...values)
      minimum = Math.min(minimum, low)
      maximum = Math.max(maximum, high)
      const first = formatter.format(low), last = formatter.format(high)
      caption = (first === last ? first : first + '–' + last) + ' ' + unit
    } else if (failed.includes(area.id)) {
      caption = lt ? 'Duomenys nepasiekiami' : 'Data unavailable'
    } else if (!context) {
      caption = lt ? 'Kraunama…' : 'Loading…'
    } else {
      const placed = positions.placedNodes.length, assigned = placed + positions.unplacedNodes.length
      if (!assigned) caption = lt ? 'Nėra jutiklių' : 'No sensors'
      else if (positions.unplacedNodes.length && placed < MIN_HEATMAP_SENSOR_COUNT) {
        caption = lt ? `Plane: ${placed}/${assigned}` : `Placed: ${placed}/${assigned}`
      } else if (points.length < MIN_HEATMAP_SENSOR_COUNT) {
        caption = lt ? `Tinkami matavimai: ${points.length}/${MIN_HEATMAP_SENSOR_COUNT}` : `Usable readings: ${points.length}/${MIN_HEATMAP_SENSOR_COUNT}`
      } else caption = lt ? 'Nepakanka erdvinės aprėpties' : 'Insufficient spatial coverage'
    }
    const raster = covered ? renderHeatmapCanvas(covered, metric, map.heatmapSettings.opacity, map.heatmapSettings.showConfidence) : null
    const contours = covered ? mapContourPaths(covered, getAdaptiveContourInterval(metric, values, covered.sensorCount), map.dimensions) : []
    const objects = map.layers.filter(layer => layer.visible).flatMap(layer => map.objects.filter(obj => obj.layerId === layer.id && obj.visible))
    const { canvas: tile, lines } = composeMapLayer(map, objects, raster, contours, size)
    const x = index % columns * size, y = Math.floor(index / columns) * size
    ctx.drawImage(tile, x, y)
    const bounds = zoneBounds(area)
    const region = { origin: planToScene(bounds.minX, bounds.minY, 0, plan.dimensions), ...map.dimensions,
      u: (x + .5) / atlas.width, v: (y + .5) / atlas.height, du: (tile.width - 1) / atlas.width, dv: (tile.height - 1) / atlas.height }
    const currentIds = new Set(points.map(point => point.id))
    const sensors = mapSensorPoints(map.objects.filter(obj => obj.visible), metric).map(sensor =>
      currentIds.has(sensor.id) ? sensor : { ...sensor, value: null })
    areas.set(area.id, { region, lines, sensors, hasHeatmap: !!covered, caption, metric, freshnessReferenceMs: now, language })
  })
  return { image: ctx.getImageData(0, 0, atlas.width, atlas.height), areas,
    measuredRange: minimum <= maximum ? [minimum, maximum] : null }
}
