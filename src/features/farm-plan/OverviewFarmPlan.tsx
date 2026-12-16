import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { useInterfaceLanguage } from '../../i18n'
import type { FloorHeatmap, FloorHeatmapListener } from '../greenhouse-map/components/GreenhouseCanvas'
import { METRICS, type MetricKey } from '../greenhouse-map/model'
import { scaleGradient } from '../greenhouse-map/heatmap/heatmapColorScale'
import type { AreaMapContext } from '../greenhouse-map/services/areaMapRepository'
import { livingMap } from '../living-greenhouse/livingData'
import type { RoomClimateControls } from '../readings/ReadingsClimateMap'
import { farmPlanRepository, type FarmPlanContext } from './farmPlanData'
import { summarizeFarmArea } from './farmMonitoringData'
import { loadFarmMonitoring } from './farmMonitoringRepository'
import { savedAreaPositions } from '../greenhouse-map/savedAreaPositions'
import { buildFarmHeatmap } from './farmHeatmap'
import FarmPlanScene from './FarmPlanScene'
import FarmAreaSummary from './FarmAreaSummary'
import { lazyPlanLayer } from './lazyPlanLayer'
import { farmViewKey, type FarmSceneMemory } from './farmViewMemory'
import './farm-plan.css'
import './farm-monitoring.css'

type Props = {
  areaStatus?: ReactNode
  areaId: string
  areaOptions: Array<{id: string; name: string; mapEnabled: boolean}>
  refreshToken: number
  enabled?: boolean
  onAreaSelect: (id: string) => void
  renderMap: (navigation?: ReactNode, only2D?: boolean, onFloorHeatmap?: FloorHeatmapListener, cameraScope?: string, roomControls?: RoomClimateControls) => ReactNode
  metric: MetricKey
  onMetricChange: (metric: MetricKey) => void
  signalReady?: boolean
}
type Monitoring = { key: string; contexts: Record<string, AreaMapContext>; failed: string[]; targetsUnavailable: boolean }
type ViewMode = 'farm' | 'focus' | 'floor' | 'heatmap'
type Preference = {mode: 'farm' | 'heatmap'; areaId: string; focused: boolean}

function readPreference(key: string): Preference | null {
  if (!key) return null
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null')
    if ((saved?.mode === 'farm' || saved?.mode === 'heatmap') && typeof saved.areaId === 'string') {
      return { mode: saved.mode, areaId: saved.areaId, focused: saved.focused === true }
    }
  } catch { /* Storage is optional. */ }
  return null
}

export default function OverviewFarmPlan(props: Props) {
  const { enabled = true, refreshToken } = props
  const { language } = useInterfaceLanguage(), lt = language === 'lt'
  const location = useLocation()
  const [context, setContext] = useState<FarmPlanContext | null>(null), [error, setError] = useState(''), [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!enabled) return
    let active = true
    farmPlanRepository.load().then(value => { if (active) { setContext(value); setError('') } }).catch(() => { if (active) setError(lt ? 'Bendro plano įkelti nepavyko.' : 'The farm plan could not be loaded.') })
    return () => { active = false }
    // Loads follow refreshes; a language change must not replace the current camera or view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshToken, retry, enabled])
  if (enabled && !context && !error) {
    return <div className="nc-climate-map-state" role="status" aria-busy="true">{lt ? 'Kraunamas planas…' : 'Loading plan…'}</div>
  }
  const params = new URLSearchParams(location.search)
  const farmArea = params.get('farmArea') || ''
  const openHeatmap = params.get('heatmap') === '1'
  return <OverviewMapView key={JSON.stringify([enabled && context?.draftScope, farmArea, openHeatmap])} {...props}
    context={enabled ? context : null} error={error} retry={retry} onRetry={() => setRetry(value => value + 1)} farmArea={farmArea} openHeatmap={openHeatmap} />
}

function OverviewMapView({ areaStatus, areaId, areaOptions, refreshToken, onAreaSelect, enabled = true, renderMap, metric, onMetricChange, signalReady = true,
  context, error, retry, onRetry, farmArea, openHeatmap,
}: Props & {context: FarmPlanContext | null; error: string; retry: number; onRetry: () => void; farmArea: string; openHeatmap: boolean}) {
  const { language } = useInterfaceLanguage(), lt = language === 'lt', navigate = useNavigate()
  const storageKey = context?.draftScope ? 'neurocrop.overview.map.v1:' + context.draftScope : ''
  const [saved] = useState(() => readPreference(storageKey))
  const linkedArea = areaOptions.some(option => option.id === farmArea) ? farmArea : ''
  const savedArea = areaOptions.some(option => option.id === saved?.areaId) ? saved?.areaId : ''
  const restoreArea = useRef(linkedArea || savedArea || '')
  const [view, setView] = useState<ViewMode>(() => {
    if (linkedArea) return openHeatmap ? 'floor' : 'focus'
    if (saved?.mode === 'heatmap') return savedArea && saved.focused ? 'floor' : 'heatmap'
    return savedArea && saved?.focused ? 'focus' : 'farm'
  })
  const [floorHeatmap, setFloorHeatmap] = useState<FloorHeatmap | null>()
  const [historyHost, setHistoryHost] = useState<HTMLDivElement | null>(null)
  const [monitoring, setMonitoring] = useState<Monitoring | null>(null), [now, setNow] = useState(() => Date.now())
  const [cameraMemory] = useState<FarmSceneMemory>(() => new Map())
  const plan = context?.plan
  const hasFarm = Boolean(context?.revision && plan?.areas.length)
  const showHeatmap = !hasFarm
  const farmHeatmapActive = hasFarm && view === 'heatmap'
  const returnToFarmHeatmap = useRef(false)
  useEffect(() => {
    if (restoreArea.current && restoreArea.current !== areaId && areaOptions.some(option => option.id === restoreArea.current)) {
      onAreaSelect(restoreArea.current)
      return
    }
    restoreArea.current = ''
    if (!storageKey || !areaOptions.some(option => option.id === areaId)) return
    const preference: Preference = { mode: showHeatmap || view === 'heatmap' || view === 'floor' ? 'heatmap' : 'farm', areaId, focused: view === 'focus' || view === 'floor' }
    try { localStorage.setItem(storageKey, JSON.stringify(preference)) } catch { /* Keep selection in memory. */ }
  }, [storageKey, areaId, areaOptions, onAreaSelect, view, showHeatmap])
  const ids = JSON.stringify(plan?.areas.map(area => area.id) || [])
  const key = `${context?.draftScope || ''}:${ids}`
  useEffect(() => {
    if (!enabled || showHeatmap || ids === '[]') return
    let active = true
    loadFarmMonitoring(JSON.parse(ids) as string[], () => !active).then(result => {
      if (!active) return
      setMonitoring(previous => ({ key, ...result, contexts: { ...(previous?.key === key ? previous.contexts : {}), ...result.contexts } }))
      setNow(Date.now())
    }).catch(() => {
      if (active) setMonitoring(previous => ({ key, contexts: previous?.key === key ? previous.contexts : {}, failed: JSON.parse(ids) as string[], targetsUnavailable: true }))
    })
    return () => { active = false }
  }, [enabled, ids, key, refreshToken, retry, showHeatmap])
  useEffect(() => {
    if (!enabled) return
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [enabled])
  const activeMonitoring = monitoring?.key === key ? monitoring : null
  const comparisons = useMemo(() => Object.fromEntries((plan?.areas || []).map(area => [area.id, summarizeFarmArea(area.id, activeMonitoring?.contexts[area.id], metric, now, activeMonitoring?.failed.includes(area.id))])), [plan, activeMonitoring, metric, now])
  const maps = useMemo(() => Object.fromEntries((context?.layouts || []).map(layout => {
    const live = activeMonitoring?.contexts[layout.areaId]
    const source = live?.map || layout.map
    return [layout.areaId, live && !activeMonitoring?.failed.includes(layout.areaId)
      ? livingMap({ ...live, map: source, mapEnabled: true }, null, null)!
      : savedAreaPositions(source, [], layout.areaId).map]
  })), [context, activeMonitoring])
  const focused = view === 'focus' || view === 'floor' ? plan?.areas.find(area => area.id === areaId) : undefined
  const focusedContext = focused && activeMonitoring?.contexts[focused.id]
  const focusedMap = focused && (focusedContext?.map || context?.layouts?.find(layout => layout.areaId === focused.id)?.map)
  const unplacedIds = new Set(focused && focusedContext && focusedMap
    ? savedAreaPositions(focusedMap, focusedContext.nodes, focused.id).unplacedNodes.flatMap(node => node.devEui?.trim().toLowerCase() || [])
    : [])
  // Keep the last atlas across layer toggles. Each monitoring refresh, metric or freshness tick gets its own inputs.
  const getFarmHeatmap = useMemo(() => lazyPlanLayer(() => plan
    ? buildFarmHeatmap(plan, context?.layouts || [], activeMonitoring?.contexts || {}, activeMonitoring?.failed || [], metric, now, lt ? 'lt' : 'en')
    : null), [plan, context, activeMonitoring, metric, now, lt])
  const farmHeatmap = farmHeatmapActive ? getFarmHeatmap() : null
  function choose(id: string) {
    if (!focused) returnToFarmHeatmap.current = farmHeatmapActive
    setFloorHeatmap(undefined)
    setView(farmHeatmapActive || view === 'floor' ? 'floor' : 'focus')
    onAreaSelect(id)
  }
  const farmNodes = new Map<string, boolean>()
  let allAreasLoaded = !!plan
  for (const area of plan?.areas || []) {
    const data = activeMonitoring?.contexts[area.id]
    if (!data || activeMonitoring?.failed.includes(area.id)) { allAreasLoaded = false; continue }
    for (const node of data.nodes) {
      const id = (node.devEui || node.nodeId || '').toLowerCase()
      if (id) farmNodes.set(id, ['online','warning','low-battery'].includes(node.status))
    }
  }
  const reporting = [...farmNodes.values()].filter(Boolean).length
  const range = farmHeatmap?.measuredRange
  const definition = METRICS[metric]
  const metricLabel = lt ? definition.labelLt : definition.label
  const formatValue = (value: number) => value.toLocaleString(lt ? 'lt-LT' : 'en-GB', { maximumFractionDigits: definition.decimals }) + ' ' + definition.unit
  const back = () => setView(returnToFarmHeatmap.current ? 'heatmap' : 'farm')
  return <div className="nc-farm-overview nc-farm-monitoring">
    {!hasFarm && <div className="nfm-view-controls">
      <div className="nfm-view-switch" role="group" aria-label={lt ? 'Apžvalgos žemėlapio vaizdas' : 'Overview map view'}>
        <button type="button" aria-pressed={showHeatmap} onClick={() => setView('heatmap')}>
          {lt ? '2D šilumos žemėlapis' : '2D heatmap'}
        </button>
        <button type="button" aria-pressed={!showHeatmap} disabled={!hasFarm} onClick={back}
          title={!hasFarm ? (lt ? 'Viso ūkio planas nepasiekiamas' : 'Whole-farm plan unavailable') : undefined}>
          {lt ? 'Visas ūkis' : 'Whole farm'}
        </button>
      </div>
      {showHeatmap && <label className="nfm-area-select">
        <span>{lt ? 'Zona' : 'Area'}</span>
        <select value={areaId} onChange={event => onAreaSelect(event.target.value)}>
          {areaOptions.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
        </select>
      </label>}
    </div>}
    {error && <div className="nc-farm-overview-error" role="status">{error}<button type="button" onClick={onRetry}>{lt ? 'Bandyti dar kartą' : 'Retry'}</button></div>}
    {showHeatmap ? <div className="nc-farm-detail-map">{renderMap(undefined, false, undefined, context?.draftScope) || <>
      <div className="nc-farm-help" data-overview-heatmap-settled="true">{lt ? 'Pasirinkta zona neturi paruošto žemėlapio.' : 'The map is not configured for this Area.'}</div>
    </>}</div> : context && plan && <>
      <header className="nc-farm-monitor-toolbar">
        <nav className="nc-farm-breadcrumb" aria-label={lt ? 'Ūkio peržiūros kelias' : 'Farm view navigation'}>
          {focused ? <>
            <button type="button" onClick={back} aria-label={lt ? 'Grįžti į visą ūkį' : 'Back to whole farm'}><i className="fa-solid fa-arrow-left" />{lt ? 'Visas ūkis' : 'Whole farm'}</button>
            <i className="fa-solid fa-chevron-right" aria-hidden="true" /><span aria-current="page">{focused.name}</span>
          </> : <span aria-current="page"><i className="fa-solid fa-cubes" />{lt ? 'Visas ūkis' : 'Whole farm'}</span>}
        </nav>
        <div>
          <div className="nfm-room-switch" role="group" aria-label={!focused ? (lt ? 'Viso ūkio vaizdas' : 'Whole farm view') : lt ? 'Patalpos vaizdas' : 'Room view'} data-floor={farmHeatmapActive || view === 'floor'}>
            <button type="button" aria-pressed={view === 'farm' || view === 'focus'} onClick={() => setView(focused ? 'focus' : 'farm')}>{lt ? 'Įranga' : 'Equipment'}</button>
            <button type="button" aria-pressed={farmHeatmapActive || view === 'floor'} onClick={() => setView(focused ? 'floor' : 'heatmap')}>{lt ? '2D šilumos žemėlapis' : '2D heatmap'}</button>
          </div>
          {(focused || farmHeatmapActive) && <select aria-label={lt ? 'Palyginimo parametras' : 'Comparison metric'} value={metric} onChange={event => onMetricChange(event.target.value as MetricKey)}>
            {(Object.keys(METRICS) as MetricKey[]).map(value => <option key={value} value={value}>{lt ? METRICS[value].labelLt : METRICS[value].label}</option>)}
          </select>}
          {focused && <div className="nfm-map-history-slot" ref={setHistoryHost} />}
          <select aria-label={lt ? 'Pasirinkti zoną peržiūrai' : 'Choose an Area to inspect'} value={focused?.id || ''} onChange={event => event.target.value ? choose(event.target.value) : back()}>
            <option value="">{lt ? 'Visos zonos' : 'All Areas'}</option>
            {plan.areas.map(area => <option key={area.id} value={area.id}>{area.name}</option>)}
          </select>
          {context.permissions.canEdit && <button type="button" className="nc-farm-monitor-edit" onClick={() => navigate('/farm-plan')} aria-label={lt ? 'Redaguoti ūkio planą' : 'Edit farm plan'} title={lt ? 'Redaguoti planą' : 'Edit farm plan'}><i className="fa-solid fa-pen-ruler" /></button>}
        </div>
      </header>
      <div className="nc-farm-monitor-body" data-focused={!!focused}>
        <div className="nfm-map-column">
          <FarmPlanScene farmHeatmap={farmHeatmap} floorMode={farmHeatmapActive || (!!focused && view === 'floor')} floorHeatmap={view === 'floor' ? floorHeatmap : null} key={farmViewKey(focused?.id)} cameraMemory={cameraMemory} cameraScope={context.draftScope} isolatedAreaId={focused?.id} plan={plan} maps={maps} areas={context.areas} onAreaSelect={focused ? undefined : choose} selectedAreaId={focused?.id || null} comparison={comparisons} monitoringActive={signalReady} />
          {focused && <div key={focused.id} className="nfm-floor-controls" hidden={view !== 'floor'}>
            {renderMap(undefined, true, setFloorHeatmap, context.draftScope, {
              historyHost, active: view === 'floor', open: () => setView('floor'),
            }) || <p className="nfm-floor-notice" role="status">{lt ? 'Ši patalpa neturi paruošto šilumos žemėlapio.' : 'No heatmap is configured for this room.'}</p>}
          </div>}
        </div>
        {focused && <FarmAreaSummary key={focused.id} name={focused.name} summary={comparisons[focused.id]} metric={metric} refreshToken={refreshToken + retry} lt={lt} targetsUnavailable={activeMonitoring?.targetsUnavailable || false} onClose={back} onRetry={onRetry} unplacedIds={unplacedIds}
          placeSensor={context.permissions.canEdit ? id => <Link to={'/farm-plan?' + new URLSearchParams({area: focused.id, nodes: '1', node: id})}>{lt ? 'Pažymėti' : 'Place on plan'}</Link> : undefined} />}
        {farmHeatmapActive && <div className="nfm-farm-legend" role="group" aria-label={lt ? 'Viso ūkio šilumos žemėlapio skalė' : 'Whole farm heatmap scale'}>
          <strong>{metricLabel}</strong>
          {range ? <>
            <span>{formatValue(range[0])}</span>
            <i aria-hidden="true" style={{ background: scaleGradient(range[0], range[1], definition) }} />
            {range[1] !== range[0] && <span>{formatValue(range[1])}</span>}
          </> : <span>{!activeMonitoring ? (lt ? 'Kraunama…' : 'Loading…')
            : !allAreasLoaded ? (lt ? 'Trūksta zonų duomenų' : 'Area data unavailable')
            : (lt ? 'Nepakanka matavimų žemėlapiui' : 'Insufficient readings for a heatmap')}</span>}
          <small className="nfm-legend-sensor">{lt ? 'Jutiklis' : 'Sensor'}</small>
        </div>}
      </div>
    </>}
    {(showHeatmap || focused) ? areaStatus : hasFarm && <div className="nc-overview-map-status" aria-live="polite">
      <strong>{lt ? 'Visas ūkis' : 'Whole farm'}</strong>
      <span>{allAreasLoaded ? (lt ? `Duomenis siunčia ${reporting} iš ${farmNodes.size} jutiklių` : `${reporting} of ${farmNodes.size} nodes reporting`)
        : activeMonitoring ? (lt ? 'Ne visų zonų duomenys pasiekiami' : 'Some area data is unavailable') : (lt ? 'Kraunama…' : 'Loading…')}</span>
      <button type="button" onClick={() => navigate('/diagnostics')}>{lt ? 'Diagnostika ir ataskaitos' : 'Diagnostics & reports'}</button>
    </div>}
  </div>
}
