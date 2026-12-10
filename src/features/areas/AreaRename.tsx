import { useState } from 'react'
import { useInterfaceLanguage } from '../../i18n'
import AreaEditDialog from './AreaEditDialog'

export default function AreaRename({name, onSave}: {name: string; onSave: (name: string) => Promise<void>}) {
  const [open, setOpen] = useState(false)
  const title = useInterfaceLanguage().language === 'lt' ? 'Pervadinti zoną' : 'Rename area'
  return <><button type="button" className="nc-rename-toggle" title={title} aria-label={title + ' · ' + name} onClick={() => setOpen(true)}><i className="fa-solid fa-pen" /></button>
    {open && <AreaEditDialog name={name} onRename={onSave} onClose={() => setOpen(false)} />}</>
}
