import { translateInterfaceText as tx } from '../../i18n'
import { displayReading, readingUnit } from '../../domain/readingUnits'
import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { useInterfaceLanguage } from '../../i18n'
import { ModalPortal } from '../../components/ModalPortal'
import { neurocropApi } from '../../services/api/neurocropApi'
import { getMetricDefinition as getRegistryMetricDefinition } from '../../domain/metricRegistry'
import { openTrend } from '../../state/dashboardStore'
import { normalizeTrendPoints, type NormalizedTrendPoint } from '../trends/trendData'
import { aggregationLabel, renderTrendChart } from '../trends/sharedTrendChart'
import '../../styles/climate-map.css'
import '../../styles/readings-workspace.css'
import '../../styles/node-data-links.css'

// API records are intentionally open because dashboard and sensor payloads evolve independently.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonRecord = Record<string, any>
type ReadingMode = 'value' | 'target' | 'change'
type TrendRangeKey = '24h' | '7d' | '30d'
type ReadingQuality = 'live' | 'stale' | 'offline' | 'no-data' | 'not-installed' | 'calibration'
type ReadingTone = 'good' | 'watch' | 'critical' | 'neutral'

type Metric = {
  key: string
  label: string
  short: string
  unit: string
  decimals: number
  group: 'climate' | 'root' | 'lighting' | 'system'
  icon: string
}

type SectionReading = {
  id: string
  name: string
  areaId: string
  areaName: string
  profileId: string
  profileName: string
  availableMetrics: Set<string>
  configuredMetrics: Set<string>
  nodes: JsonRecord[]
  latest: JsonRecord | null
  loadFailed: boolean
}

type HistoryPoint = NormalizedTrendPoint

type PinnedHistoryState = {
  status: 'loading' | 'ready' | 'empty' | 'error' | 'unsupported'
  points: HistoryPoint[]
}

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
  const definition = getRegistryMetricDefinition(key)
  if (!definition) throw new Error(`Unknown readings metric: ${key}`)
  const group: Metric['group'] = definition.profile.section === 'root-zone'
    ? 'root'
    : definition.profile.section === 'lighting'
      ? 'lighting'
      : definition.profile.section === 'system'
        ? 'system'
        : 'climate'
  return { key, short, icon, group, label: definition.label, unit: definition.unit, decimals: definition.decimals }
})

const presets = [
  { key: 'essential', label: 'Essential', icon: 'fa-layer-group', keys: ['airTemp', 'humidity', 'vpd', 'co2', 'soilMoisture'] },
  { key: 'climate', label: 'Climate', icon: 'fa-cloud-sun', keys: ['airTemp', 'humidity', 'vpd', 'co2', 'leafTemp'] },
  { key: 'root', label: 'Root zone', icon: 'fa-seedling', keys: ['soilMoisture', 'soilTemp', 'ec', 'soilEc', 'ph', 'waterTemp'] },
  { key: 'lighting', label: 'Lighting', icon: 'fa-sun', keys: ['lux'] },
  { key: 'system', label: 'System', icon: 'fa-microchip', keys: ['batteryLevel'] },
] as const

const readingsColumnsStorageKey = 'neurocrop-readings-columns-v1'
const readingsHiddenColumnsStorageKey = 'neurocrop-readings-hidden-columns-v1'
const supportedMetricKeys = new Set(metrics.map((metric) => metric.key))

function storedVisibleKeys() {
  if (typeof window === 'undefined') return [...presets[0].keys]
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(readingsColumnsStorageKey) || 'null')
    if (!Array.isArray(stored)) return [...presets[0].keys]
    const keys = [...new Set(stored.filter((key): key is string => typeof key === 'string' && supportedMetricKeys.has(key)))]
    return keys.length ? keys : [...presets[0].keys]
  } catch {
    return [...presets[0].keys]
  }
}

function storedHiddenKeys() {
  if (typeof window === 'undefined') return []
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(readingsHiddenColumnsStorageKey) || 'null')
    if (!Array.isArray(stored)) return []
    return [...new Set(stored.filter((key): key is string => typeof key === 'string' && supportedMetricKeys.has(key)))]
  } catch {
    return []
  }
}

function matchingPreset(keys: string[], availableKeys: string[]) {
  const available = new Set(availableKeys)
  return presets.find((preset) => {
    const availablePresetKeys = preset.keys.filter((key) => available.has(key))
    return availablePresetKeys.length === keys.length && availablePresetKeys.every((key, index) => key === keys[index])
  })?.key || 'custom'
}

const qualityLabels: Record<ReadingQuality, string> = {
  live: 'Live', stale: 'Delayed', offline: 'Offline', 'no-data': 'No data',
  'not-installed': 'Not installed', calibration: 'Calibration needed',
}

const historySupportedMetricKeys = new Set([
  'airTemp', 'humidity', 'vpd', 'co2', 'leafTemp',
  'soilMoisture', 'soilTemp', 'ec', 'soilEc', 'ph', 'waterTemp', 'lux', 'batteryLevel',
])

const trendRanges: Record<TrendRangeKey, { hours: number; stepMinutes: number }> = {
  '24h': { hours: 24, stepMinutes: 10 },
  '7d': { hours: 24 * 7, stepMinutes: 60 },
  '30d': { hours: 24 * 30, stepMinutes: 240 },
}

function asArray<T = JsonRecord>(value: unknown): T[] {
  return Array.isArray(value) ? value : []
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, mapper: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await mapper(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

async function loadLatestReadings(sections: SectionReading[]) {
  const readings: Record<string, JsonRecord> = {}
  const expectedEmptySections = new Set<string>()

  if (sections.length) {
    try {
      const batch = await neurocropApi.getLatestReadingsBatch(sections.map((section) => section.id)) as {
        readings?: Record<string, JsonRecord>
        errors?: Record<string, { status?: number; code?: string }>
      }
      sections.forEach((section) => {
        const latest = batch?.readings?.[section.id]
        if (latest && typeof latest === 'object') readings[section.id] = latest
        const error = batch?.errors?.[section.id]
        if (Number(error?.status) === 404 && ['NO_DATA', 'NO_NODES'].includes(String(error?.code))) {
          expectedEmptySections.add(section.id)
        }
      })
    } catch {
      // A mixed-version deployment can temporarily have the new frontend before
      // the batch endpoint is available. The compatibility pass below keeps the
      // page correct during that rollout window.
    }
  }

  const missingSections = sections.filter((section) => (
    !readings[section.id] && !expectedEmptySections.has(section.id)
  ))
  const fallbacks = await mapWithConcurrency(missingSections, 2, async (section) => {
    try {
      const latest = await neurocropApi.getLatestReadings(section.id) as JsonRecord
      return { id: section.id, latest }
    } catch {
      return { id: section.id, latest: null }
    }
  })
  fallbacks.forEach(({ id, latest }) => {
    if (latest) readings[id] = latest
  })

  return sections.map((section) => ({
    id: section.id,
    latest: readings[section.id] || null,
    loadFailed: !readings[section.id] && !expectedEmptySections.has(section.id),
  }))
}

function recordArray(payload: JsonRecord | null | undefined, keys: string[]) {
  if (Array.isArray(payload)) return payload as JsonRecord[]
  for (const root of [payload, payload?.data, payload?.dashboard, payload?.workspace]) {
    if (!root || typeof root !== 'object') continue
    for (const key of keys) {
      if (Array.isArray(root[key])) return root[key] as JsonRecord[]
    }
  }
  return []
}

function mergeLatestReadings(previous: JsonRecord | null, next: JsonRecord | null) {
  if (!next) return previous
  if (!previous) return next
  return {
    ...previous,
    ...next,
    // The latest endpoint returns an authoritative sensor snapshot. Replacing
    // this map lets removed or disconnected sensors disappear immediately.
    observations: next.observations && typeof next.observations === 'object'
      ? next.observations
      : previous.observations || {},
  }
}

function areaIdentity(area: JsonRecord) {
  return String(area.id || area.areaId || area.area_id || area.siteId || area.site_id || '')
}

function areaLabel(area: JsonRecord) {
  return String(area.name || area.areaName || area.area_name || area.siteName || area.site_name || area.id || 'Unnamed area')
}

function numeric(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === 'boolean') return null
  if (typeof value === 'string' && !value.trim()) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function getMetricDefinition(profile: JsonRecord | undefined, metric: Metric) {
  return profile?.metrics?.[metric.key] || null
}

function getRange(profile: JsonRecord | undefined, metric: Metric, key = 'optimal'): [number, number] | null {
  const range = getMetricDefinition(profile, metric)?.[key]
  if (!Array.isArray(range) || range.length < 2) return null
  const minimum = numeric(range[0])
  const maximum = numeric(range[1])
  return minimum === null || maximum === null ? null : [minimum, maximum]
}

function getObservation(section: SectionReading, metric: Metric): JsonRecord | null {
  const observation = section.latest?.observations?.[metric.key]
  return observation && typeof observation === 'object' ? observation : null
}

function getValue(section: SectionReading, metric: Metric): number | null {
  if (metric.key === 'batteryLevel') {
    const reportingNodes = section.nodes.filter((node) => node.active !== false && String(node.health?.state || '').toLowerCase() !== 'offline')
    const batteryNodes = reportingNodes.length ? reportingNodes : section.nodes
    const levels = batteryNodes.map((node) => numeric(node.level ?? node.batteryPercent)).filter((value): value is number => value !== null)
    if (levels.length) return Math.min(...levels)
  }
  const observation = getObservation(section, metric)
  if (observation && Object.hasOwn(observation, 'value')) return numeric(observation.value)
  const sourceValues = asArray<JsonRecord>(observation?.nodes)
    .filter((source) => {
      const context = source.measurementContext || source.measurement_context
      const spatialScope = context?.spatialScope || context?.spatial_scope
      if (spatialScope === 'point' && (context.targetType || context.target_type) === 'incubator') return false
      return !['airTemp', 'humidity', 'vpd'].includes(metric.key) || spatialScope === 'representative'
        || context?.useForSectionScore === true || context?.use_for_section_score === true
    })
    .map((source) => numeric(source.value))
    .filter((value): value is number => value !== null)
  return sourceValues.length
    ? sourceValues.reduce((sum, value) => sum + value, 0) / sourceValues.length
    : null
}

function getValueSummary(section: SectionReading, metric: Metric): string {
  if (metric.key === 'batteryLevel') return tx('lowest')

  const observation = getObservation(section, metric)
  const reportedCount = numeric(observation?.reportingSensors)
  const sensorCount = reportedCount === null
    ? asArray<JsonRecord>(observation?.nodes).filter((source) => numeric(source.value) !== null).length
    : Math.max(0, Math.round(reportedCount))

  if (sensorCount === 1) return tx('1 sensor')
  if (sensorCount > 1) return `${tx('mean')} · ${sensorCount} ${tx('sensors short')}`
  return tx('section mean')
}

function getAgeSeconds(section: SectionReading) {
  const receivedAt = section.latest?.lastReceivedAt
    || section.nodes.map((node) => node.lastReceivedAt || node.lastSeen).filter(Boolean).sort().at(-1)
  const receivedMs = receivedAt ? new Date(receivedAt).getTime() : NaN
  return Number.isFinite(receivedMs) ? Math.max(0, (Date.now() - receivedMs) / 1000) : null
}

function getSectionFreshness(section: SectionReading): Extract<ReadingQuality, 'live' | 'stale' | 'offline'> {
  const age = getAgeSeconds(section)
  const expected = Math.max(30, numeric(section.latest?.expectedUplinkIntervalSec) || 600)
  if (section.loadFailed || age === null || age > expected * 6) return 'offline'
  if (age > expected * 2.5) return 'stale'
  return 'live'
}

function getMetricFreshness(section: SectionReading, metric: Metric): Extract<ReadingQuality, 'live' | 'stale' | 'offline'> {
  const observation = getObservation(section, metric)
  const observedAt = observation?.lastObservedAt
  const observedMs = observedAt ? new Date(observedAt).getTime() : NaN
  if (!Number.isFinite(observedMs)) return getSectionFreshness(section)
  const age = Math.max(0, (Date.now() - observedMs) / 1000)
  const expected = Math.max(30, numeric(observation?.expectedIntervalSec) || numeric(section.latest?.expectedUplinkIntervalSec) || 600)
  if (section.loadFailed || age > expected * 6) return 'offline'
  if (age > expected * 2.5) return 'stale'
  return 'live'
}

function getQuality(section: SectionReading, metric: Metric): ReadingQuality {
  const observation = getObservation(section, metric)
  const value = getValue(section, metric)
  const installed = section.availableMetrics.has(metric.key) || section.configuredMetrics.has(metric.key) || observation !== null || value !== null
  if (!installed) return 'not-installed'
  if (section.loadFailed) return 'offline'
  const state = String(observation?.state || observation?.status || '').toLowerCase()
  if (state.includes('calibrat')) return 'calibration'
  if (state.includes('offline') || state.includes('missing') || state.includes('disconnect')) return 'offline'
  if (value === null) return 'no-data'
  return getMetricFreshness(section, metric)
}

function getTone(section: SectionReading, metric: Metric, profile: JsonRecord | undefined): ReadingTone {
  const value = getValue(section, metric)
  const quality = getQuality(section, metric)
  if (value === null || ['offline', 'no-data', 'not-installed', 'calibration'].includes(quality)) return 'neutral'
  const observation = getObservation(section, metric)
  const backendTone = String(observation?.agronomicStatus || observation?.conditionStatus || observation?.evaluation?.state || '').toLowerCase()
  if (backendTone.includes('critical')) return 'critical'
  if (backendTone.includes('warning') || backendTone.includes('watch')) return 'watch'
  if (backendTone.includes('optimal') || backendTone.includes('healthy')) return 'good'
  const optimal = getRange(profile, metric)
  if (!optimal) return 'neutral'
  if (value >= optimal[0] && value <= optimal[1]) return 'good'
  const critical = getRange(profile, metric, 'critical')
  if (critical) {
    const criticalWrapsOptimal = critical[0] <= optimal[0] && critical[1] >= optimal[1]
    if (criticalWrapsOptimal ? value < critical[0] || value > critical[1] : value >= critical[0] && value <= critical[1]) return 'critical'
  }
  return 'watch'
}

function getDelta(section: SectionReading, metric: Metric): number | null {
  const observation = getObservation(section, metric)
  return numeric(observation?.change1h ?? observation?.delta1h ?? observation?.hourChange)
}

function formatValue(value: number | null, metric: Metric, difference = false) {
  if (value === null) return '—'
  return new Intl.NumberFormat(undefined, { minimumFractionDigits: metric.decimals, maximumFractionDigits: metric.decimals }).format(displayReading(value, readingUnit(metric.unit), difference))
}

function formatAge(section: SectionReading) {
  const age = getAgeSeconds(section)
  if (age === null) return 'No timestamp'
  if (age < 60) return `${Math.max(1, Math.round(age))} sec ago`
  if (age < 3600) return `${Math.round(age / 60)} min ago`
  return `${Math.round(age / 3600)} h ago`
}

function normalizedNodeId(value: unknown) {
  return String(value || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase()
}

function getNodeSource(section: SectionReading, node: JsonRecord, metric: Metric): JsonRecord | null {
  const nodeId = normalizedNodeId(node.devEui || node.dev_eui || node.id)
  const sources = asArray<JsonRecord>(getObservation(section, metric)?.nodes)
  return sources.find((source) => normalizedNodeId(source.devEui || source.dev_eui || source.nodeId) === nodeId) || null
}

function getNodeMetricValue(section: SectionReading, node: JsonRecord, metric: Metric) {
  const sourceValue = numeric(getNodeSource(section, node, metric)?.value)
  if (sourceValue !== null) return sourceValue
  return metric.key === 'batteryLevel' ? numeric(node.level ?? node.batteryPercent) : null
}

function measurementContextLabel(source: JsonRecord | null) {
  const context = source?.measurementContext || source?.measurement_context
  const scope = String(context?.spatialScope || context?.spatial_scope || '')
  const targetName = String(context?.targetName || context?.target_name || '').trim()
  const explicitlyConfigured = context?.configured === true || context?.configured === 'true'
  if (scope === 'unconfigured' || (scope === 'point' && !targetName && !explicitlyConfigured)) return ''
  if (!context || scope !== 'point') return ''
  return targetName || 'Specific measurement'
}

function nodeMetricQuality(section: SectionReading, node: JsonRecord, metric: Metric): Extract<ReadingQuality, 'live' | 'stale' | 'offline' | 'no-data'> {
  const sensorKey = getRegistryMetricDefinition(metric.key)?.sensorKey
  if (sensorKey && node.sensorPresence?.[sensorKey] === false) return 'no-data'
  const source = getNodeSource(section, node, metric)
  const observedAt = source?.observedAt || (metric.key === 'batteryLevel' ? node.lastReceivedAt || node.lastSeen : null)
  const observedMs = observedAt ? new Date(observedAt).getTime() : NaN
  if (!Number.isFinite(observedMs) || getNodeMetricValue(section, node, metric) === null) return 'no-data'
  const transportQuality = nodeTransportQuality(section, node)
  if (transportQuality === 'offline') return 'offline'
  const expected = Math.max(30, numeric(source?.expectedIntervalSec) || numeric(section.latest?.expectedUplinkIntervalSec) || 600)
  const age = Math.max(0, (Date.now() - observedMs) / 1000)
  if (age > expected * 6) return 'offline'
  if (transportQuality === 'stale' || age > expected * 2.5) return 'stale'
  return 'live'
}

function nodeMetricTone(value: number | null, metric: Metric, profile: JsonRecord | undefined): ReadingTone {
  if (value === null) return 'neutral'
  const optimal = getRange(profile, metric)
  if (!optimal) return 'neutral'
  if (value >= optimal[0] && value <= optimal[1]) return 'good'
  const critical = getRange(profile, metric, 'critical')
  if (critical) {
    const wrapsOptimal = critical[0] <= optimal[0] && critical[1] >= optimal[1]
    if (wrapsOptimal ? value < critical[0] || value > critical[1] : value >= critical[0] && value <= critical[1]) return 'critical'
  }
  return 'watch'
}

function nodeLatestTimestamp(section: SectionReading, node: JsonRecord) {
  const timestamps = metrics.flatMap((metric) => {
    const observedAt = getNodeSource(section, node, metric)?.observedAt
    return observedAt ? [String(observedAt)] : []
  })
  const hardwareTimestamp = node.lastReceivedAt || node.lastSeen
  if (hardwareTimestamp) timestamps.push(String(hardwareTimestamp))
  return timestamps
    .map((value) => ({ value, time: new Date(value).getTime() }))
    .filter((item) => Number.isFinite(item.time))
    .sort((left, right) => right.time - left.time)[0]?.value || null
}

function nodeTransportQuality(section: SectionReading, node: JsonRecord): Extract<ReadingQuality, 'live' | 'stale' | 'offline'> {
  const healthState = String(node.health?.state || '').toLowerCase()
  const healthLabel = String(node.health?.label || node.health?.detail || '').toLowerCase()
  if (node.active === false || healthState === 'offline' || healthLabel.includes('offline') || healthLabel.includes('no recent uplink')) return 'offline'
  if (healthLabel.includes('delayed') || healthLabel.includes('stale')) return 'stale'
  const latestAt = nodeLatestTimestamp(section, node)
  const latestMs = latestAt ? new Date(latestAt).getTime() : NaN
  if (!Number.isFinite(latestMs)) return 'offline'
  const expected = Math.max(30, numeric(section.latest?.expectedUplinkIntervalSec) || 600)
  const age = Math.max(0, (Date.now() - latestMs) / 1000)
  if (age > expected * 6) return 'offline'
  if (age > expected * 2.5) return 'stale'
  return 'live'
}

function nodeAssignedPlaces(section: SectionReading, node: JsonRecord) {
  const places = metrics.flatMap((metric) => {
    const source = getNodeSource(section, node, metric)
    const context = source?.measurementContext || source?.measurement_context
    const targetName = String(context?.targetName || context?.target_name || '').trim()
    return targetName ? [targetName] : []
  })
  return [...new Set(places)]
}

const naturalPlaceCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
})

function compareNodesByAssignedPlace(section: SectionReading, left: JsonRecord, right: JsonRecord) {
  const qualityOrder = { live: 0, stale: 1, offline: 2 }
  const qualityDifference = qualityOrder[nodeTransportQuality(section, left)] - qualityOrder[nodeTransportQuality(section, right)]
  if (qualityDifference) return qualityDifference
  const leftPlace = nodeAssignedPlaces(section, left)[0]?.trim() || ''
  const rightPlace = nodeAssignedPlaces(section, right)[0]?.trim() || ''
  if (!leftPlace && rightPlace) return 1
  if (leftPlace && !rightPlace) return -1
  const placeOrder = naturalPlaceCollator.compare(leftPlace, rightPlace)
  if (placeOrder) return placeOrder
  return naturalPlaceCollator.compare(String(left.name || left.id || ''), String(right.name || right.id || ''))
}

function formatTimestampAge(timestamp: string | null) {
  if (!timestamp) return 'No timestamp'
  const age = Math.max(0, (Date.now() - new Date(timestamp).getTime()) / 1000)
  if (!Number.isFinite(age)) return 'No timestamp'
  if (age < 60) return `${Math.max(1, Math.round(age))} sec ago`
  if (age < 3600) return `${Math.round(age / 60)} min ago`
  return `${Math.round(age / 3600)} h ago`
}

function NodeMeasurementsPanel({ section, profile, visibleMetrics, matrixStyle }: { section: SectionReading; profile?: JsonRecord; visibleMetrics: Metric[]; matrixStyle: CSSProperties }) {
  return <section className="nc-node-measurements" id={`nc-section-nodes-${section.id}`} aria-label={`${section.name} node measurements`}>
    <h3 className="sr-only">{tx("Node measurements")}</h3>
    {section.nodes.length ? [...section.nodes].sort((left, right) => compareNodesByAssignedPlace(section, left, right)).map((node, index) => {
      const nodeId = String(node.devEui || node.dev_eui || node.id || index)
      const assignedPlaces = nodeAssignedPlaces(section, node)
      const latestAt = nodeLatestTimestamp(section, node)
      const overallQuality = nodeTransportQuality(section, node)
      const freshnessLabel = overallQuality === 'offline' ?tx("Offline") : overallQuality === 'stale' ?tx("Delayed") :tx("Current")
      return <div className="nc-node-measurement" data-quality={overallQuality} style={matrixStyle} key={nodeId}>
        <div className="nc-node-measurement-identity">
          <span className="nc-node-branch" aria-hidden="true" />
          <i className="fa-solid fa-microchip" aria-hidden="true" />
          <span><strong>{String(node.name || node.id || nodeId)}</strong>{assignedPlaces.length ? <small>{assignedPlaces.join(' · ')}</small> : null}</span>
        </div>
        {visibleMetrics.map((metric) => {
          const quality = nodeMetricQuality(section, node, metric)
          const value = quality === 'live' || quality === 'stale' ? getNodeMetricValue(section, node, metric) : null
          const contextLabel = value === null ? '' : measurementContextLabel(getNodeSource(section, node, metric))
          const showContextLabel = Boolean(contextLabel) && (
            contextLabel === 'Unassigned'
              || assignedPlaces.length !== 1
              || contextLabel !== assignedPlaces[0]
          )
          const qualityLabel = quality === 'live' ? 'Current' : quality === 'stale' ? 'Delayed' : 'No data'
          return <div className="nc-node-measurement-value" data-tone={quality === 'live' ? nodeMetricTone(value, metric, profile) : 'neutral'} data-quality={quality} aria-label={`${metric.label}: ${value === null ? 'No data' : `${formatValue(value, metric)} ${readingUnit(metric.unit)}`}. ${qualityLabel}`} key={metric.key}>
            <strong>{value === null ?tx("No data") : <><span>{formatValue(value, metric)}</span><small>{readingUnit(metric.unit)}</small></>}</strong>
            {quality !== 'live' && value !== null ? <em className="nc-node-last-known">{tx(qualityLabel)}</em> : null}
            {showContextLabel ? <em className="nc-reading-target-label" title={`${tx("Separate measurement")}: ${contextLabel}`}><i className="fa-solid fa-location-dot" />{tx(contextLabel)}</em> : null}
          </div>
        })}
        <span className="nc-node-measurement-freshness" data-quality={overallQuality}><strong>{freshnessLabel}</strong><small>{formatTimestampAge(latestAt)}</small></span>
        <span className="nc-node-measurement-end" />
      </div>
    }) : <p className="nc-node-measurement-empty">{tx("No Nodes assigned.")}</p>}
  </section>
}

function normalizedDeviation(section: SectionReading, metricList: Metric[], profiles: Map<string, JsonRecord>) {
  return metricList.reduce((total, metric) => {
    const value = getValue(section, metric)
    const range = getRange(profiles.get(section.profileId), metric)
    if (value === null || !range) return total
    if (value >= range[0] && value <= range[1]) return total
    const width = Math.max(0.001, range[1] - range[0])
    return total + Math.abs(value < range[0] ? value - range[0] : value - range[1]) / width
  }, 0)
}

function getDistributionVisual(section: SectionReading, metric: Metric, profile: JsonRecord | undefined) {
  const value = getValue(section, metric)
  const optimal = getRange(profile, metric)
  const warning = getRange(profile, metric, 'warning') || optimal
  const critical = getRange(profile, metric, 'critical') || warning
  if (!optimal || !warning || !critical) return { marker: null, zones: [] as Array<{ tone: ReadingTone; left: number; width: number }> }
  const scaleMin = Math.min(critical[0], warning[0], optimal[0], value ?? critical[0])
  const scaleMax = Math.max(critical[1], warning[1], optimal[1], value ?? critical[1])
  const span = Math.max(.001, scaleMax - scaleMin)
  const position = (point: number) => Math.max(0, Math.min(100, ((point - scaleMin) / span) * 100))
  const zone = (tone: ReadingTone, start: number, end: number) => ({ tone, left: position(start), width: Math.max(0, position(end) - position(start)) })
  return {
    marker: value === null ? null : Math.max(2, Math.min(98, position(value))),
    zones: [
      zone('critical', scaleMin, warning[0]),
      zone('watch', warning[0], optimal[0]),
      zone('good', optimal[0], optimal[1]),
      zone('watch', optimal[1], warning[1]),
      zone('critical', warning[1], scaleMax),
    ].filter((item) => item.width > 0),
  }
}

function ReadingCell({ section, metric, profile, mode, onOpenTrend }: { section: SectionReading; metric: Metric; profile?: JsonRecord; mode: ReadingMode; onOpenTrend: () => void }) {
  const value = getValue(section, metric)
  const quality = getQuality(section, metric)
  const tone = getTone(section, metric, profile)
  const target = getRange(profile, metric)
  const delta = getDelta(section, metric)
  let display = value === null ? qualityLabels[quality] : `${formatValue(value, metric)} ${readingUnit(metric.unit)}`
  if (mode === 'target') {
    display = target ? `${formatValue(target[0], metric)}–${formatValue(target[1], metric)} ${readingUnit(metric.unit)}` : 'No crop target'
  } else if (mode === 'change') {
    display = delta === null ? 'No 1h baseline' : `${delta > 0 ? '+' : ''}${formatValue(delta, metric, true)} ${readingUnit(metric.unit)} / 1h`
  }
  const summaryLabel = getValueSummary(section, metric)
  const showSummaryLabel = mode === 'value' && value !== null
  return <button type="button" className="nc-reading-cell" data-tone={tone} data-quality={quality} onClick={onOpenTrend} title={`Open ${section.name} ${metric.label.toLowerCase()} trend`} aria-label={`Open ${section.name} ${metric.label} trend`}>
    <strong>{tx(display)}{showSummaryLabel ? <small className="nc-reading-average">{summaryLabel}</small> : null}</strong><i aria-label={qualityLabels[quality]} />
  </button>
}

function SectionParameterSummary({ section, profile, onOpenTrend }: { section: SectionReading; profile?: JsonRecord; onOpenTrend: (metric: Metric) => void }) {
  return <div className="nc-section-parameter-list">{metrics.map((metric) => {
    const value = getValue(section, metric)
    const quality = getQuality(section, metric)
    const target = getRange(profile, metric)
    const visual = getDistributionVisual(section, metric, profile)
    const tone = getTone(section, metric, profile)
    return <button type="button" className="nc-section-parameter-row" data-tone={tone} data-quality={quality} onClick={() => onOpenTrend(metric)} key={metric.key}>
      <span className="nc-section-parameter-label"><i className={`fa-solid ${metric.icon}`} /><span><strong>{metric.label}</strong><small>{tx("Crop target")}: {target ? `${target.map((bound) => formatValue(bound, metric)).join('–')} ${readingUnit(metric.unit)}` : tx("No target")}</small></span></span>
      <span className="nc-section-parameter-track" data-empty={!visual.zones.length}>{visual.zones.map((zone, index) => <span data-tone={zone.tone} style={{ left: `${zone.left}%`, width: `${zone.width}%` }} key={index} />)}{visual.marker !== null ? <i style={{ left: `${visual.marker}%` }} data-tone={tone} /> : null}</span>
      <strong className="nc-section-parameter-reading">{value === null ? tx(qualityLabels[quality]) : <>{formatValue(value, metric)} <small>{readingUnit(metric.unit)}</small></>}</strong>
      <small className="nc-section-parameter-quality">{tx(qualityLabels[quality])}</small>
    </button>
  })}</div>
}

function PinnedSparkline({ points, target, metric, label, periodLabel = '24h' }: { points: HistoryPoint[]; target: [number, number] | null; metric: Metric; label: string; periodLabel?: string }) {
  const width = 320
  const height = 72
  const padding = 4
  const values = points.map((point) => point.value).filter(Number.isFinite)
  const domainValues = target ? [...values, ...target] : values
  const rawMin = Math.min(...domainValues)
  const rawMax = Math.max(...domainValues)
  const rawSpan = Math.max(0.001, rawMax - rawMin)
  const domainPadding = Math.max(rawSpan * 0.08, 10 ** -metric.decimals)
  const domainMin = rawMin - domainPadding
  const domainMax = rawMax + domainPadding
  const domainSpan = Math.max(0.001, domainMax - domainMin)
  const x = (index: number) => padding + (index / Math.max(1, points.length - 1)) * (width - padding * 2)
  const y = (value: number) => padding + ((domainMax - value) / domainSpan) * (height - padding * 2)
  const segments: Array<Array<{ index: number; value: number }>> = []
  points.forEach((point, index) => {
    if (!Number.isFinite(point.value)) return
    if (index === 0 || !Number.isFinite(points[index - 1].value)) segments.push([])
    segments.at(-1)!.push({ index, value: point.value })
  })
  const targetTop = target ? Math.min(y(target[0]), y(target[1])) : 0
  const targetHeight = target ? Math.max(2, Math.abs(y(target[0]) - y(target[1]))) : 0
  const lastPoint = points.at(-1)
  const middlePoint = points[Math.floor((points.length - 1) / 2)]
  const formatTime = (point: HistoryPoint | undefined) => point?.observedAt
    ? new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(point.observedAt))
    : '—'

  return <figure className="nc-pinned-chart" data-metric={metric.key} aria-label={`${label}, ${periodLabel} history`}>
    <figcaption>{metric.label} {tx("over the last")} {periodLabel}</figcaption>
    <span className="nc-pinned-y-title">{metric.short} ({readingUnit(metric.unit)})</span>
    <div className="nc-pinned-y-scale"><span>{formatValue(domainMax, metric)}</span><span>{formatValue((domainMin + domainMax) / 2, metric)}</span><span>{formatValue(domainMin, metric)}</span></div>
    <svg className="nc-pinned-sparkline" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-hidden="true">
      <line className="nc-pinned-chart-grid" x1={padding} y1={padding} x2={width - padding} y2={padding} />
      <line className="nc-pinned-chart-grid" x1={padding} y1={height / 2} x2={width - padding} y2={height / 2} />
      <line className="nc-pinned-chart-grid" x1={padding} y1={height - padding} x2={width - padding} y2={height - padding} />
      {target ? <rect className="nc-pinned-chart-target" x={padding} y={targetTop} width={width - padding * 2} height={targetHeight} rx="2" /> : null}
      {segments.map((segment) => {
        const line = segment.map((point) => `${x(point.index)},${y(point.value)}`).join(' ')
        const area = `${x(segment[0].index)},${height - padding} ${line} ${x(segment.at(-1)!.index)},${height - padding}`
        return <g key={segment[0].index}><polygon className="nc-pinned-chart-area" points={area} /><polyline className="nc-pinned-chart-line" points={line} /></g>
      })}
      {lastPoint && Number.isFinite(lastPoint.value) ? <circle className="nc-pinned-chart-point" cx={x(points.length - 1)} cy={y(lastPoint.value)} r="3.5" /> : null}
    </svg>
    <div className="nc-pinned-x-axis"><span>{formatTime(points[0])}</span><strong>{tx("Time (")}{periodLabel})</strong><span>{formatTime(middlePoint)}</span><span>{formatTime(lastPoint)}</span></div>
  </figure>
}

function TrendPreviewChart({ points, target, metric, periodLabel }: { points: HistoryPoint[]; target: [number, number] | null; metric: Metric; periodLabel: TrendRangeKey }) {
  const chartRef = useRef<HTMLDivElement>(null)
  const { language } = useInterfaceLanguage()

  useEffect(() => {
    const element = chartRef.current
    if (!element || !points.length) return
    const chart = renderTrendChart(element, {
      metric: { ...metric, unit: readingUnit(metric.unit) },
      series: [{ name: metric.label, points: points.map(point => ({
        ...point, value: displayReading(point.value, readingUnit(metric.unit)),
        rawMaximum: point.rawMaximum && { ...point.rawMaximum, value: displayReading(point.rawMaximum.value, readingUnit(metric.unit)) },
      })) }],
      target: target ? [displayReading(target[0], readingUnit(metric.unit)), displayReading(target[1], readingUnit(metric.unit))] : null,
      rangeKey: periodLabel,
      stepMinutes: trendRanges[periodLabel].stepMinutes,
    })
    if (!chart) return

    const observer = new ResizeObserver(() => chart.resize())
    observer.observe(element)
    return () => { observer.disconnect(); chart.dispose() }
  }, [language, metric, periodLabel, points, target])

  return <div ref={chartRef} className="nc-trend-echart" role="img" aria-label={`${metric.label} ${periodLabel} trend chart`} />
}

export default function ReadingsWorkspace() {
  const navigate = useNavigate()
  const location = useLocation()
  const focusedId = new URLSearchParams(location.search).get('node')?.toLowerCase()
  const [focusedNode, setFocusedNode] = useState<JsonRecord | null>(null)
  const [sections, setSections] = useState<SectionReading[]>([])
  const [areaOptions, setAreaOptions] = useState<Array<[string, string]>>([])
  const [profiles, setProfiles] = useState<Map<string, JsonRecord>>(new Map())
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [areaFilter, setAreaFilter] = useState('all')
  const [attentionOnly, setAttentionOnly] = useState(false)
  const [sortBy, setSortBy] = useState('severity')
  const [mode, setMode] = useState<ReadingMode>('value')
  const [visibleKeys, setVisibleKeys] = useState<string[]>(storedVisibleKeys)
  const [hiddenKeys, setHiddenKeys] = useState<string[]>(storedHiddenKeys)
  const [columnsOpen, setColumnsOpen] = useState(false)
  const settingsRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!columnsOpen) return
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !settingsRef.current?.contains(e.target)) setColumnsOpen(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setColumnsOpen(false)
      settingsRef.current?.querySelector('button')?.focus()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [columnsOpen])
  const [pinned, setPinned] = useState<string[]>([])
  const [drawerId, setDrawerId] = useState<string | null>(null)
  const [expandedSectionId, setExpandedSectionId] = useState<string | null>(null)
  const [summarySectionId, setSummarySectionId] = useState('')
  const [lensMetricKey, setLensMetricKey] = useState('humidity')
  const [pinnedHistory, setPinnedHistory] = useState<Record<string, PinnedHistoryState>>({})
  const [trendPreview, setTrendPreview] = useState<{ sectionId: string; metricKey: string } | null>(null)
  const [trendRange, setTrendRange] = useState<TrendRangeKey>('24h')
  const [trendPreviewHistory, setTrendPreviewHistory] = useState<PinnedHistoryState>({ status: 'empty', points: [] })
  const [refreshToken, setRefreshToken] = useState(0)
  const hasLoadedRef = useRef(false)

  const focusedSection = focusedId && focusedNode ? sections.find(section => section.id === String(focusedNode.sectionId || focusedNode.section_id)) : undefined
  useEffect(() => {
    if (location.pathname !== '/readings') return
    document.body.dataset.viewScope = 'site'
    const zoneContextValue = document.getElementById('zoneContextValue')
    if (zoneContextValue) zoneContextValue.textContent = focusedId ? focusedSection?.name || '—' : 'All sections'
    return () => { delete document.body.dataset.viewScope }
  }, [location.pathname, focusedId, focusedSection?.name])

  useEffect(() => {
    try {
      window.localStorage.setItem(readingsColumnsStorageKey, JSON.stringify(visibleKeys))
    } catch {
      // Storage restrictions must not prevent the readings workspace from working.
    }
  }, [visibleKeys])

  useEffect(() => {
    try {
      window.localStorage.setItem(readingsHiddenColumnsStorageKey, JSON.stringify(hiddenKeys))
    } catch {
      // Storage restrictions must not prevent automatic column selection.
    }
  }, [hiddenKeys])

  const metricScopeSections = useMemo(() => sections.filter((section) =>
    areaFilter === 'all' || section.areaId === areaFilter
  ), [sections, areaFilter])
  const availableMetricKeys = useMemo(() => metrics.filter((metric) => metricScopeSections.some((section) =>
      section.availableMetrics.has(metric.key)
        || section.configuredMetrics.has(metric.key)
        || getObservation(section, metric) !== null
        || getValue(section, metric) !== null
    )).map((metric) => metric.key), [metricScopeSections])
  const availableMetricKeySet = useMemo(() => new Set(availableMetricKeys), [availableMetricKeys])
  const effectiveVisibleKeys = useMemo(() => {
    const selected = availableMetricKeys.filter((key) => !hiddenKeys.includes(key))
    return selected.length ? selected : availableMetricKeys.slice(0, 1)
  }, [availableMetricKeys, hiddenKeys])
  const activePreset = matchingPreset(effectiveVisibleKeys, availableMetricKeys)

  useEffect(() => {
    let cancelled = false
    async function load() {
      const initialLoad = !hasLoadedRef.current
      if (initialLoad) setStatus('loading')
      setRefreshing(true)
      setError('')
      try {
        const [dashboardResult, profilesResult, areasResult, sectionsResult, nodesResult] = await Promise.allSettled([
          neurocropApi.getDashboard(),
          neurocropApi.getCropProfiles(),
          neurocropApi.getAreas(),
          neurocropApi.getSections(),
          focusedId ? neurocropApi.getNodes() : Promise.resolve(null),
        ])
        if (cancelled) return
        if (dashboardResult.status === 'rejected' && sectionsResult.status === 'rejected') {
          throw dashboardResult.reason
        }
        const dashboardPayload = dashboardResult.status === 'fulfilled' ? dashboardResult.value as JsonRecord : {}
        const profilesPayload = profilesResult.status === 'fulfilled' ? profilesResult.value as JsonRecord : { profiles: [] }
        const areasPayload = areasResult.status === 'fulfilled' ? areasResult.value as JsonRecord : { areas: [] }
        const sectionsPayload = sectionsResult.status === 'fulfilled' ? sectionsResult.value as JsonRecord : { sections: [] }
        const profileMap = new Map<string, JsonRecord>()
        asArray(profilesPayload?.profiles).forEach((profile) => {
          const id = String(profile.id || profile.key || profile.slug || '')
          if (id) profileMap.set(id, profile)
        })
        const dashboardAreas = recordArray(dashboardPayload, ['sites', 'areas'])
        const managementAreas = recordArray(areasPayload, ['areas', 'sites', 'items'])
        const availableAreas = dashboardAreas.length ? dashboardAreas : managementAreas
        const mergedAreaOptions = new Map<string, string>()
        ;[...dashboardAreas, ...managementAreas].forEach((area) => {
          const id = areaIdentity(area)
          if (id) mergedAreaOptions.set(id, areaLabel(area))
        })
        setAreaOptions([...mergedAreaOptions])

        let flatSections = dashboardAreas.flatMap((site) => {
          const areaId = areaIdentity(site)
          return recordArray(site, ['zones', 'sections']).map((zone) => ({ site: { ...site, id: areaId, name: areaLabel(site) }, zone }))
        })
        if (!flatSections.length) {
          const managementSections = recordArray(sectionsPayload, ['sections', 'zones', 'items'])
          const areasById = new Map(availableAreas.map((area) => [areaIdentity(area), area]))
          flatSections = managementSections.map((zone) => {
            const areaId = String(zone.areaId || zone.area_id || zone.siteId || zone.site_id || zone.area?.id || zone.site?.id || '')
            const sourceArea = areasById.get(areaId) || zone.area || zone.site || { id: areaId, name: zone.areaName || zone.area_name || zone.siteName || zone.site_name || 'Unassigned' }
            return { site: { ...sourceArea, id: areaId, name: areaLabel(sourceArea) }, zone }
          })
        }
        const baseSections = flatSections.map(({ site, zone }): SectionReading => {
          const profileId = String(zone.profile?.id || zone.profile || zone.profileId || zone.profile_id || zone.cropProfile || zone.crop_profile || 'default')
          const profile = profileMap.get(profileId)
          return {
            id: String(zone.id), name: String(zone.name || zone.id), areaId: String(site.id), areaName: String(site.name || site.id),
            profileId, profileName: String(profile?.name || zone.profileName || profileId || 'No profile'),
            availableMetrics: new Set(asArray<string>(zone.availableMetrics)), configuredMetrics: new Set(asArray<string>(zone.configuredMetrics)),
            nodes: asArray(zone.batteryNodes), latest: null, loadFailed: false,
          }
        })
        setProfiles(profileMap)
        setSections((current) => baseSections.map((section) => {
          const previous = current.find((item) => item.id === section.id)
          return previous ? { ...section, latest: previous.latest, loadFailed: previous.loadFailed } : section
        }))
        setPinned((current) => current.filter((id) => baseSections.some((section) => section.id === id)))
        setStatus('ready')
        hasLoadedRef.current = true

        let requestedSections = baseSections
        if (focusedId) {
          if (nodesResult.status === 'rejected') throw nodesResult.reason
          const node = recordArray(nodesResult.value as JsonRecord, ['nodes', 'items']).find(item =>
            normalizedNodeId(item.devEui || item.dev_eui) === focusedId)
          setFocusedNode(node || null)
          requestedSections = baseSections.filter(section => section.id === String(node?.sectionId || node?.section_id))
        }
        const latestResults = await loadLatestReadings(requestedSections)
        if (cancelled) return
        const latestBySection = new Map(latestResults.map((result) => [result.id, result]))
        setSections((current) => current.map((section) => {
          const result = latestBySection.get(section.id)
          if (!result) return section
          return {
            ...section,
            latest: mergeLatestReadings(section.latest, result.latest),
            loadFailed: result.loadFailed,
          }
        }))
      } catch (loadError) {
        if (cancelled) return
        setError(loadError instanceof Error ? loadError.message : 'Live readings could not be loaded.')
        setStatus(hasLoadedRef.current ? 'ready' : 'error')
      } finally {
        if (!cancelled) setRefreshing(false)
      }
    }
    load()
    const interval = window.setInterval(() => {
      if (!document.hidden) setRefreshToken((value) => value + 1)
    }, 60_000)
    return () => { cancelled = true; window.clearInterval(interval) }
  }, [location.pathname, refreshToken, focusedId])

  useEffect(() => {
    if (!drawerId && !trendPreview) return
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setDrawerId(null)
      setTrendPreview(null)
    }
    document.addEventListener('keydown', close)
    return () => document.removeEventListener('keydown', close)
  }, [drawerId, trendPreview])

  useEffect(() => {
    if (!pinned.length) return
    let cancelled = false
    if (!historySupportedMetricKeys.has(lensMetricKey)) return

    const to = new Date()
    const from = new Date(to.getTime() - 24 * 60 * 60 * 1000)
    pinned.forEach(async (sectionId) => {
      const key = `${sectionId}:${lensMetricKey}`
      try {
        const payload = await neurocropApi.getHistory({
          sectionId,
          metric: lensMetricKey,
          from: from.toISOString(),
          to: to.toISOString(),
          stepMinutes: 60,
        }) as JsonRecord
        if (cancelled) return
        const points = asArray(payload?.points).map((point) => ({
          observedAt: String(point.observedAt || point.receivedAt || ''),
          value: numeric(point.value) ?? NaN,
        })).filter((point): point is HistoryPoint => Boolean(point.observedAt))
        setPinnedHistory((current) => ({ ...current, [key]: { status: points.length >= 2 ? 'ready' : 'empty', points } }))
      } catch {
        if (cancelled) return
        setPinnedHistory((current) => ({ ...current, [key]: { status: 'error', points: [] } }))
      }
    })

    return () => { cancelled = true }
  }, [pinned, lensMetricKey, refreshToken])

  useEffect(() => {
    if (!trendPreview) return
    let cancelled = false
    const range = trendRanges[trendRange]
    const to = new Date()
    const from = new Date(to.getTime() - range.hours * 60 * 60 * 1000)

    neurocropApi.getHistory({
      sectionId: trendPreview.sectionId,
      metric: trendPreview.metricKey,
      from: from.toISOString(),
      to: to.toISOString(),
      stepMinutes: range.stepMinutes,
      includeMaximum: 'true',
    }).then((payload) => {
      if (cancelled) return
      const response = payload as JsonRecord
      const points = normalizeTrendPoints(asArray(response?.points))
      setTrendPreviewHistory({ status: points.some(point => Number.isFinite(point.value)) ? 'ready' : 'empty', points })
    }).catch(() => {
      if (!cancelled) setTrendPreviewHistory({ status: 'error', points: [] })
    })

    return () => { cancelled = true }
  }, [trendPreview, trendRange, refreshToken])

  const visibleMetrics = useMemo(() => effectiveVisibleKeys.map((key) => metrics.find((metric) => metric.key === key)).filter((metric): metric is Metric => Boolean(metric)), [effectiveVisibleKeys])
  const visibleSections = useMemo(() => sections.filter((section) => {
    if (areaFilter !== 'all' && section.areaId !== areaFilter) return false
    if (!attentionOnly) return true
    return visibleMetrics.some((metric) => ['watch', 'critical'].includes(getTone(section, metric, profiles.get(section.profileId))))
  }).sort((left, right) => {
    if (sortBy === 'freshest') return (getAgeSeconds(left) ?? Infinity) - (getAgeSeconds(right) ?? Infinity)
    if (sortBy === 'oldest') return (getAgeSeconds(right) ?? Infinity) - (getAgeSeconds(left) ?? Infinity)
    if (sortBy === 'area') return left.areaName.localeCompare(right.areaName) || left.name.localeCompare(right.name)
    if (sortBy === 'section') return left.name.localeCompare(right.name)
    return normalizedDeviation(right, visibleMetrics, profiles) - normalizedDeviation(left, visibleMetrics, profiles)
  }), [sections, areaFilter, attentionOnly, sortBy, visibleMetrics, profiles])

  const freshness = sections.reduce((counts, section) => {
    counts[getSectionFreshness(section)] += 1
    return counts
  }, { live: 0, stale: 0, offline: 0 })
  const readingsUnavailable = status === 'error' && !sections.length
  const selectedSection = sections.find((section) => section.id === drawerId)
  const trendPreviewSection = sections.find((section) => section.id === trendPreview?.sectionId)
  const trendPreviewMetric = metrics.find((metric) => metric.key === trendPreview?.metricKey)
  const pinnedSections = pinned.map((id) => sections.find((section) => section.id === id)).filter((section): section is SectionReading => Boolean(section))
  const lensMetric = metrics.find((metric) => metric.key === lensMetricKey) || metrics[0]
  const summarySection = visibleSections.find((section) => section.id === summarySectionId) || visibleSections[0]
  const matrixStyle = { gridTemplateColumns: `minmax(15rem,1.3fr) repeat(${visibleMetrics.length},minmax(7.5rem,.7fr)) minmax(7.75rem,.72fr) 2.5rem`, minWidth: `${27 + visibleMetrics.length * 8}rem` }
  function selectPreset(preset: typeof presets[number]) {
    const presetKeys = new Set<string>(preset.keys)
    const availablePresetKeys = preset.keys.filter((key) => availableMetricKeySet.has(key))
    if (!availablePresetKeys.length) return
    setVisibleKeys(availablePresetKeys)
    setHiddenKeys(metrics.map((metric) => metric.key).filter((key) => !presetKeys.has(key)))
  }

  function toggleMetric(key: string) {
    if (!availableMetricKeySet.has(key)) return
    const isVisible = effectiveVisibleKeys.includes(key)
    if (isVisible && effectiveVisibleKeys.length === 1) return
    setVisibleKeys((current) => isVisible ? current.filter((item) => item !== key) : [...new Set([...current, key])])
    setHiddenKeys((hidden) => isVisible
      ? (hidden.includes(key) ? hidden : [...hidden, key])
      : hidden.filter((item) => item !== key))
  }

  function togglePin(id: string) {
    setPinned((current) => current.includes(id) ? current.filter((item) => item !== id) : current.length < 3 ? [...current, id] : current)
  }

  function toggleSectionNodes(id: string) {
    setExpandedSectionId((current) => current === id ? null : id)
  }

  function openMetricTrend(section: SectionReading, metric: Metric) {
    openTrend({
      areaId: section.areaId,
      sectionId: section.id,
      metricKey: metric.key,
    })
    navigate('/history')
  }

  function openTrendPreview(section: SectionReading, metric: Metric) {
    setDrawerId(null)
    setTrendRange('24h')
    setTrendPreviewHistory({ status: 'loading', points: [] })
    setTrendPreview({ sectionId: section.id, metricKey: metric.key })
  }

  if (focusedId) {
    const node = focusedNode && normalizedNodeId(focusedNode.devEui || focusedNode.dev_eui) === focusedId ? focusedNode : null
    const measured = focusedSection && node ? metrics.flatMap(metric => {
      const quality = nodeMetricQuality(focusedSection, node, metric)
      const value = getNodeMetricValue(focusedSection, node, metric)
      return (quality === 'live' || quality === 'stale') && value !== null
        ? [{ metric, quality, value, source: getNodeSource(focusedSection, node, metric) }]
        : []
    }) : []
    return <main className="nc-readings-workspace" aria-busy={refreshing} data-focused-node={focusedId}>
      <header className="nc-readings-hero">
        <div><p className="nc-overline">{tx('Readings')}</p><h1>{node?.name || focusedId.toUpperCase()}</h1>
          {focusedSection && <p>{[...new Set([focusedSection.areaName, focusedSection.name])].join(' · ')}</p>}
        </div>
        <div className="nc-readings-actions">
          <Link className="nc-node-data-reset" to="/readings">{tx('All readings')}</Link>
          <button type="button" disabled={refreshing} onClick={() => setRefreshToken(value => value + 1)}><i className="fa-solid fa-rotate" aria-hidden="true" />{tx('Refresh')}</button>
        </div>
      </header>
      {(error || focusedSection?.loadFailed) && <p role="alert">{tx('Readings could not be loaded')}</p>}
      {measured.length > 0
        ? <section className="nc-focused-measurements" aria-label={tx('Node measurements')}>
          {measured.map(({ metric, source, value, quality }) => {
            return <article key={metric.key} data-metric={metric.key}>
              <span>{tx(metric.label)}</span><strong>{formatValue(value, metric)} {readingUnit(metric.unit)}</strong>
              <small>{tx(quality === 'live' ? 'Current' : 'Delayed')}</small>
              {source?.observedAt && Number.isFinite(Date.parse(source.observedAt)) && <small><time dateTime={source.observedAt}>{new Date(source.observedAt).toLocaleString()}</time></small>}
              {measurementContextLabel(source) && <small>{measurementContextLabel(source)}</small>}
            </article>
          })}
        </section>
        : !error && !focusedSection?.loadFailed && <p role="status">{refreshing || status === 'loading' ? tx('Loading…') : tx(node && focusedSection ? 'No data' : 'Node or assigned area unavailable')}</p>}
    </main>
  }

  return <main className="nc-readings-workspace" aria-busy={status === 'loading'}>
    <header className="nc-readings-hero">
      <div><p className="nc-overline">{tx("Live workspace")}</p><h1>{tx("Live readings, section by section.")}</h1><p>{tx("Compare current measurements across the operation. Cell color shows crop status; the small marker shows whether the reading can be trusted.")}</p></div>
      <div className="nc-readings-actions"><span><strong>{readingsUnavailable ?tx("Sections unavailable") : `${sections.length} sections monitored`}</strong><small>{refreshing ?tx("Refreshing current measurements…") : readingsUnavailable ?tx("Live data could not be loaded") :tx("Updated from live node packets")}</small></span><button type="button" onClick={() => setRefreshToken((value) => value + 1)} disabled={refreshing}><i className="fa-solid fa-rotate" />{tx("Refresh")}</button></div>
    </header>

    {status === 'error' ? <section className="nc-readings-state" role="alert"><i className="fa-solid fa-triangle-exclamation" /><div><strong>{tx("Readings could not be loaded")}</strong><p>{error}</p></div><button type="button" onClick={() => setRefreshToken((value) => value + 1)}>{tx("Try again")}</button></section> : null}
    <section className="nc-readings-health" aria-label={tx("Live data availability")}><div><b>{readingsUnavailable ? '—' : freshness.live}</b><span><strong>{tx("Current")}</strong><small>{tx("Arriving on schedule")}</small></span></div><div data-state="stale"><b>{readingsUnavailable ? '—' : freshness.stale}</b><span><strong>{tx("Delayed")}</strong><small>{tx("Usable, clearly marked")}</small></span></div><div data-state="offline"><b>{readingsUnavailable ? '—' : freshness.offline}</b><span><strong>{tx("Interrupted")}</strong><small>{tx("No current aggregate")}</small></span></div><p><i className="fa-solid fa-circle-info" /> {tx("Missing, stale and uninstalled sensors are never converted to zero.")}</p></section>

    <section className="nc-readings-matrix" aria-labelledby="nc-readings-title">
      <header><div><p className="nc-overline">{tx("Live readings")}</p><h2 id="nc-readings-title">{tx("Every current reading in one place")}</h2><span>{tx("Choose a working set instead of forcing all 13 parameters onto every screen.")}</span></div></header>
      <div className="nc-readings-controls">
        <div className="nc-area-tabs" role="tablist" aria-label={tx("Filter by Area")}>
          <button type="button" role="tab" aria-selected={areaFilter === 'all'} className={areaFilter === 'all' ? 'active' : ''} onClick={() => setAreaFilter('all')}>{tx("All areas")} <b aria-label={`${sections.length} sections`}>{sections.length}</b></button>
          {areaOptions.map(([id, name]) => {
            const sectionCount = sections.filter((section) => section.areaId === id).length
            const active = areaFilter === id
            return <button type="button" role="tab" aria-selected={active} className={active ? 'active' : ''} onClick={() => setAreaFilter(id)} key={id}>{name}<b aria-label={`${sectionCount} sections`}>{sectionCount}</b></button>
          })}
        </div>
        <div className="nc-readings-control-actions"><button type="button" className={attentionOnly ? 'active' : ''} onClick={() => setAttentionOnly(!attentionOnly)}><i className="fa-solid fa-filter" />{tx("Only deviations")}</button></div>
      </div>
      <>
        <div className="nc-readings-viewbar"><div className="nc-reading-presets">{presets.map((preset) => {
          const availableCount = preset.keys.filter((key) => availableMetricKeySet.has(key)).length
          return <button type="button" className={activePreset === preset.key ? 'active' : ''} onClick={() => selectPreset(preset)} disabled={!availableCount} key={preset.key}><i className={`fa-solid ${preset.icon}`} />{preset.label}<b>{availableCount}</b></button>
        })}</div><div ref={settingsRef} className="nc-column-control"><button type="button" className={columnsOpen ? 'active' : ''} aria-expanded={columnsOpen} onClick={() => setColumnsOpen(!columnsOpen)}><i className="fa-solid fa-table-columns" />{tx("Table settings")}</button>{columnsOpen ? <div className="nc-column-menu"><header><strong>{tx("Table settings")}</strong><button onClick={() => setColumnsOpen(false)} aria-label={tx("Close")}><i className="fa-solid fa-xmark" /></button></header><label className="nc-sort"><span>{tx("Sort")}</span><select value={sortBy} onChange={(event) => setSortBy(event.target.value)}><option value="severity">{tx("Most outside target")}</option><option value="freshest">{tx("Freshest data")}</option><option value="oldest">{tx("Oldest data")}</option><option value="area">{tx("Area")}</option><option value="section">{tx("Area / group")}</option></select></label><strong>{tx("Visible parameters")}</strong>{(['climate', 'root', 'lighting', 'system'] as const).map((group) => <fieldset key={group}><legend>{group === 'root' ?tx("Root zone") : group}</legend>{metrics.filter((metric) => metric.group === group).map((metric) => {
          const available = availableMetricKeySet.has(metric.key)
          return <label className={available ? '' : 'unavailable'} aria-disabled={!available} title={available ? undefined :tx("No sensors for this parameter in the selected Area")} key={metric.key}><input type="checkbox" checked={available && effectiveVisibleKeys.includes(metric.key)} disabled={!available} onChange={() => toggleMetric(metric.key)} /><i className={`fa-solid ${metric.icon}`} /><span>{metric.label}</span><small>{available ? readingUnit(metric.unit) :tx("Unavailable")}</small></label>
        })}</fieldset>)}</div> : null}</div></div>
        <div className="nc-reading-display-row"><div className="nc-segmented" role="group" aria-label={tx("Reading display")}><button className={mode === 'value' ? 'active' : ''} onClick={() => setMode('value')}>{tx("Values")}</button><button className={mode === 'target' ? 'active' : ''} onClick={() => setMode('target')}>{tx("Against target")}</button><button className={mode === 'change' ? 'active' : ''} onClick={() => setMode('change')}>{tx("1h change")}</button></div><div className="nc-reading-legend"><span><i data-state="good" />{tx("Within crop target")}</span><span><i data-state="watch" />{tx("Outside target")}</span><span><i data-state="critical" />{tx("Critical")}</span><span><b />{tx("Data quality marker")}</span></div></div>
        <div className="nc-readings-matrix-scroll">
          <div className="nc-readings-row nc-readings-row-head" style={matrixStyle}><span>{tx("Area / group")}</span>{visibleMetrics.map((metric) => <span key={metric.key}>{metric.short}<small>{readingUnit(metric.unit)}</small></span>)}<span>{tx("Latest data")}</span><span /></div>
          {status === 'loading' && !sections.length ? Array.from({ length: 4 }, (_, index) => <div className="nc-reading-skeleton" key={index} />) : visibleSections.map((section) => {
            const expanded = expandedSectionId === section.id
            return <Fragment key={section.id}>
              <div className={`nc-readings-row nc-section-summary-row ${expanded ? 'expanded' : ''}`} style={matrixStyle}>
                <div className="nc-reading-section"><span data-state={normalizedDeviation(section, visibleMetrics, profiles) > 0 ? 'watch' : 'good'} /><button type="button" onClick={() => toggleSectionNodes(section.id)} title={`${section.name} · ${section.areaName} · ${section.profileName}`} aria-expanded={expanded} aria-controls={`nc-section-nodes-${section.id}`}><strong>{section.name}</strong></button><button type="button" className={pinned.includes(section.id) ? 'pinned' : ''} disabled={!pinned.includes(section.id) && pinned.length >= 3} onClick={() => togglePin(section.id)} aria-pressed={pinned.includes(section.id)} aria-label={`${pinned.includes(section.id) ? 'Unpin' : 'Pin'} ${section.name}`}><i className="fa-solid fa-thumbtack" /></button></div>
                {section.nodes.length ? visibleMetrics.map((metric) => <ReadingCell section={section} metric={metric} profile={profiles.get(section.profileId)} mode={mode} onOpenTrend={() => openTrendPreview(section, metric)} key={metric.key} />) : visibleMetrics.length ? <div className="nc-section-no-nodes" style={{ gridColumn: `2 / span ${visibleMetrics.length}` }}><i className="fa-solid fa-circle-minus" />{tx("No Nodes assigned.")}</div> : null}
                <span className="nc-reading-freshness" data-quality={getSectionFreshness(section)}><strong>{section.nodes.length ? <>{formatAge(section)} · {numeric(section.latest?.reportingNodes) ?? section.nodes.filter((node) => node.active !== false).length} {tx("reporting")} · {numeric(section.latest?.registeredNodes) ?? section.nodes.length} {tx("registered")}</> : visibleMetrics.length ? '—' : tx("No Nodes assigned.")}</strong></span>
                <button className="nc-reading-open" onClick={() => toggleSectionNodes(section.id)} disabled={!section.nodes.length} aria-expanded={expanded} aria-controls={`nc-section-nodes-${section.id}`} aria-label={`${expanded ? 'Hide' : 'Show'} ${section.name} node measurements`}><i className={`fa-solid fa-chevron-${expanded ? 'up' : 'down'}`} /></button>
              </div>
              {expanded && section.nodes.length ? <NodeMeasurementsPanel section={section} profile={profiles.get(section.profileId)} visibleMetrics={visibleMetrics} matrixStyle={matrixStyle} /> : null}
            </Fragment>
          })}
          {status === 'ready' && !visibleSections.length ? <div className="nc-readings-empty">{tx("No sections match the selected filters.")}</div> : null}
        </div>
      </>
    </section>

    {pinnedSections.length ? <section className="nc-pinned-comparison"><header><div><p className="nc-overline">{tx("Pinned comparison ·")} {pinnedSections.length}/3</p><h2>{tx("Keep the sections you are managing together")}</h2></div><label><span>{tx("Compare")}</span><select value={lensMetricKey} onChange={(event) => setLensMetricKey(event.target.value)}>{metrics.map((metric) => <option value={metric.key} key={metric.key}>{metric.label}</option>)}</select></label></header><div>{pinnedSections.map((section) => {
      const value = getValue(section, lensMetric)
      const profile = profiles.get(section.profileId)
      const target = getRange(profile, lensMetric)
      const tone = getTone(section, lensMetric, profile)
      const history = historySupportedMetricKeys.has(lensMetricKey)
        ? pinnedHistory[`${section.id}:${lensMetricKey}`] || { status: 'loading', points: [] }
        : { status: 'unsupported' as const, points: [] }
      const firstPoint = history.points[0]
      const lastPoint = history.points.at(-1)
      const historyDelta = firstPoint && lastPoint ? lastPoint.value - firstPoint.value : null
      return <article data-tone={tone} key={section.id}>
        <div className="nc-pinned-card-head"><span><i /><span><small>{section.areaName}</small><h3>{section.name}</h3></span></span><button type="button" onClick={() => togglePin(section.id)} aria-label={`Unpin ${section.name}`}><i className="fa-solid fa-xmark" /></button></div>
        <div className="nc-pinned-value-row"><strong>{formatValue(value, lensMetric)} <small>{readingUnit(lensMetric.unit)}</small></strong><span>{historyDelta === null ?tx("24h change pending") : `${historyDelta > 0 ? '+' : ''}${formatValue(historyDelta, lensMetric, true)} ${readingUnit(lensMetric.unit)} / 24h`}</span></div>
        {history.status === 'ready' ? <PinnedSparkline points={history.points} target={target} metric={lensMetric} label={`${section.name} ${lensMetric.label}`} /> : <div className="nc-pinned-chart-state" data-state={history.status}>{history.status === 'loading' ?tx("Loading 24h history…") : history.status === 'unsupported' ? `24h history is unavailable for ${lensMetric.label.toLowerCase()}` : history.status === 'error' ?tx("History could not be loaded") :tx("Not enough history for a graph yet")}</div>}
        <div className="nc-pinned-card-footer"><span><small>{tx("Crop target")}</small><strong>{target?.map((bound) => formatValue(bound, lensMetric)).join('–') ||tx("Not set")} {target ? readingUnit(lensMetric.unit) : ''}</strong></span><button type="button" onClick={() => setDrawerId(section.id)}>{tx("Inspect")} <i className="fa-solid fa-arrow-right" /></button></div>
      </article>
    })}</div></section> : null}

    {summarySection ? <section className="nc-section-summary"><header className="nc-section-summary-head"><div><p className="nc-overline">{tx("Area / group details")}</p><h2>{summarySection.name}</h2><span>{summarySection.areaName} · {summarySection.profileName} · {formatAge(summarySection)}</span></div><label><span>{tx("Select Area or group")}</span><select value={summarySection.id} onChange={(event) => setSummarySectionId(event.target.value)}>{visibleSections.map((section) => <option value={section.id} key={section.id}>{section.areaName} · {section.name}</option>)}</select></label></header><SectionParameterSummary section={summarySection} profile={profiles.get(summarySection.profileId)} onOpenTrend={(metric) => openTrendPreview(summarySection, metric)} /></section> : null}

    {trendPreviewSection && trendPreviewMetric ? <ModalPortal><div className="nc-readings-drawer-backdrop nc-trend-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target) setTrendPreview(null) }}><aside className="nc-readings-drawer nc-trend-preview" role="dialog" aria-modal="true" aria-label={`${trendPreviewSection.name} ${trendPreviewMetric.label} trend`}><header><div><p className="nc-overline">{tx("Measurement trend")}</p><h2>{trendPreviewMetric.label}</h2><span>{trendPreviewSection.areaName} · {trendPreviewSection.name}</span></div><button type="button" onClick={() => setTrendPreview(null)} aria-label={tx("Close")}><i className="fa-solid fa-xmark" /></button></header><div className="nc-trend-preview-body"><div className="nc-trend-current" data-tone={getTone(trendPreviewSection, trendPreviewMetric, profiles.get(trendPreviewSection.profileId))}><span><small>{tx("Current reading")}</small><strong>{formatValue(getValue(trendPreviewSection, trendPreviewMetric), trendPreviewMetric)} <em>{readingUnit(trendPreviewMetric.unit)}</em></strong></span><span><small>{tx("Crop target")}</small><strong>{getRange(profiles.get(trendPreviewSection.profileId), trendPreviewMetric)?.map((bound) => formatValue(bound, trendPreviewMetric)).join('–') ||tx("Not set")} <em>{getRange(profiles.get(trendPreviewSection.profileId), trendPreviewMetric) ? readingUnit(trendPreviewMetric.unit) : ''}</em></strong></span></div><div className="nc-trend-range" role="group" aria-label={tx("Trend period")}>{(Object.keys(trendRanges) as TrendRangeKey[]).map((range) => <button type="button" className={trendRange === range ? 'active' : ''} onClick={() => { setTrendPreviewHistory({ status: 'loading', points: [] }); setTrendRange(range) }} key={range}>{range}</button>)}</div>{trendPreviewHistory.status === 'ready' ? <TrendPreviewChart points={trendPreviewHistory.points} target={getRange(profiles.get(trendPreviewSection.profileId), trendPreviewMetric)} metric={trendPreviewMetric} periodLabel={trendRange} /> : <div className="nc-trend-preview-state" data-state={trendPreviewHistory.status}>{trendPreviewHistory.status === 'loading' ?tx("Loading measurement history…") : trendPreviewHistory.status === 'error' ?tx("History could not be loaded") :tx("Not enough measurements for this period")}</div>}{trendPreviewHistory.status === 'ready' && <p className="nc-trend-preview-note"><i className="fa-solid fa-circle-info" /> {tx('Line')} · {aggregationLabel(trendRanges[trendRange].stepMinutes, trendPreviewMetric.key)}</p>}</div><footer><button type="button" onClick={() => { setTrendPreviewHistory({ status: 'loading', points: [] }); setRefreshToken((value) => value + 1) }}><i className="fa-solid fa-rotate" />{tx("Refresh")}</button><button type="button" className="primary" onClick={() => { setTrendPreview(null); openMetricTrend(trendPreviewSection, trendPreviewMetric) }}>{tx("Open full Trends")} <i className="fa-solid fa-arrow-right" /></button></footer></aside></div></ModalPortal> : null}

    {selectedSection ? <ModalPortal><div className="nc-readings-drawer-backdrop" role="presentation" onMouseDown={(event) => { if (event.currentTarget === event.target) setDrawerId(null) }}><aside className="nc-readings-drawer" role="dialog" aria-modal="true" aria-label={`${selectedSection.name} readings`}><header><div><p className="nc-overline">{tx("Area / group details")}</p><h2>{selectedSection.name}</h2><span>{selectedSection.areaName} · {selectedSection.profileName}</span></div><button onClick={() => setDrawerId(null)} aria-label={tx("Close")}><i className="fa-solid fa-xmark" /></button></header><div className="nc-drawer-summary"><i className="fa-solid fa-tower-broadcast" /><span><strong>{formatAge(selectedSection)}</strong><small>{selectedSection.nodes.length} {tx("configured nodes")}</small></span></div><div className="nc-drawer-metrics">{metrics.map((metric) => <div className="nc-drawer-metric" data-tone={getTone(selectedSection, metric, profiles.get(selectedSection.profileId))} key={metric.key}><span><i className={`fa-solid ${metric.icon}`} /><span><strong>{metric.label}</strong><small>{qualityLabels[getQuality(selectedSection, metric)]}</small></span></span><span><strong>{formatValue(getValue(selectedSection, metric), metric)} {getValue(selectedSection, metric) === null ? '' : readingUnit(metric.unit)}</strong><small>{getRange(profiles.get(selectedSection.profileId), metric)?.map((bound) => formatValue(bound, metric)).join('–') ||tx("No target")} {readingUnit(metric.unit)}</small></span></div>)}</div><footer><button onClick={() => togglePin(selectedSection.id)} disabled={!pinned.includes(selectedSection.id) && pinned.length >= 3}><i className="fa-solid fa-thumbtack" />{pinned.includes(selectedSection.id) ?tx("Unpin section") :tx("Pin comparison")}</button><button className="primary" onClick={() => { navigate('/farm-plan?cultivation=1&area='+encodeURIComponent(selectedSection.areaId)); setDrawerId(null) }}>{tx("Area settings")}</button></footer></aside></div></ModalPortal> : null}
  </main>
}
