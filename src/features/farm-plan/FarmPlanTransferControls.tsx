import { useId, useLayoutEffect, useRef, useState } from 'react'
import { addImportedFarm, exportFarmPlan, readFarmPlanFile } from './farmPlanTransfer'
import type { FarmPlanDocument } from './farmPlanData'
import type { FarmMaps } from './farmLayoutData'

type ImportMode = 'add' | 'replace'
type Props = { plan: FarmPlanDocument; maps: FarmMaps; lt: boolean; canEdit: boolean; disabled: boolean; canReplace: boolean;
  onImport: (plan: FarmPlanDocument, layouts: FarmMaps, mode: ImportMode) => void }

export default function FarmPlanTransfer({plan, maps, lt, canEdit, disabled, canReplace, onImport}: Props) {
  const input = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  const [mode, setMode] = useState<ImportMode>('add')
  const messageId = useId()
  const current = useRef({plan, disabled, canEdit})
  useLayoutEffect(() => { current.current = {plan, disabled, canEdit} }, [plan, disabled, canEdit])
  const download = () => {
    try {
      const data = JSON.stringify(exportFarmPlan(plan, maps))
      const url = URL.createObjectURL(new Blob([data], {type:'application/json'}))
      const link = document.createElement('a')
      link.href = url
      link.download = (plan.name.trim().replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0,80) || 'NeuroCrop') + '-farm-plan.json'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      setError('')
    } catch { setError(lt ? 'Nepavyko eksportuoti plano.' : 'Could not export this plan.') }
  }

  const importFile = async (selected: File) => {
    setReading(true)
    setFile(null)
    setError('')
    try {
      const imported = readFarmPlanFile(await selected.text(), lt)
      if (!input.current || current.current.disabled || !current.current.canEdit) return
      const next = mode === 'replace' ? imported.plan : addImportedFarm(current.current.plan, imported.plan)
      onImport(next, imported.maps, mode)
    } catch (reason) {
      const message = reason instanceof Error && !(reason instanceof SyntaxError) && !(reason instanceof TypeError) ? reason.message : ''
      setError((lt ? 'Planas neimportuotas. ' : 'Plan was not imported. ') + (message || (lt ? 'Pasirinkite eksportuotą NeuroCrop plano JSON failą.' : 'Choose an exported NeuroCrop farm plan JSON file.')))
    } finally {setReading(false)}
  }

  return <>
    <button type="button" disabled={disabled || reading || !plan.areas.length} onClick={download}><i className="fa-solid fa-download" /> {lt ? 'Eksportuoti planą' : 'Export plan'}</button>
    {canEdit && <>
      <input ref={input} type="file" accept=".json,application/json" hidden aria-label={lt ? 'Ūkio plano failas' : 'Farm plan file'}
        onChange={event => {const selected=event.target.files?.[0];event.target.value='';if(selected){setMode('add');setError('');setFile(selected)}}} />
      <button type="button" disabled={disabled || reading} onClick={()=>input.current?.click()}><i className="fa-solid fa-upload" /> {lt ? 'Importuoti planą' : 'Import plan'}</button>
      {file && <dialog className="nfa-delete-dialog" aria-labelledby={messageId} ref={element => {if(element && !element.open)element.showModal()}} onCancel={()=>setFile(null)}>
        <h2 id={messageId}>{lt ? 'Importuoti ūkio planą?' : 'Import farm plan?'}</h2><p>{file.name}</p>
        {plan.areas.length > 0 && <fieldset className="nc-plan-import-modes">
          <legend>{lt ? 'Kaip importuoti zonas?' : 'How should the areas be imported?'}</legend>
          <label><input type="radio" name="import-mode" checked={mode==='add'} onChange={()=>setMode('add')} />{lt ? 'Pridėti zonas prie esamo plano' : 'Add areas to the existing plan'}</label>
          <label><input type="radio" name="import-mode" checked={mode==='replace'} disabled={!canReplace} onChange={()=>setMode('replace')} />{lt ? 'Pakeisti visą planą' : 'Replace the entire plan'}</label>
          {!canReplace && <small>{lt ? 'Norint pakeisti planą, reikia atnaujinti serverį.' : 'Update the server to enable plan replacement.'}</small>}
        </fieldset>}
        {mode==='replace' && <p>{lt ? 'Brėžinyje liks tik importuotos zonos. Ankstesnės zonos, jų jutiklių priskyrimai ir matavimai liks paskyroje.' : 'Only the imported areas will appear on the drawing. Previous areas, node assignments and readings will stay in this workspace.'}</p>}
        <p>{lt ? 'Perkeliamos zonos ir įranga. Jutiklių vietos priskiriamos atskirai.' : 'Areas and equipment are imported. Place nodes separately.'}</p>
        <p>{lt ? 'Peržiūrėkite brėžinį ir paspauskite „Išsaugoti“.' : 'Review the drawing, then select Save.'}</p>
        <footer><button type="button" onClick={()=>setFile(null)}>{lt ? 'Atšaukti' : 'Cancel'}</button><button type="button" disabled={disabled} onClick={()=>void importFile(file)}>{mode==='replace' ? (lt ? 'Pakeisti brėžinį' : 'Replace drawing') : (lt ? 'Pridėti prie plano' : 'Add to plan')}</button></footer>
      </dialog>}
    </>}
    {error && <span role="alert" className="nc-farm-transfer-error">{error}</span>}
  </>
}

