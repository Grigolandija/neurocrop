import { useEffect, useRef, useState, type ReactNode, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { useInterfaceLanguage } from '../../i18n'
import { neurocropApi } from '../../services/api/neurocropApi'
import './area-rename.css'

export type ProfileChoice = {id: string; name: string}
type Props = {
  groups?: ReactNode
  groupsLabel?: string
  onDelete?: () => void
  areaId?: string
  name: string
  onRename: (next: string, previous: string) => Promise<void>
  onProfileSaved?: () => void
  onClose: () => void
}

export default function AreaEditDialog({areaId, groups, groupsLabel, onDelete, name, onRename, onProfileSaved, onClose}: Props) {
  const lt = useInterfaceLanguage().language === 'lt'
  const title = areaId ? (lt ? 'Redaguoti zoną' : 'Edit area') : (lt ? 'Pervadinti zoną' : 'Rename area')
  const dialog = useRef<HTMLDialogElement>(null)
  const [originalName, setOriginalName] = useState(name)
  const [draftName, setDraftName] = useState(name)
  const [choices, setChoices] = useState<ProfileChoice[]>([])
  const [originalProfile, setOriginalProfile] = useState('')
  const [draftProfile, setDraftProfile] = useState('')
  const [loadState, setLoadState] = useState<'loading'|'ready'|'error'>('loading')
  const [retry, setRetry] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const element = dialog.current!
    const trigger = document.activeElement
    element.showModal()
    element.querySelector('input')?.select()
    return () => {
      element.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({preventScroll:true})
    }
  }, [])

  useEffect(() => {
    if (!areaId) return
    let active = true
    Promise.all([neurocropApi.getAreaCultivation(areaId), neurocropApi.getCropProfiles()]).then(([area, list]) => {
      if (!active) return
      const current = (area as {cropProfile: string|null}).cropProfile || ''
      setOriginalProfile(current)
      setDraftProfile(current)
      setChoices((list as {profiles: ProfileChoice[]}).profiles)
      setLoadState('ready')
    }).catch(() => { if (active) setLoadState('error') })
    return () => { active = false }
  }, [areaId, retry])

  const nextName = draftName.trim()
  const profileChanged = Boolean(areaId && loadState === 'ready' && originalProfile !== draftProfile)
  const nameChanged = nextName !== originalName
  async function save(event: FormEvent) {
    event.preventDefault()
    if (saving || !nextName || (!nameChanged && !profileChanged)) return
    setSaving(true)
    setError('')
    let renamed = false
    try {
      if (nameChanged) {
        await onRename(nextName, originalName)
        setOriginalName(nextName)
        renamed = true
      }
      if (areaId && profileChanged) {
        await neurocropApi.saveAreaCultivation(areaId, draftProfile || null)
        onProfileSaved?.()
      }
      onClose()
    } catch (reason) {
      const detail = reason instanceof Error ? reason.message : (lt ? 'Bandykite dar kartą.' : 'Try again.')
      setError(renamed ? (lt ? 'Pavadinimas išsaugotas. Nepavyko išsaugoti profilio. ' : 'Name saved. Could not save the profile. ') + detail : detail)
    } finally { setSaving(false) }
  }
  return createPortal(<dialog ref={dialog} className="nc-area-edit-dialog" aria-labelledby="nc-area-edit-title"
    onCancel={event => {event.preventDefault(); if (!saving) onClose()}}
    onClick={event => {if (event.target === dialog.current && !saving) onClose()}}>
    <article className="nc-area-edit-card">
      <header><h2 id="nc-area-edit-title">{title}</h2><button type="button" className="nc-area-edit-close" disabled={saving} onClick={onClose} aria-label={lt ? 'Uždaryti' : 'Close'}><i className="fa-solid fa-xmark" /></button></header>
      <form className="nc-area-edit-fields" id="nc-area-details-form" onSubmit={save}>
      <label>{lt ? 'Zonos pavadinimas' : 'Area name'}<input required maxLength={120} value={draftName} disabled={saving} onChange={event => setDraftName(event.target.value)} /></label>
      {areaId && <div className="nc-area-profile-field"><label htmlFor="nc-area-profile-select">{lt ? 'Zonos auginimo profilis' : 'Area crop profile'}</label>
        <select id="nc-area-profile-select" aria-describedby="nc-area-profile-hint" value={draftProfile} disabled={saving || loadState !== 'ready'} onChange={event => setDraftProfile(event.target.value)}>
          <option value="">{loadState === 'loading' ? (lt ? 'Kraunama…' : 'Loading…') : lt ? 'Profilis nepasirinktas' : 'No profile selected'}</option>
          {draftProfile && !choices.some(option => option.id === draftProfile) && <option value={draftProfile}>{draftProfile}</option>}
          {choices.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
        </select>
        <small id="nc-area-profile-hint">{lt ? 'Profilis nustato šios zonos tikslines matavimų ribas. Atskiros auginimo grupės kurti nereikia.' : 'Sets the target ranges for this area. Growing groups are optional.'}</small>
      </div>}
      {areaId && loadState === 'error' && <p role="alert">{lt ? 'Nepavyko įkelti profilių.' : 'Could not load profiles.'} <button type="button" onClick={()=>{setLoadState('loading');setRetry(value=>value+1)}}>{lt ? 'Bandyti dar kartą' : 'Retry'}</button></p>}
      {error && <p role="alert">{error}</p>}
      </form>
      {groups && <details className="nc-area-optional-groups"><summary>{groupsLabel}</summary>{groups}</details>}
      <footer>{onDelete && <button type="button" className="nc-area-delete-trigger" disabled={saving} onClick={onDelete}>{lt ? 'Ištrinti zoną' : 'Delete area'}</button>}<button type="button" disabled={saving} onClick={onClose}>{lt ? 'Atšaukti' : 'Cancel'}</button><button type="submit" form="nc-area-details-form" disabled={saving || !nextName || (!nameChanged && !profileChanged)}>{saving ? (lt ? 'Saugoma…' : 'Saving…') : lt ? 'Išsaugoti' : 'Save'}</button></footer>
    </article>
  </dialog>,document.body)
}
