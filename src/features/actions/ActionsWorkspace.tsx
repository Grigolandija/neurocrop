import { translateInterfaceText as tx } from '../../i18n'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { neurocropApi } from '../../services/api/neurocropApi'
import '../../styles/actions-workspace.css'

// API payloads intentionally remain flexible while the legacy dashboard is still being retired.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonRecord = Record<string, any>
type Tab = 'todo' | 'in_progress' | 'verification' | 'completed'
type CompletionForm = { type: string; adjustment: string; duration: string; note: string }
type AssignmentForm = { assignedTo: string; priority: string; dueAt: string }

const emptyCompletionForm: CompletionForm = { type: '', adjustment: '', duration: '', note: '' }
const emptyAssignmentForm: AssignmentForm = { assignedTo: '', priority: 'normal', dueAt: '' }
const executionTypes = [
  ['ventilation_increased', 'Ventilation increased'],
  ['ventilation_reduced', 'Ventilation reduced'],
  ['vents_opened', 'Vents opened'],
  ['heating_increased', 'Heating increased'],
  ['heating_reduced', 'Heating reduced'],
  ['cooling_increased', 'Cooling increased'],
  ['cooling_reduced', 'Cooling reduced'],
  ['humidification_increased', 'Humidification increased'],
  ['humidification_reduced', 'Humidification reduced'],
  ['irrigation_adjusted', 'Irrigation adjusted'],
  ['shading_adjusted', 'Shading adjusted'],
  ['equipment_checked', 'Equipment checked'],
  ['other', 'Other'],
] as const

function asArray(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value : []
}

function labelStatus(status: string) {
  if (status === 'in_progress') return 'In progress'
  if (status === 'awaiting_verification') return 'Awaiting verification'
  if (status === 'verified') return 'Verified improvement'
  if (status === 'no_change') return 'No change'
  if (status === 'worsened') return 'Worsened'
  if (status === 'unverified') return 'Not verified'
  if (status === 'completed') return 'Action recorded'
  if (status === 'deferred') return 'Deferred'
  if (status === 'failed') return 'Failed'
  return 'Open'
}

function displayStatus(item: JsonRecord, workflowStatus: string) {
  if (workflowStatus !== 'completed') return workflowStatus
  const outcomeState = String(item.outcome?.state || '')
  if (outcomeState === 'awaiting_data') return 'awaiting_verification'
  if (outcomeState === 'target_reached' || outcomeState === 'improving') return 'verified'
  if (outcomeState === 'unchanged') return 'no_change'
  if (outcomeState === 'worsened') return 'worsened'
  if (outcomeState === 'insufficient_data') return 'unverified'
  return 'completed'
}

function relativeTime(value: unknown) {
  const timestamp = new Date(String(value || '')).getTime()
  if (!Number.isFinite(timestamp)) return 'Not recorded'
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000))
  if (seconds < 60) return 'Just now'
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`
  return `${Math.round(seconds / 86400)} d ago`
}

function resultText(item: JsonRecord) {
  if (item.status === 'in_progress') return 'Awaiting completion'
  if (item.status === 'deferred') return item.note || 'Deferred'
  if (item.status === 'failed') return item.note || 'Check failed'
  const outcome = item.outcome || {}
  return outcome.summary || outcome.label || item.note || item.executionDetails?.adjustment || 'Result saved'
}

function priorityLabel(value: unknown) {
  const priority = String(value || 'normal')
  return priority.charAt(0).toUpperCase() + priority.slice(1)
}

function dueLabel(value: unknown) {
  if (!value) return 'No deadline'
  const date = new Date(String(value))
  if (!Number.isFinite(date.getTime())) return 'No deadline'
  return new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).format(date)
}

export default function ActionsWorkspace() {
  const [params, setParams] = useSearchParams()
  const linkedTask = params.get('task')
  const [today, setToday] = useState<JsonRecord[]>([])
  const [history, setHistory] = useState<JsonRecord[]>([])
  const [team, setTeam] = useState<JsonRecord[]>([])
  const [currentUser, setCurrentUser] = useState<JsonRecord | null>(null)
  const [tab, setTab] = useState<Tab>(params.get('tab') === 'in_progress' ? 'in_progress' : 'todo')
  const [query, setQuery] = useState('')
  const [area, setArea] = useState('all')
  const [employee, setEmployee] = useState('all')
  const [date, setDate] = useState('')
  const [completionItem, setCompletionItem] = useState<JsonRecord | null>(null)
  const [completionForm, setCompletionForm] = useState<CompletionForm>(emptyCompletionForm)
  const [completionError, setCompletionError] = useState('')
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [loading, setLoading] = useState(true)
  const [canReset, setCanReset] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetBusy, setResetBusy] = useState(false)
  const [assignmentItem, setAssignmentItem] = useState<JsonRecord | null>(null)
  const [assignmentForm, setAssignmentForm] = useState<AssignmentForm>(emptyAssignmentForm)
  const [assignmentError, setAssignmentError] = useState('')
  const [adminMenuOpen, setAdminMenuOpen] = useState(false)
  const previousVerificationCount = useRef(0)

  async function load() {
    setLoading(true)
    setError('')
    try {
      const [todayPayload, historyPayload] = await Promise.all([
        neurocropApi.getTodayActions(),
        neurocropApi.getActionHistory(100),
      ]) as JsonRecord[]
      setToday(asArray(todayPayload?.actions))
      setHistory(asArray(historyPayload?.items))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Actions could not be loaded.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    let active = true
    Promise.all([
      neurocropApi.getTodayActions(),
      neurocropApi.getActionHistory(100),
      neurocropApi.getCurrentUser(),
      neurocropApi.getTeam(),
    ]).then(([todayPayload, historyPayload, userPayload, teamPayload]) => {
      if (!active) return
      setToday(asArray((todayPayload as JsonRecord)?.actions))
      setHistory(asArray((historyPayload as JsonRecord)?.items))
      const user = (userPayload as JsonRecord)?.user || null
      setCurrentUser(user)
      setTeam(asArray((teamPayload as JsonRecord)?.members).filter((member) => member.role !== 'viewer'))
      setCanReset(['owner', 'admin'].includes(String(user?.role || '')))
    }).catch((reason) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Actions could not be loaded.')
    }).finally(() => {
      if (active) setLoading(false)
    })
    const refreshTimer = window.setInterval(() => {
      if (document.hidden) return
      Promise.all([
        neurocropApi.getTodayActions(),
        neurocropApi.getActionHistory(100),
      ]).then(([todayPayload, historyPayload]) => {
        if (!active) return
        setToday(asArray((todayPayload as JsonRecord)?.actions))
        setHistory(asArray((historyPayload as JsonRecord)?.items))
      }).catch(() => undefined)
    }, 30_000)
    return () => {
      active = false
      window.clearInterval(refreshTimer)
    }
  }, [])

  const currentById = useMemo(() => new Map(today.map((item) => [String(item.id), item])), [today])
  const todo = useMemo(() => today.filter((item) => !item.feedback), [today])
  const inProgress = useMemo<JsonRecord[]>(() => {
    const current: JsonRecord[] = today.filter((item) => item.feedback?.status === 'in_progress').map((item): JsonRecord => {
      const historyItem = history.find((entry) => entry.status === 'in_progress' && String(entry.actionId) === String(item.id))
      return {
        ...item,
        status: 'in_progress',
        createdAt: historyItem?.createdAt || item.feedback?.createdAt,
        createdByName: historyItem?.createdByName || null,
        action: item.workflowAction || item,
      }
    })
    const ids = new Set(current.map((item) => String(item.id)))
    const activeHistory = history.filter((item) => item.status === 'in_progress' && !ids.has(String(item.actionId)))
    return [...current, ...activeHistory]
  }, [history, today])

  const verification = useMemo(() => history.filter((item) =>
    displayStatus(item, String(item.status)) === 'awaiting_verification',
  ), [history])
  const completed = useMemo(() => history.filter((item) =>
    item.status !== 'in_progress' && displayStatus(item, String(item.status)) !== 'awaiting_verification',
  ), [history])

  useEffect(() => {
    if (tab === 'verification' && previousVerificationCount.current > 0 && verification.length === 0 && completed.length > 0) {
      setTab('completed')
    }
    previousVerificationCount.current = verification.length
  }, [completed.length, tab, verification.length])

  const source = tab === 'todo' ? todo : tab === 'in_progress' ? inProgress : tab === 'verification' ? verification : completed
  const areas = useMemo(() => [...new Set([...today, ...history].map((item) => String(item.areaName || '')).filter(Boolean))].sort(), [history, today])
  const employees = useMemo(() => [...new Set([
    ...team.map((item) => String(item.name || '')),
    ...history.map((item) => String(item.createdByName || '')),
  ].filter(Boolean))].sort(), [history, team])
  const filtered = useMemo(() => source.filter((item) => {
    if (linkedTask && String(item.actionId || item.action?.id || item.id) !== linkedTask) return false
    const workerName = item.assignment?.assignedToName || item.createdByName || ''
    const workerId = item.assignment?.assignedTo || item.createdBy || ''
    const haystack = [item.title, item.metricLabel, item.areaName, item.sectionName, workerName, item.note, item.executionDetails?.adjustment].join(' ').toLowerCase()
    const itemDateSource = item.createdAt || item.observedAt
    const itemDate = itemDateSource ? new Date(itemDateSource).toISOString().slice(0, 10) : ''
    return (!query || haystack.includes(query.toLowerCase()))
      && (area === 'all' || item.areaName === area)
      && (employee === 'all' || (employee === 'mine' ? workerId === currentUser?.id : workerName === employee))
      && (!date || itemDate === date)
  }), [area, currentUser?.id, date, employee, query, source, linkedTask])

  async function start(item: JsonRecord) {
    const action = item.action || item
    setBusyId(String(action.id))
    setError('')
    try {
      await neurocropApi.submitTodayActionFeedback(String(action.id), { status: 'in_progress', note: '', action })
      setTab('in_progress')
      await load()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The check could not be started.')
    } finally {
      setBusyId('')
    }
  }

  function openAssignment(item: JsonRecord) {
    const assignment = item.assignment || {}
    setAssignmentItem(item)
    setAssignmentForm({
      assignedTo: String(assignment.assignedTo || ''),
      priority: String(assignment.priority || 'normal'),
      dueAt: assignment.dueAt ? new Date(assignment.dueAt).toISOString().slice(0, 16) : '',
    })
    setAssignmentError('')
  }

  async function saveAssignment() {
    if (!assignmentItem) return
    const action = assignmentItem.action || assignmentItem
    setBusyId(String(action.id))
    setAssignmentError('')
    try {
      await neurocropApi.assignTodayAction(String(action.id), {
        assignedTo: assignmentForm.assignedTo,
        priority: assignmentForm.priority,
        dueAt: assignmentForm.dueAt ? new Date(assignmentForm.dueAt).toISOString() : null,
        action,
      })
      setAssignmentItem(null)
      setNotice(assignmentForm.assignedTo ? 'Action assigned successfully.' : 'Action is now unassigned.')
      await load()
    } catch (reason) {
      setAssignmentError(reason instanceof Error ? reason.message : 'The action could not be assigned.')
    } finally {
      setBusyId('')
    }
  }

  function openCompletion(item: JsonRecord) {
    setCompletionItem(item)
    setCompletionForm(emptyCompletionForm)
    setCompletionError('')
  }

  async function complete() {
    const item = completionItem
    if (!item) return
    const action = item.action || currentById.get(String(item.actionId))
    if (!action) {
      setCompletionError('This older check no longer has a matching action snapshot.')
      return
    }
    if (!completionForm.type) {
      setCompletionError('Select what was actually done.')
      return
    }
    if (!completionForm.adjustment.trim()) {
      setCompletionError('Describe the actual change or finding.')
      return
    }
    const duration = completionForm.duration === '' ? null : Number(completionForm.duration)
    if (duration !== null && (!Number.isInteger(duration) || duration < 1 || duration > 1440)) {
      setCompletionError('Duration must be between 1 and 1440 minutes.')
      return
    }
    const id = String(action.id)
    setBusyId(id)
    setError('')
    try {
      await neurocropApi.submitTodayActionFeedback(id, {
        status: 'completed',
        note: completionForm.note.trim(),
        executionDetails: {
          type: completionForm.type,
          adjustment: completionForm.adjustment.trim(),
          durationMinutes: duration,
        },
        action,
      })
      setCompletionItem(null)
      setTab('verification')
      await load()
    } catch (reason) {
      setCompletionError(reason instanceof Error ? reason.message : 'The performed work could not be recorded.')
    } finally {
      setBusyId('')
    }
  }

  async function fail() {
    const item = completionItem
    if (!item) return
    const action = item.action || currentById.get(String(item.actionId))
    if (!action) {
      setCompletionError('This older check no longer has a matching action snapshot.')
      return
    }
    if (!completionForm.adjustment.trim()) {
      setCompletionError('Describe why the work could not be completed.')
      return
    }
    const id = String(action.id)
    setBusyId(id)
    setCompletionError('')
    try {
      await neurocropApi.submitTodayActionFeedback(id, {
        status: 'failed',
        note: completionForm.adjustment.trim(),
        action,
      })
      setCompletionItem(null)
      setTab('completed')
      await load()
    } catch (reason) {
      setCompletionError(reason instanceof Error ? reason.message : 'The failed check could not be recorded.')
    } finally {
      setBusyId('')
    }
  }

  async function resetActions() {
    setResetBusy(true)
    setError('')
    setNotice('')
    try {
      const payload = await neurocropApi.resetActions() as JsonRecord
      const deletedCount = Number(payload?.deletedCount || 0)
      setResetOpen(false)
      setTab('todo')
      setNotice(`${deletedCount} action record${deletedCount === 1 ? '' : 's'} reset. Live conditions are now available as new checks.`)
      await load()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Actions could not be reset.')
    } finally {
      setResetBusy(false)
    }
  }

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 5000)
    return () => window.clearTimeout(timer)
  }, [notice])

  return <main className="nc-actions-page" aria-busy={loading}>
    <header className="nc-actions-head">
      <div>
        <p>{tx("Operational follow-through")}</p>
        <h1>{tx("Actions")}</h1>
        <span>{tx("See what needs attention, who performed each check, and whether conditions improved.")}</span>
      </div>
      <div className="nc-actions-head-controls">
        {linkedTask && <button type="button" onClick={() => setParams({})}>{tx("All actions")}</button>}
        <button type="button" className="nc-actions-refresh" onClick={() => void load()}>
          <i className="fa-solid fa-rotate" /> {tx("Refresh")}
        </button>
        {canReset && <div className="nc-actions-admin-menu">
          <button type="button" className="nc-actions-more" aria-label={tx("Administration options")} aria-expanded={adminMenuOpen} onClick={() => setAdminMenuOpen((open) => !open)}>
            <i className="fa-solid fa-ellipsis" />
          </button>
          {adminMenuOpen && <div><button type="button" onClick={() => { setAdminMenuOpen(false); setResetOpen(true) }}><i className="fa-solid fa-arrow-rotate-left" /> {tx("Reset action records")}</button></div>}
        </div>}
      </div>
    </header>

    <section className="nc-actions-summary" aria-label={tx("Action summary")}>
      <button type="button" className={tab === 'todo' ? 'active' : ''} onClick={() => setTab('todo')}>
        <i data-state="open" /><strong>{todo.length}</strong><span>{tx("To do")}</span>
      </button>
      <button type="button" className={tab === 'in_progress' ? 'active' : ''} onClick={() => setTab('in_progress')}>
        <i data-state="in_progress" /><strong>{inProgress.length}</strong><span>{tx("In progress")}</span>
      </button>
      <button type="button" className={tab === 'verification' ? 'active' : ''} onClick={() => setTab('verification')}>
        <i data-state="verification" /><strong>{verification.length}</strong><span>{tx("Verification")}</span>
      </button>
      <button type="button" className={tab === 'completed' ? 'active' : ''} onClick={() => setTab('completed')}>
        <i data-state="completed" /><strong>{completed.length}</strong><span>{tx("Completed")}</span>
      </button>
    </section>

    {error && <div className="nc-actions-feedback"><i className="fa-solid fa-triangle-exclamation" /><span>{error}</span></div>}
    {notice && <div className="nc-actions-notice"><i className="fa-solid fa-circle-check" /><span>{notice}</span></div>}

    <section className="nc-actions-shell">
      <div className="nc-actions-toolbar">
        <label className="nc-actions-search">
          <i className="fa-solid fa-magnifying-glass" />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={tx("Search action, area, section or employee")} />
        </label>
        <label><span>{tx("Area")}</span><select value={area} onChange={(event) => setArea(event.target.value)}><option value="all">{tx("All areas")}</option>{areas.map((item) => <option key={item}>{item}</option>)}</select></label>
        <label><span>{tx("Employee")}</span><select value={employee} onChange={(event) => setEmployee(event.target.value)}><option value="all">{tx("All employees")}</option><option value="mine">{tx("My actions")}</option>{employees.map((item) => <option key={item}>{item}</option>)}</select></label>
        <label><span>{tx("Date")}</span><input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></label>
      </div>

      {loading ? <div className="nc-actions-loading"><span /><span /><span /></div> : filtered.length === 0
        ? <div className="nc-actions-empty"><i className="fa-solid fa-list-check" /><h2>{tx("No matching actions")}</h2><p>{tx("Change the filters or select another status.")}</p></div>
        : <div className="nc-actions-table">
          <div className="nc-actions-row head"><span>{tx("Status")}</span><span>{tx("Task")}</span><span>{tx("Location")}</span><span>{tx("Assignee")}</span><span>{tx("Due")}</span><span>{tx("Priority / result")}</span><span /></div>
          {filtered.map((item) => {
            const action = item.action || item
            const actionId = String(action.id || item.actionId)
            const workflowStatus = tab === 'todo' ? 'open' : String(item.status || item.feedback?.status || 'open')
            const status = displayStatus(item, workflowStatus)
            const assignment = item.assignment || {}
            const assignedToCurrentUser = !assignment.assignedTo || assignment.assignedTo === currentUser?.id
            const workerName = assignment.assignedToName || item.createdByName || 'Unassigned'
            return <article className="nc-actions-row" key={`${tab}-${item.id || item.actionId}`}>
              <span><b className="nc-actions-status" data-state={status}><i />{labelStatus(status)}</b></span>
              <span><strong>{item.title || item.metricLabel ||tx("Recommended check")}</strong><small>{item.recommendedAction || item.metricLabel || ''}</small></span>
              <span><strong>{item.sectionName ||tx("Unknown section")}</strong><small>{item.areaName ||tx("Unknown area")}</small></span>
              <span><strong>{workerName}</strong><small>{assignment.assignedTo ?tx("Assigned employee") : workflowStatus === 'open' ?tx("Not assigned") :tx("Performed by")}</small></span>
              <span><strong>{workflowStatus === 'open' ? dueLabel(assignment.dueAt) : relativeTime(item.createdAt)}</strong><small>{workflowStatus === 'open' ? relativeTime(item.observedAt) + ' detected' :tx("Activity logged")}</small></span>
              <span>{workflowStatus === 'open'
                ? <><b className="nc-actions-priority" data-priority={assignment.priority || 'normal'}>{priorityLabel(assignment.priority)}</b><small>{assignment.assignedByName ? `Assigned by ${assignment.assignedByName}` :tx("Ready to assign")}</small></>
                : <><strong>{resultText(item)}</strong><small>{item.executionDetails?.adjustment || item.note || ''}</small></>}</span>
              <span className="nc-actions-controls">
                {workflowStatus === 'open' && ['owner', 'admin', 'grower'].includes(String(currentUser?.role || '')) && <button type="button" className="secondary" disabled={busyId === actionId} onClick={() => openAssignment(item)}>{assignment.assignedTo ?tx("Reassign") :tx("Assign")}</button>}
                {['owner','admin','grower','technician'].includes(String(currentUser?.role)) && workflowStatus === 'open' && <button type="button" disabled={busyId === actionId || !assignedToCurrentUser} title={!assignedToCurrentUser ? `Assigned to ${workerName}` : ''} onClick={() => void start(item)}>{tx("Start")}</button>}
                {['owner','admin','grower','technician'].includes(String(currentUser?.role)) && workflowStatus === 'in_progress' && <button type="button" disabled={busyId === actionId} onClick={() => openCompletion(item)}>{tx("Record work")}</button>}
              </span>
            </article>
          })}
          <footer>{tx("Showing")} {filtered.length} {tx("of")} {source.length} {tx("actions")}</footer>
      </div>}
    </section>
    {assignmentItem && <div className="nc-actions-modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setAssignmentItem(null)}>
      <section className="nc-actions-modal" role="dialog" aria-modal="true" aria-labelledby="assign-action-title">
        <header>
          <div><p>{tx("Work assignment")}</p><h2 id="assign-action-title">{tx("Assign")} {assignmentItem.sectionName ||tx("Section")} {tx("check")}</h2><span>{tx("Choose who is responsible, how urgent it is, and when it should be completed.")}</span></div>
          <button type="button" onClick={() => setAssignmentItem(null)} aria-label={tx("Close")}><i className="fa-solid fa-xmark" /></button>
        </header>
        <div className="nc-actions-form">
          <label><span>{tx("Employee")}</span><select value={assignmentForm.assignedTo} onChange={(event) => setAssignmentForm((current) => ({ ...current, assignedTo: event.target.value }))}><option value="">{tx("Unassigned")}</option>{team.map((member) => <option value={member.id} key={member.id}>{member.name} · {member.role}</option>)}</select></label>
          <label><span>{tx("Priority")}</span><select value={assignmentForm.priority} onChange={(event) => setAssignmentForm((current) => ({ ...current, priority: event.target.value }))}><option value="urgent">{tx("Urgent")}</option><option value="high">{tx("High")}</option><option value="normal">{tx("Normal")}</option><option value="low">{tx("Low")}</option></select></label>
          <label><span>{tx("Due date (optional)")}</span><input type="datetime-local" value={assignmentForm.dueAt} onChange={(event) => setAssignmentForm((current) => ({ ...current, dueAt: event.target.value }))} /></label>
          {assignmentError && <p className="nc-actions-form-error"><i className="fa-solid fa-triangle-exclamation" />{assignmentError}</p>}
        </div>
        <footer>
          <button type="button" onClick={() => setAssignmentItem(null)}>{tx("Cancel")}</button>
          <button type="button" className="primary" disabled={busyId === String((assignmentItem.action || assignmentItem).id)} onClick={() => void saveAssignment()}>{assignmentForm.assignedTo ?tx("Save assignment") :tx("Leave unassigned")}</button>
        </footer>
      </section>
    </div>}
    {completionItem && <div className="nc-actions-modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setCompletionItem(null)}>
      <section className="nc-actions-modal" role="dialog" aria-modal="true" aria-labelledby="record-work-title">
        <header>
          <div><p>{tx("Performed action")}</p><h2 id="record-work-title">{tx("Record work for")} {completionItem.sectionName ||tx("Section")}</h2><span>{tx("This records the employee action. Sensor verification starts after submission.")}</span></div>
          <button type="button" onClick={() => setCompletionItem(null)} aria-label={tx("Close")}><i className="fa-solid fa-xmark" /></button>
        </header>
        <div className="nc-actions-form">
          <label><span>{tx("What was done")}</span><select value={completionForm.type} onChange={(event) => setCompletionForm((current) => ({ ...current, type: event.target.value }))}><option value="">{tx("Select performed action")}</option>{executionTypes.map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
          <label><span>{tx("Actual change or finding")}</span><input value={completionForm.adjustment} onChange={(event) => setCompletionForm((current) => ({ ...current, adjustment: event.target.value }))} placeholder={tx("Example: AC setpoint increased from 18 to 20 °C")} maxLength={160} /></label>
          <label><span>{tx("Duration, minutes (optional)")}</span><input type="number" min="1" max="1440" value={completionForm.duration} onChange={(event) => setCompletionForm((current) => ({ ...current, duration: event.target.value }))} /></label>
          <label><span>{tx("Additional note (optional)")}</span><textarea value={completionForm.note} onChange={(event) => setCompletionForm((current) => ({ ...current, note: event.target.value }))} placeholder={tx("Anything the next employee should know")} maxLength={500} /></label>
          {completionError && <p className="nc-actions-form-error"><i className="fa-solid fa-triangle-exclamation" />{completionError}</p>}
        </div>
        <footer>
          <button type="button" onClick={() => setCompletionItem(null)}>{tx("Cancel")}</button>
          <button type="button" className="danger" disabled={busyId === String((completionItem.action || completionItem).id || completionItem.actionId)} onClick={() => void fail()}>{tx("Could not complete")}</button>
          <button type="button" className="primary" disabled={busyId === String((completionItem.action || completionItem).id || completionItem.actionId)} onClick={() => void complete()}>{tx("Submit for verification")}</button>
        </footer>
      </section>
    </div>}
    {resetOpen && <div className="nc-actions-modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && setResetOpen(false)}>
      <section className="nc-actions-modal nc-actions-reset-modal" role="dialog" aria-modal="true" aria-labelledby="reset-actions-title">
        <header>
          <div><p>{tx("Administrator tool")}</p><h2 id="reset-actions-title">{tx("Reset all action records?")}</h2><span>{tx("This is intended for clearing test activity before client use.")}</span></div>
          <button type="button" onClick={() => setResetOpen(false)} aria-label={tx("Close")}><i className="fa-solid fa-xmark" /></button>
        </header>
        <div className="nc-actions-reset-copy">
          <p><strong>{tx("Deleted:")}</strong> {tx("open workflow progress, recorded work, and verification history for this organization.")}</p>
          <p><strong>{tx("Kept:")}</strong> {tx("sensor readings, Areas, Sections, Nodes, crop profiles, and alerts.")}</p>
          <p>{tx("Any condition that is still outside target will immediately return as a new Open check.")}</p>
        </div>
        <footer>
          <button type="button" disabled={resetBusy} onClick={() => setResetOpen(false)}>{tx("Cancel")}</button>
          <button type="button" className="danger" disabled={resetBusy} onClick={() => void resetActions()}>
            {resetBusy ?tx("Resetting…") :tx("Reset action records")}
          </button>
        </footer>
      </section>
    </div>}
  </main>
}
