import { Fragment, useContext, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { WorkspaceRole } from '../../state/workspaceRole'
import { neurocropApi } from '../../services/api/neurocropApi'
import type { GreenhouseMap } from '../greenhouse-map/model'
import type { AreaMapContext, AreaMapNode } from '../greenhouse-map/services/areaMapRepository'

type Filter = 'area' | 'placed' | 'available' | 'height' | 'unassigned' | 'all'
type Props = {
  selectedId: string | null
  map: GreenhouseMap
  context?: AreaMapContext
  loading: boolean
  lt: boolean
  unassignedNodes: AreaMapNode[]
  inventoryError?: string
  onSelect: (id: string) => void
  onAdd: (node: AreaMapNode) => void
  onRegistered: () => void
  onConnect: (devEui: string, sectionId: string) => Promise<AreaMapNode>
}

export default function FarmNodePicker({ selectedId, map, context, loading, lt, unassignedNodes, inventoryError, onSelect, onAdd, onConnect, onRegistered }: Props) {
  const [params] = useSearchParams()
  const [query, setQuery] = useState(() => params.get('area') === map.areaId && params.get('nodes') === '1' ? params.get('node') || '' : '')
  const [filter, setFilter] = useState<Filter>('area')
  const [connect, setConnect] = useState(''), [section, setSection] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const placedNodes = map.objects.filter(object => object.type === 'sensor-node')
  const placed = new Set(placedNodes.flatMap(object => object.metadata.sensor?.devEui?.toLowerCase() || []))
  const available = (context?.nodes || []).filter(node => node.devEui && !placed.has(node.devEui.toLowerCase()))
  const rows = [
    ...available.map(node => ({ key: node.devEui!, name: node.displayName || node.nodeId || node.devEui!, node, state: 'available' as const, objectId: '' })),
    ...placedNodes.map(object => ({ key: object.id, name: object.name, node: object.metadata.sensor, state: 'placed' as const, objectId: object.id })),
    ...unassignedNodes.filter(node => node.devEui && !placed.has(node.devEui.toLowerCase())).map(node => ({ key: node.devEui!, name: node.displayName || node.nodeId || node.devEui!, node, state: 'unassigned' as const, objectId: '' })),
  ]
  const canManage = ['owner','admin','technician'].includes(useContext(WorkspaceRole))
  const dialog = useRef<HTMLDialogElement>(null)
  const [registering, setRegistering] = useState(false)
  const [devEui, setDevEui] = useState('')
  const [registerError, setRegisterError] = useState('')
  useEffect(() => {
    if (!registering) return
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [registering])
  const normalizedQuery = query.trim().toLowerCase()
  const visible = rows.filter(row => {
    const inArea = row.state !== 'unassigned'
    const matchesFilter = filter === 'all' || (filter === 'area' ? inArea : filter === 'height' ? inArea && row.node?.installationHeightM == null : row.state === filter)
    return (row.state !== 'unassigned' || canManage) && matchesFilter && `${row.name} ${row.node?.displayName || ''} ${row.node?.nodeId || ''} ${row.node?.devEui || ''}`.toLowerCase().includes(normalizedQuery)
  })
  const filters: Record<Filter, string> = {
    area: lt ? 'Šios zonos jutikliai' : 'Nodes in this Area',
    placed: lt ? 'Jau plane' : 'Placed in plan',
    available: lt ? 'Dar neįdėti' : 'Not placed yet',
    height: lt ? 'Be nurodyto aukščio' : 'Height not set',
    unassigned: lt ? 'Nepriskirti zonai' : 'Unassigned Nodes',
    all: lt ? 'Visi jutikliai' : 'All Nodes',
  }
  const connection = unassignedNodes.find(node => node.devEui === connect)
  const groups = context?.sections.filter(group => !group.isAreaDefault) || []

  return <section className="nfa-node-picker" aria-label={lt ? 'Pasirinkti jutiklį' : 'Choose a Node'}>
    <div className="nfa-node-picker-toolbar">
      <input type="search" aria-label={lt ? 'Rasti jutiklį pagal pavadinimą, ID ar DevEUI' : 'Find a Node by name, ID or DevEUI'} placeholder={lt ? 'Rasti jutiklį…' : 'Find a Node…'} value={query} onChange={event => setQuery(event.target.value)} />
      <select aria-label={lt ? 'Jutiklių filtras' : 'Node filter'} value={filter} onChange={event => setFilter(event.target.value as Filter)}>{(Object.keys(filters) as Filter[]).filter(f => f !== 'unassigned' || canManage).map(value => <option value={value} key={value}>{filters[value]}</option>)}</select>
      <span role="status">{loading ? (lt ? 'Kraunama…' : 'Loading…') : `${visible.length} ${lt ? '· jutikliai' : 'Nodes'}`}</span>
    </div>
    {!loading && <div className="nfa-node-tray" key={`${filter}-${query}`} role="group" aria-label={lt ? 'Jutikliai' : 'Nodes'}>{visible.map((row,index) => {
      const action = row.state === 'placed' ? (lt ? 'Keisti vietą ir aukštį' : 'Edit position and height') : row.state === 'available' ? (lt ? 'Pridėti į brėžinį' : 'Place in drawing') : (lt ? 'Priskirti šiai zonai' : 'Assign to this Area')
      const height = row.node?.installationHeightM
      const detail = row.state === 'placed' ? `${lt ? 'Plane' : 'In plan'} · ${height == null ? (lt ? 'Be aukščio' : 'No height') : `${height} m`}` : row.state === 'available' ? (lt ? 'Pridėti' : 'Place') : (lt ? 'Priskirti' : 'Assign')
      return <Fragment key={row.key}>{visible[index-1]?.state!==row.state && <strong className="nfa-node-group-title">{row.state==='placed' ? (lt ? 'Jau plane' : 'Placed in drawing') : row.state==='available' ? (lt ? 'Zonoje, dar nepažymėti' : 'In this area, awaiting placement') : (lt ? 'Laisvi jutikliai' : 'Unassigned nodes')}</strong>}<button type="button" aria-pressed={row.state === 'placed' ? row.objectId === selectedId : undefined} disabled={busy || (row.state === 'unassigned' && !context?.cultivation)} aria-label={`${row.name} — ${action}`} title={`${row.name} · ${row.node?.devEui || ''} · ${action}`} onClick={() => {
        if (row.state === 'placed') onSelect(row.objectId)
        else if (row.state === 'available') onAdd(row.node as AreaMapNode)
        else { setConnect(row.node!.devEui!); setError('') }
      }}><i className="fa-solid fa-microchip" aria-hidden="true" /><span>{row.name}</span><small>{detail}</small><i className={`fa-solid ${row.state === 'placed' ? 'fa-pen' : row.state === 'available' ? 'fa-plus' : 'fa-link'}`} aria-hidden="true" /></button></Fragment>
    })}</div>}
    {!loading && !visible.length && <p className="nfa-node-picker-empty">{!context ? (lt ? 'Išsaugokite zoną, kad galėtumėte priskirti jutiklius.' : 'Save this Area to assign Nodes.') : normalizedQuery || filter !== 'area' ? (lt ? 'Pagal šią paiešką ar filtrą jutiklių nerasta.' : 'No Nodes match this search or filter.') : (lt ? 'Šiai zonai dar nepriskirta jutiklių.' : 'No Nodes assigned to this Area yet.')}</p>}
    {!visible.length && normalizedQuery && filter !== 'all' && <button type="button" onClick={()=>setFilter('all')}>{lt ? 'Ieškoti visuose ūkio jutikliuose' : 'Search all farm nodes'}</button>}
    {connection && <form className="nfa-node-connect" onSubmit={async event => {
      event.preventDefault();setBusy(true);setError('')
      try { const node = await onConnect(connect, section); onAdd(node); setConnect('') }
      catch (reason) { setError(reason instanceof Error ? reason.message : 'Node could not be assigned.') }
      finally { setBusy(false) }
    }}>
      <span>{connection.displayName || connection.nodeId || connection.devEui}</span>
      {groups.length > 0 && <select aria-label={lt ? 'Auginimo grupė' : 'Growing group'} value={section} disabled={busy} onChange={event => setSection(event.target.value)}><option value="">{lt ? 'Visa zona' : 'Whole Area'}</option>{groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</select>}
      <button type="submit" disabled={busy || !context?.cultivation}>{busy ? (lt ? 'Saugoma…' : 'Saving…') : (lt ? 'Priskirti ir pridėti' : 'Assign and place')}</button>
      <button type="button" disabled={busy} onClick={() => { setConnect(''); setError('') }}>{lt ? 'Atšaukti' : 'Cancel'}</button>
    </form>}
    {inventoryError && <p className="nfa-message" role="alert">{inventoryError}</p>}
    {error && <p className="nfa-message" role="alert">{error}</p>}
    <footer className="nfa-node-picker-footer">{canManage && context && <>
      <button type="button" onClick={()=>{setFilter('unassigned');setQuery('')}}>{lt ? 'Priskirti esamą' : 'Assign existing node'}</button>
      <button type="button" onClick={()=>{setRegisterError('');setDevEui('');setRegistering(true)}}>{lt ? 'Registruoti naują' : 'Register new node'}</button>
    </>}</footer>
    {registering && context && <dialog ref={dialog} className="nfa-delete-dialog" aria-label={lt ? 'Registruoti jutiklį' : 'Register node'} onCancel={e=>{e.preventDefault();if(!busy)setRegistering(false)}}>
      <form onSubmit={async e=>{
        e.preventDefault()
        if (busy) return
        setBusy(true);setRegisterError('')
        try {
          await neurocropApi.registerNode({areaId:context.area.id,sectionId:null,devEui:devEui.trim().toUpperCase()})
          setFilter('available');setQuery(devEui.trim());setRegistering(false);onRegistered()
        } catch(reason){setRegisterError(reason instanceof Error ? reason.message : (lt ? 'Nepavyko užregistruoti.' : 'Registration failed.'))}
        finally {setBusy(false)}
      }}>
        <h2>{lt ? 'Registruoti jutiklį' : 'Register node'} · {context.area.name}</h2>
        <label>DevEUI<input autoFocus required pattern="[0-9a-fA-F]{16}" maxLength={16} placeholder="70B3D57ED006ABCD" value={devEui} onChange={e=>setDevEui(e.target.value)}/></label>
        {registerError && <p role="alert">{registerError}</p>}
        <footer><button type="button" disabled={busy} onClick={()=>setRegistering(false)}>{lt ? 'Atšaukti' : 'Cancel'}</button><button disabled={busy}>{lt ? 'Registruoti' : 'Register'}</button></footer>
      </form>
    </dialog>}
  </section>
}
