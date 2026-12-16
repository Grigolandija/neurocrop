import { useId, useLayoutEffect, useRef, useState } from 'react'
import { parseFarmDraft, type FarmDraft } from './farmDraftStorage'
import { validateMap } from '../greenhouse-map/services/mapRepository'
import { addImportedFarm, exportFarmPlan, readFarmPlanFile, type ImportedFarm } from './farmPlanTransfer'
import type { FarmPlanDocument } from './farmPlanData'
import type { FarmMaps } from './farmLayoutData'

type ImportMode = 'add' | 'replace'
type Props = { scope:string; revision:number; onRestore:(draft:FarmDraft)=>void; plan: FarmPlanDocument; maps: FarmMaps; lt: boolean; canEdit: boolean; disabled: boolean; canReplace: boolean;
  onImport: (plan: FarmPlanDocument, layouts: FarmMaps, mode: ImportMode) => void }

export default function FarmPlanTransfer({plan, maps, lt, canEdit, disabled, canReplace, onImport, scope, revision, onRestore}: Props) {
  const input = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<{name:string; imported:ImportedFarm; draft?:FarmDraft; legacy:boolean; stale:boolean} | null>(null)
  const [intent,setIntent] = useState<'import'|'restore'>('import')
  const menu = useRef<HTMLDetailsElement>(null)
  const active = useRef(true)
  useLayoutEffect(()=>{active.current=true;return ()=>{active.current=false}},[])
  const pick = (next:'import'|'restore') => {
    setIntent(next);setError('');if(menu.current)menu.current.open=false;input.current?.click()
  }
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

  async function preview(selected: File) {
    setReading(true);setError('');setMode('add')
    try {
      const raw=await selected.text()
      if(!active.current)return
      const data=JSON.parse(raw.replace(/^\uFEFF/,''))
      if(intent==='import') {
        setFile({name:selected.name, imported:readFarmPlanFile(raw,lt),legacy:false,stale:false})
      } else {
        const legacy=data.format==null && data.plan?.version===2 && !!data.layouts
        if(!legacy && (data.format!=='neurocrop-farm-draft' || data.version!==1 || data.scope!==scope))
          throw new Error(lt ? 'Pasirinkite šio ūkio juodraštį.' : 'Choose a draft downloaded from this workspace.')
        const draft=parseFarmDraft(legacy ? {...data,revision:0,layoutBases:{}} : data.draft)
        for(const layout of Object.values(draft.layouts)){
          const result=validateMap(layout)
          if(!result.ok)throw new Error(result.error)
        }
        const stale=!legacy && draft.revision!==revision
        const imported=legacy || stale ? readFarmPlanFile(JSON.stringify(exportFarmPlan(draft.plan,draft.layouts)),lt) : {plan:draft.plan,maps:draft.layouts}
        setFile({name:selected.name,imported,draft:legacy || stale ? undefined : draft,legacy,stale})
      }
    } catch(reason){setError(reason instanceof SyntaxError || !(reason instanceof Error) ? (lt ? 'Nepavyko perskaityti plano failo.' : 'Could not read the file.') : reason.message)}
    finally{if(active.current)setReading(false)}
  }
  function applyFile(){
    if(!file || current.current.disabled || !current.current.canEdit)return
    try {
      if(file.draft)onRestore(file.draft)
      else onImport(mode==='replace' ? file.imported.plan : addImportedFarm(current.current.plan,file.imported.plan),file.imported.maps,mode)
      setFile(null)
    } catch(reason){setFile(null);setError(reason instanceof Error ? reason.message : 'Import failed.')}
  }

  return <>
    <details className="nfa-file-menu" ref={menu}><summary>{lt ? 'Plano failas' : 'Plan file'}</summary><div>
    <button type="button" disabled={disabled || reading || !plan.areas.length} onClick={()=>{download();if(menu.current)menu.current.open=false}}><i className="fa-solid fa-download" /> {lt ? 'Eksportuoti planą' : 'Export plan'}</button>
    {canEdit && <>
      <button type="button" disabled={disabled || reading} onClick={()=>pick('import')}>{lt ? 'Importuoti planą' : 'Import plan'}</button>
      <button type="button" disabled={disabled || reading} onClick={()=>pick('restore')}>{lt ? 'Atkurti juodraštį' : 'Restore draft'}</button>
    </>}
    </div></details>
    {canEdit && <>
      <input ref={input} type="file" accept=".json,application/json" hidden aria-label={lt ? 'Plano failas' : 'Farm plan file'}
        onChange={event=>{const target=event.currentTarget, selected=target.files?.[0];target.value='';if(selected)void preview(selected)}} />
      {file && <dialog className="nfa-delete-dialog" aria-labelledby={messageId} ref={element => {if(element && !element.open)element.showModal()}} onCancel={()=>setFile(null)}>
        <h2 id={messageId}>{intent==='restore' ? (lt ? 'Atkurti juodraštį?' : 'Restore draft?') : (lt ? 'Importuoti ūkio planą?' : 'Import farm plan?')}</h2><p>{file.name}</p>
        <p><strong>{file.imported.plan.name}</strong> · {lt ? 'Zonos' : 'Areas'}: {plan.areas.length} → {file.draft || mode==='replace' ? file.imported.plan.areas.length : plan.areas.length+file.imported.plan.areas.length}</p>
        {file.draft && <p>{lt ? 'Juodraštis pakeis dabar redaguojamą planą.' : 'This draft replaces the current drawing in the editor.'}</p>}
        {(file.legacy || file.stale) && <p>{lt ? 'Šis juodraštis yra senesnės versijos. Zonos ir įranga bus pridėtos kaip kopija be jutiklių vietų.' : 'This older draft will be added as a copy with areas and equipment only.'}</p>}
        {intent==='import' && plan.areas.length > 0 && <fieldset className="nc-plan-import-modes">
          <legend>{lt ? 'Kaip importuoti zonas?' : 'How should the areas be imported?'}</legend>
          <label><input type="radio" name="import-mode" checked={mode==='add'} onChange={()=>setMode('add')} />{lt ? 'Pridėti zonas prie esamo plano' : 'Add areas to the existing plan'}</label>
          <label><input type="radio" name="import-mode" checked={mode==='replace'} disabled={!canReplace} onChange={()=>setMode('replace')} />{lt ? 'Pakeisti visą brėžinį' : 'Replace the entire drawing'}</label>
          {!canReplace && <small>{lt ? 'Norint pakeisti planą, reikia atnaujinti serverį.' : 'Update the server to enable plan replacement.'}</small>}
        </fieldset>}
        {mode==='replace' && <p>{lt ? 'Brėžinyje liks tik importuotos zonos. Ankstesnės zonos, jų jutiklių priskyrimai ir matavimai liks paskyroje.' : 'Only the imported areas will appear on the drawing. Previous areas, node assignments and readings will stay in this workspace.'}</p>}
        {!file.draft && <p>{lt ? 'Perkeliamos zonos ir įranga. Jutiklių vietos priskiriamos atskirai.' : 'Areas and equipment are imported. Place nodes separately.'}</p>}
        <p>{lt ? 'Peržiūrėkite brėžinį ir paspauskite „Išsaugoti“.' : 'Review the drawing, then select Save.'}</p>
        <footer><button type="button" onClick={()=>setFile(null)}>{lt ? 'Atšaukti' : 'Cancel'}</button><button type="button" disabled={disabled} onClick={applyFile}>{file.draft ? (lt ? 'Atkurti' : 'Restore') : mode==='replace' ? (lt ? 'Pakeisti brėžinį' : 'Replace drawing') : (lt ? 'Pridėti prie plano' : 'Add to plan')}</button></footer>
      </dialog>}
    </>}
    {error && <span role="alert" className="nc-farm-transfer-error">{error}</span>}
  </>
}

