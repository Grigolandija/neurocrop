import { useEffect, useState } from 'react'
import { neurocropApi } from '../../services/api/neurocropApi'
import { useInterfaceLanguage } from '../../i18n'
import './area-group-actions.css'

type GroupOption = {
  id: string
  name: string
  area_id?: string | null
  area_name?: string
  is_area_default?: boolean
  inherit_area_profile?: boolean
  crop_profile?: string | null
  nodes?: number
}

type Props = {
  area: { id: string; name: string }
  profiles?: { id: string; name: string }[]
  onCreate: (name: string, profile: string) => Promise<boolean>
  onAssigned: () => void
}

export default function AreaGroupActions({area, profiles, onCreate, onAssigned}: Props) {
  const lt = useInterfaceLanguage().language === 'lt'
  const [existing, setExisting] = useState(false)
  const [name, setName] = useState('')
  const [profile, setProfile] = useState('')
  const [options, setOptions] = useState<GroupOption[]>([])
  const [selected, setSelected] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!existing) return
    let active = true
    neurocropApi.getSections().then(data => {
      if (!active) return
      const { sections } = data as { sections: GroupOption[] }
      setOptions(sections.filter(group => !group.is_area_default && group.area_id !== area.id))
    }).catch((reason: Error) => { if (active) setError(reason.message) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [existing, area.id, retry])
  const group = options.find(item => item.id === selected)
  const switchMode = (next: boolean) => {
    if (existing === next) return
    setExisting(next)
    setError(''); setNotice(''); setSelected(''); setOptions([])
    setLoading(next)
  }
  return <section className="nc-group-actions" aria-label={lt ? 'Grupės priskyrimas' : 'Group assignment'}>
    <div className="nc-group-modes" role="group" aria-label={lt ? 'Grupės pasirinkimas' : 'Group source'}>
      <button type="button" disabled={busy} aria-pressed={!existing} onClick={() => switchMode(false)}>{lt ? 'Nauja grupė' : 'New group'}</button>
      <button type="button" disabled={busy} aria-pressed={existing} onClick={() => switchMode(true)}>{lt ? 'Esama grupė' : 'Existing group'}</button>
    </div>
    <form onSubmit={async event => {
      event.preventDefault()
      if (busy || (existing ? !group : !name.trim())) return
      setBusy(true); setError(''); setNotice('')
      try {
        let savedName = name.trim()
        if (existing && group) {
          await neurocropApi.updateSection(group.id, { areaId: area.id, name: group.name,
            ...(group.inherit_area_profile ? { cropProfile: null } : {}) })
          savedName = group.name
          setOptions(current => current.filter(item => item.id !== group.id))
          setSelected('')
          onAssigned()
        } else {
          if (!await onCreate(savedName, profile)) return
          setName('')
        }
        setNotice(lt ? `Grupė „${savedName}“ priskirta zonai „${area.name}“.` : `${savedName} is assigned to ${area.name}.`)
      } catch (reason) { setError(reason instanceof Error ? reason.message : lt ? 'Nepavyko išsaugoti grupės.' : 'Could not save group.') }
      finally { setBusy(false) }
    }}>
      {existing ? <label>{lt ? 'Pasirinkite grupę' : 'Choose group'}<select disabled={busy || loading} value={selected} onChange={event => { setSelected(event.target.value); setNotice('') }}>
        <option value="">{loading ? (lt ? 'Kraunama…' : 'Loading…') : options.length ? (lt ? 'Pasirinkite…' : 'Select…') : (lt ? 'Priskirtinų grupių nėra' : 'No groups available')}</option>
        {options.map(item => <option key={item.id} value={item.id}>{item.name} · {item.area_name || (lt ? 'Nepriskirta' : 'Unassigned')}</option>)}
      </select></label> : <><label>{lt ? 'Naujos grupės pavadinimas' : 'New group name'}<input required maxLength={120} disabled={busy} value={name} onChange={event => setName(event.target.value)} /></label>
      {profiles && <label>{lt ? 'Auginimo profilis' : 'Crop profile'}<select disabled={busy} value={profile} onChange={event => setProfile(event.target.value)}><option value="">{lt ? 'Naudoti zonos profilį' : 'Use Area profile'}</option>{profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}</>}
      <button type="submit" disabled={busy || (existing ? !group : !name.trim())}>{existing ? (group?.area_id ? (lt ? 'Perkelti grupę' : 'Move group') : (lt ? 'Priskirti grupę' : 'Assign group')) : (lt ? 'Sukurti grupę' : 'Create group')}</button>
    </form>
    {group && existing && <p>{group.area_name || (lt ? 'Nepriskirta' : 'Unassigned')} → {area.name} · {lt ? 'Kartu perkeliami jutikliai' : 'Nodes moving with this group'}: {group.nodes ?? 0}</p>}
    {error && <p role="alert">{error} {existing && !options.length && <button type="button" onClick={() => {setError(''); setLoading(true); setRetry(value => value + 1)}}>{lt ? 'Bandyti dar kartą' : 'Try again'}</button>}</p>}
    {notice && <p role="status">{notice}</p>}
  </section>
}
