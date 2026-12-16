import { NodeDataLinks } from './NodeDataLinks'
import NodeSupport from './NodeSupport'
import SensorHeightEditor from './SensorHeightEditor'
import { getInterfaceLanguage, translateInterfaceText as tx } from '../../i18n'
import { WorkspaceRole } from '../../state/workspaceRole'
import { useContext, useRef, useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { ModalPortal } from '../../components/ModalPortal'
import { StructureHeader, StructureSummary, StructureFooter } from '../../components/StructureWorkspace'
import { neurocropApi } from '../../services/api/neurocropApi'
import '../../styles/nodes-page.css'
import {
  formatLastPayload,
  getDetectedSensorNames,
  getHealthSummary,
} from './model'

// Node firmware and API versions can add diagnostic fields independently.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonRecord = Record<string, any>
type Area = { id: string; name: string; mapConfigured?: boolean }
type Section = { id: string; name: string; areaId: string; areaName: string;isAreaDefault:boolean }
type NodeRow = JsonRecord & {
  id: string
  devEui: string
  name: string
  areaId: string
  areaName: string
  sectionId: string
  sectionName: string
  targetName: string
  installationHeightCm: number | null
  source: 'physical' | 'simulated'
  simulated: boolean
  transportStatus: string
  gatewayStatus?: string
  lastGatewayIds?: string[]
  receivingGateways?: Array<{
    gatewayId: string
    name?: string | null
    serialNumber?: string | null
    lastSeenAt?: string | null
  }>
  ageSec: number | null
  health?: { state?: string; label?: string; detail?: string; reasons?: Array<{ label?: string }> } | null
  sensorPresence?: Record<string, boolean>
  errorFlags?: Record<string, boolean>
  errorCounters?: Record<string, number>
  rssi?: number
  snr?: number
  spreadingFactor?: number
  lastReceivedAt?: string | null
  lastSeen?: string | null
}
type Editor = {
  node: NodeRow
  name: string
  areaId: string
  sectionId: string
  installationHeight: string
  history: 'keep' | 'delete'
  confirmed: boolean
}
type Registration = { areaId: string; sectionId: string; devEui: string }
type SensorContext = {
  role: string
  label: string
  medium: string
  targetType: string
  targetName: string
  spatialScope: 'point' | 'representative'
  depthCm: number | null
  heightCm: number | null
  useForSectionScore: boolean
  allowSpatialInterpolation: boolean
}
type Sensor = Omit<Partial<SensorContext>, 'spatialScope'> & {
  spatialScope?: SensorContext['spatialScope'] | 'unconfigured'
  port?: string
  sensorModel?: string | null
  detected?: boolean
  metrics?: string[]
  configurable?: boolean
  heightRecordedAt?: string | null
  inheritedFromNode?: boolean
}

const translate = (english: string, lithuanian: string) => getInterfaceLanguage() === 'lt' ? lithuanian : english

function records(payload: unknown, keys: string[]) {
  if (Array.isArray(payload)) return payload as JsonRecord[]
  const value = payload as JsonRecord | null
  for (const root of [value, value?.data]) {
    if (!root || typeof root !== 'object') continue
    for (const key of keys) if (Array.isArray(root[key])) return root[key] as JsonRecord[]
  }
  return []
}

function text(value: unknown, fallback = '') {
  return value === undefined || value === null || value === '' ? fallback : String(value)
}

function identity(value: JsonRecord, keys: string[]) {
  for (const key of keys) {
    const candidate = text(value[key]).trim()
    if (candidate) return candidate
  }
  return ''
}

function timestamp(value: unknown) {
  if (!value) return null
  const parsed = new Date(String(value)).getTime()
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeDevEui(value: unknown) {
  return text(value).trim().replace(/[^0-9a-f]/gi, '').toUpperCase()
}

function nodeFreshness(node: JsonRecord) {
  const explicit = text(node.transportStatus || node.transport_status).toLowerCase()
  const last = timestamp(node.lastReceivedAt || node.last_received_at || node.lastSeen || node.last_seen)
  const ageSec = last === null ? null : Math.max(0, Math.round((Date.now() - last) / 1000))
  if (['live', 'delayed', 'stale', 'offline'].includes(explicit)) return { transportStatus: explicit, ageSec }
  const expected = Math.max(30, Number(node.expectedUplinkIntervalSec || node.expected_uplink_interval_sec || 600))
  if (ageSec === null) return { transportStatus: node.active === true ? 'live' : 'offline', ageSec }
  if (ageSec <= expected * 2) return { transportStatus: 'live', ageSec }
  if (ageSec <= expected * 4) return { transportStatus: 'delayed', ageSec }
  if (ageSec <= expected * 6) return { transportStatus: 'stale', ageSec }
  return { transportStatus: 'offline', ageSec }
}

function normalizeNodes(payload: unknown, areas: Area[], sections: Section[]) {
  const areaMap = new Map(areas.map((area) => [area.id, area]))
  const sectionMap = new Map(sections.map((section) => [section.id, section]))
  return records(payload, ['nodes', 'items']).map((source): NodeRow => {
    const devEui = normalizeDevEui(source.devEui || source.dev_eui)
    const sectionId = identity(source, ['sectionId', 'section_id', 'zoneId', 'zone_id'])
    const section = sectionMap.get(sectionId)
    const areaId = identity(source, ['areaId', 'area_id', 'siteId', 'site_id']) || section?.areaId || ''
    const freshness = nodeFreshness(source)
    return {
      ...source,
      id: text(source.id || source.name || devEui, devEui),
      devEui,
      name: text(source.name || source.id || devEui, devEui),
      areaId,
      areaName: text(source.areaName || source.area_name || areaMap.get(areaId)?.name, 'Unassigned'),
      sectionId,
      sectionName: text(source.sectionName || source.section_name || section?.name, 'Unassigned'),
      targetName: text(source.targetName || source.target_name),
      installationHeightCm: typeof source.installationHeightCm === 'number' && Number.isFinite(source.installationHeightCm) ? source.installationHeightCm : null,
      source: source.source === 'simulated' ? 'simulated' : 'physical',
      simulated: source.simulated === true || source.source === 'simulated',
      transportStatus: freshness.transportStatus,
      lastGatewayIds: source.lastGatewayIds || source.last_gateway_ids || [],
      receivingGateways: source.receivingGateways || source.receiving_gateways || [],
      ageSec: freshness.ageSec,
      level: Number.isFinite(Number(source.level ?? source.batteryPercent ?? source.battery_percent))
        ? Number(source.level ?? source.batteryPercent ?? source.battery_percent)
        : null,
      batteryMv: Number.isFinite(Number(source.batteryMv ?? source.battery_mv))
        ? Number(source.batteryMv ?? source.battery_mv)
        : null,
    }
  }).sort((left, right) => left.name.localeCompare(right.name))
}

function nodeState(node: NodeRow) {
  const health = getHealthSummary(node, node)
  if (node.transportStatus === 'offline') return { key: 'offline', label: 'Offline', tone: 'offline' }
  if (health.tone === 'critical') return { key: 'fault', label: 'Fault', tone: 'critical' }
  if (['delayed', 'stale'].includes(node.transportStatus)) return { key: 'fault', label: 'Delayed', tone: 'watch' }
  if (Number.isFinite(node.level) && Number(node.level) < 30) return { key: 'fault', label: 'Low battery', tone: 'watch' }
  if (health.tone === 'warning') return { key: 'fault', label: 'Watch', tone: 'watch' }
  return { key: 'healthy', label: 'Healthy', tone: 'good' }
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

function sensorLabel(sensor: Sensor) {
  if (sensor.label) return sensor.label
  if (sensor.port === 'sht45' || sensor.port === 'internal') return 'Temperature and humidity'
  if (sensor.port === 'scd4x' || sensor.metrics?.includes('co2')) return 'CO₂ sensor'
  if (sensor.port === 'bh1750' || sensor.metrics?.includes('lux')) return 'Light sensor'
  if (sensor.port === 'ds18b20' || sensor.port === 'onewire') return 'Temperature probe'
  return 'Detected sensor'
}

function isIntegratedSensor(sensor: Sensor) {
  const port = String(sensor.port || '').toLowerCase()
  const model = String(sensor.sensorModel || '').toLowerCase()
  return port === 'sht45' || (port === 'internal' && (!model || model.includes('sht45')))
}

function defaultSensorRole(sensor: Sensor) {
  const port = String(sensor.port || '').toLowerCase()
  if (port === 'ds18b20' || port === 'onewire') return 'unassigned_temperature'
  if (isIntegratedSensor(sensor)) return 'air_climate'
  if (port.startsWith('scd4') || sensor.metrics?.includes('co2')) return 'co2'
  if (port === 'bh1750' || sensor.metrics?.includes('lux')) return 'light'
  return 'environment'
}

const targetTypes = [
  ['section', 'Whole Area / group'], ['pot', 'Pot / container'], ['bed', 'Bed / growing table'],
  ['incubator', 'Incubator / chamber'], ['reservoir', 'Reservoir'], ['pipe', 'Pipe'],
  ['equipment', 'Equipment'], ['custom', 'Other target'],
] as const

function nodePath(search: string, id?: string, setup = false) {
  const params = new URLSearchParams(search)
  params.delete('setup')
  if (setup) params.set('setup', 'sensors')
  const path = id ? '/nodes/' + encodeURIComponent(id.toLowerCase()) : '/nodes'
  return params.size ? path + '?' + params.toString() : path
}

export default function NodesWorkspace() {
  const role = useContext(WorkspaceRole)
  const canManageNodes = ['owner', 'admin', 'technician'].includes(role)
  const canPlaceNodes = role === 'owner' || role === 'admin'
  const location = useLocation()
  const navigate = useNavigate()
  const [areas, setAreas] = useState<Area[]>([])
  const [sections, setSections] = useState<Section[]>([])
  const [nodes, setNodes] = useState<NodeRow[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  const [moveError, setMoveError] = useState('')
  const [movingNode, setMovingNode] = useState('')
  const [moveResult, setMoveResult] = useState<{ devEui: string; name: string; areaId: string; areaName: string } | null>(null)
  const filters = new URLSearchParams(location.search)
  const query = filters.get('q') || ''
  const areaFilter = filters.get('area') || 'all'
  const stateFilter = filters.get('state') || 'all'
  function updateFilter(key: string, value: string) {
    const params = new URLSearchParams(location.search)
    if (value) params.set(key, value)
    else params.delete(key)
    navigate({pathname: location.pathname, search: params.toString()}, {replace: true})
  }
  const setQuery = (text: string) => updateFilter('q', text)
  const setAreaFilter = (id: string) => updateFilter('area', id === 'all' ? '' : id)
  const setStateFilter = (state: string) => updateFilter('state', state === 'all' ? '' : state)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [registrationDraft, setRegistration] = useState<Registration | null>(null)
  const requestedRegistration = location.pathname === '/nodes' && filters.get('register') === '1'
  const registration = canManageNodes ? registrationDraft ?? (
    requestedRegistration && areas.some(area => area.id === areaFilter)
      ? {areaId: areaFilter, sectionId: '', devEui: ''}
      : null
  ) : null

  function closeRegistration() {
    setRegistration(null)
    if (requestedRegistration) updateFilter('register', '')
  }
  const [modalError, setModalError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshToken, setRefreshToken] = useState(0)
  const [sensors, setSensors] = useState<Sensor[]>([])
  const [sensorsLoading, setSensorsLoading] = useState(false)

  useEffect(() => {
    document.body.dataset.reactNodesActive = 'true'
    return () => { delete document.body.dataset.reactNodesActive }
  }, [])

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (!document.hidden) setRefreshToken((value) => value + 1)
    }, 60_000)
    return () => window.clearInterval(interval)
  }, [])

  useEffect(() => {
    let cancelled = false
    async function load() {
      setStatus((current) => current === 'ready' ? current : 'loading')
      setError('')
      try {
        const [areaPayload, sectionPayload, nodePayload] = await Promise.all([
          neurocropApi.getAreas(), neurocropApi.getSections(), neurocropApi.getNodes(),
        ])
        if (cancelled) return
        const nextAreas = records(areaPayload, ['areas', 'sites', 'items']).map((area) => ({
          id: identity(area, ['id', 'areaId', 'area_id', 'siteId', 'site_id']),
          name: text(area.name, 'Unnamed Area'),
          mapConfigured: area.map_configured === true || area.mapConfigured === true,
        })).filter((area) => area.id)
        const areaMap = new Map(nextAreas.map((area) => [area.id, area]))
        const nextSections = records(sectionPayload, ['sections', 'zones', 'items']).map((section) => {
          const areaId = identity(section, ['areaId', 'area_id', 'siteId', 'site_id'])
          return {
            id: identity(section, ['id', 'sectionId', 'section_id', 'zoneId', 'zone_id']),
            name: text(section.name, 'Unnamed group'),
            isAreaDefault:section.is_area_default===true,
            areaId,
            areaName: text(section.areaName || section.area_name || areaMap.get(areaId)?.name, 'Unassigned'),
          }
        }).filter((section) => section.id)
        const nextNodes = normalizeNodes(nodePayload, nextAreas, nextSections)
        setAreas(nextAreas)
        setSections(nextSections)
        setNodes(nextNodes)
        setStatus('ready')
      } catch (loadError) {
        if (cancelled) return
        setError(errorMessage(loadError, 'Nodes could not be loaded.'))
        setStatus('error')
      }
    }
    void load()
    return () => { cancelled = true }
  }, [location.pathname, refreshToken])


  const routeNodeId = /^\/nodes\/([^/]+)$/.exec(location.pathname)?.[1]
  const openSensorSetup = new URLSearchParams(location.search).get('setup') === 'sensors'
  const selectedNode = routeNodeId
    ? nodes.find((node) => [node.id, node.devEui].some((value) => text(value).toLowerCase() === decodeURIComponent(routeNodeId).toLowerCase())) || null
    : null

  useEffect(() => {
    if (status === 'ready' && !areas.length) navigate('/areas', { replace: true })
  }, [areas.length, navigate, status])

  useEffect(() => {
    if (!selectedNode?.devEui) {
      queueMicrotask(() => setSensors([]))
      return
    }
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) setSensorsLoading(true)
    })
    neurocropApi.getNodeSensors(selectedNode.devEui)
      .then((payload) => {
        if (!cancelled) setSensors(records(payload, ['sensors']))
      })
      .catch(() => {
        if (!cancelled) setSensors([])
      })
      .finally(() => {
        if (!cancelled) setSensorsLoading(false)
      })
    return () => { cancelled = true }
  }, [selectedNode?.devEui, refreshToken])

  const visibleNodes = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return nodes.filter((node) => areaFilter === 'all' || node.areaId === areaFilter)
      .filter((node) => stateFilter === 'all' || nodeState(node).key === stateFilter)
      .filter((node) => !needle || `${node.name} ${node.targetName} ${node.areaName} ${node.sectionName}`.toLowerCase().includes(needle))
      .sort((left, right) => {
        const priority: Record<string, number> = { fault: 0, offline: 1, healthy: 2 }
        return priority[nodeState(left).key] - priority[nodeState(right).key] || left.name.localeCompare(right.name)
      })
  }, [areaFilter, nodes, query, stateFilter])

  const counts = useMemo(() => ({
    total: nodes.length,
    healthy: nodes.filter(node => nodeState(node).key === 'healthy').length,
    attention: nodes.filter(node => nodeState(node).key === 'fault').length,
    offline: nodes.filter(node => nodeState(node).key === 'offline').length,
  }), [nodes])

  function openRegistration() {
    const areaId = areas.some(area => area.id === areaFilter) ? areaFilter : areas.length === 1 ? areas[0].id : ''
    setModalError('')
    setRegistration({ areaId, sectionId: '', devEui: '' })
  }

  function openEditor(node: NodeRow) {
    setModalError('')
    setEditor({
      node,
      name: node.name,
      areaId: node.areaId || '',
      sectionId: sections.find(s=>s.id===node.sectionId)?.isAreaDefault ? '' : node.sectionId,
      installationHeight: node.installationHeightCm == null ? '' : String(node.installationHeightCm),
      history: 'keep',
      confirmed: false,
    })
  }

  function chooseRegistrationArea(areaId: string) {
    if (registration) setRegistration({ ...registration, areaId, sectionId: '' })
  }

  function chooseEditorArea(areaId: string) {
    setEditor((current) => current ? {
      ...current,
      areaId,
      sectionId:'',
    } : current)
  }

  async function registerNode(event: FormEvent) {
    event.preventDefault()
    if (!registration || busy) return
    const devEui = normalizeDevEui(registration.devEui)
    if (!registration.areaId) return setModalError('Choose the Area where this node is installed.')
    if (!/^[0-9A-F]{16}$/.test(devEui)) return setModalError('DevEUI must be 16 hexadecimal characters.')
    setBusy(true); setModalError('')
    try {
      await neurocropApi.registerNode({devEui,areaId:registration.areaId,sectionId:registration.sectionId || null})
      closeRegistration()
      setFeedback(`Node ${devEui} registered. It will appear when sensor readings begin arriving.`)
      setRefreshToken((value) => value + 1)
    } catch (mutationError) {
      setModalError(errorMessage(mutationError, 'The node could not be registered.'))
    } finally {
      setBusy(false)
    }
  }

  async function changeNodeArea(node: NodeRow, areaId: string) {
    if (!canManageNodes || movingNode || areaId === node.areaId) return
    setMovingNode(node.devEui)
    setMoveError('')
    setMoveResult(null)
    setFeedback('')
    try {
      const result = await neurocropApi.updateNode(node.devEui, {areaId: areaId || null, sectionId: null}) as {node: {sectionId: string | null}}
      const areaName = areas.find(area => area.id === areaId)?.name || tx('Unassigned')
      setNodes(current => current.map(item => item.devEui === node.devEui
        ? {...item, areaId, areaName, sectionId: result.node.sectionId || '', sectionName: areaName}
        : item))
      setMoveResult({ devEui: node.devEui, name: node.name, areaId, areaName })
      setRefreshToken(value => value + 1)
    } catch (reason) {
      setMoveError(errorMessage(reason, tx('Could not change the node area.')))
    } finally {
      setMovingNode('')
    }
  }

  async function saveNode(event: FormEvent) {
    event.preventDefault()
    if (!editor || busy) return
    if (!editor.name.trim()) return setModalError('Enter a node display name.')
    const height = editor.installationHeight.trim() === '' ? null : Number(editor.installationHeight)
    if (height !== null && (!Number.isFinite(height) || height < 0 || height > 10000)) return setModalError(tx('Enter a valid Node height between 0 and 10000 cm.'))
    setBusy(true); setModalError('')
    try {
      await neurocropApi.updateNode(editor.node.devEui, { name: editor.name.trim(),areaId:editor.areaId || null,sectionId:editor.sectionId || null,installationHeightCm:height })
      setEditor(null)
      setFeedback(`${editor.name.trim()} saved.`)
      setRefreshToken((value) => value + 1)
    } catch (mutationError) {
      setModalError(errorMessage(mutationError, 'The node could not be saved.'))
    } finally {
      setBusy(false)
    }
  }

  async function removeNode() {
    if (!editor?.confirmed || busy) return
    setBusy(true); setModalError('')
    try {
      await neurocropApi.deleteNode(editor.node.devEui, { history: editor.history })
      const removedName = editor.name
      setEditor(null)
      setFeedback(editor.history === 'delete'
        ? `${removedName} was unassigned and its measurement history was deleted. The hardware remains available for reassignment.`
        : `${removedName} was unassigned. The hardware remains available for reassignment.`)
      navigate(nodePath(location.search), { replace: true })
      setRefreshToken((value) => value + 1)
    } catch (mutationError) {
      setModalError(errorMessage(mutationError, 'The node could not be removed.'))
    } finally {
      setBusy(false)
    }
  }

  async function saveHeight(sensor: Sensor, height: number | null) {
    if (!selectedNode?.devEui || busy) return false
    setBusy(true); setModalError('')
    try {
      const payload=await neurocropApi.updateSensorHeight(selectedNode.devEui,sensor.port || 'sht45',height)
      setSensors(records(payload,['sensors'])); setFeedback(tx('Sensor height saved.')); return true
    } catch(reason) { setModalError(errorMessage(reason,'Sensor height could not be saved.')); return false }
    finally { setBusy(false) }
  }

  async function saveSensor(sensor: Sensor, context: SensorContext) {
    if (!selectedNode?.devEui || busy) return false
    setBusy(true); setModalError('')
    try {
      const payload = await neurocropApi.updateNodeSensor(selectedNode.devEui, sensor.port || 'onewire', context)
      setSensors(records(payload, ['sensors']))
      setFeedback(tx("Sensor measurement settings saved."))
      return true
    } catch (mutationError) {
      setModalError(errorMessage(mutationError, 'Sensor purpose could not be saved.'))
      return false
    } finally {
      setBusy(false)
    }
  }

  if (status === 'loading') return <div className="node-detail-empty" data-react-nodes-workspace aria-busy="true"><i className="fa-solid fa-spinner fa-spin" /><h2>{tx("Loading sensor nodes…")}</h2></div>
  if (status === 'error') return <div className="node-detail-empty" data-react-nodes-workspace role="alert"><h2>{tx("Nodes could not be loaded")}</h2><p>{error}</p><button className="button-new secondary" onClick={() => setRefreshToken((value) => value + 1)}>{tx("Try again")}</button></div>

  if (routeNodeId) {
    if (!selectedNode) return <div className="node-detail-page" data-react-nodes-workspace><button type="button" className="node-detail-back" onClick={() => navigate(nodePath(location.search))}><i className="fa-solid fa-chevron-left" />{tx("Nodes")}</button><section className="node-detail-empty"><h2>{tx("Node not found")}</h2><p>{tx("This node is no longer available in the current workspace.")}</p></section></div>
    const state = nodeState(selectedNode)
    const detailHeadline = state.key === 'healthy' ? tx('Reporting normally')
      : selectedNode.transportStatus === 'offline' ? tx('No recent data')
        : ['delayed', 'stale'].includes(selectedNode.transportStatus) ? tx('Data is arriving late')
          : state.label === 'Low battery' ? tx('Low battery') : tx('Needs attention')
    const lastPayload = formatLastPayload(selectedNode, selectedNode, translate)
    const detected = sensors.length ? sensors.filter((sensor) => sensor.detected) : getDetectedSensorNames(selectedNode).map((label) => ({ label, detected: true }))
    const integratedSensors = detected.filter((sensor) => isIntegratedSensor(sensor as Sensor)) as Sensor[]
    const connectedSensors = detected.filter((sensor) => !isIntegratedSensor(sensor as Sensor)) as Sensor[]
    const receivingGateways = selectedNode.receivingGateways || []
    const gatewayLabels = receivingGateways.map((gateway) => gateway.name || gateway.serialNumber || gateway.gatewayId).filter(Boolean)
    const visibleGateways = gatewayLabels.length ? gatewayLabels : (selectedNode.lastGatewayIds || [])
    const radioSignal = [Number.isFinite(selectedNode.rssi) ? `${selectedNode.rssi} dBm` : '', Number.isFinite(selectedNode.snr) ? `SNR ${selectedNode.snr}` : '', Number.isFinite(selectedNode.spreadingFactor) ? `SF${selectedNode.spreadingFactor}` : ''].filter(Boolean).join(' · ')
    return <div className="node-detail-page nc-monitor-page" data-react-nodes-workspace>
      <nav className="node-detail-breadcrumbs" aria-label="Breadcrumb"><button onClick={() => navigate(nodePath(location.search))}>{tx("Nodes")}</button><i className="fa-solid fa-chevron-right" /><span>{selectedNode.name}</span></nav>
      <header className="node-detail-head"><div><p>{tx("Sensor node")}</p><h2>{selectedNode.name}</h2><span>{selectedNode.simulated ? `${tx("Simulated")} · ` : ''}{selectedNode.areaName} · {selectedNode.sectionName}</span></div><div className="node-detail-actions">{selectedNode.devEui && <NodeDataLinks devEui={selectedNode.devEui} name={selectedNode.name} />}{canManageNodes && <button type="button" className="node-detail-secondary-action actionable" onClick={() => openEditor(selectedNode)}><i className="fa-solid fa-pen" />{tx("Edit node")}</button>}</div></header>
      {feedback ? <div className="management-notice success"><i className="fa-solid fa-circle-check" />{feedback}</div> : null}
      {modalError && !editor ? <div className="management-notice warning"><i className="fa-solid fa-triangle-exclamation" />{modalError}</div> : null}
      <NodeSupport key={selectedNode.devEui} devEui={selectedNode.devEui} support={selectedNode.support} simulated={selectedNode.simulated} />
      <section className="node-detail-overview">
        <div className="node-detail-health"><span className="node-detail-orbit" data-tone={state.tone}><i className="fa-solid fa-microchip" /></span><div><span className="node-detail-status" data-tone={state.tone}><i className="fa-solid fa-circle" />{tx(state.label)}</span><h3>{detailHeadline}</h3><p>{tx("Last payload")} {lastPayload.relative}</p></div></div>
        <div className="node-detail-facts">
          <div><small>{tx("Battery")}</small><strong>{Number.isFinite(selectedNode.level) ? `${selectedNode.level}%` : '—'}</strong><span className="node-detail-track"><i style={{ width: `${Number(selectedNode.level) || 0}%` }} /></span><p>{Number.isFinite(selectedNode.batteryMv) ? `${(Number(selectedNode.batteryMv) / 1000).toFixed(2)} V · ` : ''}{Number.isFinite(selectedNode.level) && Number(selectedNode.level) < 25 ? tx("Charge or replace soon") : tx("Battery level")}</p></div>
          <div><small>{tx("Last connection")}</small><strong>{lastPayload.relative}</strong><p>{tx("Latest data received")}</p></div>
          <div><small>{tx("Receiving gateway")}</small><strong className="node-detail-gateway-value">{visibleGateways.join(', ') || '—'}</strong><p>{radioSignal || tx("No gateway metadata")}</p></div>
        </div>
      </section>
      <div className="node-detail-columns node-detail-columns-single">

        <section className="node-detail-section"><header><p>{tx("Hardware")}</p><h3>{tx("Installed sensors")}</h3><span className="nc-sensor-section-help">{tx("Sensors use the Node position and height. Set a separate sensor height only when it differs from the Node.")}</span></header>
          {sensorsLoading ? <p className="node-detail-muted"><i className="fa-solid fa-spinner fa-spin" /> {tx("Loading detected sensors…")}</p> : detected.length ? <div className="nc-sensor-groups">
            {integratedSensors.length ? <section className="nc-sensor-group"><header><div><h4>{tx("Integrated air climate sensor")}</h4><p>{tx("Measures air temperature and humidity around the Node.")}</p></div></header><div className="node-detail-sensors">{integratedSensors.map((sensor, index) => <SensorRow sensor={sensor} index={index} configurable={canManageNodes && sensor.configurable === true} initiallyOpen={openSensorSetup && index === 0} returnToNodesOnClose={openSensorSetup} busy={busy} error={modalError} onSave={saveSensor} onHeightSave={saveHeight} key={`${sensor.port || sensorLabel(sensor)}-${index}`} />)}</div></section> : null}
            {connectedSensors.length ? <section className="nc-sensor-group"><header><div><h4>{tx("Connected sensors and probes")}</h4><p>{tx("These sensors use the same location as the Node.")}</p></div></header><div className="node-detail-sensors">{connectedSensors.map((sensor, index) => <SensorRow sensor={sensor} index={index + integratedSensors.length} configurable={false} initiallyOpen={false} returnToNodesOnClose={false} busy={busy} error={modalError} onSave={saveSensor} onHeightSave={saveHeight} key={`${sensor.port || sensorLabel(sensor)}-${index}`} />)}</div></section> : null}
          </div> : <p className="node-detail-muted">{tx("No sensor presence information was reported.")}</p>}
        </section>
      </div>
      {editor ? <NodeEditor editor={editor} areas={areas} sections={sections} busy={busy} error={modalError} onChange={setEditor} onAreaChange={chooseEditorArea} onClose={() => setEditor(null)} onSave={saveNode} onRemove={removeNode} /> : null}
    </div>
  }

  return <div className="node-fleet-page nc-structure-page nc-monitor-page" data-react-nodes-workspace>
    <StructureHeader className="node-fleet-page-head" eyebrow={tx('Device fleet')} title={tx('Sensor nodes')}
      description={tx('Check node status, location, battery and when data last arrived.')}
      action={canManageNodes && <button type="button" className="node-fleet-primary-action actionable" onClick={openRegistration}><i className="fa-solid fa-plus" aria-hidden="true" />{tx('Register node')}</button>} />
    <StructureSummary className="nc-node-fleet-summary" label={tx('Node fleet status')} loading={false} items={[
      { label: tx('All nodes'), value: counts.total, active: stateFilter === 'all', onClick: () => setStateFilter('all') },
      { label: tx('Reporting normally'), value: counts.healthy, active: stateFilter === 'healthy', onClick: () => setStateFilter(stateFilter === 'healthy' ? 'all' : 'healthy') },
      { label: tx('Needs attention'), value: counts.attention, tone: 'attention', active: stateFilter === 'fault', onClick: () => setStateFilter(stateFilter === 'fault' ? 'all' : 'fault') },
      { label: tx('Offline'), value: counts.offline, active: stateFilter === 'offline', onClick: () => setStateFilter(stateFilter === 'offline' ? 'all' : 'offline') },
    ]} />
    {feedback ? <div className="management-notice success"><i className="fa-solid fa-circle-check" />{feedback}</div> : null}
    {moveResult && <div className="management-notice success nc-node-move-notice" role="status">
      <i className="fa-solid fa-circle-check" aria-hidden="true" />
      <span>{tx('Location updated')}: {moveResult.name} · {moveResult.areaName}</span>
      {canPlaceNodes && areas.some(area => area.id === moveResult.areaId && area.mapConfigured) && <Link to={'/farm-plan?' + new URLSearchParams({ area: moveResult.areaId, nodes: '1', node: moveResult.devEui })}>
        {tx('Place on plan')} <i className="fa-solid fa-arrow-right" aria-hidden="true" />
      </Link>}
    </div>}
    {moveError && <p className="management-notice" role="alert">{moveError}</p>}
    <section className="nc-node-list">
      <div className="nc-list-toolbar">
        <label><span>{tx('Search nodes')}</span><input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder={tx('Search name, place or section')} /></label>
        <label><span>{tx('Area')}</span><select value={areaFilter} onChange={event => setAreaFilter(event.target.value)}><option value="all">{tx('All areas')}</option>{areas.map(area => <option value={area.id} key={area.id}>{area.name}</option>)}</select></label>
        <label><span>{tx('State')}</span><select value={stateFilter} onChange={event => setStateFilter(event.target.value)}><option value="all">{tx('All states')}</option><option value="healthy">{tx('Reporting normally')}</option><option value="fault">{tx('Needs attention')}</option><option value="offline">{tx('Offline')}</option></select></label>
      </div>
      <div className="nc-data-table-wrap"><table className="nc-data-table nc-node-table"><thead><tr><th>{tx("Node")}</th><th>{tx("Location")}</th><th>{tx("State")}</th><th>{tx("Battery")}</th><th>{tx("Latest data")}</th><th>{tx("Sensor setup")}</th><th>{tx("Measurements")}</th></tr></thead><tbody>
        {visibleNodes.length ? visibleNodes.map((node) => {
          const state = nodeState(node)
          const lastPayload = formatLastPayload(node, node, translate)
          const batteryLow = Number.isFinite(node.level) && Number(node.level) < 30
          return <tr key={node.devEui || node.id}>
            <td><button type="button" className="nc-node-identity" onClick={() => navigate(nodePath(location.search, node.devEui || node.id))}><strong>{node.name}</strong>{node.simulated ? <em>{tx("Simulated")}</em> : null}{node.targetName ? <small>{node.targetName}</small> : null}</button></td>
            <td data-label={tx('Location')}>{canManageNodes && node.devEui
              ? <><select className="nc-node-area-select" aria-label={tx('Change area') + ' · ' + node.name} value={node.areaId} disabled={!!movingNode} aria-busy={movingNode === node.devEui}
                  onChange={event => void changeNodeArea(node, event.target.value)}>
                  <option value="">{tx('Unassigned')}</option>
                  {areas.map(area => <option key={area.id} value={area.id}>{area.name}</option>)}
                </select>{node.sectionId && node.sectionName !== node.areaName && <small>{node.sectionName}</small>}</>
              : <><strong>{node.sectionName}</strong>{node.areaName !== node.sectionName && <small>{node.areaName}</small>}</>}</td>
            <td><span className={`nc-status-new ${state.tone}`}><span className={`nc-state-dot ${state.tone}`} />{tx(state.label)}</span></td>
            <td data-label={tx('Battery')}><span className={`nc-node-battery ${batteryLow ? 'is-low' : ''}`}><i className={`fa-solid ${Number(node.level) < 25 ? 'fa-battery-quarter' : 'fa-battery-three-quarters'}`} />{Number.isFinite(node.level) ? `${node.transportStatus === 'offline' ? 'Last ' : ''}${node.level}%` :tx("Battery unknown")}</span></td>
            <td data-label={tx('Latest data')}>{lastPayload.relative}</td><td><button type="button" className="nc-node-sensor-setup-button" onClick={() => navigate(nodePath(location.search, node.devEui || node.id, canManageNodes))}><i className="fa-solid fa-sliders" />{tx(canManageNodes ? "Configure sensors" : "Sensors")}</button></td>
            <td className="nc-node-data-cell">{node.devEui ? <NodeDataLinks devEui={node.devEui} name={node.name} /> : "—"}</td>
          </tr>
        }) : <tr><td colSpan={7} className="nc-node-empty">{nodes.length ?tx("No nodes match these filters.") :tx("No nodes registered yet.")}</td></tr>}
      </tbody></table></div>
      <StructureFooter visible={visibleNodes.length} total={nodes.length} noun={tx('nodes')}
        onReset={query || areaFilter !== 'all' || stateFilter !== 'all' ? () => navigate('/nodes', {replace: true}) : undefined} />
    </section>
    {registration ? <RegistrationModal registration={registration} areas={areas} sections={sections} busy={busy} error={modalError} onChange={setRegistration} onAreaChange={chooseRegistrationArea} onClose={closeRegistration} onSubmit={registerNode} /> : null}
  </div>
}

function SensorRow({ sensor, index, configurable, initiallyOpen, returnToNodesOnClose, busy, error, onSave, onHeightSave }: { sensor: Sensor; index: number; configurable: boolean; initiallyOpen: boolean; returnToNodesOnClose: boolean; busy: boolean; error: string; onSave: (sensor: Sensor, context: SensorContext) => Promise<boolean>; onHeightSave: (sensor: Sensor, height: number | null) => Promise<boolean> }) {
  const navigate = useNavigate()
  const location = useLocation()
  const [editing, setEditing] = useState(initiallyOpen)
  const canManageHeight = ['owner', 'admin', 'technician'].includes(useContext(WorkspaceRole))
  const [heightEditing,setHeightEditing]=useState(false)
  const isAirClimateSensor = ['sht45', 'internal'].includes(sensor.port || '')
  const isTemperatureProbe = ['ds18b20', 'onewire'].includes(sensor.port || '')
  const isConnectedProbe = isTemperatureProbe || String(sensor.port || '').endsWith('_probe')
  const inheritsNodeLocation = sensor.inheritedFromNode === true
  const unconfigured = sensor.spatialScope === 'unconfigured' || (isConnectedProbe && !sensor.targetType)
  const initialChoice = sensor.targetType === 'section' ? 'section' : 'target'
  const [choice, setChoice] = useState<'section' | 'target'>(initialChoice)
  const [context, setContext] = useState<SensorContext>({
    role: sensor.role || defaultSensorRole(sensor),
    label: sensor.label || sensorLabel(sensor),
    medium: sensor.medium || (sensor.port === 'ds18b20' ? 'substrate' : 'air'),
    targetType: sensor.targetType || (isConnectedProbe ? 'custom' : 'section'),
    targetName: sensor.targetName || '',
    spatialScope: sensor.spatialScope === 'unconfigured' ? 'point' : sensor.spatialScope || (isConnectedProbe ? 'point' : 'representative'),
    depthCm: sensor.depthCm ?? null,
    heightCm: sensor.heightCm ?? null,
    useForSectionScore: sensor.useForSectionScore ?? sensor.port !== 'ds18b20',
    allowSpatialInterpolation: sensor.allowSpatialInterpolation ?? sensor.port !== 'ds18b20',
  })
  const probeContext = (targetType: string) => {
    if (['pot', 'bed', 'section'].includes(targetType)) return { medium: 'substrate', role: 'substrate_temperature' }
    if (targetType === 'reservoir') return { medium: 'water', role: 'water_temperature' }
    if (targetType === 'pipe') return { medium: 'water', role: 'pipe_temperature' }
    return { medium: 'equipment', role: 'custom_temperature' }
  }
  const choosePurpose = (next: 'section' | 'target') => {
    setChoice(next)
    setContext((current) => next === 'section'
      ? { ...current, ...(isTemperatureProbe ? probeContext('section') : {}), targetType: 'section', targetName: '', spatialScope: 'representative', useForSectionScore: true, allowSpatialInterpolation: true }
      : { ...current, targetType: ['pot', 'bed', 'reservoir', 'pipe', 'incubator', 'equipment', 'custom'].includes(current.targetType) ? current.targetType : 'custom', targetName: '', spatialScope: 'point', useForSectionScore: false, allowSpatialInterpolation: false })
  }
  const chooseTargetType = (targetType: string) => setContext((current) => ({ ...current, ...(isTemperatureProbe ? probeContext(targetType) : {}), targetType }))
  const setSectionClimateUse = (enabled: boolean) => setContext((current) => ({
    ...current,
    useForSectionScore: enabled,
    allowSpatialInterpolation: enabled,
  }))
  const targetMissing = context.targetType !== 'section' && !context.targetName.trim()
  const editorConfigured = !unconfigured || context.targetType === 'section' || Boolean(context.targetName.trim())
  const summary = !editorConfigured ? tx("Measurement purpose not set") : inheritsNodeLocation && context.targetName
    ? `${tx("Node location")}: ${context.targetName}`
    : context.targetType === 'section'
    ? tx("Represents the whole Area / group")
    : `${tx(context.targetType === 'incubator' || context.targetType === 'equipment' ? "Equipment measurement" : "Separate measurement")}: ${context.targetName || tx("name required")}`
  const setupComplete = editorConfigured && (context.targetType === 'section' || Boolean(context.targetName.trim()))
  const setupNeedsAttention = !setupComplete
  const displayName = sensorLabel(sensor)
  const closeSetup = () => {
    setEditing(false)
    if (returnToNodesOnClose) navigate(nodePath(location.search), { replace: true })
  }
  const actionLabel = setupNeedsAttention ? tx("Set up") : tx("Climate use")
  return <><div className="nc-node-sensor-row"><span><i className={`fa-solid ${index % 2 ? 'fa-temperature-half' : 'fa-wave-square'}`} /></span><div><strong>{displayName}</strong><small>{summary}</small></div><div className="nc-node-sensor-actions">{canManageHeight && sensor.configurable && !isAirClimateSensor ? <button type="button" className="nc-sensor-height-trigger" onClick={()=>setHeightEditing(true)}><i className="fa-solid fa-arrows-up-down" />{sensor.heightCm == null ? tx("Set height") : `${sensor.heightCm/100} m`}</button> : null}<span className="node-detail-status" data-tone={setupNeedsAttention ? 'warning' : 'optimal'}><i className="fa-solid fa-circle" />{tx(setupNeedsAttention ? "Needs setup" : "Ready")}</span>{configurable ? <button type="button" className="nc-sensor-context-toggle" data-attention={setupNeedsAttention} onClick={() => setEditing(true)}><i className={`fa-solid ${isAirClimateSensor ? 'fa-cloud-sun' : 'fa-location-dot'}`} />{actionLabel}</button> : null}</div></div>{heightEditing ? <SensorHeightEditor name={displayName} heightCm={sensor.heightCm} busy={busy} error={error} onClose={()=>setHeightEditing(false)} onSave={height=>onHeightSave(sensor,height)} /> : null}{configurable && editing ? <ModalPortal><div className="nc-nodes-modal-layer"><button className="nc-nodes-modal-backdrop" onClick={closeSetup} aria-label={tx("Close")} /><section className="management-modal-shell nc-sensor-setup-modal" role="dialog" aria-modal="true" aria-labelledby={`sensorSetupTitle-${index}`}><header className="node-edit-modal-head"><div><p className="eyebrow">{tx("Sensor measurement")}</p><h2 id={`sensorSetupTitle-${index}`}>{displayName}</h2><span>{summary}</span></div><button type="button" className="node-edit-close" onClick={closeSetup} aria-label={tx("Close setup")}><i className="fa-solid fa-xmark" /></button></header><div className="nc-node-sensor-context">
      <div className="nc-sensor-purpose-question wide"><span className="nc-sensor-step">1</span><div><strong>{tx("What does this sensor represent?")}</strong><span>{tx("Configure this sensor separately from the other sensors connected to the node.")}</span></div></div>
      <div className="nc-sensor-purpose-cards wide">
        <button type="button" data-selected={choice === 'section'} onClick={() => choosePurpose('section')}><i className="fa-solid fa-layer-group" /><span><strong>{tx("The whole Area / group")}</strong><small>{tx("Use when this reading represents the general growing climate.")}</small></span><i className="fa-solid fa-circle-check nc-sensor-choice-check" /></button>
        <button type="button" data-selected={choice === 'target'} onClick={() => choosePurpose('target')}><i className="fa-solid fa-location-dot" /><span><strong>{tx("A specific place or object")}</strong><small>{tx("Use for one pot, bed, reservoir, pipe, incubator or other local target.")}</small></span><i className="fa-solid fa-circle-check nc-sensor-choice-check" /></button>
      </div>
      {choice === 'target' ? <div className="nc-sensor-target-fields wide"><div className="nc-sensor-purpose-question"><span className="nc-sensor-step">2</span><div><strong>{tx("Which exact place or object does it measure?")}</strong><span>{tx("This name will be shown in Readings and Trends.")}</span></div></div><div className="nc-sensor-target-inputs"><label><span>{tx("Place or object type")}</span><select value={context.targetType} onChange={(event) => chooseTargetType(event.target.value)}>{targetTypes.filter(([value]) => ['pot', 'bed', 'reservoir', 'pipe', 'incubator', 'equipment', 'custom'].includes(value)).map(([value, copy]) => <option value={value} key={value}>{tx(copy)}</option>)}</select></label><label><span>{tx("Give it a clear name")}</span><input value={context.targetName} maxLength={120} placeholder={['incubator', 'equipment'].includes(context.targetType) ? tx("e.g. Incubator 1") : tx("e.g. Pot 12")} onChange={(event) => setContext({ ...context, targetName: event.target.value })} /></label>{isTemperatureProbe && ['pot', 'bed'].includes(context.targetType) ? <label><span>{tx("Probe depth, cm (optional)")}</span><input type="number" min="0" max="1000" step="0.1" value={context.depthCm ?? ''} placeholder={tx("e.g. 10")} onChange={(event) => setContext({ ...context, depthCm: event.target.value === '' ? null : Number(event.target.value) })} /></label> : null}</div></div> : null}
      {choice === 'target' && isAirClimateSensor ? <label className="nc-sensor-section-inclusion wide" data-enabled={context.useForSectionScore}><input type="checkbox" checked={context.useForSectionScore} onChange={(event) => setSectionClimateUse(event.target.checked)} /><span><strong>{tx("Include air temperature and humidity in the Area / group climate")}</strong><small>{tx("Use this when the integrated air sensor measures the surrounding room air, even though the Node is assigned to a specific place.")}</small></span></label> : null}
      <div className="nc-sensor-purpose-preview wide" data-section={choice === 'section' || context.useForSectionScore}><i className={`fa-solid ${choice === 'section' || context.useForSectionScore ? 'fa-circle-check' : 'fa-location-dot'}`} /><div><strong>{tx("How NeuroCrop will use this data")}</strong><span>{choice === 'section' ? tx("Included in the Section average, Growing Score, alerts and heatmap.") : context.useForSectionScore ? <>{tx("Shown as")} <strong>{context.targetName || tx("this spot")}</strong>. {tx("Air temperature and humidity will also be included in the Section climate, score, alerts and heatmap.")}</> : <>{tx("Shown separately as")} <strong>{context.targetName || tx("this spot")}</strong>. {tx("It will not change the Section average, Growing Score, Section alerts or heatmap.")}</>}</span></div></div>
      {error ? <p className="management-modal-error wide" role="alert">{error}</p> : null}
      <footer className="wide"><span>{targetMissing ? tx("Enter a name before saving.") : tx("You can change this later without deleting any readings.")}</span><button type="button" disabled={busy || targetMissing || !context.label.trim()} onClick={() => void onSave(sensor, { ...context, heightCm: sensor.heightCm ?? null, label: context.label.trim(), targetName: context.targetName.trim() }).then((saved) => { if (saved) closeSetup() })}>{busy ? tx("Saving…") : tx("Save measurement use")}</button></footer>
    </div></section></div></ModalPortal> : null}</>
}

function RegistrationModal({ registration, areas, sections, busy, error, onChange, onAreaChange, onClose, onSubmit }: { registration: Registration; areas: Area[]; sections: Section[]; busy: boolean; error: string; onChange: (value: Registration) => void; onAreaChange: (id: string) => void; onClose: () => void; onSubmit: (event: FormEvent) => void }) {
  const dialogRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const opener = document.activeElement
    const dialog = dialogRef.current
    const field = dialog?.querySelector<HTMLElement>('form select, form input') ?? dialog?.querySelector('button')
    field?.focus()
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus() }
  }, [])

  const availableSections = sections.filter((section) => section.areaId === registration.areaId && !section.isAreaDefault)
  return <ModalPortal><div className="nc-nodes-modal-layer"><button className="nc-nodes-modal-backdrop" onClick={onClose} aria-label={tx("Close")} /><section ref={dialogRef} onKeyDown={event => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault()
        onClose()
      }
      if (event.key !== 'Tab') return
      const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, select:enabled, input:enabled, a[href]')
      const first = controls[0], last = controls[controls.length - 1]
      if (event.shiftKey && event.target === first) { event.preventDefault(); last?.focus() }
      if (!event.shiftKey && event.target === last) { event.preventDefault(); first?.focus() }
    }} className="management-modal-shell node-edit-modal node-register-modal" role="dialog" aria-modal="true" aria-labelledby="nodeRegistrationTitle"><header className="node-edit-modal-head"><div><p className="eyebrow">{tx("Register hardware")}</p><h2 id="nodeRegistrationTitle">{tx("Connect a sensor node")}</h2><span>{tx("Assign this Node to the Area where it is installed.")}</span></div><button type="button" className="node-edit-close" onClick={onClose} aria-label="Close register node dialog"><i className="fa-solid fa-xmark" /></button></header>
    {areas.length ? <form className="node-edit-form node-register-modal-form" onSubmit={onSubmit}><label className="node-edit-field"><span>{tx("Area")}</span><select required value={registration.areaId} onChange={(event) => onAreaChange(event.target.value)}><option value="" disabled>{tx("Select Area")}</option>{areas.map((area) => <option value={area.id} key={area.id}>{area.name}</option>)}</select></label>{availableSections.length>0 && <label className="node-edit-field"><span>{tx("Growing group (optional)")}</span><select value={registration.sectionId} onChange={event=>onChange({...registration,sectionId:event.target.value})}><option value="">{tx("Whole Area")}</option>{availableSections.map(group=><option value={group.id} key={group.id}>{group.name}</option>)}</select></label>}<label className="node-edit-field field-wide"><span>DevEUI</span><input value={registration.devEui} onChange={(event) => onChange({ ...registration, devEui: normalizeDevEui(event.target.value) })} placeholder="70B3D57ED006ABCD" minLength={16} maxLength={16} pattern="[0-9A-Fa-f]{16}" required /></label>{error ? <p className="management-modal-error field-wide" role="alert">{error}</p> : null}<footer className="node-edit-footer field-wide"><button type="button" className="button-new secondary" onClick={onClose}>{tx("Cancel")}</button><button type="submit" className="button-new primary" disabled={busy || !registration.areaId}><i className={`fa-solid ${busy ? 'fa-spinner fa-spin' : 'fa-plus'}`} />{busy ? 'Registering…' :tx("Register node")}</button></footer></form> : <div className="node-register-empty"><p>{tx("Create an Area before registering a Node.")}</p><button type="button" className="button-new secondary" onClick={onClose}>{tx("Close")}</button></div>}
  </section></div></ModalPortal>
}

function NodeEditor({ editor, areas, sections, busy, error, onChange, onAreaChange, onClose, onSave, onRemove }: { editor: Editor; areas: Area[]; sections: Section[]; busy: boolean; error: string; onChange: (value: Editor) => void; onAreaChange: (id: string) => void; onClose: () => void; onSave: (event: FormEvent) => void; onRemove: () => Promise<void> }) {
  const availableSections = sections.filter((section) => section.areaId === editor.areaId && !section.isAreaDefault)
  return <ModalPortal><div className="nc-nodes-modal-layer"><button className="nc-nodes-modal-backdrop" onClick={onClose} aria-label={tx("Close")} /><section className="management-modal-shell node-edit-modal" role="dialog" aria-modal="true" aria-labelledby="nodeManagementTitle"><header className="node-edit-modal-head"><div><p className="eyebrow">{tx("Node configuration")}</p><h2 id="nodeManagementTitle">{tx("Edit node")}</h2><span>{tx("Update its name and assignment.")}</span></div><button type="button" className="node-edit-close" onClick={onClose} aria-label="Close edit node dialog"><i className="fa-solid fa-xmark" /></button></header>
    <form className="node-edit-form" onSubmit={onSave}><label className="node-edit-field"><span>{tx("Node display name")}</span><input name="modalNodeName" required value={editor.name} onChange={(event) => onChange({ ...editor, name: event.target.value })} /></label><label className="node-edit-field"><span>{tx("Assigned area")}</span><select name="modalNodeSiteId" value={editor.areaId} onChange={(event) => onAreaChange(event.target.value)}><option value="">{tx("Unassigned")}</option>{areas.map((area) => <option value={area.id} key={area.id}>{area.name}</option>)}</select></label>{availableSections.length>0 && <label className="node-edit-field field-wide"><span>{tx("Growing group (optional)")}</span><select name="modalNodeSectionId" value={editor.sectionId} onChange={event=>onChange({...editor,sectionId:event.target.value})}><option value="">{tx("Whole Area")}</option>{availableSections.map(group=><option value={group.id} key={group.id}>{group.name}</option>)}</select></label>}<label className="node-edit-field field-wide"><span>{tx("Node height above floor, cm")}</span><input type="number" min="0" max="10000" step="0.1" placeholder={tx("e.g. 150")} value={editor.installationHeight} onChange={event => onChange({ ...editor, installationHeight: event.target.value })} /><small>{tx("Enter where this Node is installed. The 3D layout shows this height automatically. Leave empty if unknown.")}</small></label><p className="node-move-note field-wide">{tx("Moving a Node keeps its factory identity. Future readings will belong to the selected Area and optional growing group.")}</p>
      {error ? <p className="management-modal-error field-wide" role="alert">{error}</p> : null}
      <section className="node-remove-zone field-wide" aria-labelledby="remove-node-title"><div className="node-remove-head"><h3 id="remove-node-title">{tx("Unassign node")}</h3><p>{editor.node.simulated ? tx("The simulated node will return to free inventory and its generated measurement history will be cleared.") : tx("The node will leave this workspace but remain registered and available for reassignment.")}</p></div>{editor.node.simulated ? null : <fieldset className="node-delete-history-options"><legend>{tx("Measurement history")}</legend><label><input type="radio" checked={editor.history === 'keep'} onChange={() => onChange({ ...editor, history: 'keep' })} /><span><strong>{tx("Keep measurement history")}</strong><small>{tx("Keep the data available for recovery until the hardware is assigned again.")}</small></span></label><label data-danger><input type="radio" checked={editor.history === 'delete'} onChange={() => onChange({ ...editor, history: 'delete' })} /><span><strong>{tx("Delete measurement history")}</strong><small>{tx("Permanently delete every measurement, but keep the hardware registration.")}</small></span></label></fieldset>}<div className="node-remove-actions"><label><input type="checkbox" checked={editor.confirmed} onChange={(event) => onChange({ ...editor, confirmed: event.target.checked })} /><span>{tx("I understand and want to unassign this node")}</span></label><button type="button" disabled={!editor.confirmed || busy} onClick={() => void onRemove()}><i className="fa-solid fa-link-slash" />{tx("Unassign node")}</button></div></section>
      <footer className="node-edit-footer field-wide"><button type="button" className="button-new secondary" onClick={onClose}>{tx("Cancel")}</button><button type="submit" className="button-new primary" disabled={busy}><i className={`fa-solid ${busy ? 'fa-spinner fa-spin' : 'fa-check'}`} />{busy ?tx("Saving…") :tx("Save changes")}</button></footer>
    </form>
  </section></div></ModalPortal>
}
