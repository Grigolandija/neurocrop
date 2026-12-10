import AreaGroupActions from '../areas/AreaGroupActions'
import { useState } from 'react'
import type { AreaMapContext,AreaMapSection } from '../greenhouse-map/services/areaMapRepository'

type Props={onAssigned:()=>void;context?:AreaMapContext;lt:boolean;onProfile:(id:string|null)=>Promise<void>;onCreate:(name:string,profile:string)=>Promise<boolean>;onEdit:(id:string,name:string,profile:string|null)=>Promise<void>}
function Group({group,context,lt,onEdit}: {group:AreaMapSection;context:AreaMapContext;lt:boolean;onEdit:Props['onEdit']}){
  const [name,setName]=useState(group.name),[profile,setProfile]=useState(group.inheritAreaProfile ? '' : group.cropProfile || ''),[busy,setBusy]=useState(false),[error,setError]=useState('')
  return <form className="nfa-inline-form" onSubmit={async e=>{e.preventDefault();setBusy(true);setError('');try{await onEdit(group.id,name,profile || null)}catch(reason){setError(reason instanceof Error ? reason.message : 'Group could not be saved.')}finally{setBusy(false)}}}><label>{lt ? 'Grupė' : 'Group'}<input required maxLength={120} value={name} onChange={e=>setName(e.target.value)} /></label><label>{lt ? 'Auginimo profilis' : 'Crop profile'}<select value={profile} onChange={e=>setProfile(e.target.value)}><option value="">{lt ? 'Naudoti zonos profilį' : 'Use Area profile'}</option>{context.profiles.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label><small>{group.nodes} {lt ? '· jutikliai' : 'Nodes'}</small><button disabled={busy || !name.trim()} type="submit">{lt ? 'Išsaugoti grupę' : 'Save group'}</button>{error && <p className="nfa-message" role="alert">{error}</p>}</form>
}
export default function FarmCultivationPanel({context,lt,onProfile,onCreate,onEdit,onAssigned}:Props){
  const [profile,setProfile]=useState(context?.cultivation?.cropProfile || ''),[busy,setBusy]=useState(false),[error,setError]=useState('')
  if(!context)return <p className="nfa-hint">{lt ? 'Pirmiausia išsaugokite naują zoną.' : 'Save the new Area first.'}</p>
  const groups=context.sections.filter(s=>!s.isAreaDefault)
  return <section className="nfa-cultivation">
    <form className="nfa-inline-form" onSubmit={async e=>{e.preventDefault();setBusy(true);setError('');try{await onProfile(profile || null)}catch(reason){setError(reason instanceof Error ? reason.message : 'Profile could not be saved.')}finally{setBusy(false)}}}><label>{lt ? 'Zonos auginimo profilis' : 'Area crop profile'}<select value={profile} onChange={e=>setProfile(e.target.value)}><option value="">{lt ? 'Profilis nepasirinktas' : 'No profile selected'}</option>{context.profiles.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label><button disabled={busy || profile===(context.cultivation?.cropProfile || '')}>{lt ? 'Išsaugoti profilį' : 'Save profile'}</button><p className="nfa-hint">{lt ? 'Nustato zonos tikslines matavimų ribas. Atskiros grupės kurti nereikia.' : 'Sets the target ranges for this area. Growing groups are optional.'}</p></form>
    <details className="nfa-optional-groups"><summary>{lt ? 'Auginimo grupės (nebūtina)' : 'Growing groups (optional)'} · {groups.length}</summary>
    <AreaGroupActions area={context.area} profiles={context.profiles} onCreate={onCreate} onAssigned={onAssigned} />
    {groups.map(g=><Group key={`${g.id}-${g.cropProfile}-${g.inheritAreaProfile}-${g.name}`} group={g} context={context} lt={lt} onEdit={onEdit} />)}
    </details>
    {error && <p role="alert" className="nfa-message">{error}</p>}</section>
}
