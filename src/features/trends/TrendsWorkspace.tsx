import { translateInterfaceText as tx } from '../../i18n'
import { Component, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react'
import { useInterfaceLanguage } from '../../i18n'
import { Link, useLocation, useNavigate } from 'react-router'
import { neurocropApi } from '../../services/api/neurocropApi'
import { ModalPortal } from '../../components/ModalPortal'
import { getMetricDefinition } from '../../domain/metricRegistry'
import { consumeTrendIntent, setDashboardContext, useDashboardState } from '../../state/dashboardStore'
import { resolveTrendContext } from './resolveTrendContext'
import { buildReportingModeLane, type ReportingModeAssignment } from './reportingModeTimeline'
import { normalizeTrendPoints, numericTrendValue, type NormalizedTrendPoint } from './trendData'
import { installEChartsEngine } from '../../vendor/echartsEngine'
import {
  buildNightIntervals,
  nightMarkAreaData,
  aggregationLabel,
  createTrendNumberFormatter,
  getTrendAxisScale,
  getTrendAxisDomain,
  maximumMarker,
  renderTrendChart,
  trendLineShape,
  withTrendGaps,
  isolatedTrendPointIndexes,
  type TrendDayNightSchedule,
} from './sharedTrendChart'
import '../../styles/trends-workspace.css'
import '../../styles/node-data-links.css'

// API records remain open because telemetry payloads can gain metrics independently.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonRecord = Record<string, any>
type RangeKey = '24h' | '7d' | '14d' | '30d'
type TrendScope = 'section' | 'nodes'
type ExportResolution = 'raw' | '5' | '10' | '60'
const defaultExportResolution: ExportResolution = '5'
type Point = NormalizedTrendPoint
type Section = { id: string; name: string; areaId: string; areaName: string; profileId: string; available: Set<string>; measured: Set<string> }
type NodeOption = { devEui: string; name: string; sectionId: string; transportStatus: string }
type MovedNode = Pick<NodeOption, 'devEui' | 'name' | 'sectionId'> & { sectionName: string | null; metrics: string[] }
type ReportingModeRecord = { occurredAt: string; devEui: string; mode: string; from: string; initial: boolean }
type Metric = { key: string; label: string; short: string; unit: string; decimals: number; icon: string }
type LoadState = 'loading' | 'ready' | 'empty' | 'error'
type ExportMapNode = { devEui: string; name: string; sectionId: string; sectionName: string; historicalSectionIds?: string[]; status: string; left: number; top: number; positioned: boolean; metrics: Set<string> }
type ExportMapObject = { id: string; name: string; type: string; left: number; top: number; width: number; height: number }
type ExportMapState = { status: LoadState; configured: boolean; ratio: number; nodes: ExportMapNode[]; objects: ExportMapObject[]; error: string }
type TrendNodeMapState = ExportMapState & { areaId: string }

const metrics: Metric[] = ([
  ['airTemp', 'Temperature', 'fa-temperature-half'],
  ['humidity', 'Humidity', 'fa-droplet'],
  ['vpd', 'VPD', 'fa-wave-square'],
  ['co2', 'CO₂', 'fa-wind'],
  ['leafTemp', 'Leaf temp.', 'fa-leaf'],
  ['soilMoisture', 'Moisture', 'fa-water'],
  ['soilTemp', 'Substrate temp.', 'fa-seedling'],
  ['ec', 'Nutrient EC', 'fa-bolt'],
  ['soilEc', 'Substrate EC', 'fa-bolt'],
  ['ph', 'pH', 'fa-flask'],
  ['waterTemp', 'Water temp.', 'fa-temperature-low'],
  ['lux', 'Light', 'fa-sun'],
  ['batteryLevel', 'Battery', 'fa-battery-half'],
] as const).map(([key, short, icon]) => {
  const definition = getMetricDefinition(key)
  if (!definition) throw new Error(`Unknown trend metric: ${key}`)
  return { key, short, icon, label: definition.label, unit: definition.unit, decimals: definition.decimals }
})

const rangeConfig: Record<RangeKey, { hours: number; stepMinutes: number; label: string }> = {
  '24h': { hours: 24, stepMinutes: 10, label: 'Last 24 hours' },
  '7d': { hours: 168, stepMinutes: 60, label: 'Last 7 days' },
  '14d': { hours: 336, stepMinutes: 60, label: 'Last 14 days' },
  '30d': { hours: 720, stepMinutes: 240, label: 'Last 30 days' },
}
const climatePreset = ['airTemp', 'humidity', 'vpd']
const rootPreset = ['soilEc', 'soilMoisture', 'soilTemp', 'ec', 'ph', 'waterTemp']

function createHistoryWindow(sectionId: string, range: RangeKey, revision: number) {
  const { hours, stepMinutes } = rangeConfig[range]
  const end = new Date()
  const start = new Date(end.getTime() - hours * 3_600_000)
  const params = { from: start.toISOString(), to: end.toISOString(), stepMinutes }
  return {
    sectionId,
    revision,
    params,
    timeBounds: [start.getTime(), end.getTime()] as const,
    load: (metric: string, devEui?: string) => neurocropApi.getHistory({ sectionId, metric, devEui, ...params, includeMaximum: 'true' }),
  }
}

const exportResolutions: Array<{ key: ExportResolution; label: string; labelLt: string; detail: string; detailLt: string }> = [
  { key: 'raw', label: 'Original readings', labelLt: 'Originalūs matavimai', detail: 'Every received uplink', detailLt: 'Kiekvienas gautas uplink' },
  { key: '5', label: '5 minutes', labelLt: '5 minutės', detail: 'Latest value in interval', detailLt: 'Naujausia intervalo reikšmė' },
  { key: '10', label: '10 minutes', labelLt: '10 minučių', detail: 'Latest value in interval', detailLt: 'Naujausia intervalo reikšmė' },
  { key: '60', label: '1 hour', labelLt: '1 valanda', detail: 'Latest value in interval', detailLt: 'Naujausia intervalo reikšmė' },
]
const storageKey = 'neurocrop-trends-workspace-v2'
const chartColors = ['#287f70', '#d87655', '#507ea2', '#b18a35', '#845f8e', '#68746f']
const metricKeys = new Set(metrics.map((metric) => metric.key))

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

function arrays(payload: JsonRecord | null | undefined, keys: string[]) {
  if (Array.isArray(payload)) return payload as JsonRecord[]
  for (const root of [payload, payload?.data, payload?.dashboard, payload?.workspace]) {
    if (!root || typeof root !== 'object') continue
    for (const key of keys) if (Array.isArray(root[key])) return root[key] as JsonRecord[]
  }
  return []
}

function text(value: unknown, fallback = '') {
  return value === null || value === undefined || value === '' ? fallback : String(value)
}

function telemetryEventPresentation(event: JsonRecord, nodeName: string, lithuanian: boolean) {
  const type = text(event.type, 'sensor_event')
  const duration = number(event.durationMinutes)
  const profileFrom = text(event.from).replaceAll('_', ' ')
  const profileTo = text(event.to).replaceAll('_', ' ')
  if (type === 'delivery_gap') return {
    title: lithuanian ? 'Duomenų perdavimo tarpas' : 'Delivery gap',
    detail: `${nodeName}${duration !== null ? ` · ${duration} min ${lithuanian ? 'be duomenų' : 'without data'}` : ''}`,
  }
  if (type === 'reporting_mode_changed') return {
    title: lithuanian ? 'Pakeistas duomenų siuntimo režimas' : 'Reporting mode changed',
    detail: `${nodeName}${profileFrom && profileTo ? ` · ${profileFrom} → ${profileTo}` : ''}`,
  }
  if (type === 'transmission_failed') return {
    title: lithuanian ? 'Nepavyko perduoti duomenų' : 'Transmission failed',
    detail: nodeName,
  }
  return {
    title: type.replaceAll('_', ' '),
    detail: nodeName,
  }
}

function areaIdentity(area: JsonRecord) {
  return text(area.id || area.areaId || area.area_id || area.siteId || area.site_id)
}

function areaLabel(area: JsonRecord) {
  return text(area.name || area.areaName || area.area_name || area.siteName || area.site_name || area.id, 'Unnamed area')
}

function sectionIdentity(section: JsonRecord) {
  return text(section.id || section.sectionId || section.section_id || section.zoneId || section.zone_id)
}

function sectionAreaId(section: JsonRecord) {
  return text(section.areaId || section.area_id || section.siteId || section.site_id || section.area?.id || section.site?.id)
}

function sectionProfileId(section: JsonRecord) {
  return text(section.profile?.id || section.profile || section.profileId || section.profile_id || section.cropProfile || section.crop_profile, 'default')
}

function nodeList(payload: JsonRecord): NodeOption[] {
  return arrays(payload, ['nodes', 'items']).map((node): NodeOption | null => {
    const devEui = text(node.devEui || node.dev_eui).trim().toLowerCase()
    const sectionId = text(node.sectionId || node.section_id)
    if (!devEui || !sectionId) return null
    return {
      devEui,
      name: text(node.name || node.nodeName || node.node_name || node.id, devEui),
      sectionId,
      transportStatus: text(node.transportStatus || node.transport_status, 'unknown'),
    }
  }).filter((node): node is NodeOption => Boolean(node))
}

function reportingModeRecords(payload: JsonRecord | null): ReportingModeRecord[] {
  const records = Array.isArray(payload?.reportingModes)
    ? payload.reportingModes
    : Array.isArray(payload?.reporting_modes) ? payload.reporting_modes : []
  return records.flatMap((record: JsonRecord): ReportingModeRecord[] => {
    const occurredAt = text(record.occurredAt || record.occurred_at)
    const devEui = text(record.devEui || record.dev_eui).trim().toLowerCase()
    const mode = text(record.mode || record.profile).trim().toLowerCase()
    if (!occurredAt || !devEui || !mode || !Number.isFinite(new Date(occurredAt).getTime())) return []
    return [{
      occurredAt,
      devEui,
      mode,
      from: text(record.from || record.previousMode || record.previous_mode).trim().toLowerCase(),
      initial: record.initial === true,
    }]
  }).sort((left, right) => new Date(left.occurredAt).getTime() - new Date(right.occurredAt).getTime())
}

function reportingModeAssignments(payload: JsonRecord | null) {
  const records = Array.isArray(payload?.reportingModeAssignments) ? payload.reportingModeAssignments : []
  return records.flatMap((record: JsonRecord): Array<ReportingModeAssignment & { devEui: string }> => {
    const devEui = text(record.devEui).trim().toLowerCase()
    const occurredAt = text(record.occurredAt)
    if (!devEui || !Number.isFinite(Date.parse(occurredAt)) || typeof record.assigned !== 'boolean') return []
    return [{ devEui, occurredAt, assigned: record.assigned, initial: record.initial === true }]
  })
}

function reportingModeLabel(mode: string, lithuanian: boolean) {
  const normalized = mode.trim().toLowerCase().replaceAll('-', '_')
  if (normalized === 'normal') return lithuanian ? 'Normalus' : 'Normal'
  if (normalized === 'intensive') return lithuanian ? 'Intensyvus' : 'Intensive'
  if (normalized === 'outside') return lithuanian ? 'Dar nepriskirtas šiai zonai' : 'Not assigned to this area'
  if (!normalized || normalized === 'unknown') return lithuanian ? 'Nežinomas' : 'Unknown'
  return normalized.replaceAll('_', ' ').replace(/^./, (character) => character.toUpperCase())
}

function metricSet(section: JsonRecord) {
  const values = [
    ...arrays({ items: section.availableMetrics || section.available_metrics }, ['items']),
    ...arrays({ items: section.configuredMetrics || section.configured_metrics }, ['items']),
  ]
  const available = new Set(values.map((item) => typeof item === 'string' ? item : text(item?.key || item?.metric)).filter(Boolean))
  if (available.has('airTemp') && available.has('humidity')) available.add('vpd')
  return available
}

function measuredMetricSet(section: JsonRecord) {
  const available = new Set(
    arrays({ items: section.availableMetrics || section.available_metrics }, ['items'])
      .map((item) => typeof item === 'string' ? item : text(item?.key || item?.metric))
      .filter(Boolean),
  )
  if (available.has('airTemp') && available.has('humidity')) available.add('vpd')
  return available
}

const exportMeasurementFields: Record<string, string> = {
  airTemperatureC: 'airTemp',
  relativeHumidityPercent: 'humidity',
  co2Ppm: 'co2',
  vpdKpa: 'vpd',
  rootTemperatureC: 'soilTemp',
  illuminanceLux: 'lux',
  soilMoisturePercent: 'soilMoisture',
  ecMsCm: 'ec',
  ph: 'ph',
  soilEcMsCm: 'soilEc',
  leafTemperatureC: 'leafTemp',
  waterTemperatureC: 'waterTemp',
}

const sensorMetricKeys: Record<string, string[]> = {
  sht45: ['airTemp', 'humidity', 'vpd'],
  sht4x: ['airTemp', 'humidity', 'vpd'],
  internal: ['airTemp', 'humidity', 'vpd'],
  scd4x: ['co2'],
  scd41: ['co2'],
  i2c: ['co2'],
  bh1750: ['lux'],
  ds18b20: ['soilTemp'],
  onewire: ['soilTemp'],
  leaf_temperature_probe: ['leafTemp'],
  soil_moisture_probe: ['soilMoisture'],
  soil_ec_probe: ['soilEc'],
  ec_probe: ['ec'],
  ph_probe: ['ph'],
  water_temperature_probe: ['waterTemp'],
}

function exportNodeMetrics(node: JsonRecord) {
  const available = new Set<string>()
  const detectedSensors = Array.isArray(node.sensors) ? node.sensors.map(String) : []
  detectedSensors.forEach((sensor) => sensorMetricKeys[sensor]?.forEach((metric) => available.add(metric)))
  Object.keys(node.measurementContexts || node.measurement_contexts || {}).forEach((sensor) =>
    sensorMetricKeys[sensor]?.forEach((metric) => available.add(metric)),
  )
  const measurements = node.measurements && typeof node.measurements === 'object' ? node.measurements as JsonRecord : {}
  Object.entries(exportMeasurementFields).forEach(([field, key]) => {
    if (number(measurements[field]) !== null) available.add(key)
  })
  if (number(node.batteryPercent ?? node.battery_percent) !== null) available.add('batteryLevel')
  if (available.has('airTemp') && available.has('humidity')) available.add('vpd')
  return available
}

function exportNodeInSection(node: ExportMapNode, sectionId: string) {
  return node.sectionId === sectionId || node.historicalSectionIds?.includes(sectionId)
}

function normalizeExportMap(payload: JsonRecord): Omit<ExportMapState, 'status' | 'error'> {
  const map = payload.map && typeof payload.map === 'object' ? payload.map as JsonRecord : null
  const dimensions = map?.dimensions && typeof map.dimensions === 'object' ? map.dimensions as JsonRecord : {}
  const widthM = Math.max(1, number(dimensions.widthM || dimensions.width_m) || 1)
  const lengthM = Math.max(1, number(dimensions.lengthM || dimensions.length_m) || 1)
  const rawObjects = Array.isArray(map?.objects) ? map.objects as JsonRecord[] : []
  const positions = new Map<string, { left: number; top: number }>()
  rawObjects.forEach((object) => {
    if (object.type !== 'sensor-node') return
    const sensor = object.metadata?.sensor || {}
    const devEui = text(sensor.devEui || sensor.dev_eui).toLowerCase()
    if (!devEui) return
    const x = number(object.xM || object.x_m) || 0
    const y = number(object.yM || object.y_m) || 0
    const objectWidth = number(object.widthM || object.width_m) || 0
    const objectHeight = number(object.lengthM || object.length_m) || 0
    positions.set(devEui, { left: Math.max(1, Math.min(99, (x + objectWidth / 2) / widthM * 100)), top: Math.max(1, Math.min(99, (lengthM - y - objectHeight / 2) / lengthM * 100)) })
  })
  const rawNodes = arrays(payload, ['nodes', 'items'])
  const columns = Math.max(1, Math.ceil(Math.sqrt(Math.max(1, rawNodes.length) * widthM / lengthM)))
  const nodes = rawNodes.map((node, index): ExportMapNode | null => {
    const devEui = text(node.devEui || node.dev_eui).toLowerCase()
    if (!devEui) return null
    const position = positions.get(devEui)
    return {
      devEui,
      name: text(node.displayName || node.display_name || node.name || node.nodeId || node.node_id, devEui),
      sectionId: text(node.sectionId || node.section_id),
      sectionName: text(node.sectionName || node.section_name, 'Unassigned'),
      status: text(node.status || node.transportStatus || node.transport_status, 'unknown'),
      left: position?.left ?? ((index % columns) + 1) / (columns + 1) * 100,
      top: position?.top ?? (Math.floor(index / columns) + 1) / (Math.ceil(rawNodes.length / columns) + 1) * 100,
      positioned: Boolean(position),
      metrics: exportNodeMetrics(node),
    }
  }).filter((node): node is ExportMapNode => Boolean(node))
  const objects = rawObjects.flatMap((object): ExportMapObject[] => {
    if (object.type === 'sensor-node' || object.visible === false) return []
    const x = number(object.xM || object.x_m) || 0
    const y = number(object.yM || object.y_m) || 0
    const objectWidth = Math.max(0, number(object.widthM || object.width_m) || 0)
    const objectHeight = Math.max(0, number(object.lengthM || object.length_m) || 0)
    return [{
      id: text(object.id, `${object.type}-${x}-${y}`),
      name: text(object.name),
      type: text(object.type, 'object'),
      left: x / widthM * 100,
      top: (lengthM - y - objectHeight) / lengthM * 100,
      width: objectWidth / widthM * 100,
      height: objectHeight / lengthM * 100,
    }]
  })
  return { configured: Boolean(map && positions.size), ratio: widthM / lengthM, nodes, objects }
}

function number(value: unknown) {
  return numericTrendValue(value)
}

function format(value: number | null, metric: Metric) {
  return value === null ? '—' : new Intl.NumberFormat(undefined, {
    minimumFractionDigits: metric.decimals,
    maximumFractionDigits: metric.decimals,
  }).format(value)
}

function loadStoredSelection() {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) || '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    const metricKey = metricKeys.has(String(value.metricKey)) ? String(value.metricKey) : 'airTemp'
    const secondaryMetricKeys = Array.isArray(value.secondaryMetricKeys)
      ? [...new Set<string>(value.secondaryMetricKeys.map((item: unknown) => String(item)))]
          .filter((key) => key !== metricKey && metricKeys.has(key))
          .slice(0, 2)
      : []
    return { ...value, metricKey, secondaryMetricKeys }
  } catch {
    return {}
  }
}

function sectionList(dashboard: JsonRecord, areaPayload: JsonRecord, sectionPayload: JsonRecord): Section[] {
  const dashboardAreas = arrays(dashboard, ['sites', 'areas'])
  const managementAreas = arrays(areaPayload, ['areas', 'sites', 'items'])
  const areaMap = new Map<string, string>()
  ;[...dashboardAreas, ...managementAreas].forEach((area) => {
    const id = areaIdentity(area)
    if (id) areaMap.set(id, areaLabel(area))
  })

  const dashboardSections = new Map<string, { area: JsonRecord; section: JsonRecord }>()
  dashboardAreas.forEach((area) => arrays(area, ['zones', 'sections']).forEach((section) => {
    const id = sectionIdentity(section)
    if (id) dashboardSections.set(id, { area, section })
  }))

  const managementSections = arrays(sectionPayload, ['sections', 'zones', 'items'])
  const sourceSections = managementSections.length
    ? managementSections
    : [...dashboardSections.values()].map(({ section }) => section)

  return sourceSections.map((source): Section | null => {
    const id = sectionIdentity(source)
    if (!id) return null
    const dashboardEntry = dashboardSections.get(id)
    const merged = { ...(dashboardEntry?.section || {}), ...source }
    const areaId = sectionAreaId(merged) || areaIdentity(dashboardEntry?.area || {})
    if (!areaId) return null
    const areaName = areaMap.get(areaId) || text(merged.areaName || merged.area_name, areaId)
    const available = metricSet(merged)
    return {
      id,
      name: text(merged.name || merged.sectionName || merged.section_name || id),
      areaId,
      areaName,
      profileId: sectionProfileId(merged),
      available,
      measured: measuredMetricSet(merged),
    }
  }).filter((section): section is Section => Boolean(section))
}

function historyPoints(payload: JsonRecord): Point[] {
  return normalizeTrendPoints(arrays(payload, ['points', 'items', 'history']))
}

function sectionAggregationLabel(aggregation: string | undefined) {
  return String(aggregation || '').startsWith('section_peak_') ? 'section peak' : 'section average'
}

function profileRange(profiles: JsonRecord[], profileId: string, metricKey: string): [number, number] | null {
  const profile = profiles.find((item) => String(item.id || item.profileId) === profileId)
  const raw = profile?.metrics?.[metricKey]?.optimal
  const minimum = number(raw?.[0])
  const maximum = number(raw?.[1])
  return minimum === null || maximum === null ? null : [minimum, maximum]
}

function profileDayNightSchedule(profiles: JsonRecord[], profileId: string): TrendDayNightSchedule | undefined {
  const profile = profiles.find((item) => String(item.id || item.profileId) === profileId)
  const schedule = profile?.metrics?.lux?.lightingSchedule
  // The enabled flag controls lighting alerts, not the day/night chart shading.
  if (!schedule) return undefined
  const validClock = (value: unknown) =>
    typeof value === 'string' && /^\d{2}:\d{2}$/.test(value) ? value : null
  const dayStartsAt = validClock(schedule.start)
  const dayEndsAt = validClock(schedule.end)
  if (!dayStartsAt || !dayEndsAt || dayStartsAt === dayEndsAt) return undefined
  return {
    dayStartsAt,
    dayEndsAt,
    timeZone: typeof schedule?.timeZone === 'string' && schedule.timeZone
      ? schedule.timeZone
      : 'Europe/Vilnius',
  }
}

function trendSummary(points: Point[], target: [number, number] | null, metric: Metric) {
  points = points.filter((point) => Number.isFinite(point.value));
  if (!points.length) return { tone: 'neutral', title: 'Waiting for measured history', body: 'No trend can be interpreted until sensor history is available.' }
  const first = points[0].value
  const current = points.at(-1)!.value
  const delta = current - first
  const movement = Math.abs(delta) <= Math.max(10 ** -metric.decimals, Math.abs(current) * .005)
    ? 'stable' : delta > 0 ? 'rising' : 'falling'
  if (!target) return {
    tone: 'neutral',
    title: `${metric.label} is ${movement}`,
    body: `It changed by ${delta > 0 ? '+' : ''}${format(delta, metric)} ${metric.unit} across the selected period. Configure a crop target to evaluate agronomic direction.`,
  }
  const outside = current < target[0] || current > target[1]
  if (!outside) return {
    tone: 'good',
    title: movement === 'stable' ? 'Holding inside target' : 'Inside target with active movement',
    body: `${format(current, metric)} ${metric.unit} is currently inside ${format(target[0], metric)}–${format(target[1], metric)} ${metric.unit}; the period trend is ${movement}.`,
  }
  const above = current > target[1]
  const recovering = (above && delta < 0) || (!above && delta > 0)
  const distance = above ? current - target[1] : target[0] - current
  return {
    tone: recovering ? 'watch' : 'critical',
    title: recovering ? 'Outside target, but moving toward recovery' : `Currently ${above ? 'above' : 'below'} target`,
    body: `${metric.label} is ${format(distance, metric)} ${metric.unit} ${above ? 'above' : 'below'} target and is ${movement} across this period.`,
  }
}

type ChartInput = {
  name: string
  points: Point[]
  color: string
}

type MetricChartInput = {
  metric: Metric
  points: Point[]
  color: string
  target: [number, number] | null
  reference?: ChartInput
}

class TrendChartErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: Error, details: ErrorInfo) {
    console.error('[trends-chart] render failed', error, details.componentStack)
  }

  render() {
    if (this.state.failed) {
      return <div className="nc-trends-empty" data-state="error" role="alert"><i className="fa-solid fa-triangle-exclamation" /><strong>{tx("Chart could not be rendered")}</strong><span>{tx("Change the parameter selection or refresh to try again.")}</span></div>
    }
    return this.props.children
  }
}

function ModeTransitionMarkers({ records, nodes, from, to, lithuanian, locale, horizontalInset }: {
  records: ReportingModeRecord[]
  nodes: NodeOption[]
  from: number
  to: number
  lithuanian: boolean
  locale: string
  horizontalInset?: { left: number; right: number }
}) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null
  const nodeIndex = new Map(nodes.map((node, index) => [node.devEui, index]))
  const markers = records.filter((record) => !record.initial && nodeIndex.has(record.devEui)).flatMap((record) => {
    const timestamp = new Date(record.occurredAt).getTime()
    if (!Number.isFinite(timestamp) || timestamp < from || timestamp > to) return []
    return [{ record, timestamp, index: nodeIndex.get(record.devEui) || 0 }]
  })
  if (!markers.length) return null
  return <div className="nc-reporting-mode-markers" style={horizontalInset} aria-hidden="true">
    {markers.map(({ record, timestamp, index }, markerIndex) => {
      const node = nodes[index]
      const previous = reportingModeLabel(record.from, lithuanian)
      const next = reportingModeLabel(record.mode, lithuanian)
      const time = new Date(timestamp).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })
      return <span
        className="nc-reporting-mode-marker"
        style={{ left: `${(timestamp - from) / (to - from) * 100}%`, color: chartColors[(index + 1) % chartColors.length] }}
        key={`${record.devEui}-${record.occurredAt}-${markerIndex}`}
      >
        <i style={{ top: `${index * 8}px` }} />
        <b><strong>{node?.name || record.devEui.toUpperCase()}</strong><em>{previous} → {next}</em><small>{time}</small></b>
      </span>
    })}
  </div>
}

function ReportingModeTimeline({ records, assignments, nodes, from, to, lithuanian, locale }: {
  assignments: Array<ReportingModeAssignment & { devEui: string }>
  records: ReportingModeRecord[]
  nodes: NodeOption[]
  from: string
  to: string
  lithuanian: boolean
  locale: string
}) {
  const rangeStart = new Date(from).getTime()
  const rangeEnd = new Date(to).getTime()
  if (!nodes.length || !Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd <= rangeStart) return null
  const lanes = nodes.map(node => ({
    node,
    ...buildReportingModeLane(
      records.filter(record => record.devEui === node.devEui),
      assignments.filter(assignment => assignment.devEui === node.devEui),
      rangeStart,
      rangeEnd,
    ),
  }))
  const hasHistory = lanes.some(lane => lane.segments.some(segment => segment.mode !== 'unknown') || lane.assignmentTimes.length > 0)
  const formatAssignmentTime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' })
  return <section className="nc-reporting-mode-timeline" aria-label={tx("Reporting mode timeline")}>
    <header>
      <span><strong>{tx("Reporting mode")}</strong><small>{tx("Confirmed by Node telemetry")}</small></span>
      <span className="nc-reporting-mode-legend"><i data-mode="normal" />{tx("Normal")}<i data-mode="intensive" />{tx("Intensive")}</span>
    </header>
    {hasHistory ? <div className="nc-reporting-mode-lanes">{lanes.map(({ node, segments, assignmentTimes }) => <div className="nc-reporting-mode-lane" key={node.devEui}>
      <strong>{node.name}</strong>
      <div>{segments.map((segment, index) => {
        const width = (segment.end - segment.start) / (rangeEnd - rangeStart) * 100
        const left = (segment.start - rangeStart) / (rangeEnd - rangeStart) * 100
        const modeLabel = reportingModeLabel(segment.mode, lithuanian)
        return <span
          data-mode={segment.mode}
          style={{ left: `${left}%`, width: `${width}%` }}
          title={`${modeLabel} · ${new Date(segment.start).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })}–${new Date(segment.end).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })}`}
          key={`${segment.start}-${segment.end}-${index}`}
        >{width >= (segment.mode === 'outside' ? 22 : 9) ? modeLabel : ''}</span>
      })}{assignmentTimes.map(timestamp => <i
        className="nc-reporting-assignment-marker"
        style={{ left: `${(timestamp - rangeStart) / (rangeEnd - rangeStart) * 100}%` }}
        key={timestamp}
        title={`${lithuanian ? 'Priskirtas zonai' : 'Assigned to area'} · ${formatAssignmentTime.format(timestamp)}`}
      />)}</div>
      {assignmentTimes.length > 0 && <small className="nc-reporting-assignment-times">
        {lithuanian ? 'Priskirtas zonai' : 'Assigned to area'} · {assignmentTimes.map(timestamp => (
          <time dateTime={new Date(timestamp).toISOString()} key={timestamp}>{formatAssignmentTime.format(timestamp)}</time>
        ))}
      </small>}
    </div>)}</div> : <p>{tx("Reporting mode history is unavailable for the selected Nodes.")}</p>}
  </section>
}

function TrendChart({ series, metric, target, range, timeBounds, dayNightSchedule, eventTime, modeRecords = [], modeNodes = [], lithuanian = false, locale = 'en-GB' }: {
  series: ChartInput[]
  metric: Metric
  target: [number, number] | null
  range: RangeKey
  timeBounds: readonly [number, number]
  dayNightSchedule?: TrendDayNightSchedule
  eventTime?: string
  modeRecords?: ReportingModeRecord[]
  modeNodes?: NodeOption[]
  lithuanian?: boolean
  locale?: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { language } = useInterfaceLanguage()
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const chart = renderTrendChart(element, {
      metric,
      series,
      target,
      rangeKey: range,
      timeBounds,
      stepMinutes: rangeConfig[range].stepMinutes,
      dayNightSchedule,
      eventTime,
    })
    if (!chart) return
    const observer = new ResizeObserver(() => chart.resize())
    observer.observe(element)
    return () => { observer.disconnect(); chart.dispose() }
  }, [dayNightSchedule, eventTime, language, metric, range, series, target, timeBounds])
  return <div className="nc-trends-chart-shell">
    <div className="nc-trends-chart" ref={ref} role="img" aria-label={`${metric.label}, ${range} trend`} />
    {modeNodes.length ? <ModeTransitionMarkers records={modeRecords} nodes={modeNodes} from={timeBounds[0]} to={timeBounds[1]} lithuanian={lithuanian} locale={locale} /> : null}
  </div>
}

function MultiMetricChart({ items, range, timeBounds, dayNightSchedule, eventTime, overlay = false, modeRecords = [], modeNodes = [] }: {
  items: MetricChartInput[]
  range: RangeKey
  timeBounds: readonly [number, number]
  dayNightSchedule?: TrendDayNightSchedule
  eventTime?: string
  overlay?: boolean
  modeRecords?: ReportingModeRecord[]
  modeNodes?: NodeOption[]
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [renderFailed, setRenderFailed] = useState(false)
  const { language } = useInterfaceLanguage()
  const visibleItems = useMemo(() => items.filter(item => item.points.some(point => Number.isFinite(point.value)) || item.reference), [items])
  const overlayRight = visibleItems.length > 2 ? 174 : visibleItems.length > 1 ? 88 : 36
  useEffect(() => {
    try {
      installEChartsEngine()
    const echarts = window.echarts as {
      init?: (element: HTMLElement) => { setOption: (option: JsonRecord) => void; resize: () => void; dispose: () => void }
      getInstanceByDom?: (element: HTMLElement) => { dispose: () => void } | undefined
    } | undefined
    if (!ref.current || !visibleItems.length) return
    if (visibleItems.length === 1) {
      const item = visibleItems[0]
      const singleChart = renderTrendChart(ref.current, {
        metric: item.metric,
        series: [{ name: item.metric.label, color: item.color, points: item.points }, ...(item.reference ? [item.reference] : [])],
        target: item.target,
        rangeKey: range,
        timeBounds,
        stepMinutes: rangeConfig[range].stepMinutes,
        dayNightSchedule,
        eventTime,
      })
      if (!singleChart) return
      const singleObserver = new ResizeObserver(() => singleChart.resize())
      singleObserver.observe(ref.current)
      return () => {
        singleObserver.disconnect()
        singleChart.dispose()
      }
    }
    if (!echarts?.init) return
    echarts.getInstanceByDom?.(ref.current)?.dispose()
    const chart = echarts.init(ref.current)
    const stacked = !overlay && visibleItems.length > 2
    const formatValues = visibleItems.map(({ metric }) => createTrendNumberFormatter(metric))
    const traces = visibleItems.flatMap((item, index) => {
      const name = tx(item.metric.label)
      const sensor = { item, index, name, points: item.points, isReference: false }
      const reference = item.reference
      return reference
        ? [sensor, { item, index, name: `${name} · ${reference.name}`, points: reference.points, isReference: true }]
        : [sensor]
    }).filter(trace => trace.points.some(point => Number.isFinite(point.value)))
    const nightAreas = dayNightSchedule
      ? nightMarkAreaData(buildNightIntervals(
          timeBounds[0],
          timeBounds[1],
          dayNightSchedule,
        ))
      : []
    const axes = visibleItems.map((item, index) => {
      const values = [...item.points, ...(item.reference?.points ?? [])].flatMap(point => point.rawMaximum ? [point.value, point.rawMaximum.value] : [point.value])
      const domain = item.target ? [...values, ...item.target] : values
      const [minimum, maximum] = finiteExtent(domain) || [0, 0]
      const padding = Math.max((maximum - minimum) * .12, 10 ** -item.metric.decimals * 4)
      const axisMinimum = item.metric.key === 'batteryLevel' ? 0 : minimum - padding
      const axisMaximum = item.metric.key === 'batteryLevel' ? 100 : maximum + padding
      const domainBounds = overlay ? getTrendAxisDomain(values, item.metric, item.target) : [axisMinimum, axisMaximum] as const
      const onRight = !stacked && index > 0
      return {
        type: 'value',
        gridIndex: stacked ? index : 0,
        position: onRight ? 'right' : 'left',
        offset: onRight ? (index - 1) * 78 : 0,
        ...getTrendAxisScale(domainBounds, item.metric, stacked ? 3 : 4),
        name: `${tx(item.metric.short)} (${item.metric.unit}) · ${aggregationLabel(rangeConfig[range].stepMinutes, item.metric.key)}`,
        nameLocation: 'middle',
        nameGap: overlay ? 45 : 56,
        nameRotate: onRight ? -90 : 90,
        axisLine: { show: true, lineStyle: { color: item.color, width: 1.2 } },
        axisTick: { show: true, lineStyle: { color: item.color } },
        axisLabel: { color: item.color, fontSize: 11, fontWeight: 500, margin: 12, formatter: formatValues[index] },
        axisPointer: { label: { formatter: ({ value }: { value: number }) => formatValues[index](value) } },
        nameTextStyle: { color: item.color, fontSize: 11, fontWeight: 600 },
        splitLine: { show: index === 0 || stacked, lineStyle: { color: 'rgba(216, 219, 215, .72)', width: 1 } },
      }
    })
    const timeAxis = (index: number) => ({
      type: 'time',
      gridIndex: stacked ? index : 0,
      min: timeBounds[0],
      max: timeBounds[1],
      boundaryGap: false,
      name: !stacked || index === visibleItems.length - 1 ? `Time (${range})` : '',
      nameLocation: 'middle',
      nameGap: 34,
      axisLine: { show: true, lineStyle: { color: 'rgba(32, 37, 34, .30)', width: 1.2 } },
      axisTick: { show: !stacked || index === visibleItems.length - 1 },
      axisLabel: { show: !stacked || index === visibleItems.length - 1, color: '#5d655f', fontSize: 11, fontWeight: 500, hideOverlap: true },
      nameTextStyle: { color: '#5d655f', fontSize: 11, fontWeight: 600 },
      splitLine: { show: false },
    })
    chart.setOption({
      animation: false,
      color: traces.map(({ item }) => item.color),
      textStyle: { fontFamily: 'Inter, sans-serif', color: '#202522' },
      grid: stacked
        ? visibleItems.map((_, index) => ({ left: 88, right: 36, top: `${10 + index * 29}%`, height: '21%' }))
        : { left: 88, right: overlayRight, top: 58, bottom: 52 },
      legend: {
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
        formatter: (raw: unknown) => {
          const [first] = Array.isArray(raw) ? raw : [raw]
          const time = Number(first?.axisValue ?? first?.value?.[0])
          if (!Number.isFinite(time)) return ''
          const stamp = new Date(time).toLocaleString(language === 'lt' ? 'lt-LT' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' })
          const escape = (value: string) => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
          return [stamp, ...traces.map(({ item: { metric }, name, points, index }) => {
            const value = points.find(point => Math.max(Date.parse(point.observedAt), timeBounds[0]) === time)?.value
            return `${escape(name)}: ${Number.isFinite(value) ? `${formatValues[index](value!)} ${escape(metric.unit)}` : '—'}`
          })].join('<br>')
        },
        confine: true,
        backgroundColor: 'rgba(37, 43, 41, .97)',
        borderColor: 'rgba(255, 255, 255, .22)',
        borderWidth: 1,
        padding: [10, 12],
        textStyle: { color: '#fff', fontFamily: 'Inter, sans-serif', fontSize: 12 },
        axisPointer: { type: 'cross', label: { backgroundColor: '#252b29', color: '#fff' } },
      },
      axisPointer: stacked ? { link: [{ xAxisIndex: 'all' }] } : undefined,
      xAxis: stacked ? visibleItems.map((_, index) => timeAxis(index)) : timeAxis(0),
      yAxis: axes,
      series: traces.map(({ item, index, name, points, isReference }, traceIndex) => {
        const peak = points.find(point => point.rawMaximum)?.rawMaximum
        const rightHalf = Boolean(peak && Date.parse(peak.observedAt) >= (timeBounds[0] + timeBounds[1]) / 2)
        const targetLimits = item.target?.filter(value => !overlay || (value >= axes[index].min && value <= axes[index].max)) ?? []
        const areas = [
          ...(stacked || traceIndex === 0 ? nightAreas : []),
          ...(!overlay && item.target
            ? [[
                { yAxis: item.target[0], itemStyle: { color: `${item.color}14` }, label: { show: false } },
                { yAxis: item.target[1] },
              ]]
            : []),
        ]
        const data = withTrendGaps(points.map((point): [number, number | null] => [
          Math.max(Date.parse(point.observedAt), timeBounds[0]), Number.isFinite(point.value) ? point.value : null,
        ]), rangeConfig[range].stepMinutes, item.metric.key)
        const isolated = isolatedTrendPointIndexes(data)
        const showAllSamples = points.filter(point => Number.isFinite(point.value)).length <= 12
        return {
          name,
          type: 'line',
          xAxisIndex: stacked ? index : 0,
          yAxisIndex: index,
          showSymbol: showAllSamples || isolated.size > 0,
          symbolSize: (_value: unknown, { dataIndex }: { dataIndex: number }) => showAllSamples || isolated.has(dataIndex) ? 7 : 0,
          ...trendLineShape,
          animation: false,
          lineStyle: { width: 2, cap: 'round', join: 'round', type: isReference ? 'dashed' : 'solid' },
          emphasis: { focus: 'series' },
          tooltip: { valueFormatter: (value: unknown) => `${formatValues[index](Number(value))} ${item.metric.unit}` },
          data,
          markPoint: isReference ? undefined : maximumMarker(peak, item.metric, item.color, rightHalf),
          markArea: !isReference && areas.length ? { silent: true, data: areas } : undefined,
          markLine: !isReference && (targetLimits.length || (eventTime && (stacked || traceIndex === 0))) ? {
            silent: true,
            symbol: ['none', 'none'],
            lineStyle: { color: item.color, width: 1, type: 'dashed', opacity: .65 },
            label: {
              show: stacked,
              position: 'insideStartTop',
              color: item.color,
              fontSize: 10,
              formatter: (parameters: JsonRecord) => `${format(Number(parameters.value), item.metric)} ${item.metric.unit}`,
            },
            data: [
              ...targetLimits.map(yAxis => ({ yAxis })),
              ...(eventTime && (stacked || traceIndex === 0) ? [{ xAxis: Date.parse(eventTime), lineStyle: {color:'#a34c1a',width:2}, label:{show:index === 0, formatter:tx('Sensor event')} }] : []),
            ],
          } : undefined,
        }
      }),
    })
    const observer = new ResizeObserver(() => chart.resize())
    observer.observe(ref.current)
      return () => {
        observer.disconnect()
        chart.dispose()
      }
    } catch (error) {
      console.error('[trends-chart] multi-metric chart failed', error)
      queueMicrotask(() => setRenderFailed(true))
    }
  }, [dayNightSchedule, eventTime, language, overlay, overlayRight, range, timeBounds, visibleItems])
  if (renderFailed) return <div className="nc-trends-empty" data-state="error" role="alert"><i className="fa-solid fa-triangle-exclamation" /><strong>{tx("Chart could not be rendered")}</strong><span>{tx("Change the parameter selection or refresh to try again.")}</span></div>
  return <div className="nc-trends-chart-shell">
    <div className="nc-trends-chart nc-trends-multi-chart" ref={ref} role="img" aria-label={`${visibleItems.map((item) => item.metric.label).join(', ')}, ${range} trend`} />
    {modeNodes.length > 0 && <ModeTransitionMarkers records={modeRecords} nodes={modeNodes} from={timeBounds[0]} to={timeBounds[1]} lithuanian={language === 'lt'} locale={language === 'lt' ? 'lt-LT' : 'en-GB'} horizontalInset={{ left: 88, right: overlayRight }} />}
  </div>
}

export default function TrendsWorkspace() {
  const { search } = useLocation()
  const focusedId = new URLSearchParams(search).get('node')?.toLowerCase() || ''
  return <TrendWorkspaceView key={search} focusedId={focusedId} />
}

function TrendWorkspaceView({ focusedId }: { focusedId: string }) {
  const [inventoryLoaded, setInventoryLoaded] = useState(false)
  const location = useLocation()
  const navigate = useNavigate()
  const { language } = useInterfaceLanguage()
  const lithuanian = language === 'lt'
  const locale = lithuanian ? 'lt-LT' : 'en-GB'
  const dashboardState = useDashboardState()
  const query = new URLSearchParams(location.search)
  const linkedArea = query.get('area') || ''
  const linkedSection = query.get('section') || ''
  const linkedMetric = metrics.find(item => item.key === query.get('metric'))?.key
  const linkedRange = (Object.keys(rangeConfig) as RangeKey[]).find(key => key === query.get('range'))
  const [stored] = useState(() => loadStoredSelection())
  const [sections, setSections] = useState<Section[]>([])
  const [nodes, setNodes] = useState<NodeOption[]>([])
  const [profiles, setProfiles] = useState<JsonRecord[]>([])
  const [areaId, setAreaId] = useState(String(linkedArea || dashboardState.context.areaId || stored.areaId || ''))
  const [sectionId, setSectionId] = useState(String(linkedSection || (!linkedArea && (dashboardState.context.sectionId || stored.sectionId)) || ''))
  const [metricKey, setMetricKey] = useState(String(linkedMetric || stored.metricKey || 'airTemp'))
  const [secondaryMetricKeys, setSecondaryMetricKeys] = useState<string[]>(
    !linkedMetric && Array.isArray(stored.secondaryMetricKeys) ? stored.secondaryMetricKeys.map(String).slice(0, 2) : [],
  )
  const [range, setRange] = useState<RangeKey>(linkedRange || (['24h', '7d', '14d', '30d'].includes(stored.range) ? stored.range : '24h'))
  const [scope, setScope] = useState<TrendScope>(Boolean(focusedId) || (!linkedMetric && stored.scope === 'nodes') ? 'nodes' : 'section')
  const [recentSectionIds, setRecentSectionIds] = useState<string[]>(Array.isArray(stored.recentSectionIds) ? stored.recentSectionIds.map(String).slice(0, 5) : [])
  const [compare, setCompare] = useState(false)
  const [comparisonIds, setComparisonIds] = useState<string[]>([])
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>(
    focusedId ? [focusedId] : !linkedMetric && Array.isArray(stored.selectedNodeIds) ? stored.selectedNodeIds.map(String).slice(0, 5) : [],
  )
  const [showSectionAggregate, setShowSectionAggregate] = useState(!focusedId && stored.showSectionAggregate !== false)
  const nodeSelectRef = useRef<HTMLDetailsElement>(null)
  const [nodeMenuOpen, setNodeMenuOpen] = useState(false)
  const [nodeQuery, setNodeQuery] = useState('')
  const sectionMetric = useRef<string | null>(null)
  const [trendNodeMap, setTrendNodeMap] = useState<TrendNodeMapState>({ areaId: '', status: 'empty', configured: false, ratio: 1.8, nodes: [], objects: [], error: '' })
  const trendNodeMapAreaRef = useRef('')
  const [nodeSeries, setNodeSeries] = useState<Record<string, ChartInput[]>>({})
  const [nodeHistoryLoading, setNodeHistoryLoading] = useState(false)
  const [nodeHistoryError, setNodeHistoryError] = useState('')
  const [points, setPoints] = useState<Point[]>([])
  const [metricHistories, setMetricHistories] = useState<Record<string, Point[]>>({})
  const [metricAggregations, setMetricAggregations] = useState<Record<string, string>>({})
  const [comparison, setComparison] = useState<ChartInput[]>([])
  const [comparisonStatus, setComparisonStatus] = useState<LoadState>('empty')
  const [comparisonError, setComparisonError] = useState('')
  const [analytics, setAnalytics] = useState<JsonRecord | null>(null)
  const [status, setStatus] = useState<LoadState>('loading')
  const [error, setError] = useState('')
  const [refreshToken, setRefreshToken] = useState(0)
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [exportRange, setExportRange] = useState<RangeKey>(range)
  const [exportResolution, setExportResolution] = useState<ExportResolution>(defaultExportResolution)
  const [exportFormat, setExportFormat] = useState<'xlsx' | 'csv'>('xlsx')
  const [exportDiagnostics, setExportDiagnostics] = useState(false)
  const [exportMetricKeys, setExportMetricKeys] = useState<string[]>(() => metrics.map((metric) => metric.key))
  const [exportNodeIds, setExportNodeIds] = useState<string[]>([])
  const [exportSectionScope, setExportSectionScope] = useState('')
  const [exportMap, setExportMap] = useState<ExportMapState>({ status: 'empty', configured: false, ratio: 1.8, nodes: [], objects: [], error: '' })
  const [exportBusy, setExportBusy] = useState(false)
  const [exportError, setExportError] = useState('')
  const exportTrigger = useRef<HTMLButtonElement>(null)
  const exportDialog = useRef<HTMLDialogElement>(null)
  const chartCard = useRef<HTMLElement>(null)
  const exportSelection = useRef<{ nodeIds: string[] | null; sectionIds: string[]; metrics: string[] }>({nodeIds: null, sectionIds: [], metrics: []})

  useEffect(() => {
    if (!exportOpen || !exportDialog.current) return
    const dialog = exportDialog.current
    const trigger = exportTrigger.current
    dialog.showModal()
    return () => {
      dialog.close()
      trigger?.focus()
    }
  }, [exportOpen])

  const focusedNode = focusedId ? nodes.find(node => node.devEui === focusedId) : undefined
  const nodeChartsLabel = lithuanian ? 'Jutiklio grafikai' : 'Node charts'
  const selectedSection = focusedId ? sections.find(section => section.id === focusedNode?.sectionId) : sections.find((section) => section.id === sectionId)
    || sections.find((section) => section.areaId === areaId)
    || sections[0]
  const selectedMetric = metrics.find((metric) => metric.key === metricKey) || metrics[0]
  const activeMetricKeys = useMemo(
    () => compare ? [metricKey] : [metricKey, ...secondaryMetricKeys.filter((key) => key !== metricKey)].slice(0, 3),
    [compare, metricKey, secondaryMetricKeys],
  )
  const metricSelectionKey = activeMetricKeys.join(',')
  const areas = useMemo(() => [...new Map(sections.map((section) => [section.areaId, section.areaName])).entries()], [sections])
  const areaIdExists = areas.some(([id]) => id === areaId)
  const displayedAreaId = selectedSection?.areaId || (areaIdExists ? areaId : areas[0]?.[0] || '')
  const displayedAreaSections = sections.filter((section) => section.areaId === displayedAreaId)
  const displayedSectionId = selectedSection?.id || displayedAreaSections[0]?.id || ''
  const historyAreaId = selectedSection?.areaId || ''
  const [movedInventory, setMovedInventory] = useState<{ areaId: string; range: RangeKey; nodes: MovedNode[] } | null>(null)
  const movedNodes = movedInventory?.areaId === historyAreaId && movedInventory.range === range ? movedInventory.nodes : null
  useEffect(() => {
    if (!historyAreaId) return
    let active = true
    const to = new Date()
    const from = new Date(to.getTime() - rangeConfig[range].hours * 3600000)
    neurocropApi.getHistoryMovedNodes({ areaId: historyAreaId, from: from.toISOString(), to: to.toISOString() })
      .then(payload => {
        if (active) setMovedInventory({ areaId: historyAreaId, range, nodes: (payload as { nodes: MovedNode[] }).nodes })
      }).catch(() => {
        if (active) setMovedInventory({ areaId: historyAreaId, range, nodes: [] })
      })
    return () => { active = false }
  }, [historyAreaId, range, refreshToken])
  const sectionNodes = useMemo(() => {
    const byId = new Map(nodes.filter(node => node.sectionId === selectedSection?.id).map(node => [node.devEui, node]))
    movedNodes?.filter(node => node.sectionId === selectedSection?.id).forEach(node => {
      if (!byId.has(node.devEui)) byId.set(node.devEui, { ...node, transportStatus: 'historical' })
    })
    return [...byId.values()]
  }, [nodes, movedNodes, selectedSection?.id])
  const historicalMetrics = useMemo(() => {
    const bySection = new Map<string, Set<string>>()
    for (const node of movedNodes || []) {
      const keys = bySection.get(node.sectionId) || new Set<string>()
      node.metrics.forEach(key => keys.add(key))
      bySection.set(node.sectionId, keys)
    }
    return bySection
  }, [movedNodes])
  const chartNodes = sectionNodes.filter(node => node.transportStatus !== 'historical')
  const trendMapSectionNodes = useMemo(
    () => trendNodeMap.nodes.filter((node) => node.positioned && node.sectionId === selectedSection?.id),
    [selectedSection?.id, trendNodeMap.nodes],
  )
  const sectionNodeKey = sectionNodes.map((node) => node.devEui).join(',')
  const filteredNodes = sectionNodes.filter(node =>
    `${node.name} ${node.devEui}`.toLowerCase().includes(nodeQuery.trim().toLowerCase()))
  const contextRetry = focusedId && !inventoryLoaded ? refreshToken : 0
  const historySectionId = selectedSection?.id || ''
  const historyWindow = useMemo(() => createHistoryWindow(historySectionId, range, refreshToken), [historySectionId, range, refreshToken])
  const selectedHistoryNodes = scope === 'nodes'
    ? sectionNodes.filter(node => selectedNodeIds.includes(node.devEui)).map(node => node.devEui).sort().join(',')
    : ''
  const [nodeMetricHistory, setNodeMetricHistory] = useState<{ window: typeof historyWindow; nodes: string; keys: string[] | null } | null>(null)
  useEffect(() => {
    if (!historyWindow.sectionId || !selectedHistoryNodes) return
    let active = true
    neurocropApi.getNodeHistoryMetrics({ sectionId: historyWindow.sectionId, devEuis: selectedHistoryNodes, ...historyWindow.params })
      .then((payload) => {
        if (!active) return
        const reported = (payload as JsonRecord).metrics
        const keys = Array.isArray(reported) ? reported : null
        setNodeMetricHistory({ window: historyWindow, nodes: selectedHistoryNodes, keys })
        const firstMeasured = metrics.find(metric => keys?.includes(metric.key))
        if (firstMeasured && keys) {
          setMetricKey(current => keys.includes(current) ? current : firstMeasured.key)
          setSecondaryMetricKeys(current => current.filter(key => keys.includes(key)))
        }
      })
      .catch(() => {
        if (active) setNodeMetricHistory({ window: historyWindow, nodes: selectedHistoryNodes, keys: null })
      })
    return () => { active = false }
  }, [historyWindow, selectedHistoryNodes])
  const nodeMetricsReady = nodeMetricHistory?.window === historyWindow && nodeMetricHistory.nodes === selectedHistoryNodes
  const nodeMetricKeys = nodeMetricsReady ? nodeMetricHistory.keys : undefined

  const [ecHistory, setEcHistory] = useState<{ window: typeof historyWindow; measured: boolean } | null>(null)
  useEffect(() => {
    if (!historyWindow.sectionId || scope === 'nodes') return
    let active = true
    // A probe excluded from crop scoring may still have measured history.
    historyWindow.load('soilEc')
      .then(payload => {
        if (active) setEcHistory({ window: historyWindow, measured: historyPoints(payload as JsonRecord).some(point => Number.isFinite(point.value)) })
      })
      .catch(() => { if (active) setEcHistory({ window: historyWindow, measured: false }) })
    return () => { active = false }
  }, [historyWindow, scope])
  const ecReady = ecHistory?.window === historyWindow
  const availableMetrics = metrics.filter(metric => {
    if (scope === 'nodes') return nodeMetricKeys === null || nodeMetricKeys?.includes(metric.key)
    if (metric.key === 'soilEc') return (ecReady && ecHistory.measured) || selectedSection?.available.has('soilEc') || activeMetricKeys.includes('soilEc')
    return selectedSection?.available.has(metric.key) || historicalMetrics.get(historySectionId)?.has(metric.key)
  })
  const comparisonOptions = displayedAreaSections.filter(section =>
    section.available.has(metricKey) || historicalMetrics.get(section.id)?.has(metricKey) || (section.id === selectedSection?.id && metricKey === 'soilEc' && !!ecHistory?.measured))
  const rootMetrics = rootPreset.filter(key => availableMetrics.some(metric => metric.key === key)
    && (scope === 'nodes' || key !== 'soilEc' || (ecReady && ecHistory.measured) || selectedSection?.measured.has('soilEc')))
  const climateMetrics = climatePreset.filter(key => availableMetrics.some(metric => metric.key === key))
  const exportAvailableMetricKeys = useMemo(() => {
    const available = new Set<string>()
    if (exportMap.status === 'ready') {
      exportMap.nodes.filter((node) => exportNodeIds.includes(node.devEui)).forEach((node) => node.metrics.forEach((key) => available.add(key)))
    } else if (selectedSection) {
      selectedSection.measured.forEach((key) => available.add(key))
    }
    return metrics.map((metric) => metric.key).filter((key) => available.has(key))
  }, [exportMap, exportNodeIds, selectedSection])
  const exportAvailableMetricKeySet = useMemo(() => new Set(exportAvailableMetricKeys), [exportAvailableMetricKeys])
  const target = profileRange(profiles, selectedSection?.profileId || '', selectedMetric.key)
  const dayNightSchedule = useMemo(
    () => profileDayNightSchedule(profiles, selectedSection?.profileId || ''),
    [profiles, selectedSection?.profileId],
  )
  const comparisonTarget = useMemo(() => {
    if (!compare || comparisonIds.length < 2) return null
    const ranges = comparisonIds.map((id) => {
      const section = sections.find((item) => item.id === id)
      return profileRange(profiles, section?.profileId || '', metricKey)
    })
    const first = ranges[0]
    return first && ranges.every((range) => range?.[0] === first[0] && range?.[1] === first[1]) ? first : null
  }, [compare, comparisonIds, metricKey, profiles, sections])
  const comparisonDayNightSchedule = useMemo(() => {
    if (!compare || comparisonIds.length < 2) return undefined
    const schedules = comparisonIds.map((id) => {
      const section = sections.find((item) => item.id === id)
      return profileDayNightSchedule(profiles, section?.profileId || '')
    })
    const first = schedules[0]
    return first && schedules.every((schedule) => JSON.stringify(schedule) === JSON.stringify(first)) ? first : undefined
  }, [compare, comparisonIds, profiles, sections])
  const chartTarget = compare ? comparisonTarget : target
  const chartDayNightSchedule = compare ? comparisonDayNightSchedule : dayNightSchedule

  useEffect(() => {
    function closeNodeMenuOnOutsidePointerDown(event: PointerEvent) {
      const nodeSelect = nodeSelectRef.current
      if (nodeSelect?.open && !nodeSelect.contains(event.target as Node)) nodeSelect.open = false
    }
    document.addEventListener('pointerdown', closeNodeMenuOnOutsidePointerDown, true)
    return () => document.removeEventListener('pointerdown', closeNodeMenuOnOutsidePointerDown, true)
  }, [])

  useEffect(() => {
    const requestedAreaId = selectedSection?.areaId || ''
    if (!nodeMenuOpen || !requestedAreaId || trendNodeMapAreaRef.current === requestedAreaId) return
    let active = true
    trendNodeMapAreaRef.current = requestedAreaId
    queueMicrotask(() => {
      if (active) setTrendNodeMap({ areaId: requestedAreaId, status: 'loading', configured: false, ratio: 1.8, nodes: [], objects: [], error: '' })
    })
    neurocropApi.getGreenhouseMap(requestedAreaId).then((payload) => {
      if (!active) return
      const normalized = normalizeExportMap(payload as JsonRecord)
      setTrendNodeMap({ areaId: requestedAreaId, ...normalized, status: 'ready', error: '' })
    }).catch((reason) => {
      if (!active) return
      if (trendNodeMapAreaRef.current === requestedAreaId) trendNodeMapAreaRef.current = ''
      setTrendNodeMap({ areaId: requestedAreaId, status: 'error', configured: false, ratio: 1.8, nodes: [], objects: [], error: reason instanceof Error ? reason.message : 'Area map could not be loaded.' })
    })
    return () => { active = false }
  }, [nodeMenuOpen, selectedSection?.areaId])

  useEffect(() => {
    let active = true
    function applyWorkspaceContext(nextSections: Section[], nextProfiles?: JsonRecord[], requestedAreaId = '', requestedSectionId = '') {
      if (!active || !nextSections.length) return
      setSections(nextSections)
      if (nextProfiles) setProfiles(nextProfiles)
      const initialSection = nextSections.find((section) => section.id === requestedSectionId)
        || nextSections.find((section) => section.id === sectionId)
        || nextSections.find((section) => section.areaId === requestedAreaId)
        || nextSections.find((section) => section.areaId === areaId)
        || nextSections[0]
      setAreaId(initialSection.areaId)
      setSectionId(initialSection.id)
      if (scope === 'section' && !linkedMetric && metricKey !== 'soilEc' && !initialSection.available.has(metricKey)) {
        setMetricKey(metrics.find((metric) => initialSection.available.has(metric.key))?.key || 'airTemp')
      }
      setSecondaryMetricKeys((current) => current.filter((key) => key === 'soilEc' || initialSection.available.has(key)).slice(0, 2))
    }
    async function hydrateContext() {
      try {
        const [dashboardResult, areaResult, sectionResult, profileResult, nodeResult] = await Promise.allSettled([
          neurocropApi.getDashboard(),
          neurocropApi.getAreas(),
          neurocropApi.getSections(),
          neurocropApi.getCropProfiles(),
          neurocropApi.getNodes(),
        ])
        if (!active) return
        if (dashboardResult.status === 'rejected' && sectionResult.status === 'rejected') throw dashboardResult.reason
        const dashboardPayload = dashboardResult.status === 'fulfilled' ? dashboardResult.value as JsonRecord : {}
        const areaPayload = areaResult.status === 'fulfilled' ? areaResult.value as JsonRecord : {}
        const sectionPayload = sectionResult.status === 'fulfilled' ? sectionResult.value as JsonRecord : {}
        const profilePayload = profileResult.status === 'fulfilled' ? profileResult.value as JsonRecord : {}
        const nextSections = sectionList(dashboardPayload, areaPayload, sectionPayload)
        const nextProfiles = arrays(profilePayload, ['profiles', 'items'])
        const nodePayload = nodeResult.status === 'fulfilled' ? nodeResult.value as JsonRecord : {}
        if (focusedId && nodeResult.status === 'rejected') throw nodeResult.reason
        const nextNodes=nodeList(nodePayload)
        const assignedScopes=new Set(nextNodes.map(node=>node.sectionId))
        // Newly provisioned Area scopes can be empty while an optional group holds the Nodes.
        // Prefer an assigned scope for automatic selection; explicit selections still win.
        const preferredSections=[...nextSections].sort((left,right)=>Number(assignedScopes.has(right.id))-Number(assignedScopes.has(left.id)))
        applyWorkspaceContext(preferredSections, nextProfiles, linkedArea, nextNodes.find(node => node.devEui === focusedId)?.sectionId || linkedSection)
        setInventoryLoaded(true)
        setError('')
        setNodes(nextNodes)
      } catch (reason) {
        if (!active) return
        setError(reason instanceof Error ? reason.message : 'Workspace context could not be loaded.')
        setStatus('error')
      }
    }
    void hydrateContext()
    return () => {
      active = false
    }
    // A connectivity transition safely retries the context load. The previous
    // request is ignored after cleanup, so a recovery cannot get lost while an
    // older request is still settling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dashboardState.connected, contextRetry, focusedId])

  useEffect(() => {
    if (!exportOpen || !selectedSection) return
    let active = true
    const to = new Date()
    const from = new Date(to.getTime() - rangeConfig[exportRange].hours * 3600000)
    Promise.all([
      neurocropApi.getGreenhouseMap(selectedSection.areaId),
      neurocropApi.getHistoryMovedNodes({ areaId: selectedSection.areaId, from: from.toISOString(), to: to.toISOString() }),
    ]).then(([payload, inventory]) => {
      if (!active) return
      const normalized = normalizeExportMap(payload as JsonRecord)
      const byId = new Map(normalized.nodes.map(node => [node.devEui, node]))
      for (const sensor of (inventory as { nodes: MovedNode[] }).nodes) {
        const node = byId.get(sensor.devEui)
        if (node) {
          node.historicalSectionIds = [...new Set([...(node.historicalSectionIds || []), sensor.sectionId])]
          sensor.metrics.forEach(key => node.metrics.add(key))
        } else {
          byId.set(sensor.devEui, {
            devEui: sensor.devEui, name: sensor.name, sectionId: sensor.sectionId, sectionName: sensor.sectionName || '',
            status: 'historical', left: 0, top: 0, positioned: false, metrics: new Set(sensor.metrics),
          })
        }
      }
      normalized.nodes = [...byId.values()]
      const selection = exportSelection.current
      const initialNodeIds = normalized.nodes.filter((node) => selection.nodeIds
        ? selection.nodeIds.includes(node.devEui) : selection.sectionIds.some(id => exportNodeInSection(node, id))).map((node) => node.devEui)
      const initialMetrics = new Set<string>()
      normalized.nodes.filter((node) => initialNodeIds.includes(node.devEui)).forEach((node) => node.metrics.forEach((key) => initialMetrics.add(key)))
      setExportMap({ ...normalized, status: 'ready', error: '' })
      setExportNodeIds(initialNodeIds)
      setExportMetricKeys(selection.metrics.filter(key => initialMetrics.has(key)))
    }).catch((reason) => {
      if (!active) return
      setExportMap({ status: 'error', configured: false, ratio: 1.8, nodes: [], objects: [], error: reason instanceof Error ? reason.message : 'Area map could not be loaded.' })
      setExportNodeIds([])
      setExportMetricKeys([])
    })
    return () => { active = false }
  }, [exportOpen, selectedSection, exportRange])

  useEffect(() => {
    if (focusedId || linkedArea || linkedSection) return
    const nextAreaId = dashboardState.context.areaId
    const nextSectionId = dashboardState.context.sectionId
    if (!nextAreaId && !nextSectionId) return
    const next = resolveTrendContext(sections, nextAreaId, nextSectionId, nextAreaId, nextSectionId)
    queueMicrotask(() => {
      setAreaId((current) => current === next.areaId ? current : next.areaId)
      setSectionId((current) => current === next.sectionId ? current : next.sectionId)
    })
  }, [dashboardState.context.areaId, dashboardState.context.sectionId, sections, focusedId, linkedArea, linkedSection])

  useEffect(() => {
    if (!focusedId && location.pathname === '/history' && (areaId || sectionId)) {
      setDashboardContext({ areaId, sectionId })
    }
  }, [areaId, location.pathname, sectionId, focusedId])

  useEffect(() => {
    if (!sections.length) return
    const exactSection = sections.find((section) => section.id === sectionId && section.areaId === areaId)
    if (exactSection) return
    const validSection = sections.find((section) => section.areaId === areaId) || sections[0]
    queueMicrotask(() => {
      setAreaId(validSection.areaId)
      setSectionId(validSection.id)
    })
  }, [areaId, sectionId, sections])

  useEffect(() => {
    const intent = dashboardState.trendIntent
    if (focusedId || linkedMetric || !intent) return
    queueMicrotask(() => {
      if (intent.areaId) setAreaId(String(intent.areaId))
      if (intent.sectionId) setSectionId(String(intent.sectionId))
      if (intent.metricKey) setMetricKey(String(intent.metricKey))
      consumeTrendIntent()
    })
  }, [dashboardState.trendIntent, focusedId, linkedMetric])

  useEffect(() => {
    if (!selectedSection) {
      queueMicrotask(() => {
        setPoints([])
        setMetricHistories({})
        setMetricAggregations({})
        setAnalytics(null)
        setStatus('empty')
        setUpdatedAt(null)
      })
      return
    }
    const requestedMetricKeys = activeMetricKeys
    let active = true
    queueMicrotask(() => {
      if (!active) return
      setStatus('loading')
      setError('')
      setComparison([])
      setAnalytics(null)
    })
    const historiesPromise = Promise.all(
      (focusedId ? [] : requestedMetricKeys).map((key) => historyWindow.load(key).then((payload) => {
        const response = payload as JsonRecord
        return [key, {
          points: historyPoints(response),
          aggregation: text(response.aggregation),
        }] as const
      })),
    )
    historiesPromise.then((histories) => {
      if (!active) return
      const nextHistories = Object.fromEntries(histories.map(([key, history]) => [key, history.points]))
      const nextAggregations = Object.fromEntries(histories.map(([key, history]) => [key, history.aggregation]))
      const nextPoints = nextHistories[metricKey] || []
      setMetricHistories(nextHistories)
      setMetricAggregations(nextAggregations)
      setPoints(nextPoints)
      setStatus(requestedMetricKeys.some((key) => nextHistories[key]?.some(point => Number.isFinite(point.value))) ? 'ready' : 'empty')
      setUpdatedAt(new Date())
    }).catch((reason) => {
      if (!active) return
      setPoints([])
      setMetricHistories({})
      setMetricAggregations({})
      setAnalytics(null)
      setError(reason instanceof Error ? reason.message : 'Trend data could not be loaded.')
      setStatus('error')
    })
    neurocropApi.getSectionAnalytics({
      sectionId: selectedSection.id,
      metric: metricKey,
      ...historyWindow.params,
      includeReportingModes: scope === 'nodes' && selectedNodeIds.length > 0 ? 'true' : undefined,
    }).then((analyticsPayload) => {
      if (active) setAnalytics(analyticsPayload as JsonRecord)
    }).catch(() => {
      if (active) setAnalytics(null)
    })
    return () => { active = false }
  // metricSelectionKey intentionally represents the complete ordered metric selection.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compare, metricKey, metricSelectionKey, historyWindow, focusedId, scope, selectedSection, selectedNodeIds.length])

  useEffect(() => {
    if (focusedId || !selectedSection) return
    try {
      localStorage.setItem(storageKey, JSON.stringify({
        areaId: selectedSection.areaId,
        sectionId: selectedSection.id,
        metricKey,
        range,
        scope,
        recentSectionIds,
        secondaryMetricKeys,
        selectedNodeIds,
        showSectionAggregate,
      }))
    } catch {
      // A full or disabled browser store must not interrupt the active chart.
    }
  }, [metricKey, range, recentSectionIds, scope, secondaryMetricKeys, selectedNodeIds, selectedSection, showSectionAggregate, focusedId])

  useEffect(() => {
    if (!compare || !selectedSection || comparisonIds.length < 2) {
      queueMicrotask(() => {
        setComparison([])
        setComparisonStatus('empty')
        setComparisonError('')
      })
      return
    }
    let active = true
    queueMicrotask(() => {
      if (!active) return
      setComparison([])
      setComparisonStatus('loading')
      setComparisonError('')
    })
    neurocropApi.getSiteComparison({
      areaId: selectedSection.areaId,
      metric: metricKey,
      sectionIds: comparisonIds.join(','),
      includeMaximum: 'true',
      ...historyWindow.params,
    }).then((payload) => {
      if (!active) return
      const series = arrays(payload as JsonRecord, ['series']).map((item, index) => ({
        name: String(item.sectionName || item.name || `Section ${index + 1}`),
        points: historyPoints({ points: item.points }),
        color: chartColors[index % chartColors.length],
      }))
      setComparison(series)
      setComparisonStatus(series.filter((item) => item.points.some(point => Number.isFinite(point.value))).length >= 2 ? 'ready' : 'empty')
      setUpdatedAt(new Date())
    }).catch((reason) => {
      if (!active) return
      setComparison([])
      setComparisonStatus('error')
      setComparisonError(reason instanceof Error ? reason.message : 'Section comparison could not be loaded.')
    })
    return () => { active = false }
  }, [compare, comparisonIds, metricKey, historyWindow, selectedSection])

  useEffect(() => {
    if (!compare || !selectedSection) return
    const eligible = sections.filter((section) => section.areaId === selectedSection.areaId && (section.available.has(metricKey) || historicalMetrics.get(section.id)?.has(metricKey) || (section.id === selectedSection.id && metricKey === 'soilEc')))
    let active = true
    queueMicrotask(() => {
      if (!active) return
      setComparisonIds((current) => {
        const valid = current.filter((id) => eligible.some((section) => section.id === id))
        return valid.includes(selectedSection.id)
          ? valid.slice(0, 6)
          : [selectedSection.id, ...valid].slice(0, 6)
      })
    })
    return () => { active = false }
  }, [compare, metricKey, sections, selectedSection, historicalMetrics])

  useEffect(() => {
    if (scope !== 'nodes') {
      queueMicrotask(() => {
        setNodeSeries({})
        setNodeHistoryLoading(false)
        setNodeHistoryError('')
      })
      return
    }
    if (focusedId) return
    const eligibleIds = sectionNodes.map((node) => node.devEui)
    queueMicrotask(() => {
      setCompare(false)
      setSelectedNodeIds((current) => {
        const valid = current.filter((id) => eligibleIds.includes(id)).slice(0, 5)
        return valid
      })
    })
  // sectionNodes is represented by its stable identity list to avoid resetting selection on unrelated renders.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, sectionNodeKey, selectedSection?.id])

  useEffect(() => {
    if (scope === 'nodes' && !selectedNodeIds.length) {
      queueMicrotask(() => {
        setScope('section')
        setShowSectionAggregate(true)
      })
    }
  }, [scope, selectedNodeIds.length])

  useEffect(() => {
    if (scope !== 'nodes' || !selectedSection || !selectedNodeIds.length) {
      queueMicrotask(() => {
        setNodeSeries({})
        setNodeHistoryLoading(false)
        setNodeHistoryError('')
      })
      return
    }
    const selectedNodes = sectionNodes.filter((node) => selectedNodeIds.includes(node.devEui)).slice(0, 5)
    let active = true
    queueMicrotask(() => {
      if (!active) return
      setNodeHistoryLoading(true)
      setNodeHistoryError('')
    })
    const loadNodeSeries = (key: string) => Promise.all(selectedNodes.map((node, index) => historyWindow.load(key, node.devEui).then((payload) => {
      const response = payload as JsonRecord
      const responseDevEui = text(response.devEui).trim().toLowerCase()
      const aggregation = text(response.aggregation)
      if (responseDevEui !== node.devEui || !aggregation.startsWith('node_')) {
        throw new Error('The API returned Section history instead of Node history.')
      }
      const measurementContext = response.measurementContext as JsonRecord | undefined
      const targetName = text(measurementContext?.targetName || measurementContext?.target_name).trim()
      const targetType = text(measurementContext?.targetType || measurementContext?.target_type).trim()
      const isPointTarget = text(measurementContext?.spatialScope || measurementContext?.spatial_scope) === 'point'
      const seriesName = isPointTarget
        ? `${targetName || targetType || 'Monitored target'} · ${node.name}`
        : node.name
      return {
        series: {
          name: seriesName,
          points: historyPoints(response),
          color: chartColors[(index + 1) % chartColors.length],
        },
        failed: false,
      }
    }).catch(() => ({
      series: {
        name: node.name,
        points: [],
        color: chartColors[(index + 1) % chartColors.length],
      },
      failed: true,
    }))))
    Promise.all(activeMetricKeys.map(async (key) => [key, await loadNodeSeries(key)] as const)).then((results) => {
      if (!active) return
      setNodeSeries(Object.fromEntries(results.map(([key, series]) => [
        key, series.filter((result) => !result.failed).map((result) => result.series),
      ])))
      setNodeHistoryError(results.some(([, series]) => series.some((result) => result.failed))
        ? 'Node history is unavailable because the API has not applied the Node filter.'
        : '')
      setNodeHistoryLoading(false)
    })
    return () => { active = false }
  }, [activeMetricKeys, historyWindow, scope, sectionNodes, selectedNodeIds, selectedSection])

  const values = points.map((point) => point.value).filter(Number.isFinite)
  const current = values.at(-1) ?? null
  const first = values[0] ?? null
  const delta = values.length > 1 && current !== null && first !== null ? current - first : null
  const valueExtent = finiteExtent(values)
  const minimum = valueExtent?.[0] ?? null
  const maximum = valueExtent?.[1] ?? null
  const summary = trendSummary(points, target, selectedMetric)
  const timeInTarget = analytics?.timeInTarget || {}
  const expectedMinutes = number(timeInTarget.expectedMinutes) || 0
  const optimalMinutes = number(timeInTarget.optimal) || 0
  const coveredMinutes = number(timeInTarget.coveredMinutes) || 0
  const targetPct = target && expectedMinutes
    ? Math.min(100, Math.max(0, Math.round(optimalMinutes / expectedMinutes * 100)))
    : null
  const coveragePct = expectedMinutes ? Math.min(100, Math.round(coveredMinutes / expectedMinutes * 100)) : null
  const outsidePct = target && expectedMinutes ? Math.max(0, Math.round((coveredMinutes - optimalMinutes) / expectedMinutes * 100)) : null
  const recentPoint = [...points].reverse().find(point => Number.isFinite(point.value))
  const chartInterval = aggregationLabel(rangeConfig[range].stepMinutes, metricKey)
  const showSingleSectionAnalysis = scope === 'section' && !compare && activeMetricKeys.length === 1
  const showMeasuredConclusion = showSingleSectionAnalysis && Boolean(target) && points.length >= 6 && coveragePct !== null && coveragePct >= 50
  const matchingEvents = compare ? [] : Array.isArray(analytics?.events) ? analytics.events.filter((event: JsonRecord) =>
    scope !== 'nodes' || selectedNodeIds.includes(text(event.devEui || event.dev_eui).toLowerCase())) : []
  const events = matchingEvents.slice(-6).reverse()
  const [selectedEvent, setSelectedEvent] = useState<{ at: string; chart: string } | null>(null)
  const eventChart = JSON.stringify([selectedSection?.id, metricSelectionKey, range, refreshToken, scope, compare, selectedNodeIds])
  const eventTime = selectedEvent?.chart === eventChart ? selectedEvent.at : undefined
  const reportingModes = reportingModeRecords(analytics)
  const selectedModeNodes = sectionNodes.filter((node) => selectedNodeIds.includes(node.devEui)).slice(0, 5)
  const reportingModeFrom = text(analytics?.from)
  const reportingModeTo = text(analytics?.to)
  const eventNodeNames = new Map(sectionNodes.map((node) => [node.devEui.toLowerCase(), node.name]))
  const selectedAggregationKey = sectionAggregationLabel(metricAggregations[metricKey])
  const selectedAggregationLabel = tx(selectedAggregationKey)
  const sectionSeries = { name: `${selectedSection?.name || 'Selected section'} · ${selectedAggregationLabel}`, points, color: chartColors[0] }
  const nodeCharts = activeMetricKeys.map((key) => {
    const metric = metrics.find(item => item.key === key) || selectedMetric
    const aggregation = tx(sectionAggregationLabel(metricAggregations[key]))
    const aggregate = { name: `${selectedSection?.name || 'Selected section'} · ${aggregation}`, points: metricHistories[key] || [], color: chartColors[0] }
    const sensors = nodeSeries[key] || []
    const series = showSectionAggregate ? [aggregate, ...sensors] : sensors
    return { metric, series, target: profileRange(profiles, selectedSection?.profileId || '', key),
      hasData: series.some(item => item.points.some(point => Number.isFinite(point.value))) }
  })
  const singleNodeView = scope === 'nodes' && selectedNodeIds.length === 1
  const singleNodeCharts = useMemo(() => singleNodeView ? activeMetricKeys.map((key, index) => {
    const sectionPoints = metricHistories[key] || []
    const color = chartColors[index + 1]
    return {
      metric: metrics.find(item => item.key === key) || metrics[0],
      points: nodeSeries[key]?.[0]?.points || [],
      color,
      target: profileRange(profiles, selectedSection?.profileId || '', key),
      reference: !focusedId && showSectionAggregate && sectionPoints.some(point => Number.isFinite(point.value))
        ? { name: tx(sectionAggregationLabel(metricAggregations[key])), color, points: sectionPoints }
        : undefined,
    }
  }) : [], [activeMetricKeys, focusedId, metricAggregations, metricHistories, nodeSeries, profiles, selectedSection?.profileId, showSectionAggregate, singleNodeView])
  const chartSeries = compare && comparison.length > 1 ? comparison : [sectionSeries]
  const chartHasData = nodeCharts.some(chart => chart.hasData)
  const chartStatus: LoadState = scope === 'nodes'
    ? status === 'loading' || nodeHistoryLoading
      ? 'loading'
      : chartHasData
        ? 'ready'
        : nodeHistoryError ? 'error' : 'empty'
    : compare ? comparisonStatus : status
  const chartError = compare ? comparisonError : scope === 'nodes' ? nodeHistoryError : error
  const chartEmptyTitle = !selectedSection
    ? tx("Select an Area and Section")
    : chartStatus === 'loading'
      ? tx("Loading measured history")
      : chartStatus === 'error'
        ? tx("History could not be loaded")
        : compare
          ? tx("Select at least two Sections with measured history")
          : scope === 'nodes'
            ? tx("No measurements for the selected Nodes and parameter")
            : tx("Not enough measurements yet")
  const chartEmptyDetail = !selectedSection
    ? tx("Trend data is shown only for an explicitly selected Section.")
    : chartError || (compare
      ? tx("At least two Sections need measured points in this period.")
      : scope === 'nodes'
        ? tx("Choose different Nodes, parameter, or period.")
        : tx("No measurements in the selected period."))
  const metricChartItems = useMemo(() => activeMetricKeys.map((key, index) => {
    const metric = metrics.find((item) => item.key === key) || metrics[0]
    return {
      metric,
      points: metricHistories[key] || [],
      color: chartColors[index % chartColors.length],
      target: profileRange(profiles, selectedSection?.profileId || '', key),
    }
  }), [activeMetricKeys, metricHistories, profiles, selectedSection?.profileId])
  function activateSection(section: Section, remember: boolean) {
    if (section.id === selectedSection?.id) return
    sectionMetric.current = null
    const nextMetricKey = metricKey === 'soilEc' || section.available.has(metricKey)
      ? metricKey
      : metrics.find((metric) => section.available.has(metric.key))?.key || metricKey
    setAreaId(section.areaId)
    setSectionId(section.id)
    setDashboardContext({ areaId: section.areaId, sectionId: section.id })
    if (remember) setRecentSectionIds((current) => [section.id, ...current.filter((id) => id !== section.id)].slice(0, 5))
    if (nextMetricKey !== metricKey) setMetricKey(nextMetricKey)
    setSecondaryMetricKeys((current) => current.filter((key) => (key === 'soilEc' || section.available.has(key)) && key !== nextMetricKey).slice(0, 2))
    setSelectedNodeIds([])
    setNodeQuery('')
    setShowSectionAggregate(true)
    setScope('section')
    setCompare(false)
    setComparison([])
    setComparisonStatus('empty')
    setComparisonError('')
    setComparisonIds([])
    setNodeSeries({})
    setPoints([])
    setMetricHistories({})
    setMetricAggregations({})
    setAnalytics(null)
    setUpdatedAt(null)
    setError('')
    setStatus('loading')
  }

  function changeArea(nextAreaId: string) {
    const firstSection = recentSectionIds.map(id => sections.find(section => section.id === id && section.areaId === nextAreaId)).find(Boolean)
      || sections.find((section) => section.areaId === nextAreaId)
    if (firstSection) activateSection(firstSection, false)
  }

  function changeSection(nextSectionId: string) {
    const section = sections.find((item) => item.id === nextSectionId)
    if (!section) return
    activateSection(section, true)
  }

  function toggleMetric(nextMetricKey: string) {
    const selectedKeys = activeMetricKeys
    if (compare) {
      setMetricKey(nextMetricKey)
      return
    }
    if (selectedKeys.includes(nextMetricKey)) {
      if (selectedKeys.length === 1) return
      const remaining = selectedKeys.filter((key) => key !== nextMetricKey)
      setMetricKey(remaining[0])
      setSecondaryMetricKeys(remaining.slice(1, 3))
      return
    }
    if (selectedKeys.length >= 3) return
    setSecondaryMetricKeys((current) => [...current.filter((key) => key !== nextMetricKey), nextMetricKey].slice(0, 2))
  }

  function applyMetricPreset(preset: string[]) {
    const available = preset.filter(key => availableMetrics.some(metric => metric.key === key)).slice(0, 3)
    if (!available.length) return
    setMetricKey(available[0])
    setSecondaryMetricKeys(available.slice(1))
  }

  function toggleComparison(id: string) {
    setComparisonIds((current) => current.includes(id)
      ? current.length > 1 ? current.filter((item) => item !== id) : current
      : [...current, id].slice(0, 6))
  }

  function showAverage() {
    setCompare(false)
    setScope('section')
    if (sectionMetric.current) setMetricKey(sectionMetric.current)
    sectionMetric.current = null
  }

  function showNodes(ids: string[]) {
    setSelectedNodeIds(ids)
    if (!ids.length) {
      showAverage()
      return
    }
    if (!compare && scope === 'section') sectionMetric.current = metricKey
    setCompare(false)
    setScope('nodes')
  }

  function showComparison() {
    if (compare) {
      showAverage()
      return
    }
    if (displayedAreaSections.length < 2) return
    if (scope === 'section') sectionMetric.current = metricKey
    setScope('section')
    setCompare(true)
    nodeSelectRef.current?.removeAttribute('open')
  }

  function toggleNode(devEui: string) {
    const next = selectedNodeIds.includes(devEui)
      ? selectedNodeIds.filter((id) => id !== devEui)
      : selectedNodeIds.length < 5 ? [...selectedNodeIds, devEui] : selectedNodeIds
    showNodes(next)
  }

  function selectAllNodes() {
    showNodes([...new Set([...selectedNodeIds, ...filteredNodes.map(node => node.devEui)])].slice(0, 5))
  }

  function clearNodes() {
    setSelectedNodeIds([])
    setShowSectionAggregate(true)
    showAverage()
  }

  function chooseExportNodes(nextIds: string[], resetMetrics = false) {
    const uniqueIds = [...new Set(nextIds.map((id) => id.toLowerCase()))]
    const available = new Set<string>()
    exportMap.nodes.filter((node) => uniqueIds.includes(node.devEui)).forEach((node) => node.metrics.forEach((key) => available.add(key)))
    const availableKeys = metrics.map((metric) => metric.key).filter((key) => available.has(key))
    if (exportSectionScope && uniqueIds.some(id => exportMap.nodes.some(node => node.devEui === id && !exportNodeInSection(node, exportSectionScope)))) {
      setExportSectionScope('')
    }
    exportSelection.current.nodeIds = uniqueIds
    setExportNodeIds(uniqueIds)
    setExportMetricKeys((current) => resetMetrics || !exportNodeIds.length ? availableKeys : current.filter((key) => available.has(key)))
  }

  function toggleExportNode(devEui: string) {
    chooseExportNodes(exportNodeIds.includes(devEui)
      ? exportNodeIds.filter((id) => id !== devEui)
      : [...exportNodeIds, devEui])
  }

  function openExport() {
    if (!selectedSection) return
    exportSelection.current = {
      nodeIds: scope === 'nodes' && (!showSectionAggregate || focusedId) ? selectedNodeIds : null,
      sectionIds: compare ? comparisonIds : [selectedSection.id],
      metrics: activeMetricKeys,
    }
    setExportSectionScope(compare ? '' : selectedSection.id)
    setExportRange(range)
    setExportResolution(defaultExportResolution)
    setExportMetricKeys(activeMetricKeys)
    setExportNodeIds([])
    setExportMap({ status: 'loading', configured: false, ratio: 1.8, nodes: [], objects: [], error: '' })
    setExportError('')
    setExportOpen(true)
  }

  async function exportMeasurements() {
    if (!selectedSection || !exportNodeIds.length || !exportMetricKeys.length || exportBusy) return
    const config = rangeConfig[exportRange]
    const to = new Date()
    const from = new Date(to.getTime() - config.hours * 60 * 60 * 1000)
    setExportBusy(true)
    setExportError('')
    try {
      await neurocropApi.downloadMeasurements({
        ...(exportSectionScope ? { sectionId: exportSectionScope } : { areaId: selectedSection.areaId }),
        devEuis: exportNodeIds.join(','),
        metrics: exportMetricKeys.join(','),
        resolution: exportResolution,
        diagnostics: exportDiagnostics ? 'true' : undefined,
        language: lithuanian ? 'lt' : 'en',
        from: from.toISOString(),
        to: to.toISOString(),
      }, exportFormat)
      setExportOpen(false)
    } catch (reason) {
      setExportError(reason instanceof Error ? reason.message : (lithuanian ? 'Eksportuoti nepavyko.' : 'The export failed.'))
    } finally {
      setExportBusy(false)
    }
  }

  if (focusedId && !selectedSection) return <main className="nc-trends-page" data-focused-node={focusedId}>
    <h1>{tx('Trends')}</h1>
    <p role="status">{error || tx(inventoryLoaded ? 'Node or assigned area unavailable' : 'Loading…')}</p>
    <div className="nc-trends-head-actions">
      <Link to="/history" className="nc-node-data-reset">{tx('All trends')}</Link>
      {error && <button type="button" onClick={() => setRefreshToken(value => value + 1)}>{tx('Try again')}</button>}
    </div>
  </main>

  return <main className="nc-trends-page" data-focused-node={focusedId || undefined} aria-busy={chartStatus === 'loading'}>
    <header className="nc-trends-head">
      <div><h1>{focusedNode?.name || tx('Trends')}</h1>
        {focusedId && selectedSection && <span>{[...new Set([selectedSection.areaName, selectedSection.name])].join(' · ')}</span>}</div>
      <div className="nc-trends-head-actions">
        {focusedId && <Link to="/history" className="nc-node-data-reset">{tx("All trends")}</Link>}
        <button type="button" onClick={() => setRefreshToken((value) => value + 1)}><i className="fa-solid fa-rotate" />{tx("Refresh")}</button>
        <button ref={exportTrigger} type="button" className="primary" onClick={openExport} disabled={!selectedSection}><i className="fa-solid fa-download" />{lithuanian ? 'Eksportuoti' : 'Export'}</button>
      </div>
    </header>

    <section className={"nc-trends-context" + (focusedId ? " nc-focused-period" : displayedAreaSections.length <= 1 ? " nc-trends-one-group" : "")}>
      {!focusedId && <><label>
        <span>{tx("Area")}</span>
        {areas.length
          ? <select
              aria-label={tx("Select Area")}
              value={displayedAreaId}
              onChange={(event) => changeArea(event.target.value)}
            >
              {areas.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
            </select>
          : <span className="nc-trends-select-skeleton" aria-label={tx("Preparing Area selection")} />}
      </label>
      {displayedAreaSections.length > 1 && <label>
        <span>{lithuanian ? "Auginimo grupė" : "Growing group"}</span>
        {displayedAreaSections.length
          ? <select
              aria-label={tx("Select Area or group")}
              value={displayedSectionId}
              onChange={(event) => changeSection(event.target.value)}
            >
              {displayedAreaSections.map((section) => <option value={section.id} key={section.id}>{section.name}</option>)}
            </select>
          : <span className="nc-trends-select-skeleton" aria-label={tx("Preparing Section selection")} />}
      </label>}</>}
      <label className="nc-trends-node-charts">
        <span>{nodeChartsLabel}</span>
        <select aria-label={nodeChartsLabel} value={focusedId} disabled={!chartNodes.length} onChange={(event) => {
          const nextNode = event.target.value
          const params = new URLSearchParams({ range, ...(nextNode ? { node: nextNode, metric: metricKey } : { area: displayedAreaId, section: displayedSectionId }) })
          navigate({ pathname: '/history', search: `?${params}` })
        }}>
          <option value="">{lithuanian ? 'Pasirinkite jutiklį' : 'Select a node'}</option>
          {chartNodes.map(node => <option key={node.devEui} value={node.devEui}>{node.name}</option>)}
        </select>
      </label>
      <div className="nc-trends-range" role="group" aria-label={tx("Trend period")}>{(Object.keys(rangeConfig) as RangeKey[]).map((key) => <button type="button" className={range === key ? 'active' : ''} aria-pressed={range === key} onClick={() => setRange(key)} key={key}>{key}</button>)}</div>
      {!focusedId && <div className="nc-trends-sources" role="group" aria-label={lithuanian ? 'Duomenų šaltinis' : 'Data source'}>
        <button type="button" className="nc-trends-compare-toggle" aria-pressed={!compare && scope === 'section'} onClick={() => { showAverage(); nodeSelectRef.current?.removeAttribute('open') }}>{lithuanian ? 'Zonos / grupės suvestinė' : 'Area / group summary'}</button>
        <details className="nc-trends-node-select" ref={nodeSelectRef} onToggle={(event) => {
          setNodeMenuOpen(event.currentTarget.open)
          if (event.currentTarget.open && selectedNodeIds.length && (compare || scope !== 'nodes')) showNodes(selectedNodeIds)
        }}>
        <summary>
          <strong>{lithuanian ? 'Jutikliai' : 'Sensors'}{scope === 'nodes' ? ` · ${selectedNodeIds.length}` : ''}</strong>
          <i className="fa-solid fa-chevron-down" />
        </summary>
        <div className="nc-trends-node-menu">
          <header>
            <span><strong>{lithuanian ? 'Pasirinkite jutiklius' : 'Choose sensors'}</strong><small>{selectedNodeIds.length} / 5 {lithuanian ? 'pasirinkta' : 'selected'}</small></span>
            <span className="nc-trends-node-menu-actions">
              <button type="button" onClick={selectAllNodes} disabled={!filteredNodes.length || selectedNodeIds.length >= 5}>{lithuanian ? 'Pasirinkti iki 5' : 'Select up to 5'}</button>
              <button type="button" onClick={clearNodes} disabled={!selectedNodeIds.length}>{tx("Clear")}</button>
            </span>
          </header>
          <div className="nc-trends-node-options">
            <label className="nc-trends-node-base" data-disabled={!selectedNodeIds.length || undefined}>
              <input type="checkbox" checked={showSectionAggregate} disabled={!selectedNodeIds.length} onChange={(event) => setShowSectionAggregate(event.target.checked)} />
              <i className="fa-solid fa-layer-group" />
              <span><strong>{tx("Section aggregate")}</strong><small>{tx(showSectionAggregate ? "Shown in chart" : "Hidden from chart")}</small></span>
              <i className="fa-solid fa-check nc-trends-node-check" />
            </label>
            <input className="nc-trends-node-search" type="search" aria-label={lithuanian ? 'Ieškoti jutiklių' : 'Search sensors'} placeholder={lithuanian ? 'Ieškoti jutiklių…' : 'Search sensors…'} value={nodeQuery} onChange={event => setNodeQuery(event.target.value)} />
            {filteredNodes.length ? filteredNodes.map((node) => {
              const selected = selectedNodeIds.includes(node.devEui)
              const disabled = !selected && selectedNodeIds.length >= 5
              return <label key={node.devEui} data-disabled={disabled || undefined}>
                <input type="checkbox" checked={selected} disabled={disabled} onChange={() => toggleNode(node.devEui)} />
                <i data-status={node.transportStatus} />
                <span><strong>{node.name}</strong>{node.transportStatus === 'historical' && <small>{lithuanian ? 'Perkeltas' : 'Moved'}</small>}</span>
                <i className="fa-solid fa-check nc-trends-node-check" />
              </label>
            }) : <p>{nodeQuery ? (lithuanian ? 'Jutiklių nerasta.' : 'No matching sensors.') : tx("No Nodes assigned.")}</p>}
            {trendNodeMap.status === 'loading'
              ? <div className="nc-trends-node-map-message"><i className="fa-solid fa-spinner fa-spin" />{tx("Loading Section map…")}</div>
              : trendNodeMap.status === 'ready' && trendNodeMap.configured && trendMapSectionNodes.length
                ? <details className="nc-trends-node-map-wrap"><summary>{lithuanian ? 'Pasirinkti plane' : 'Choose on plan'}</summary><div className="nc-trends-export-map nc-trends-node-map" style={{ aspectRatio: trendNodeMap.ratio }}>
                    {trendNodeMap.objects.map((object) => <span className="nc-trends-export-map-object" data-type={object.type} style={{ left: `${object.left}%`, top: `${object.top}%`, width: `${object.width}%`, height: `${object.height}%` }} key={object.id}>{object.name}</span>)}
                    {trendMapSectionNodes.map((node) => {
                      const selected = selectedNodeIds.includes(node.devEui)
                      const disabled = !selected && selectedNodeIds.length >= 5
                      return <button type="button" className="nc-trends-export-map-node" data-selected={selected} data-status={node.status} data-disabled={disabled || undefined} disabled={disabled} style={{ left: `${node.left}%`, top: `${node.top}%` }} title={node.name} aria-label={node.name} aria-pressed={selected} onClick={() => toggleNode(node.devEui)} key={node.devEui}><i className="fa-solid fa-microchip" /><span>{node.name}</span></button>
                    })}
                  </div></details>
              : null}
          </div>
        </div>
      </details>
      <button type="button" className="nc-trends-compare-toggle" aria-pressed={compare} disabled={displayedAreaSections.length < 2}
        title={displayedAreaSections.length < 2 ? (lithuanian ? 'Reikia bent dviejų grupių šioje zonoje.' : 'This area needs at least two groups.') : undefined}
        onClick={showComparison}>{lithuanian ? 'Grupių palyginimas' : 'Compare groups'}</button>
      {displayedAreaSections.length < 2 && <small>{lithuanian ? 'Palyginimui reikia 2 grupių' : 'Comparison needs 2 groups'}</small>}
      </div>}
    </section>
    {scope === 'nodes' && nodeHistoryError ? <p className="nc-trends-node-error" role="alert"><i className="fa-solid fa-triangle-exclamation" />{nodeHistoryError}</p> : null}

    <section className="nc-trends-metric-controls">
      <div className="nc-trends-metric-presets">
        <span>{compare ?tx("Select one parameter for comparison") : lithuanian ? `Pasirinkite iki 3 parametrų · pasirinkta ${activeMetricKeys.length}/3` : `Select up to 3 parameters · ${activeMetricKeys.length}/3 selected`}</span>
        {!compare ? <div>
          <button type="button" disabled={!climateMetrics.length} onClick={() => applyMetricPreset(climateMetrics)}>{tx("Climate")}</button>
          <button type="button" disabled={!rootMetrics.length} onClick={() => applyMetricPreset(rootMetrics)}>{tx("Root zone")}</button>
          {!rootMetrics.length && <small>{scope === 'section' && !ecReady ? (lithuanian ? 'Tikrinamas dirvos EC…' : 'Checking substrate EC…') : (lithuanian ? 'Šakninės zonos duomenų nėra' : 'No root-zone data')}</small>}
        </div> : null}
      </div>
      {scope === 'nodes' && !availableMetrics.length && <span role="status">{tx(nodeMetricsReady ? 'No measurements in the selected period.' : 'Loading…')}</span>}
      <nav className="nc-trends-metrics" aria-label={tx("Metric")}>{availableMetrics.map((metric) => {
        const selectedIndex = activeMetricKeys.indexOf(metric.key)
        const selected = selectedIndex >= 0
        const selectionLimitReached = !compare && !selected && activeMetricKeys.length >= 3
        return <button type="button" data-active={selected} aria-pressed={selected} disabled={selectionLimitReached} title={selectionLimitReached ? 'Remove a selected parameter before adding another.' : undefined} onClick={() => toggleMetric(metric.key)} key={metric.key}>
          <i className={`fa-solid ${metric.icon}`} />
          <span>{tx(metric.short)}</span>
          {selected && activeMetricKeys.length > 1 ? <b>{selectedIndex + 1}</b> : null}
          {!compare && scope === 'section' && selected && status !== 'loading' && !metricHistories[metric.key]?.some(point => Number.isFinite(point.value)) &&
            <small>{lithuanian ? 'Nėra duomenų' : 'No data'}</small>}
        </button>
      })}</nav>
    </section>

    {compare ? <section className="nc-trends-comparison-picker"><div><strong>{lithuanian ? 'Pasirinkite 2–6 grupes' : 'Choose 2–6 groups'}</strong>
      <span>{comparisonOptions.length < 2 ? (lithuanian ? 'Šiam parametrui reikia bent dviejų grupių su matavimais.' : 'This parameter needs at least two groups with readings.') : `${comparisonIds.length} / 6 ${lithuanian ? 'pasirinkta' : 'selected'}`}</span></div>
      <div>{comparisonOptions.map(section => <label key={section.id}><input type="checkbox" checked={comparisonIds.includes(section.id)} disabled={!comparisonIds.includes(section.id) && comparisonIds.length >= 6} onChange={() => toggleComparison(section.id)} /><span>{section.name}</span></label>)}</div></section> : null}
    {showSingleSectionAnalysis ? <section className="nc-trends-kpis">
      <article><small>{lithuanian ? 'Paskutinis intervalas' : 'Latest interval'} · {chartInterval}</small><strong>{format(current, selectedMetric)} <em>{selectedMetric.unit}</em></strong>
        <span>{recentPoint ? new Date(recentPoint.observedAt).toLocaleString(locale, {dateStyle:'short',timeStyle:'short'}) : (lithuanian ? 'Nėra matavimų' : 'No readings')}</span>
        <span>{target ? `${lithuanian ? "Tikslas" : "Target"} ${format(target[0], selectedMetric)}–${format(target[1], selectedMetric)} ${selectedMetric.unit}` :tx("Target not configured")}</span></article>
      <article data-tone={delta === null ? 'neutral' : 'info'}><small>{tx("Period change")}</small><strong>{delta === null ? '—' : `${delta > 0 ? '+' : ''}${format(delta, selectedMetric)}`} <em>{delta === null ? '' : selectedMetric.unit}</em></strong><span>{lithuanian ? 'Paskutinis minus pirmas intervalas' : 'Last interval minus first'}</span></article>
      <article><small>{lithuanian ? 'Intervalų diapazonas' : 'Interval range'}</small><strong>{minimum === null ? '—' : `${format(minimum, selectedMetric)}–${format(maximum, selectedMetric)}`} <em>{selectedMetric.unit}</em></strong><span>{chartInterval}</span></article>
      <article data-tone={coveragePct === null || targetPct === null ? 'neutral' : coveragePct < 50 ? 'watch' : targetPct >= 80 ? 'good' : 'watch'}>
        <small>{coveragePct !== null && coveragePct < 50 ? (lithuanian ? 'Ribota duomenų aprėptis' : 'Limited data coverage') : tx("Time in target")}</small>
        <strong>{coveragePct !== null && coveragePct < 50 ? `${coveragePct}%` : targetPct === null ? '—' : `${targetPct}%`}</strong>
        <span>{!target ? tx("Target not configured") : targetPct === null ? (lithuanian ? 'Nėra aprėpties duomenų' : 'Coverage unavailable') : `${targetPct}% ${lithuanian ? 'ribose' : 'in target'} · ${outsidePct}% ${lithuanian ? 'už ribų' : 'outside'}`}</span>
        {coveragePct !== null && <span>{100 - coveragePct}% {lithuanian ? 'be duomenų' : 'without data'}</span>}
      </article>
    </section> : null}

    <section className="nc-trends-main">
      <article className="nc-trends-chart-card" ref={chartCard}>
        <header><div><p>{focusedId ? tx('Measured history') : scope === 'nodes' ?tx("Node comparison") : compare ?tx("Section comparison") : activeMetricKeys.length > 1 ?tx("Combined measured history") :tx("Measured history")}</p><h2>{compare || activeMetricKeys.length === 1 ? tx(selectedMetric.label) : activeMetricKeys.map((key) => metrics.find((metric) => metric.key === key)?.short).filter(Boolean).join(' · ')}</h2><span>{selectedSection?.areaName} · {focusedNode ? focusedNode.name : scope === 'nodes' ? `${selectedNodeIds.length} ${tx('Nodes')}` : compare ? `${comparisonIds.length} ${tx('Sections')} · ${tx('one parameter')}` : selectedSection?.name}</span></div><span className="nc-trends-updated">{chartStatus === 'loading' ?tx("Loading…") : updatedAt ? `${lithuanian ? 'Atnaujinta' : 'Updated'} ${updatedAt.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}` :tx("Not updated")}</span></header>
        {chartStatus === 'ready' && <div className="nc-trends-chart-key">
          <strong>{tx('Line')} · {[...new Set(activeMetricKeys.map(key => aggregationLabel(rangeConfig[range].stepMinutes, key)))].join(' · ')}</strong>
          {chartDayNightSchedule && <span className="nc-trends-night-key">{lithuanian ? 'Nakties laikas' : 'Night hours'}</span>}
          {eventTime && <button type="button" onClick={() => setSelectedEvent(null)}>{lithuanian ? 'Pašalinti įvykio žymą' : 'Clear event marker'}</button>}
        </div>}
        {showMeasuredConclusion ? <div className="nc-trends-chart-conclusion" data-tone={summary.tone}>
          <span>{tx("Measured conclusion")}</span>
          <strong>{summary.title}</strong>
          <p>{summary.body}</p>
        </div> : null}
        {selectedSection && chartStatus === 'ready'
          ? scope === 'nodes'
            ? singleNodeCharts.length > 1
              ? <TrendChartErrorBoundary key={`${focusedId}-${metricSelectionKey}-${range}-${refreshToken}-overlay`}><MultiMetricChart items={singleNodeCharts} range={range} timeBounds={historyWindow.timeBounds} dayNightSchedule={chartDayNightSchedule} eventTime={eventTime} overlay modeRecords={reportingModes} modeNodes={selectedModeNodes} /></TrendChartErrorBoundary>
              : nodeCharts.map(({ metric, series, target, hasData }) => (
              <section key={metric.key} className={nodeCharts.length > 1 ? 'nc-trends-node-chart-compact' : undefined} aria-label={tx(metric.label)}>
                {nodeCharts.length > 1 && <h3 className="nc-trends-node-chart-heading">{tx(metric.label)}</h3>}
                {hasData
                  ? <TrendChartErrorBoundary key={`${selectedSection.id}-${range}-${refreshToken}-${metric.key}`}><TrendChart series={series} metric={metric} target={target} range={range} timeBounds={historyWindow.timeBounds} dayNightSchedule={chartDayNightSchedule} eventTime={eventTime} modeRecords={reportingModes} modeNodes={selectedModeNodes} lithuanian={lithuanian} locale={locale} /></TrendChartErrorBoundary>
                  : <p className="nc-trends-node-chart-heading">{tx("No measurements in the selected period.")}</p>}
              </section>
            ))
            : compare
            ? <TrendChartErrorBoundary key={`${selectedSection.id}-${metricSelectionKey}-${range}-${refreshToken}-compare`}><TrendChart series={chartSeries} metric={selectedMetric} target={chartTarget} range={range} timeBounds={historyWindow.timeBounds} dayNightSchedule={chartDayNightSchedule} eventTime={eventTime} /></TrendChartErrorBoundary>
            : activeMetricKeys.length > 1
              ? <TrendChartErrorBoundary key={`${selectedSection.id}-${metricSelectionKey}-${range}-${refreshToken}`}><MultiMetricChart items={metricChartItems} range={range} timeBounds={historyWindow.timeBounds} dayNightSchedule={dayNightSchedule} eventTime={eventTime} /></TrendChartErrorBoundary>
              : <TrendChartErrorBoundary key={`${selectedSection.id}-${metricSelectionKey}-${range}-${refreshToken}-single`}><TrendChart series={chartSeries} metric={selectedMetric} target={chartTarget} range={range} timeBounds={historyWindow.timeBounds} dayNightSchedule={chartDayNightSchedule} eventTime={eventTime} /></TrendChartErrorBoundary>
          : <div className="nc-trends-empty" data-state={chartStatus}><i className={`fa-solid ${chartStatus === 'loading' ? 'fa-spinner fa-spin' : chartStatus === 'error' ? 'fa-triangle-exclamation' : 'fa-chart-line'}`} /><strong>{chartEmptyTitle}</strong><span>{chartEmptyDetail}</span></div>}
        {scope === 'nodes' && chartStatus === 'ready' && reportingModeFrom && reportingModeTo
          ? <ReportingModeTimeline records={reportingModes} assignments={reportingModeAssignments(analytics)} nodes={selectedModeNodes} from={reportingModeFrom} to={reportingModeTo} lithuanian={lithuanian} locale={locale} />
          : null}
      </article>
    </section>

    <section className="nc-trends-lower" data-single={!showSingleSectionAnalysis || undefined}>
      {showSingleSectionAnalysis ? <article className="nc-trends-target-card">
        <header><h2>{lithuanian ? 'Laikas pagal būklę' : 'Time by condition'}</h2><span>{tx(rangeConfig[range].label)}</span></header>
        {!target || !expectedMinutes ? <p className="nc-trends-distribution-empty">{!target ? tx('Target not configured') : (lithuanian ? 'Laiko aprėptis nepasiekiama.' : 'Time coverage unavailable.')}</p> : <div className="nc-trends-distribution">
          {(['optimal', 'warning', 'critical', 'unavailable'] as const).map((key) => {
            const minutes = number(timeInTarget[key]) || 0
            const percentage = expectedMinutes ? Math.round(minutes / expectedMinutes * 100) : 0
            return <div data-state={key} key={key}><span><i />{key === 'optimal' ?tx("In target") : key === 'unavailable' ?tx("No data") : tx(key === 'warning' ? 'Warning' : 'Critical')}</span><strong>{percentage}%</strong><small>{minutes < 60 ? `${Math.round(minutes)} min` : `${new Intl.NumberFormat(locale,{maximumFractionDigits:1}).format(minutes / 60)} ${lithuanian ? 'val.' : 'h'}`}</small><em style={{ width: `${percentage}%` }} /></div>
          })}
        </div>}
      </article> : null}
      {!compare && <article className="nc-trends-events">
        <header><div><h2>{tx("Events in this period")}</h2><p>{scope === 'nodes' ? focusedNode?.name || (lithuanian ? 'Pasirinkti jutikliai' : 'Selected sensors') : selectedSection?.name}</p></div><span>{matchingEvents.length > events.length ? (lithuanian ? 'Rodomi 6 naujausi' : 'Showing latest 6') : `${events.length} ${tx('detected')}`}</span></header>
        <div>{events.length ? events.map((event: JsonRecord, index: number) => {
          const devEui = text(event.devEui).toLowerCase()
          const nodeName = eventNodeNames.get(devEui) || devEui.toUpperCase() || (lithuanian ? 'Nežinomas mazgas' : 'Unknown node')
          const presentation = telemetryEventPresentation(event, nodeName, lithuanian)
          return <div key={`${event.occurredAt}-${devEui}-${event.type}-${index}`}><i className={`fa-solid ${event.type === 'delivery_gap' ? 'fa-signal' : event.type === 'transmission_failed' ? 'fa-triangle-exclamation' : 'fa-microchip'}`} /><span><strong>{presentation.title}</strong><small>{presentation.detail}</small><small>{event.occurredAt ? new Date(event.occurredAt).toLocaleString(locale) : tx("Time unavailable")}</small>
            {chartStatus === 'ready' && Number.isFinite(Date.parse(event.occurredAt)) && <button type="button" onClick={() => {
              setSelectedEvent({at: event.occurredAt, chart: eventChart})
              chartCard.current?.scrollIntoView({block:'start'})
            }}>{lithuanian ? 'Rodyti grafike' : 'Show on chart'}</button>}</span></div>
        }) : <div className="nc-trends-no-events"><i className="fa-solid fa-circle-check" /><span><strong>{tx("No device events detected")}</strong><small>{tx("The selected history window contains no reported delivery gaps or transport faults.")}</small></span></div>}</div>
      </article>}
    </section>
    {exportOpen && selectedSection ? <ModalPortal><dialog ref={exportDialog} className="nc-trends-export-modal" aria-labelledby="nc-trends-export-title"
      onCancel={event => {event.preventDefault(); if (!exportBusy) setExportOpen(false)}}
      onClick={event => {
        if (event.target !== event.currentTarget || exportBusy) return
        const bounds = event.currentTarget.getBoundingClientRect()
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) setExportOpen(false)
      }}>
      <header><div><h2 id="nc-trends-export-title">{lithuanian ? 'Eksportuoti pasirinktus duomenis' : 'Export selected data'}</h2></div><button type="button" onClick={() => setExportOpen(false)} disabled={exportBusy} aria-label={tx("Close")}><i className="fa-solid fa-xmark" /></button></header>
      <section>
        <h3>{lithuanian ? 'Failo formatas' : 'File format'}</h3>
        <div className="nc-trends-export-choice-list nc-trends-export-format">
          <label><input type="radio" name="measurement-export-format" checked={exportFormat === 'xlsx'} onChange={() => setExportFormat('xlsx')} /><span><strong>Excel (.xlsx)</strong><small>{lithuanian ? 'Sulygiuoti stulpeliai ir filtrai' : 'Sized columns and filters'}</small></span></label>
          <label><input type="radio" name="measurement-export-format" checked={exportFormat === 'csv'} onChange={() => setExportFormat('csv')} /><span><strong>CSV</strong><small>{lithuanian ? 'Importui į kitas sistemas' : 'Import into other systems'}</small></span></label>
        </div>
        <label className="nc-trends-export-diagnostics"><input type="checkbox" checked={exportDiagnostics} onChange={(event) => setExportDiagnostics(event.target.checked)} />{lithuanian ? 'Pridėti siuntimo režimą ir intervalą' : 'Include reporting mode and interval'}</label>
      </section>
      <section className="nc-trends-export-map-section"><div className="nc-trends-export-section-head"><div><h3>{tx("Scope")}</h3><small>{selectedSection.areaName} · {exportNodeIds.length} of {exportMap.nodes.length} {tx("nodes selected")}</small></div><span><button type="button" disabled={exportMap.status !== 'ready'} onClick={() => {
          chooseExportNodes(exportMap.nodes.filter((node) => exportNodeInSection(node, selectedSection.id)).map((node) => node.devEui), true)
          setExportSectionScope(selectedSection.id)
        }}>{tx("Current Section")}</button><button type="button" disabled={exportMap.status !== 'ready'} onClick={() => {
          chooseExportNodes(exportMap.nodes.map((node) => node.devEui), true)
          setExportSectionScope('')
        }}>{tx("All nodes")}</button><button type="button" disabled={exportMap.status !== 'ready' || !exportNodeIds.length} onClick={() => chooseExportNodes([], true)}>{tx("Clear")}</button></span></div>
        {exportMap.status === 'loading' ? <div className="nc-trends-export-map-message"><i className="fa-solid fa-spinner fa-spin" />{lithuanian ? 'Kraunami jutikliai…' : 'Loading sensors…'}</div> : exportMap.status === 'error' ? <div className="nc-trends-export-map-message error"><i className="fa-solid fa-triangle-exclamation" />{exportMap.error}</div> : exportMap.nodes.length ? <>
          <div className="nc-trends-export-node-list">{exportMap.nodes.map((node) => <label data-status={node.status} key={node.devEui}><input type="checkbox" checked={exportNodeIds.includes(node.devEui)} onChange={() => toggleExportNode(node.devEui)} /><i className="fa-solid fa-microchip" /><span><strong>{node.name}</strong><small>{node.sectionName}{node.status === 'historical' ? (lithuanian ? ' · Perkeltas' : ' · Moved') : ''}</small></span></label>)}</div>
          {exportMap.configured && exportMap.nodes.some(node=>node.positioned) && <details className="nc-trends-export-plan"><summary>{lithuanian ? 'Pasirinkti plane' : 'Choose on plan'}</summary><div className="nc-trends-export-map" style={{ aspectRatio: exportMap.ratio }}>
          {exportMap.objects.map((object) => <span className="nc-trends-export-map-object" data-type={object.type} style={{ left: `${object.left}%`, top: `${object.top}%`, width: `${object.width}%`, height: `${object.height}%` }} key={object.id}>{object.name}</span>)}
          {exportMap.nodes.filter(node=>node.positioned).map((node) => <button type="button" className="nc-trends-export-map-node" data-selected={exportNodeIds.includes(node.devEui)} data-status={node.status} style={{ left: `${node.left}%`, top: `${node.top}%` }} title={`${node.name} · ${node.sectionName}`} aria-pressed={exportNodeIds.includes(node.devEui)} onClick={() => toggleExportNode(node.devEui)} key={node.devEui}><i className="fa-solid fa-microchip" /><span>{node.name}</span></button>)}
        </div></details>}</> : <div className="nc-trends-export-map-message"><i className="fa-solid fa-circle-info" />{tx("No nodes are assigned to this Area.")}</div>}
      </section>
      <section><h3>{tx("Period")}</h3><div className="nc-trends-export-choice-list nc-trends-export-range">{(Object.keys(rangeConfig) as RangeKey[]).map((key) => <label key={key}><input type="radio" name="export-range" checked={exportRange === key} onChange={() => setExportRange(key)} /><span><strong>{key}</strong><small>{tx(rangeConfig[key].label)}</small></span></label>)}</div></section>
      <section><h3>{lithuanian ? 'Duomenų raiška' : 'Data resolution'}</h3><p className="nc-trends-export-hint">{exportResolution === 'raw'
        ? lithuanian ? 'Kiekvienas jutiklis turi savo laiko ir rodmenų stulpelius. Vienoje eilutėje esančių jutiklių laikai gali skirtis.' : 'Each sensor has its own time and reading columns. Readings on the same row can have different timestamps.'
        : lithuanian ? 'Eilutės laikas žymi intervalo pradžią. Rodomas paskutinis kiekvieno jutiklio rodmuo tame intervale.' : 'Each row is labelled with the start of the interval and shows the latest reading from each sensor.'}</p><div className="nc-trends-export-choice-list nc-trends-export-resolution">{exportResolutions.map((option) => <label key={option.key}><input type="radio" name="export-resolution" value={option.key} checked={exportResolution === option.key} onChange={() => setExportResolution(option.key)} /><span><strong>{lithuanian ? option.labelLt : option.label}</strong><small>{lithuanian ? option.detailLt : option.detail}</small></span></label>)}</div></section>
      <section><div className="nc-trends-export-section-head"><h3>{tx("Metrics")}</h3><span><button type="button" onClick={() => setExportMetricKeys(exportAvailableMetricKeys)}>{tx("Select all")}</button><button type="button" onClick={() => setExportMetricKeys([])}>{tx("Clear")}</button></span></div><div className="nc-trends-export-metrics">{metrics.map((metric) => { const metricAvailable = exportAvailableMetricKeySet.has(metric.key); return <label key={metric.key}><input type="checkbox" disabled={!metricAvailable} checked={metricAvailable && exportMetricKeys.includes(metric.key)} onChange={() => setExportMetricKeys((current) => current.includes(metric.key) ? current.filter((key) => key !== metric.key) : [...current, metric.key])} /><i className={`fa-solid ${metric.icon}`} /><span><strong>{metric.label}</strong><small>{metricAvailable ? metric.unit || tx("No unit") : tx("No measurements")}</small></span></label> })}</div></section>
      <footer><span>{exportError ? <em className="nc-trends-export-error" role="alert"><i className="fa-solid fa-triangle-exclamation" />{exportError}</em> : <>{exportNodeIds.length} {tx("nodes")} · {exportMetricKeys.length} {tx("metrics selected")}</>}</span><div><button type="button" onClick={() => setExportOpen(false)} disabled={exportBusy}>{tx("Cancel")}</button><button type="button" className="primary" onClick={() => void exportMeasurements()} disabled={exportBusy || !exportNodeIds.length || !exportMetricKeys.length}>{exportBusy ? (lithuanian ? 'Ruošiamas failas…' : 'Preparing file…') : `${lithuanian ? 'Atsisiųsti' : 'Download'} ${exportFormat === 'xlsx' ? 'Excel' : 'CSV'}`}</button></div></footer>
    </dialog></ModalPortal> : null}
  </main>
}
