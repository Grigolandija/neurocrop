import { useRef, useState } from 'react'
import { useInterfaceLanguage } from '../../i18n'
import './area-rename.css'

export default function AreaRename({ name, onSave }: { name: string; onSave: (name: string) => Promise<void> }) {
  const lt = useInterfaceLanguage().language === 'lt'
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const opener = useRef<HTMLButtonElement>(null)
  const close = () => { setEditing(false); requestAnimationFrame(() => opener.current?.focus({preventScroll:true})) }
  const title = lt ? 'Pervadinti zoną' : 'Rename area'
  if (!editing) return <button type="button" className="nc-rename-toggle" ref={opener} title={title} aria-label={`${title} · ${name}`} onClick={() => {setValue(name); setError(''); setEditing(true)}}><i className="fa-solid fa-pen" aria-hidden="true" /></button>
  return <form className="nc-rename-form" onKeyDown={event => {
    if(event.key==='Escape'){ event.stopPropagation(); event.preventDefault(); if(!busy)close() }
  }} onSubmit={async event => {
    event.preventDefault()
    const next=value.trim()
    if(!next || busy)return
    if(next===name){close();return}
    setBusy(true);setError('')
    try { await onSave(next); close() }
    catch(reason){ setError(reason instanceof Error ? reason.message : lt ? 'Nepavyko išsaugoti.' : 'Could not save.') }
    finally { setBusy(false) }
  }}>
    <input autoFocus onFocus={event=>event.target.select()} aria-label={lt ? 'Zonos pavadinimas' : 'Area name'} value={value} onChange={event=>setValue(event.target.value)} maxLength={120} required disabled={busy}/>
    <button type="submit" disabled={busy || !value.trim()} title={lt ? 'Patvirtinti' : 'Confirm'} aria-label={lt ? 'Patvirtinti' : 'Confirm'}><i className="fa-solid fa-check"/></button>
    <button type="button" disabled={busy} onClick={close} title={lt ? 'Atšaukti' : 'Cancel'} aria-label={lt ? 'Atšaukti' : 'Cancel'}><i className="fa-solid fa-xmark"/></button>
    {error && <small role="alert">{error}</small>}
  </form>
}
