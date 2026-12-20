import { useEffect, useState, type FormEvent } from 'react'
import { metricDefinitions } from '../../domain/metricRegistry'
import { neurocropApi } from '../../services/api/neurocropApi'
import '../../styles/research-workspace.css'

type Translate = (lt: string, en: string) => string
type NodeOption = { id: string; name: string; available?: boolean }
type Group = { name: string; nodeIds: string[] }
type Status = 'draft' | 'active' | 'completed'
type Experiment = {
  id: string
  name: string
  notes: string
  status: Status
  startsAt: string
  endsAt: string
  groups: Group[]
  revision: number
}
type ResultGroup = { name: string; role: string; assigned: number; reporting: number; samples: number; mean: number | null; delta: number | null }
type Calibration = {
  id: string
  nodeId: string
  port: string
  calibratedAt: string
  expiresAt: string | null
  reference: string
  uncertainty: number | null
  coefficients: Record<string, unknown>
}
type ResearchArea = { experiments: Experiment[]; nodes: NodeOption[] }
type CalibrationPage = { nodes: NodeOption[]; records: Calibration[]; next: string | null }

const statuses: Status[] = ['draft', 'active', 'completed']
const metrics = Object.entries(metricDefinitions).filter(([, definition]) => definition.column)
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

function localDateTime(value: Date) {
  const offset = value.getTimezoneOffset() * 60_000
  return new Date(value.getTime() - offset).toISOString().slice(0, 16)
}

function displayDate(value: string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function statusLabel(status: Status, t: Translate) {
  return { draft: t('Juodraštis', 'Draft'), active: t('Vykdomas', 'Active'), completed: t('Baigtas', 'Completed') }[status]
}

function ExperimentEditor({ current, areaId, nodes, t, onSave, onCancel }: {
  current?: Experiment
  areaId: string
  nodes: NodeOption[]
  t: Translate
  onSave: (value: Experiment) => void
  onCancel: () => void
}) {
  const [groups, setGroups] = useState<Group[]>(current?.groups ?? [
    { name: t('Kontrolinė', 'Control'), nodeIds: [] },
    { name: t('Bandomoji 1', 'Treatment 1'), nodeIds: [] },
  ])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const savedIds = current?.groups.flatMap((group) => group.nodeIds) ?? []
  const choices = [...nodes, ...savedIds.filter((id) => !nodes.some((node) => node.id === id)).map((id) => ({ id, name: id }))]
  const now = new Date()
  const tomorrow = new Date(now.getTime() + 86_400_000)
  const updateGroup = (index: number, patch: Partial<Group>) =>
    setGroups((previous) => previous.map((group, i) => i === index ? { ...group, ...patch } : group))

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const { startsAt, endsAt, ...fields } = Object.fromEntries(new FormData(event.currentTarget))
    if (groups.some((group) => !group.nodeIds.length)) {
      setError(t('Kiekvienai grupei pasirinkite bent vieną jutiklį.', 'Choose at least one node for each group.'))
      return
    }
    const start = new Date(String(startsAt))
    const end = new Date(String(endsAt))
    if (!(+end > +start)) {
      setError(t('Pabaiga turi būti vėliau už pradžią.', 'The end must be after the start.'))
      return
    }
    setBusy(true)
    setError('')
    try {
      onSave(await neurocropApi.saveResearchExperiment<Experiment>(areaId, current?.id, {
        ...fields, startsAt: start.toISOString(), endsAt: end.toISOString(), groups, revision: current?.revision,
      }))
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }

  return <form className="research-editor" onSubmit={(event) => void submit(event)}>
    <h3>{current ? t('Redaguoti eksperimentą', 'Edit experiment') : t('Naujas eksperimentas', 'New experiment')}</h3>
    <fieldset disabled={busy} className="research-fields">
      <label>{t('Pavadinimas', 'Name')}<input name="name" required maxLength={120} defaultValue={current?.name} /></label>
      <label>{t('Būsena', 'Status')}<select name="status" defaultValue={current?.status ?? 'draft'}>{statuses.map((status) =>
        <option key={status} value={status}>{statusLabel(status, t)}</option>)}</select></label>
      <label>{t('Pradžia', 'Start')}<input name="startsAt" type="datetime-local" required defaultValue={localDateTime(current ? new Date(current.startsAt) : now)} /></label>
      <label>{t('Pabaiga', 'End')}<input name="endsAt" type="datetime-local" required defaultValue={localDateTime(current ? new Date(current.endsAt) : tomorrow)} /></label>
      <label className="research-full">{t('Pastabos', 'Notes')}<textarea name="notes" maxLength={2000} rows={2} defaultValue={current?.notes} /></label>
    </fieldset>
    <div className="research-groups">{groups.map((group, index) => <fieldset disabled={busy} key={index}>
      <legend>{index === 0 ? t('Kontrolinė grupė', 'Control group') : t('Bandomoji grupė', 'Treatment group') + ' ' + index}</legend>
      <label>{t('Grupės pavadinimas', 'Group name')}<input value={group.name} required maxLength={80}
        onChange={(event) => updateGroup(index, { name: event.target.value })} /></label>
      <div className="research-node-options">{choices.map((node) => {
        const usedElsewhere = groups.some((other, i) => i !== index && other.nodeIds.includes(node.id))
        return <label key={node.id}><input type="checkbox" checked={group.nodeIds.includes(node.id)} disabled={usedElsewhere}
          onChange={(event) => updateGroup(index, { nodeIds: event.target.checked
            ? [...group.nodeIds, node.id] : group.nodeIds.filter((id) => id !== node.id) })} />{node.name}</label>
      })}</div>
      {index > 0 && groups.length > 2 ? <button type="button" onClick={() => setGroups(groups.filter((_, i) => i !== index))}>
        {t('Pašalinti grupę', 'Remove group')}</button> : null}
    </fieldset>)}</div>
    <div className="research-actions">
      <button type="button" disabled={busy || groups.length >= 12} onClick={() => setGroups([...groups,
        { name: '', nodeIds: [] }])}>{t('Pridėti bandomąją grupę', 'Add treatment group')}</button>
      <button type="button" disabled={busy} onClick={onCancel}>{t('Atšaukti', 'Cancel')}</button>
      <button className="primary" type="submit" disabled={busy}>{t('Išsaugoti eksperimentą', 'Save experiment')}</button>
    </div>
    {error && <p className="diag-error" role="alert">{error}</p>}
  </form>
}

function ExperimentResults({ areaId, experiment, t }: { areaId: string; experiment: Experiment; t: Translate }) {
  const [metric, setMetric] = useState('airTemp')
  const [result, setResult] = useState<{ metric: string; groups: ResultGroup[] } | null>(null)
  const [error, setError] = useState('')
  const id = experiment.id
  const revision = experiment.revision
  useEffect(() => {
    const controller = new AbortController()
    neurocropApi.getResearchResults<{ metric: string; groups: ResultGroup[] }>(areaId, id, metric, controller.signal)
      .then((response) => { if (!controller.signal.aborted) setResult(response) })
      .catch((failure) => { if (!controller.signal.aborted) setError(errorMessage(failure)) })
    return () => controller.abort()
  }, [areaId, id, metric, revision])
  const definition = metricDefinitions[metric]
  const format = (value: number | null, delta = false) => value === null ? '—' :
    value.toLocaleString(undefined, {
      minimumFractionDigits: definition.decimals, maximumFractionDigits: definition.decimals,
      signDisplay: delta ? 'exceptZero' : 'auto',
    }) + ' ' + definition.unit

  return <section className="research-results">
    <div className="research-heading">
      <div><h3>{t('Rezultatų palyginimas', 'Compare results')}</h3>
        <p>{displayDate(experiment.startsAt)} – {displayDate(experiment.endsAt)}</p></div>
      <label>{t('Rodiklis', 'Metric')}<select value={metric} onChange={(event) => {
        setError('')
        setResult(null)
        setMetric(event.target.value)
      }}>{metrics.map(([id, definition]) => <option key={id} value={id}>{t(definition.labelLt, definition.label)}</option>)}</select></label>
    </div>
    {error ? <p role="alert" className="diag-error">{error}</p> : result?.metric !== metric
      ? <p role="status">{t('Skaičiuojami rezultatai…', 'Calculating results…')}</p>
      : <div className="diag-table-scroll"><table><thead><tr>
        <th>{t('Grupė', 'Group')}</th><th>{t('Vidurkis', 'Mean')}</th>
        <th>{t('Skirtumas nuo kontrolinės', 'Difference from control')}</th>
        <th>{t('Jutikliai su rodmenimis', 'Nodes with data')}</th><th>{t('Matavimai', 'Readings')}</th>
      </tr></thead><tbody>{result.groups.map((group) => <tr key={group.name}>
        <th scope="row">{group.name} <small>{group.role === 'control' && t('(kontrolinė)', '(control)')}</small></th>
        <td>{format(group.mean)}</td><td>{format(group.delta, true)}</td><td>{group.reporting} / {group.assigned}</td><td>{group.samples}</td>
      </tr>)}</tbody></table></div>}
    <p>{t('Pirmiausia skaičiuojamas kiekvieno jutiklio vidurkis, tada – grupės vidurkis. Įtraukiami matavimai, kuriems tuo metu užfiksuota ši zona.',
      'Each node is averaged first, then the node averages are combined. Only readings recorded in this area are included.')}</p>
  </section>
}

function Experiments({ areaId, canWrite, t }: { areaId: string; canWrite: boolean; t: Translate }) {
  const [data, setData] = useState<ResearchArea | null>(null)
  const [error, setError] = useState('')
  const [selection, setSelection] = useState('')
  const [editing, setEditing] = useState<'new' | 'existing' | null>(null)

  useEffect(() => {
    if (!areaId) return
    const controller = new AbortController()
    neurocropApi.getResearchArea<ResearchArea>(areaId, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return
        setData(response)
        setSelection(response.experiments[0]?.id ?? '')
      })
      .catch((failure) => { if (!controller.signal.aborted) setError(errorMessage(failure)) })
    return () => controller.abort()
  }, [areaId])

  if (!areaId) return <p>{t('Pasirinkite eksperimento zoną.', 'Select an area for the experiment.')}</p>
  if (error) return <p role="alert" className="diag-error">{error}</p>
  if (!data) return <p role="status">{t('Įkeliami eksperimentai…', 'Loading experiments…')}</p>
  const selected = data.experiments.find((experiment) => experiment.id === selection)
  return <>
    <div className="research-heading">
      <h2>{t('Eksperimentai', 'Experiments')}</h2>
      {canWrite && !editing && <button className="primary" disabled={data.nodes.length < 2}
        onClick={() => setEditing('new')}>{t('Naujas eksperimentas', 'New experiment')}</button>}
    </div>
    {canWrite && data.nodes.length < 2 && <p>{t('Eksperimentui reikia bent dviejų šios zonos jutiklių.',
      'An experiment needs at least two nodes from this area.')}</p>}
    {editing ? <ExperimentEditor areaId={areaId} current={editing === 'existing' ? selected : undefined}
      nodes={data.nodes} t={t} onCancel={() => setEditing(null)} onSave={(experiment) => {
        setData({ ...data, experiments: [experiment, ...data.experiments.filter((item) => item.id !== experiment.id)] })
        setSelection(experiment.id)
        setEditing(null)
      }} /> : selected ? <>
      <div className="research-heading">
        <label>{t('Eksperimentas', 'Experiment')}<select value={selection} onChange={(event) => setSelection(event.target.value)}>
          {data.experiments.map((experiment) => <option key={experiment.id} value={experiment.id}>{experiment.name}</option>)}
        </select></label>
        {canWrite && <button onClick={() => setEditing('existing')}>{t('Redaguoti eksperimentą', 'Edit experiment')}</button>}
      </div>
      <p>{statusLabel(selected.status, t)}{selected.notes && ' · ' + selected.notes}</p>
      <div className="research-members">{selected.groups.map((group) => <div key={group.name}>
        <strong>{group.name}</strong><p>{group.nodeIds.map((id) => data.nodes.find((node) => node.id === id)?.name ?? id).join(', ')}</p>
      </div>)}</div>
      <ExperimentResults key={selected.id + ':' + selected.revision} areaId={areaId} experiment={selected} t={t} />
    </> : <p>{t('Šioje zonoje eksperimentų dar nėra.', 'There are no experiments in this area yet.')}</p>}
  </>
}

function CalibrationHistory({ canConfigure, t }: { canConfigure: boolean; t: Translate }) {
  const [node, setNode] = useState('')
  const [after, setAfter] = useState('')
  const [version, setVersion] = useState(0)
  const [data, setData] = useState<CalibrationPage | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    neurocropApi.getCalibrationHistory<CalibrationPage>(node, after, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return
        setData((previous) => after && previous
          ? { ...response, records: [...previous.records, ...response.records] } : response)
        setLoading(false)
      })
      .catch((failure) => {
        if (controller.signal.aborted) return
        setError(errorMessage(failure))
        setLoading(false)
      })
    return () => controller.abort()
  }, [node, after, version])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const { nodeId, port, calibratedAt, expiresAt, reference, uncertainty } = Object.fromEntries(new FormData(event.currentTarget))
    setBusy(true)
    setSaveError('')
    try {
      await neurocropApi.createDiagnosticCalibration({
        nodeId, port, reference, calibratedAt: new Date(String(calibratedAt)).toISOString(),
        expiresAt: expiresAt ? new Date(String(expiresAt)).toISOString() : undefined,
        uncertainty: uncertainty === '' ? undefined : Number(uncertainty),
      })
      setEditing(false)
      setNotice(t('Kalibravimas užregistruotas.', 'Calibration recorded.'))
      setError('')
      setLoading(true)
      setAfter('')
      setVersion((previous) => previous + 1)
      setNode(String(nodeId))
    } catch (failure) {
      setSaveError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }

  const available = data?.nodes.filter((item) => item.available) ?? []
  return <>
    <div className="research-heading">
      <h2>{t('Jutiklių kalibravimo istorija', 'Sensor calibration history')}</h2>
      {canConfigure && available.length > 0 && !editing && <button className="primary"
        onClick={() => { setEditing(true); setNotice(''); setSaveError('') }}>{t('Registruoti kalibravimą', 'Record calibration')}</button>}
    </div>
    {notice && <p className="diag-notice" role="status">{notice}</p>}
    {editing && <form className="research-editor" onSubmit={(event) => void submit(event)}>
      <h3>{t('Naujas kalibravimo įrašas', 'New calibration record')}</h3>
      <fieldset className="research-fields" disabled={busy}>
        <label>{t('Jutiklis', 'Node')}<select name="nodeId" required defaultValue={available.some((item) => item.id === node) ? node : ''}>
          <option value="" disabled>{t('Pasirinkite jutiklį', 'Select a node')}</option>
          {available.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <label>{t('Prievadas', 'Port')}<input name="port" required maxLength={80} placeholder="CO₂" /></label>
        <label>{t('Kalibruota', 'Calibrated at')}<input type="datetime-local" name="calibratedAt" required defaultValue={localDateTime(new Date())} /></label>
        <label>{t('Galioja iki', 'Valid until')}<input type="datetime-local" name="expiresAt" /></label>
        <label>{t('Etalonas arba metodas', 'Reference or method')}<input name="reference" required maxLength={2000} /></label>
        <label>{t('Neapibrėžtis', 'Uncertainty')}<input name="uncertainty" type="number" min="0" step="any" /></label>
      </fieldset>
      <div className="research-actions">
        <button type="button" disabled={busy} onClick={() => setEditing(false)}>{t('Atšaukti', 'Cancel')}</button>
        <button className="primary" disabled={busy}>{t('Išsaugoti įrašą', 'Save record')}</button>
      </div>
      {saveError && <p role="alert" className="diag-error">{saveError}</p>}
    </form>}
    <label className="research-filter">{t('Jutiklis', 'Node')}<select value={node} disabled={!data || editing} onChange={(event) => {
      setNode(event.target.value)
      setAfter('')
      setError('')
      setLoading(true)
    }}><option value="">{t('Visi jutikliai', 'All nodes')}</option>
      {data?.nodes.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    {error && <p role="alert" className="diag-error">{error}</p>}
    {loading && <p role="status">{t('Įkeliama istorija…', 'Loading history…')}</p>}
    {!loading && !error && !data?.records.length && <p>{t('Kalibravimo įrašų nėra.', 'No calibration records.')}</p>}
    {(!loading || after) && Boolean(data?.records.length) && <div className="diag-table-scroll"><table>
      <thead><tr><th>{t('Kalibruota', 'Calibrated at')}</th><th>{t('Jutiklis', 'Node')}</th><th>{t('Prievadas', 'Port')}</th>
        <th>{t('Etalonas / metodas', 'Reference / method')}</th><th>{t('Galioja iki', 'Valid until')}</th>
        <th>{t('Neapibrėžtis', 'Uncertainty')}</th></tr></thead>
      <tbody>{data?.records.map((record) => <tr key={record.id}>
        <td>{displayDate(record.calibratedAt)}</td><th scope="row">{data.nodes.find((item) => item.id === record.nodeId)?.name ?? record.nodeId}</th>
        <td>{record.port}</td><td>{record.reference}{Object.keys(record.coefficients).length > 0 &&
          <details><summary>{t('Koeficientai', 'Coefficients')}</summary><code>{JSON.stringify(record.coefficients)}</code></details>}</td>
        <td>{record.expiresAt ? displayDate(record.expiresAt) : '—'}</td>
        <td>{record.uncertainty?.toLocaleString(undefined, { maximumSignificantDigits: 8 }) ?? '—'}</td>
      </tr>)}</tbody>
    </table></div>}
    {data?.next && !error && <button disabled={loading} onClick={() => {
      setLoading(true)
      setAfter(data.next ?? '')
    }}>{t('Rodyti daugiau', 'Show more')}</button>}
  </>
}

export default function ResearchWorkspace({ areaId, canWrite, canConfigure, t }: {
  areaId: string
  canWrite: boolean
  canConfigure: boolean
  t: Translate
}) {
  const [view, setView] = useState<'experiments' | 'calibrations'>('experiments')
  return <section className="research-workspace no-print">
    <nav className="diag-tabs" aria-label={t('Tyrimų skiltys', 'Research sections')}>
      <button aria-pressed={view === 'experiments'} onClick={() => setView('experiments')}>{t('Eksperimentai', 'Experiments')}</button>
      <button aria-pressed={view === 'calibrations'} onClick={() => setView('calibrations')}>{t('Kalibravimo istorija', 'Calibration history')}</button>
    </nav>
    {view === 'experiments' ? <Experiments key={areaId} areaId={areaId} canWrite={canWrite} t={t} /> :
      <CalibrationHistory canConfigure={canConfigure} t={t} />}
  </section>
}
