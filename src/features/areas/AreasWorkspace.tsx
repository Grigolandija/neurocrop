import { translateInterfaceText as tx, useInterfaceLanguage } from '../../i18n'
import { getMetricDefinition } from '../../domain/metricRegistry'
import { WorkspaceRole } from '../../state/workspaceRole'
import { useContext, useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import AreaEditDialog from './AreaEditDialog'
import AreaGroupActions from './AreaGroupActions'
import { ModalPortal } from '../../components/ModalPortal'
import { StructureHeader, StructureSummary, StructureFooter } from '../../components/StructureWorkspace'
import { neurocropApi } from '../../services/api/neurocropApi'
import { useWorkspaceAccess } from '../../state/workspaceAccess'
import '../../styles/areas-workspace.css'

// API payloads include both current management fields and dashboard aliases.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonRecord = Record<string, any>
type Health = 'stable' | 'attention' | 'critical' | 'unconfigured'
type HealthFilter = 'all' | 'needs-attention' | Health
type SortMode = 'name' | 'health' | 'sections' | 'nodes'
type DeleteState = { id: string; name: string; sectionCount: number; keepSections: boolean }
type Feedback = { tone: 'success' | 'warning'; message: string } | null
type AreaRow = {
  id: string
  name: string
  kind: string
  dashboardSections: JsonRecord[]
  nodeDataAvailable: boolean
  profileLabel: string
  location: string
  createdAt: string
  sections: JsonRecord[]
  nodes: JsonRecord[]
  sectionCount: number
  nodeCount: number
  reportingCount: number
  mapEnabled: boolean
  mapConfigured: boolean
  score: number | null
  health: Health
}

const healthPriority: Record<Health, number> = { critical: 0, attention: 1, unconfigured: 2, stable: 3 }

function asArray(payload: JsonRecord | null | undefined, keys: string[]) {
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

function numeric(value: unknown) {
  const result = Number(value)
  return Number.isFinite(result) ? result : null
}

function areaId(area: JsonRecord) {
  return text(area.id || area.areaId || area.area_id || area.siteId || area.site_id)
}

function sectionId(section: JsonRecord) {
  return text(section.id || section.sectionId || section.section_id || section.zoneId || section.zone_id)
}

function sectionAreaId(section: JsonRecord) {
  return text(section.areaId || section.area_id || section.siteId || section.site_id || section.area?.id || section.site?.id)
}

function nodeAreaId(node: JsonRecord) {
  return text(node.areaId || node.area_id || node.siteId || node.site_id || node.area?.id)
}

function nodeSectionId(node: JsonRecord) {
  return text(node.sectionId || node.section_id || node.zoneId || node.zone_id || node.section?.id)
}

function isReporting(node: JsonRecord) {
  if (node.archived === true || node.archived_at) return false
  const explicit = text(node.transportStatus || node.transport_status || node.status || node.state).toLowerCase()
  if (['online', 'active', 'healthy', 'connected', 'live'].includes(explicit) || node.active === true) return true
  const timestamp = node.lastReceivedAt || node.last_received_at || node.lastSeen || node.last_seen || node.lastPayloadAt || node.last_payload_at
  if (!timestamp) return false
  const age = Date.now() - new Date(String(timestamp)).getTime()
  const expected = Math.max(30, Number(node.expectedUplinkIntervalSec || node.expected_uplink_interval_sec || 600))
  return Number.isFinite(age) && age <= expected * 6 * 1000
}

function dashboardHealth(zones: JsonRecord[], nodeCount: number, reportingCount: number): Pick<AreaRow, 'score' | 'health'> {
  if (!zones.length) return { score: null, health: 'unconfigured' }
  const states = zones.map((zone) => text(zone.overall?.state || zone.conditionStatus || zone.condition_status || zone.state).toLowerCase())
  const scores = zones.map((zone) => numeric(zone.overall?.score ?? zone.score ?? zone.conditionScore ?? zone.condition_score)).filter((score): score is number => score !== null)
  const score = scores.length ? Math.round(scores.reduce((sum, value) => sum + value, 0) / scores.length) : null
  if (states.some((state) => ['critical', 'danger', 'error'].includes(state)) || (score !== null && score < 50)) return { score, health: 'critical' }
  if (states.some((state) => state && !['optimal', 'good', 'stable', 'healthy'].includes(state)) || (score !== null && score < 75) || (nodeCount > 0 && reportingCount < nodeCount)) return { score, health: 'attention' }
  return { score, health: 'stable' }
}

function healthCopy(health: Health) {
  if (health === 'stable') return tx('Stable')
  if (health === 'critical') return tx('Action required')
  if (health === 'attention') return tx('Watch')
  return tx('Not configured')
}

function sensorSummary(area: AreaRow, lt: boolean) {
  if (!area.nodeDataAvailable) return lt ? 'Duomenys nepasiekiami' : 'Data unavailable'
  if (!area.nodeCount) return lt ? 'Jutiklių nėra' : 'No sensors'
  return lt
    ? `${area.reportingCount} iš ${area.nodeCount} siunčia duomenis`
    : `${area.reportingCount} of ${area.nodeCount} reporting`
}

function AreaHealth({area, lt}: {area: AreaRow; lt: boolean}) {
  const reasons = new Set<string>()
  if (area.health === 'attention' || area.health === 'critical') {
    for (const section of area.dashboardSections) {
      const condition = section.mainCondition
      if (!condition || !Array.isArray(condition.target)) continue
      const {metricId, value, target: [min, max]} = condition
      const metric = getMetricDefinition(metricId)
      if (!metric || ![value, min, max].every(Number.isFinite) || min > max || (value >= min && value <= max)) continue
      const name = lt ? metric.labelLt : metric.label
      const direction = value < min ? (lt ? 'žemiau tikslinės ribos' : 'below target') : (lt ? 'virš tikslinės ribos' : 'above target')
      const number = new Intl.NumberFormat(lt ? 'lt-LT' : 'en', {maximumFractionDigits:metric.decimals})
      const prefix = section.name && section.name !== area.name ? section.name + ' · ' : ''
      reasons.add(`${prefix}${name} ${number.format(value)} ${metric.unit} — ${direction} (${number.format(min)}–${number.format(max)} ${metric.unit}).`)
    }
    if (area.nodeDataAvailable && area.reportingCount < area.nodeCount) reasons.add(sensorSummary(area, lt))
  }
  const id = 'area-health-' + encodeURIComponent(area.id)
  return <div className="nc-area-health"><b>{area.score ?? '—'}</b>
    {reasons.size ? <>
      <button type="button" data-health={area.health} popoverTarget={id} aria-label={healthCopy(area.health) + ' · ' + area.name}>{healthCopy(area.health)}</button>
      <div id={id} popover="auto" className="nc-area-health-note">
        <strong>{area.name} · {healthCopy(area.health)}</strong>
        <ul>{Array.from(reasons, reason => <li key={reason}>{reason}</li>)}</ul>
      </div>
    </> : <i data-health={area.health}>{healthCopy(area.health)}</i>}
  </div>
}

function kindIcon(kind: string) {
  const normalized = kind.toLowerCase()
  if (normalized.includes('field')) return 'fa-wheat-awn'
  if (normalized.includes('lab')) return 'fa-flask'
  if (normalized.includes('room')) return 'fa-door-open'
  if (normalized.includes('trial')) return 'fa-seedling'
  return 'fa-house-chimney-window'
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message
  return fallback
}

export default function AreasWorkspace() {
  const lt = useInterfaceLanguage().language === 'lt'
  const [editArea, setEditArea] = useState<AreaRow | null>(null)
  const canEdit = ['owner', 'admin', 'grower'].includes(useContext(WorkspaceRole))
  const location = useLocation()
  const navigate = useNavigate()
  const greenhouseMapBeta = window.NEUROCROP_CONFIG?.greenhouseMapBeta === true
  const workspaceAccess = useWorkspaceAccess()
  const [areas, setAreas] = useState<AreaRow[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState<Feedback>(null)
  const [groupAreaId, setGroupAreaId] = useState<string | null>(null)
  const [modalError, setModalError] = useState('')
  const [refreshToken, setRefreshToken] = useState(0)
  const [query, setQuery] = useState('')
  const [healthFilter, setHealthFilter] = useState<HealthFilter>('all')
  const [sort, setSort] = useState<SortMode>('name')
  const [menuId, setMenuId] = useState<string | null>(null)
  const [deleteState, setDeleteState] = useState<DeleteState | null>(null)
  const [busy, setBusy] = useState(false)
  const workspaceReady = workspaceAccess.stage === 'ready'

  useEffect(() => {
    document.body.dataset.reactAreasActive = 'true'
    return () => { delete document.body.dataset.reactAreasActive }
  }, [])

  useEffect(() => {
    let cancelled = false
    async function load() {
      setStatus((current) => current === 'ready' ? current : 'loading')
      setError('')
      try {
        const [dashboardResult, areasResult, sectionsResult, nodesResult, profilesResult] = await Promise.allSettled([
          neurocropApi.getDashboard(), neurocropApi.getAreas(), neurocropApi.getSections(), neurocropApi.getNodes(), neurocropApi.getCropProfiles(),
        ])
        if (cancelled) return
        if (areasResult.status === 'rejected' && dashboardResult.status === 'rejected') throw areasResult.reason
        const managementAreas = areasResult.status === 'fulfilled' ? asArray(areasResult.value as JsonRecord, ['areas', 'sites', 'items']) : []
        const dashboardAreas = dashboardResult.status === 'fulfilled' ? asArray(dashboardResult.value as JsonRecord, ['sites', 'areas']) : []
        const sections = sectionsResult.status === 'fulfilled' ? asArray(sectionsResult.value as JsonRecord, ['sections', 'zones', 'items']) : []
        const nodes = nodesResult.status === 'fulfilled' ? asArray(nodesResult.value as JsonRecord, ['nodes', 'items']) : []
        const dashboardMap = new Map(dashboardAreas.map((area) => [areaId(area), area]))
        const managementMap = new Map(managementAreas.map((area) => [areaId(area), area]))
        const ids = new Set([...dashboardMap.keys(), ...managementMap.keys()].filter(Boolean))
        const profileNames = new Map((profilesResult.status === 'fulfilled' ? asArray(profilesResult.value as JsonRecord, ['profiles']) : []).map(profile => [profile.id, profile.name]))
        const normalized = [...ids].map((id): AreaRow => {
          const management = managementMap.get(id) || {}
          const dashboard = dashboardMap.get(id) || {}
          const dashboardSections = asArray(dashboard, ['zones', 'sections'])
          const areaDefault = sections.find(section => sectionAreaId(section) === id && (section.is_area_default || section.isAreaDefault))
          const profileId = management.crop_profile ?? areaDefault?.crop_profile ?? areaDefault?.cropProfile
          const managedSections = sections.filter((section) => sectionAreaId(section) === id && section.is_area_default!==true && section.isAreaDefault!==true)
          const areaSections = sectionsResult.status === 'fulfilled' ? managedSections : dashboardSections.filter(group => !group.is_area_default && !group.isAreaDefault)
          const sectionIds = new Set(areaSections.map(sectionId).filter(Boolean))
          const areaNodes = nodes.filter((node) => nodeAreaId(node) === id || sectionIds.has(nodeSectionId(node)))
          const sectionCount = Number(management.sections ?? management.sectionCount ?? managedSections.length) || 0
          const nodeCount = Number(management.nodes ?? management.nodeCount ?? areaNodes.length) || areaNodes.length
          const reportingCount = areaNodes.filter(isReporting).length
          const health = dashboardHealth(dashboardSections, nodeCount, reportingCount)
          return {
            id,
            name: text(management.name || dashboard.name || id, 'Unnamed area'),
            kind: text(management.kind || dashboard.kind || management.type || dashboard.type, 'Growing area'),
            location: text(management.location || dashboard.location),
            dashboardSections,
            nodeDataAvailable: nodesResult.status === 'fulfilled',
            profileLabel: text(profileNames.get(profileId) || profileId),
            createdAt: text(management.created_at || management.createdAt),
            sections: areaSections,
            nodes: areaNodes,
            sectionCount,
            nodeCount,
            reportingCount,
            mapEnabled: management.map_enabled === true || management.mapEnabled === true,
            mapConfigured: management.map_configured === true || management.mapConfigured === true,
            ...health,
          }
        })
        setAreas(normalized)
        setStatus('ready')
      } catch (loadError) {
        if (cancelled) return
        setStatus('error')
        setError(errorMessage(loadError, 'Areas could not be loaded.'))
      }
    }
    load()
    return () => { cancelled = true }
  }, [location.pathname, refreshToken])

  useEffect(() => {
    if (!menuId) return
    const close = () => setMenuId(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [menuId])

  const summary = useMemo(() => ({
    sections: areas.reduce((sum, area) => sum + area.sectionCount, 0),
    nodes: areas.reduce((sum, area) => sum + area.nodeCount, 0),
    attention: areas.filter((area) => area.health === 'attention' || area.health === 'critical').length,
  }), [areas])

  const visibleAreas = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return areas
      .filter((area) => healthFilter === 'all' || (healthFilter === 'needs-attention' ? area.health === 'attention' || area.health === 'critical' : area.health === healthFilter))
      .filter((area) => !needle || `${area.name} ${area.kind} ${area.location}`.toLowerCase().includes(needle))
      .sort((left, right) => {
        if (sort === 'health') return healthPriority[left.health] - healthPriority[right.health] || left.name.localeCompare(right.name)
        if (sort === 'sections') return right.sectionCount - left.sectionCount || left.name.localeCompare(right.name)
        if (sort === 'nodes') return right.nodeCount - left.nodeCount || left.name.localeCompare(right.name)
        return left.name.localeCompare(right.name)
      })
  }, [areas, healthFilter, query, sort])

  function openCreate() {
    navigate('/farm-plan?add=1')
  }

  function openEdit(area: AreaRow, groups = false) {
    setGroupAreaId(groups ? area.id : null)
    setMenuId(null)
    setEditArea(area)
  }

  async function deleteArea() {
    if (!deleteState) return
    setBusy(true)
    setModalError('')
    try {
      await neurocropApi.deleteArea(deleteState.id, { keepSections: deleteState.keepSections })
      await workspaceAccess.refresh()
      setFeedback({ tone: 'success', message: deleteState.keepSections ? 'Area deleted. Its growing groups are now unassigned.' : 'Area and its growing groups were deleted.' })
      setDeleteState(null)
      setRefreshToken((value) => value + 1)
    } catch (deleteError) {
      setModalError(errorMessage(deleteError, 'Area could not be deleted.'))
    } finally {
      setBusy(false)
    }
  }

  function addSection(area: AreaRow) {
    setMenuId(null)
    openEdit(area, true)
  }


  const edited = areas.find(row => row.id === editArea?.id) ?? editArea
  return <div className="nc-areas-page nc-structure-page">
    <StructureHeader className="nc-areas-head" title={tx('Areas')}
      description={tx('Top-level monitored environments: greenhouses, fields, rooms, and trial facilities.')}
      action={<div className="nc-areas-head-actions"><button type="button" className="nc-areas-button" onClick={()=>navigate('/farm-plan')}><i className="fa-solid fa-draw-polygon" />{tx('Farm plan')}</button>{canEdit && <button type="button" className="nc-areas-button primary" onClick={openCreate}><i className="fa-solid fa-plus" aria-hidden="true" />{tx('Create area')}</button>}</div>} />

    {canEdit && edited && editArea && <AreaEditDialog key={editArea.id} areaId={editArea.id} name={editArea.name} onClose={() => setEditArea(null)}
      showGroups={groupAreaId === editArea.id} groupsLabel={(lt ? 'Auginimo grupės (nebūtina)' : 'Growing groups (optional)') + ' · ' + edited.sectionCount}
      groups={<section className="nc-area-group-panel" aria-label={`${tx("Growing groups")} · ${edited.name}`}>
            {edited.sections.length > 0 && <p>{edited.sections.map(group => group.name).join(', ')}</p>}
            <AreaGroupActions area={edited} onAssigned={() => setRefreshToken(value => value + 1)} onCreate={async name => {
              await neurocropApi.createSection({ areaId: edited.id, name })
              setRefreshToken(value => value + 1)
              return true
            }} />
          </section>}
      onRename={async (name, previous) => {
        await neurocropApi.renameArea(editArea.id, name, previous)
        setAreas(current => current.map(row => row.id === editArea.id ? {...row,name} : row))
        setRefreshToken(current => current + 1)
      }} onProfileSaved={() => setRefreshToken(current => current + 1)} />}
    {feedback ? <div className={`nc-areas-feedback ${feedback.tone}`} role="status"><i className={`fa-solid ${feedback.tone === 'success' ? 'fa-circle-check' : 'fa-triangle-exclamation'}`} /><span>{feedback.message}</span><button type="button" onClick={() => setFeedback(null)} aria-label={tx("Dismiss")}><i className="fa-solid fa-xmark" /></button></div> : null}

    <StructureSummary className="nc-areas-summary" label={tx('Area summary')} loading={status === 'loading'} items={[
      { label: tx('Active areas'), value: areas.length, active: healthFilter === 'all', onClick: () => setHealthFilter('all') },
      { label: tx('Growing groups'), value: summary.sections },
      { label: tx('Sensor nodes'), value: summary.nodes },
      { label: tx('Need attention'), value: summary.attention, tone: 'attention', active: healthFilter === 'needs-attention', onClick: () => setHealthFilter(healthFilter === 'needs-attention' ? 'all' : 'needs-attention') },
    ]} />

    <section className="nc-areas-register">
      <div className="nc-areas-toolbar">
        <label className="nc-areas-search"><span>{tx("Search areas")}</span><i className="fa-solid fa-magnifying-glass" /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={tx("Name, environment, location…")} />{query ? <button type="button" onClick={() => setQuery('')} aria-label={tx("Clear search")}><i className="fa-solid fa-xmark" /></button> : null}</label>
        <label><span>{tx("Health")}</span><select value={healthFilter} onChange={(event) => setHealthFilter(event.target.value as HealthFilter)}><option value="all">{tx("All health states")}</option><option value="needs-attention">{tx("Need attention")}</option><option value="stable">{tx("Stable")}</option><option value="attention">{tx("Watch")}</option><option value="critical">{tx("Action required")}</option><option value="unconfigured">{tx("Not configured")}</option></select></label>
        <label><span>{tx("Sort")}</span><select value={sort} onChange={(event) => setSort(event.target.value as SortMode)}><option value="name">{tx("Name A–Z")}</option><option value="health">{tx("Health priority")}</option><option value="sections">{tx("Most growing groups")}</option><option value="nodes">{tx("Most nodes")}</option></select></label>
      </div>

      {status === 'loading' ? <div className="nc-areas-loading" aria-busy="true"><span /><span /><span /></div> : null}
      {status === 'error' ? <div className="nc-areas-empty"><i className="fa-solid fa-triangle-exclamation" /><h2>{tx("Areas could not be loaded")}</h2><p>{error}</p><button type="button" onClick={() => setRefreshToken((value) => value + 1)}>{tx("Try again")}</button></div> : null}
      {status === 'ready' && !areas.length ? <div className="nc-areas-empty"><i className="fa-solid fa-map-location-dot" /><h2>{tx(canEdit ? "Create your first area" : "No areas yet")}</h2><p>{tx("An area groups sections and nodes into one monitored environment.")}</p>{canEdit && <button type="button" onClick={openCreate}>{tx("Create area")}</button>}</div> : null}
      {status === 'ready' && areas.length && !visibleAreas.length ? <div className="nc-areas-empty compact"><i className="fa-solid fa-filter-circle-xmark" /><h2>{tx("No matching areas")}</h2><p>{tx("Clear the search or health filter to see the full directory.")}</p><button type="button" onClick={() => { setQuery(''); setHealthFilter('all') }}>{tx("Clear filters")}</button></div> : null}

      {status === 'ready' && visibleAreas.length ? <div className="nc-area-list">
        <div className="nc-area-list-head"><span>{tx("Area")}</span><span>{lt ? 'Auginimo profilis' : 'Crop profile'}</span><span>{lt ? 'Jutikliai' : 'Sensors'}</span><span>{tx("Health")}</span><span>{tx("Area Map")}</span><span /></div>
        {visibleAreas.map((area) => <article key={area.id}>
          <div className="nc-area-row">
            <div className="nc-area-identity"><div className="nc-area-name">
              <span className="nc-area-glyph"><i className={`fa-solid ${kindIcon(area.kind)}`} /></span>
              <span><strong>{area.name}</strong><small>{[area.kind,area.location].filter(Boolean).join(" · ")}</small></span>
            </div>{canEdit && <button className="nc-rename-toggle" type="button" aria-label={(lt ? 'Redaguoti zoną' : 'Edit area') + ' · ' + area.name} onClick={() => openEdit(area)}><i className="fa-solid fa-pen" aria-hidden="true" />{lt ? 'Redaguoti' : 'Edit'}</button>}</div>
            <span className="nc-area-kind">{area.profileLabel || (lt ? 'Nepasirinktas' : 'Not selected')}</span>
            <span className="nc-area-coverage">{area.nodeCount > 0
              ? <button type="button" className="nc-area-nodes-link" disabled={!workspaceReady} onClick={() => navigate('/nodes?area=' + encodeURIComponent(area.id))}>{sensorSummary(area, lt)}</button>
              : sensorSummary(area, lt)}</span>
            <AreaHealth area={area} lt={lt} />
            <div className="nc-area-map-state" data-state={area.mapConfigured ? 'active' : 'setup'}>
              <span><i />{area.mapConfigured ? tx("Active") : tx("Setup required")}</span>
              {greenhouseMapBeta ? <button type="button" onClick={() => navigate(`/farm-plan?area=${encodeURIComponent(area.id)}&layout=1`)}>{tx("Open Area Map")}</button> : null}
              {area.mapEnabled && area.mapConfigured ? <button type="button" disabled={!workspaceReady} onClick={() => navigate(`/greenhouse-live?area=${encodeURIComponent(area.id)}`)} aria-label={`${tx('3D layout')}: ${area.name}`}><i className="fa-solid fa-cube" /> 3D</button> : null}
            </div>
            <div className="nc-area-actions">
              <button type="button" onClick={(event) => { event.stopPropagation(); setMenuId(menuId === area.id ? null : area.id) }} aria-label={`Actions for ${area.name}`} aria-expanded={menuId === area.id}><i className="fa-solid fa-ellipsis-vertical" /></button>
              {menuId === area.id ? <div onClick={(event) => event.stopPropagation()}>
                {canEdit && <button type="button" onClick={() => openEdit(area)}><i className="fa-solid fa-pen" />{tx("Edit area")}</button>}
                {canEdit && <button type="button" onClick={() => addSection(area)}><i className="fa-solid fa-plus" />{tx("Add growing group")}</button>}
                {area.mapEnabled && area.mapConfigured ? <button type="button" disabled={!workspaceReady} onClick={() => navigate(`/greenhouse-live?area=${encodeURIComponent(area.id)}`)}><i className="fa-solid fa-cube" />{tx('3D layout')}</button> : null}
                {greenhouseMapBeta ? <button type="button" onClick={() => navigate(`/farm-plan?area=${encodeURIComponent(area.id)}&layout=1`)}><i className="fa-solid fa-draw-polygon" />{tx("Open Area Map")}</button> : null}
                <button type="button" disabled={!workspaceReady} onClick={() => navigate('/nodes?area=' + encodeURIComponent(area.id))}><i className="fa-solid fa-microchip" />{tx("Manage nodes")}</button>
                {canEdit && <button type="button" className="danger" onClick={() => { setMenuId(null); setModalError(''); setDeleteState({ id: area.id, name: area.name, sectionCount: area.sectionCount, keepSections: true }) }}><i className="fa-solid fa-trash" />{tx("Delete area")}</button>}
              </div> : null}
            </div>
          </div>
        </article>)}
      </div> : null}
      {status === 'ready' ? <StructureFooter visible={visibleAreas.length} total={areas.length} noun={tx('areas')}
        onReset={query || healthFilter !== 'all' ? () => { setQuery(''); setHealthFilter('all') } : undefined} /> : null}
    </section>

    {deleteState ? <ModalPortal><div className="nc-areas-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setDeleteState(null) }}><section className="nc-areas-modal danger" role="dialog" aria-modal="true" aria-labelledby="nc-area-delete-title">
      <header><div><p>{tx("Destructive action")}</p><h2 id="nc-area-delete-title">{tx("Delete “")}{deleteState.name}”?</h2><span>{tx("This removes the area from the workspace. Choose what happens to its sections.")}</span></div>{canEdit && <button type="button" onClick={() => setDeleteState(null)} disabled={busy} aria-label={tx("Close")}><i className="fa-solid fa-xmark" /></button>}</header>
      {modalError ? <div className="nc-areas-modal-error" role="alert"><i className="fa-solid fa-triangle-exclamation" />{modalError}</div> : null}
      <div className="nc-area-delete-choice">
        {deleteState.sectionCount ? <><label><input type="radio" checked={deleteState.keepSections} onChange={() => setDeleteState({ ...deleteState, keepSections: true })} /><span><strong>{tx("Keep")} {deleteState.sectionCount} {tx("groups")}</strong><small>{tx("Growing groups become unassigned and can be moved to another Area.")}</small></span></label><label><input type="radio" checked={!deleteState.keepSections} onChange={() => setDeleteState({ ...deleteState, keepSections: false })} /><span><strong>{tx("Delete Area and growing groups")}</strong><small>{tx("This permanently removes all growing groups in the Area.")}</small></span></label></> : <p>{tx("This Area has no optional growing groups.")}</p>}
      </div>
      <footer>{canEdit && <button type="button" className="nc-areas-button secondary" onClick={() => setDeleteState(null)} disabled={busy}>{tx("Cancel")}</button>}<button type="button" className="nc-areas-button danger" onClick={deleteArea} disabled={busy}>{busy ?tx("Deleting…") :tx("Delete area")}</button></footer>
    </section></div></ModalPortal> : null}
  </div>
}
