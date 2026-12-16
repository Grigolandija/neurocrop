import { useCallback,useLayoutEffect,useEffect, useState, useMemo, useRef } from 'react'
import { useNavigate, useLocation } from 'react-router'
import { useInterfaceLanguage } from '../../i18n'
import { getDashboardState, setDashboardContext } from '../../state/dashboardStore'
import FarmAreaEditor, {type FarmEditorHistory} from './FarmAreaEditor'
import { useWorkspaceAccess } from '../../state/workspaceAccess'
import { editableFarmPlan, validateFarmAreaPlan, farmPlanDocument, farmPlanSignature, farmPlanRepository, type FarmPlanDocument, type FarmPlanContext } from './farmPlanData'
import FarmPlanScene from './FarmPlanScene'
import FarmPlanTransfer from './FarmPlanTransferControls'
import { neurocropApi } from '../../services/api/neurocropApi'
import { savedAreaPositions } from '../greenhouse-map/savedAreaPositions'
import { areaMapRepository,type AreaMapContext,type AreaMapNode } from '../greenhouse-map/services/areaMapRepository'
import { farmEditorMap,layoutSignature,storedFarmMap,type FarmMaps } from './farmLayoutData'
import { changedFarmLayouts,persistFarmWorkspace,type LayoutBases } from './farmPlanPersistence'
import { farmNodeAreas,farmVisibleNodeMaps,nodeHeightCentimetres,refreshFarmNodeMetadata,unassignedFarmNodes } from './farmNodes'
import FarmNavigationGuard from './FarmNavigationGuard'
import FarmUnsavedDialog from './FarmUnsavedDialog'
import { readFarmDraft,writeFarmDraft } from './farmDraftStorage'
import { createFarmViewMemory } from './farmViewMemory'
import './farm-plan.css'

export default function FarmPlanWorkspace(){
  const {language}=useInterfaceLanguage(),lt=language==='lt',navigate=useNavigate(),location=useLocation(),workspaceAccess=useWorkspaceAccess()
  const [context,setContext]=useState<FarmPlanContext|null>(null),[plan,setPlan]=useState<FarmPlanDocument|null>(null)
  const [maps,setMaps]=useState<FarmMaps>({}),[bases,setBases]=useState<LayoutBases>({})
  const [selectedAreaId,setSelectedAreaId]=useState<string|null>(null)
  const [nodeContext,setNodeContext]=useState<AreaMapContext>(),[contextLoading,setContextLoading]=useState(false),[contextError,setContextError]=useState(''),[contextRetry,setContextRetry]=useState(0)
  const [replaceDrawing,setReplaceDrawing]=useState(false)
  const [expectedRevision,setExpectedRevision]=useState(0)
  const [baseline,setBaseline]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('')
  const [loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[retry,setRetry]=useState(0)
  const [unassignedNodes,setUnassignedNodes]=useState<AreaMapNode[]>([]),[inventoryError,setInventoryError]=useState('')
  const savingRef=useRef(false)
  const discardedDraft=useRef(false)
  const [nodeAreas,setNodeAreas]=useState<ReadonlyMap<string,string>|null>(null)
  const visibleMaps=useMemo(()=>farmVisibleNodeMaps(maps,nodeAreas),[maps,nodeAreas])
  const history=useRef<FarmEditorHistory>(null)
  const [editorEpoch,setEditorEpoch]=useState(0)
  const [draftError,setDraftError]=useState(''),[reloadRequested,setReloadRequested]=useState(false),[saveFailed,setSaveFailed]=useState(false),[pendingField,setPendingField]=useState(false)
  const [promptForArea, setPromptForArea] = useState(false)
  const cultivationRequest=location.pathname==='/farm-plan' && new URLSearchParams(location.search).get('cultivation')==='1' ? location.key : undefined
  const openedCultivation=useRef<string|undefined>(undefined)
  useEffect(()=>{
    if(!cultivationRequest || !plan || openedCultivation.current===cultivationRequest)return
    const requested=new URLSearchParams(location.search).get('area')
    const areaId=plan.areas.find(a=>a.id===requested)?.id
    const frame=requestAnimationFrame(()=>{openedCultivation.current=cultivationRequest;if(areaId)setSelectedAreaId(areaId)})
    return ()=>cancelAnimationFrame(frame)
  },[cultivationRequest,location.search,plan])
  const viewMemory=useMemo(()=>createFarmViewMemory(context?.draftScope),[context?.draftScope])
  const dirty=!!plan && (pendingField || farmPlanSignature(plan)!==baseline || changedFarmLayouts(plan,maps,bases).length>0)
  const previewAreas=useMemo(()=>plan?.areas.map(area=>({...context?.areas.find(a=>a.id===area.id),id:area.id,name:area.name,mapEnabled:context?.areas.find(a=>a.id===area.id)?.mapEnabled || false,mapConfigured:context?.areas.find(a=>a.id===area.id)?.mapConfigured || false})) || [],[plan,context])
  const latest=useRef({maps,bases,plan});useLayoutEffect(()=>{latest.current={maps,bases,plan}},[maps,bases,plan])
  useEffect(()=>{
    let active=true
    farmPlanRepository.load().then(value=>{
      if(!active)return
      discardedDraft.current=false
      let next=editableFarmPlan(value.plan),draftRevision=value.revision,restoredSelection:string|null=null
      let loadedMaps:FarmMaps=Object.fromEntries((value.layouts || []).map(l=>[l.areaId,l.map]))
      let loadedBases:LayoutBases=Object.fromEntries((value.layouts || []).map(l=>[l.areaId,{revision:l.revision,signature:layoutSignature(l.map)}]))
      if(value.permissions.canEdit)try{
        const draft=readFarmDraft(sessionStorage,value.draftScope)
        setReplaceDrawing(draft?.replaceDrawing===true)
        if(draft){next=draft.plan;draftRevision=draft.revision;restoredSelection=draft.selectedAreaId;loadedMaps={...loadedMaps,...draft.layouts};loadedBases={...loadedBases,...draft.layoutBases};setNotice(lt ? 'Atkurtas neišsaugotas šios sesijos brėžinys.' : 'Restored your unsaved drawing.')}
      }catch{setNotice(lt ? 'Vietinio juodraščio atkurti nepavyko. Atverta serverio versija.' : 'The local draft could not be restored. Opened the server version.')}
      const params=new URLSearchParams(location.search)
      if (value.permissions.canEdit && params.get('add') === '1') {
        setPromptForArea(true)
        params.delete('add')
        navigate({pathname: location.pathname, search: params.toString()}, {replace: true})
      }
      const requested = params.get('area')
      setSelectedAreaId(requested ? (next.areas.some(a => a.id === requested) ? requested : null) : restoredSelection)
      setContext(value);setExpectedRevision(draftRevision);setMaps(loadedMaps);setBases(loadedBases);setPlan(next);setBaseline(farmPlanSignature(value.plan));setError(draftRevision!==value.revision ? (lt ? 'Serveryje yra naujesnis planas. Juodraštis išsaugotas šioje sesijoje; prieš atverdami serverio versiją atsisiųskite jį.' : 'The server has a newer plan. Download your preserved draft before loading the server version.') : '')
    }).catch(reason=>{if(active)setError(reason instanceof Error ? reason.message : 'Farm plan could not be loaded.')}).finally(()=>{if(active)setLoading(false)})
    return ()=>{active=false}
    // Loading follows explicit requests, never a language change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[retry])
  useEffect(()=>{
    let active=true
    neurocropApi.getNodes().then(payload=>{if(active){setUnassignedNodes(unassignedFarmNodes(payload));setNodeAreas(farmNodeAreas(payload));setInventoryError('')}}).catch(reason=>{if(active)setInventoryError(reason instanceof Error ? reason.message : 'Node inventory could not be loaded.')})
    return ()=>{active=false}
  },[retry,contextRetry])
  const savedSelectedId=context?.areas.some(a=>a.id===selectedAreaId) ? selectedAreaId : null
  useEffect(()=>{
    if(!savedSelectedId)return
    let active=true
    Promise.resolve().then(()=>{if(active){setContextLoading(true);setContextError('')}})
    areaMapRepository.load(savedSelectedId).then(value=>{
      if(!active)return
      setNodeContext(value)
      setMaps(current=>refreshFarmNodeMetadata(current,value.nodes))
      const current=latest.current
      const old=current.maps[savedSelectedId],base=current.bases[savedSelectedId]
      // A draft keeps its own base revision. Never silently adopt a newer revision for unsaved gear.
      if(!savingRef.current && value.revision>=(base?.revision || 0) && layoutSignature(old)===(base?.signature || '') && current.plan){
        const original=value.map || farmEditorMap(current.plan,savedSelectedId,{})
        const clean=savedAreaPositions(original,value.nodes,savedSelectedId,true).map
        const map={...clean,objects:clean.objects.map(o=>{
          if(!o.metadata.sensor?.devEui)return o
          const node=value.nodes.find(n=>n.devEui?.toLowerCase()===o.metadata.sensor!.devEui!.toLowerCase())
          return !node ? o : {...o,metadata:{...o.metadata,sensor:{...o.metadata.sensor,installationHeightM:node.installationHeightM,installationConfirmedAt:node.installationConfirmedAt,measurementHeightsM:node.measurementHeightsM}}}
        })}
        setMaps(previous=>({...previous,[savedSelectedId]:map}))
        const signature=layoutSignature(map)
        const serverSignature=layoutSignature(value.map)
        setBases(previous=>({...previous,[savedSelectedId]:{revision:value.revision,signature,...(serverSignature!==signature ? {serverSignature} : {})}}))
      }
    }).catch(reason=>{if(active)setContextError(reason instanceof Error ? reason.message : 'Area data could not be loaded.')}).finally(()=>{if(active)setContextLoading(false)})
    return ()=>{active=false}
  },[savedSelectedId,contextRetry])
  const preserveDraft=useCallback(()=>{
    if(discardedDraft.current || !context?.permissions.canEdit || !plan)return true
    try{
      writeFarmDraft(sessionStorage,context.draftScope,dirty ? {revision:expectedRevision,plan,layouts:maps,layoutBases:bases,selectedAreaId,replaceDrawing} : null)
      setDraftError('');return true
    }catch{setDraftError(lt ? 'Vietinio juodraščio išsaugoti nepavyko. Prieš uždarydami išsaugokite serveryje arba atsisiųskite brėžinį.' : 'The local draft could not be saved. Save to the server or download your drawing before closing.');return false}
  },[context,plan,dirty,expectedRevision,maps,bases,selectedAreaId,lt,replaceDrawing])
  useEffect(()=>{
    let active=true
    queueMicrotask(()=>{if(active)preserveDraft()})
    return ()=>{active=false}
  },[preserveDraft])
  useEffect(()=>{
    if(!dirty && !saving)return
    const warn=(event:BeforeUnloadEvent)=>{if(discardedDraft.current)return;preserveDraft();event.preventDefault();event.returnValue=''}
    const hide=()=>{if(document.visibilityState==='hidden')preserveDraft()}
    window.addEventListener('beforeunload',warn);document.addEventListener('visibilitychange',hide)
    return ()=>{window.removeEventListener('beforeunload',warn);document.removeEventListener('visibilitychange',hide)}
  },[dirty,saving,preserveDraft])
  function clearDraft(){
    if(context)writeFarmDraft(sessionStorage,context.draftScope,null)
    discardedDraft.current=true
  }
  function reloadServer(){
    try{clearDraft()}catch{/* Loading the server is still possible when storage is blocked. */}
    setPendingField(false);setReloadRequested(false);setLoading(true);setPlan(null);setContext(null);setMaps({});setBases({});setNodeContext(undefined);setNotice('');setError('');setSaveFailed(false);setDraftError('');setRetry(value=>value+1)
  }
  function downloadDraft(){
    if(!plan || !context)return
    const url=URL.createObjectURL(new Blob([JSON.stringify({format:'neurocrop-farm-draft',version:1,scope:context.draftScope,draft:{revision:expectedRevision,layoutBases:bases,replaceDrawing,selectedAreaId,plan:farmPlanDocument(plan),layouts:Object.fromEntries(Object.entries(maps).map(([id,map])=>[id,storedFarmMap(map)]))}},null,2)],{type:'application/json'}))
    const link=document.createElement('a');link.href=url;link.download='neurocrop-farm-draft.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000)
  }
  async function save(candidate?:FarmPlanDocument,onDrawingCommitted?:()=>void){
    const savingPlan=candidate ?? plan
    if(!savingPlan || !context?.permissions.canEdit || savingRef.current || expectedRevision!==context.revision)return false
    if(!dirty && !candidate)return true
    const validation=validateFarmAreaPlan(savingPlan);if(validation){setError(validation);setSaveFailed(true);return false}
    savingRef.current=true;setSaving(true);setError('');setNotice('');setSaveFailed(false)
    try{
      if(replaceDrawing && !context.capabilities?.replaceDrawing)throw new Error(lt ? 'Norint pakeisti planą, reikia atnaujinti serverį.' : 'Update the server to enable plan replacement.')
      await persistFarmWorkspace({plan:savingPlan,savedPlan:context.plan,maps,bases,baseline,revision:expectedRevision,
        onBaseConfirmed:(id,revision)=>setBases(current=>({...current,[id]:{...bases[id],revision,signature:bases[id]?.signature || ''}})),
        savePlan:(document,revision)=>farmPlanRepository.save(document,revision,replaceDrawing),saveMap:areaMapRepository.save,enableMap:id=>neurocropApi.setAreaMapEnabled(id,true),
        onPlanSaved:(result,dirtyIds)=>{
          onDrawingCommitted?.()
          setReplaceDrawing(false);history.current?.afterSave()
          setContext(current=>current ? {...current,...result} : current);setExpectedRevision(result.revision);setBaseline(farmPlanSignature(result.plan));setPlan(editableFarmPlan(result.plan))
          const layouts=(result.layouts || []).filter(l=>!dirtyIds.includes(l.areaId))
          setMaps(current=>({...current,...Object.fromEntries(layouts.map(l=>[l.areaId,l.map]))}))
          setBases(current=>({...current,...Object.fromEntries(layouts.map(l=>[l.areaId,{revision:l.revision,signature:layoutSignature(l.map)}]))}))
        },onMapSaved:(id,result)=>{setMaps(current=>({...current,[id]:result.map}));setBases(current=>({...current,[id]:{revision:result.revision,signature:layoutSignature(result.map)}}))},
      })
      setNotice(lt ? 'Planas ir įrangos išdėstymas išsaugoti.' : 'Plan and equipment layout saved.');setContextRetry(n=>n+1)
      try{await workspaceAccess.refresh()}catch{setNotice(lt ? 'Planas ir įranga išsaugoti. Paskyros būsenos atnaujinti nepavyko; prireikus perkraukite puslapį.' : 'Plan and equipment saved. Workspace status could not be refreshed; reload if needed.')}
      return true
    }catch(reason){setSaveFailed(true);setError(reason instanceof Error ? reason.message : 'The drawing could not be saved.');return false}
    finally{savingRef.current=false;setSaving(false)}
  }
  async function deleteArea(id:string){
    if(!context?.permissions.canEdit || !plan || savingRef.current)throw new Error(lt ? 'Šiuo metu Zonos ištrinti negalima.' : 'This Area cannot be deleted right now.')
    if(expectedRevision!==context.revision)throw new Error(lt ? 'Serveryje yra naujesnis planas. Prieš trindami zoną atverkite serverio versiją; savo juodraštį galite atsisiųsti.' : 'The server has a newer plan. Download your draft, then load the server version before deleting an Area.')
    savingRef.current=true;setSaving(true)
    try{
      // Use the existing deletion policy: retain Sections, Nodes and measurements.
      await neurocropApi.deleteArea(id,{keepSections:true})
      const withoutArea=(source:FarmPlanDocument)=>({...source,areas:source.areas.filter(a=>a.id!==id)})
      setPlan(current=>current ? withoutArea(current) : current)
      setMaps(current=>Object.fromEntries(Object.entries(current).filter(([areaId])=>areaId!==id)))
      setBases(current=>Object.fromEntries(Object.entries(current).filter(([areaId])=>areaId!==id)))
      setContext(current=>current ? {...current,plan:withoutArea(current.plan),areas:current.areas.filter(a=>a.id!==id),layouts:current.layouts?.filter(l=>l.areaId!==id)} : current)
      setBaseline(farmPlanSignature(withoutArea(context.plan)))
      setSelectedAreaId(null);setNodeContext(undefined);setContextError('');setError('')
      if(getDashboardState().context.areaId===id)setDashboardContext({areaId:context.areas.find(a=>a.id!==id)?.id || '',sectionId:''})
      setNotice(lt ? 'Zona ištrinta. Auginimo grupės, jutikliai ir matavimai išsaugoti. Kiti neišsaugoti plano pakeitimai liko juodraštyje.' : 'Area deleted. Sections, Nodes and measurements were kept. Other unsaved plan edits remain in your draft.')
      try{await workspaceAccess.refresh()}catch{setNotice(lt ? 'Zona ištrinta. Kitų pakeitimų juodraštis išsaugotas; paskyros būklei atnaujinti perkraukite puslapį.' : 'Area deleted. Your other draft changes were kept; reload to refresh the workspace status.')}
    }finally{savingRef.current=false;setSaving(false)}
  }
  async function createSection(name:string,profile:string){
    if(!selectedAreaId || savedSelectedId!==selectedAreaId || !context?.permissions.canEdit)return false
    await areaMapRepository.createSection(selectedAreaId,name.trim(),profile)
    setContext(current=>current ? {...current,areas:current.areas.map(a=>a.id===selectedAreaId ? {...a,sectionCount:(a.sectionCount || 0)+1} : a)} : current)
    setContextRetry(n=>n+1)
    return true
  }
  async function assignSection(devEui:string,sectionId:string){
    if(!selectedAreaId || !nodeContext)return
    const targetSectionId=sectionId || nodeContext.cultivation?.defaultSectionId
    if(!targetSectionId)throw new Error('Area cultivation context is unavailable.')
    try{
      if(!nodeContext.mapEnabled)await neurocropApi.setAreaMapEnabled(selectedAreaId,true)
      await areaMapRepository.assignNodeToSection(selectedAreaId,devEui,targetSectionId)
      const section=nodeContext.sections.find(s=>s.id===targetSectionId)
      setMaps(current=>{const map=current[selectedAreaId];return !map ? current : {...current,[selectedAreaId]:{...map,objects:map.objects.map(o=>o.metadata.sensor?.devEui?.toLowerCase()===devEui.toLowerCase() ? {...o,metadata:{...o.metadata,sensor:{...o.metadata.sensor,sectionId:targetSectionId,sectionName:section?.isAreaDefault ? undefined : section?.name}}} : o)}}})
      setContextRetry(n=>n+1);setNotice(lt ? 'Jutiklio priskyrimas išsaugotas.' : 'Node assignment saved.')
    }catch(reason){setError(reason instanceof Error ? reason.message : 'Node assignment failed.');throw reason}
  }
  async function setNodeHeight(devEui:string,heightM:number|null){
    const area=plan?.areas.find(a=>a.id===selectedAreaId)
    if(!area || nodeContext?.area.id!==area.id || !nodeContext.nodes.some(n=>n.devEui?.toLowerCase()===devEui.toLowerCase()) || savingRef.current)throw new Error(lt ? 'Pasirinkite šios zonos jutiklį.' : 'Select a Node belonging to this Area.')
    const installationHeightCm=nodeHeightCentimetres(heightM,area.height)
    savingRef.current=true;setSaving(true)
    try{
      const result=await neurocropApi.updateNode(devEui,{installationHeightCm}) as {node:{installationHeightCm:number|null;installationHeightRecordedAt:string}}
      const changed=nodeContext.nodes.map(n=>n.devEui?.toLowerCase()===devEui.toLowerCase() ? {...n,installationHeightM:result.node.installationHeightCm==null ? undefined : result.node.installationHeightCm/100,installationConfirmedAt:result.node.installationHeightRecordedAt} : n)
      setNodeContext({...nodeContext,nodes:changed});setMaps(current=>refreshFarmNodeMetadata(current,changed))
      setNotice(lt ? 'Jutiklio aukštis išsaugotas serveryje.' : 'Node height saved on server.')
      // Sensor-specific elevations remain authoritative (some inherit the Node height).
      try{const fresh=await areaMapRepository.load(area.id);setNodeContext(fresh);setMaps(current=>refreshFarmNodeMetadata(current,fresh.nodes))}catch{setNotice(lt ? 'Jutiklio aukštis išsaugotas. Atskirų sensorių aukščius atnaujinkite perkrovę puslapį.' : 'Node height saved. Reload to refresh individual sensor heights.')}
    }finally{savingRef.current=false;setSaving(false)}
  }
  async function connectNode(devEui:string,sectionId:string):Promise<AreaMapNode>{
    const node=unassignedNodes.find(n=>n.devEui===devEui),targetId=sectionId || nodeContext?.cultivation?.defaultSectionId,section=nodeContext?.sections.find(s=>s.id===targetId)
    if(!node || !selectedAreaId || nodeContext?.area.id!==selectedAreaId || !section || savingRef.current)throw new Error(lt ? 'Pasirinkite laisvą jutiklį ir zoną.' : 'Choose an unassigned Node and an Area.')
    savingRef.current=true;setSaving(true)
    try{
      await neurocropApi.updateNode(devEui,{areaId:selectedAreaId,sectionId:sectionId || null})
      const connected:AreaMapNode={...node,areaId:selectedAreaId,sectionId:section.id,sectionName:section.isAreaDefault ? undefined : section.name}
      setUnassignedNodes(current=>current.filter(n=>n.devEui!==devEui));setNodeAreas(current=>current ? new Map(current).set(devEui.toLowerCase(),selectedAreaId) : null);setNodeContext(current=>current ? {...current,nodes:[...current.nodes,connected]} : current)
      setContext(current=>current ? {...current,areas:current.areas.map(a=>a.id===selectedAreaId ? {...a,nodeCount:(a.nodeCount || 0)+1} : a)} : current)
      setNotice(lt ? 'Jutiklis priskirtas zonai. Išsaugokite jo vietą plane.' : 'Node assigned to Area. Save its position in the plan.')
      return connected
    }finally{savingRef.current=false;setSaving(false)}
  }
  async function saveCultivation(profile:string|null){
    if(!selectedAreaId || !nodeContext || savingRef.current)throw new Error('Area is not ready.')
    savingRef.current=true;setSaving(true)
    try{await neurocropApi.saveAreaCultivation(selectedAreaId,profile);setNodeContext(current=>current?.cultivation ? {...current,cultivation:{...current.cultivation,cropProfile:profile}} : current);setContextRetry(n=>n+1);setNotice(lt ? 'Zonos auginimo profilis išsaugotas.' : 'Area crop profile saved.')}finally{savingRef.current=false;setSaving(false)}
  }
  async function editGrowingGroup(id:string,name:string,profile:string|null){
    if(!selectedAreaId || !nodeContext?.sections.some(s=>s.id===id && !s.isAreaDefault) || savingRef.current)throw new Error('Choose a growing group in this Area.')
    savingRef.current=true;setSaving(true)
    try{await neurocropApi.updateSection(id,{areaId:selectedAreaId,name:name.trim(),cropProfile:profile});setContextRetry(n=>n+1);setNotice(lt ? 'Auginimo grupė išsaugota.' : 'Growing group saved.')}finally{savingRef.current=false;setSaving(false)}
  }
  const saveState=saving ? 'saving' : context && expectedRevision!==context.revision ? 'conflict' : saveFailed && dirty ? 'error' : dirty ? 'dirty' : 'saved'
  const saveLabel=saveState==='saving' ? (lt ? 'Saugoma…' : 'Saving…') : saveState==='conflict' ? (lt ? 'Versijų konfliktas' : 'Version conflict') : saveState==='error' ? (lt ? 'Išsaugoti nepavyko' : 'Save failed') : saveState==='dirty' ? (lt ? 'Neišsaugota' : 'Unsaved') : (lt ? 'Išsaugota' : 'Saved')
  // Track edits in the bubble phase. A capture-phase state update can restore
  // a controlled input before React dispatches its onChange handler.
  return <div className="nc-farm-plan" data-nc-react-workspace="farm-plan"><header className="nc-farm-heading"><div><h1>{lt ? 'Ūkio planas' : 'Farm plan'}</h1>{(!plan || !context?.permissions.canEdit || saveFailed || saveState==='conflict') && <span className="nc-farm-inline-status" data-dirty={dirty}>{loading ? (lt ? 'Kraunama…' : 'Loading…') : !plan ? (lt ? 'Plano įkelti nepavyko' : 'Could not load plan') : saveLabel}</span>}</div><div>{plan && context && <FarmPlanTransfer key={context.draftScope} scope={context.draftScope} revision={context.revision} onRestore={draft=>{
          setEditorEpoch(n=>n+1);setPlan(draft.plan);setMaps(draft.layouts);setBases(draft.layoutBases);setReplaceDrawing(!!draft.replaceDrawing);setExpectedRevision(draft.revision);setSelectedAreaId(draft.selectedAreaId);setError('');setSaveFailed(false);setNotice(lt ? 'Juodraštis atkurtas. Peržiūrėkite ir išsaugokite planą.' : 'Draft restored. Review and save the drawing.')
        }} canReplace={context.capabilities?.replaceDrawing===true} plan={plan} maps={maps} lt={lt} canEdit={context.permissions.canEdit}
        disabled={saving || loading || expectedRevision!==context.revision}
        onImport={(next, layouts, mode)=>{
          history.current?.recordImport()
          if(mode==='replace'){setReplaceDrawing(true);setMaps(layouts)}
          else setMaps(previous=>({...previous,...layouts}))
          setPlan(next);setSelectedAreaId(null);setNodeContext(undefined);setError('');setSaveFailed(false)
          setNotice((lt ? 'Importuotos zonos: ' : 'Imported areas: ') + (mode==='replace' ? next.areas.length : next.areas.length-plan.areas.length))
        }} />}{!selectedAreaId && <button type="button" onClick={()=>navigate('/areas')}>{lt ? 'Zonų sąrašas' : 'Area list'}</button>}</div></header>
    {error && <div className="nc-farm-feedback" role="alert"><span>{error}</span>{plan && <button type="button" onClick={downloadDraft}>{lt ? 'Atsisiųsti savo brėžinį' : 'Download your draft'}</button>}<button type="button" disabled={saving} onClick={()=>dirty ? setReloadRequested(true) : reloadServer()}>{lt ? 'Atverti serverio versiją' : 'Load server version'}</button><small>{lt ? 'Pirmiausia atsisiųskite juodraštį: serverio versija pakeis neišsaugotus pakeitimus.' : 'Download your draft first: loading the server version replaces unsaved changes.'}</small></div>}
    {draftError && <div className="nc-farm-feedback" role="alert"><span>{draftError}</span><button type="button" onClick={downloadDraft}>{lt ? 'Atsisiųsti juodraštį' : 'Download draft'}</button></div>}
    <FarmNavigationGuard dirty={dirty} saving={saving} canSave={!!context?.permissions.canEdit && expectedRevision===context.revision} lt={lt} onSave={save} onPreserve={preserveDraft} onDiscard={clearDraft} onDownload={downloadDraft} />
    {reloadRequested && <FarmUnsavedDialog lt={lt} mode="reload" busy={saving} canSave={false} onStay={()=>setReloadRequested(false)} onLeave={reloadServer} onSave={save} onDownload={downloadDraft} />}
    {notice && <p className="nc-farm-notice" role="status">{notice}<button type="button" onClick={()=>setNotice('')} aria-label={lt ? 'Uždaryti pranešimą' : 'Dismiss notification'}><i className="fa-solid fa-xmark" /></button></p>}
    {loading ? <div className="nc-farm-loading" role="status">{lt ? 'Kraunamas planas…' : 'Loading plan…'}</div> : context && plan ? <>
      <div className="nc-farm-layout" data-readonly={!context.permissions.canEdit}>{(context.permissions.canEdit || plan.areas.length>0) ? <div inert={saving} onInput={event=>{if(event.target instanceof HTMLElement && event.target.closest('.gh-properties,.nfa-properties,.nfa-plan-settings,.nfa-context-tools'))setPendingField(true)}} onBlur={()=>setPendingField(false)}><FarmAreaEditor readOnly={!context.permissions.canEdit} onSavePlan={save} dirty={dirty} key={editorEpoch} historyRef={history} replaceDrawing={replaceDrawing} onHistoryMode={setReplaceDrawing} initialCreate={promptForArea} onCreateHandled={() => setPromptForArea(false)} viewMemory={viewMemory} plan={plan} layouts={maps} visibleLayouts={visibleMaps} onChange={(next,layouts)=>{setPlan(next);setMaps(refreshFarmNodeMetadata(layouts,nodeContext?.nodes || []))}} areas={context.areas} selectedId={selectedAreaId} onSelect={setSelectedAreaId} renderScene={(isolatedAreaId,onAreaSelect)=><FarmPlanScene cameraMemory={viewMemory.scene} plan={plan} maps={visibleMaps} areas={previewAreas} selectedAreaId={selectedAreaId} isolatedAreaId={isolatedAreaId} onAreaSelect={onAreaSelect} />} saveError={error} saveAction={<button type="button" className="nc-farm-save" disabled={!dirty || saving || loading || expectedRevision!==context.revision} onClick={()=>void save()} title={!dirty ? (lt ? 'Visi pakeitimai išsaugoti' : 'All changes saved') : (lt ? 'Išsaugoti planą ir įrangą' : 'Save plan and equipment')}><i className={`fa-solid ${saving ? 'fa-spinner fa-spin' : !dirty ? 'fa-check' : 'fa-floppy-disk'}`} /><span>{saving ? (lt ? 'Saugoma…' : 'Saving…') : !dirty ? (lt ? 'Išsaugota' : 'Saved') : selectedAreaId && !savedSelectedId ? (lt ? 'Išsaugoti zoną' : 'Save area') : (lt ? 'Išsaugoti planą' : 'Save plan')}</span></button>} cultivationRequest={cultivationRequest} initialCultivation={new URLSearchParams(location.search).get('cultivation')==='1'} initialNodes={new URLSearchParams(location.search).get('nodes')==='1'} initialEquipment={new URLSearchParams(location.search).get('layout')==='1'} nodeContext={nodeContext} contextLoading={!!savedSelectedId && contextLoading} contextError={savedSelectedId ? contextError : ''} onGroupAssigned={()=>setContextRetry(n=>n+1)} onCreateSection={createSection} onCultivation={saveCultivation} onEditGroup={editGrowingGroup} onAssignSection={assignSection} onNodeHeight={setNodeHeight} unassignedNodes={unassignedNodes} inventoryError={inventoryError} onConnectNode={connectNode} onDeleteArea={deleteArea} /></div> : <p className="nc-farm-notice" role="status">{lt ? 'Ūkio planas dar neparuoštas. Pirmą zoną gali sukurti ūkio savininkas arba administratorius.' : 'The farm plan is not ready yet. Ask the farm owner or administrator to create the first Area.'}</p>}</div>
    </> : null}
  </div>
}
