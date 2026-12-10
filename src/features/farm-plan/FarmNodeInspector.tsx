import { useContext, useState } from 'react'
import { WorkspaceRole } from '../../state/workspaceRole'
import NumericInput from '../greenhouse-map/components/NumericInput'
import type { GreenhouseMap, GreenhouseObject } from '../greenhouse-map/model'
import type { AreaMapContext } from '../greenhouse-map/services/areaMapRepository'

type Props={onSavePlan:()=>Promise<boolean>;dirty:boolean;object:GreenhouseObject;map:GreenhouseMap;context?:AreaMapContext;lt:boolean;onUpdate:(id:string,patch:Partial<GreenhouseObject>)=>void;onHeight:(devEui:string,heightM:number|null)=>Promise<void>;onSection:(devEui:string,sectionId:string)=>Promise<void>}
export default function FarmNodeInspector({onSavePlan,dirty,object,map,context,lt,onUpdate,onHeight,onSection}:Props){
  const sensor=object.metadata.sensor!,node=context?.nodes.find(n=>n.devEui?.toLowerCase()===sensor.devEui?.toLowerCase()) || sensor
  const canManage=['owner','admin','technician'].includes(useContext(WorkspaceRole))
  const height=node.installationHeightM
  const [heightDraft,setText]=useState<string|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false)
  const groups=context?.sections.filter(s=>!s.isAreaDefault) || []
  const initialGroup=node.sectionId===context?.cultivation?.defaultSectionId ? '' : node.sectionId || ''
  const [groupDraft,setGroup]=useState<string|null>(null)
  const text=heightDraft ?? (height==null ? '' : String(height))
  const group=groupDraft ?? initialGroup
  const heightChanged=canManage && text!==(height==null ? '' : String(height))
  const locked=object.locked || map.layers.some(l=>l.id===object.layerId && l.locked)
  return <div className="nfa-node-inspector">
    <div className="nfa-node-fields">
      <form className="nfa-node-height" onSubmit={async e=>{
        e.preventDefault();setBusy(true);setError('');setSaved(false)
        let planSaved=false
        try{
          if(!await onSavePlan())throw new Error(lt ? 'Plano išsaugoti nepavyko.' : 'The drawing could not be saved.')
          planSaved=true
          if(group!==initialGroup)await onSection(sensor.devEui!,group)
          if(heightChanged)await onHeight(sensor.devEui!,text.trim()==='' ? null : Number(text))
          setSaved(true);setText(null);setGroup(null)
        }catch(reason){
          const detail=reason instanceof Error ? reason.message : ''
          setError((planSaved ? (lt ? 'Vieta plane išsaugota. Patikrinkite grupę ir aukštį. ' : 'Drawing saved. Check the group and height. ') : '')+detail)
        }
        finally{setBusy(false)}
      }}>
        <label>{lt ? 'Aukštis nuo grindų, m' : 'Height above floor, m'}<input type="number" min="0" max={map.dimensions.heightM || 100} step="any" placeholder={lt ? 'Nenurodytas' : 'Unknown'} value={text} disabled={busy || !canManage} onChange={e=>{setText(e.target.value);setSaved(false)}} /></label>
        <button type="submit" disabled={busy || (!dirty && !heightChanged && group===initialGroup)}>{busy ? (lt ? 'Saugoma…' : 'Saving…') : (lt ? 'Išsaugoti jutiklio vietą' : 'Save node location')}</button>
      </form>
      <details><summary>{lt ? 'Tikslios koordinatės' : 'Exact coordinates'}</summary><label>X, m<NumericInput disabled={locked} value={object.xM} min={0} max={map.dimensions.widthM} step=".01" onCommit={n=>onUpdate(object.id,{xM:n ?? object.xM})} /></label>
      <label>Y, m<NumericInput disabled={locked} value={object.yM} min={0} max={map.dimensions.lengthM} step=".01" onCommit={n=>onUpdate(object.id,{yM:n ?? object.yM})} /></label></details>
      {groups.length>0 && <label className="nfa-node-group">{lt ? 'Grupė (pasirinktinai)' : 'Group (optional)'}<select value={group} disabled={busy} onChange={e=>{setGroup(e.target.value);setSaved(false)}}><option value="">{lt ? 'Visa zona' : 'Whole Area'}</option>{groups.map(s=><option value={s.id} key={s.id}>{s.name}</option>)}</select></label>}
    </div>
    <div className="nfa-node-summary">
      <span>{lt ? 'Išsaugoma kartu su plano pakeitimais.' : 'Saves this location and pending drawing changes.'}</span>
      <small title="DevEUI">{sensor.devEui}</small>
      {saved && <span role="status">{lt ? 'Vieta išsaugota.' : 'Location saved.'}</span>}
    </div>
    {error && <p className="nfa-message" role="alert">{error}</p>}
  </div>
}
