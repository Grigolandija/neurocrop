import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { useInterfaceLanguage } from '../../i18n'
import type { FloorHeatmap } from '../greenhouse-map/components/GreenhouseCanvas'
import { pointInPolygon } from '../greenhouse-map/heatmap/rasterInterpolation'
import { heatmapViewportKey, readHeatmapViewport, writeHeatmapViewport } from '../greenhouse-map/heatmapViewport'
import { createLivingScene, sceneZoomLimits, type LivingScene } from '../living-greenhouse/gpuScene'
import { planToScene, project, type Vec3 } from '../living-greenhouse/sceneMath'
import type { FarmAreaComparison } from './farmMonitoringData'
import type { VolumeField } from '../living-greenhouse/sceneGeometry'
import { pickSitePoint, siteDimensions, zoneBounds } from '../living-greenhouse/siteDemoModel'
import { farmPlanScene, type FarmPlanDocument, type FarmArea } from './farmPlanData'
import { FARM_FLOOR_HEIGHT_M,farmFloorMesh,farmSceneEmphasis,highlightFarmArea,isolateFarmArea,textureFarmFloor,textureFarmFloors,wholeFarmSceneMesh } from './farmSceneGeometry'
import type { FarmMaps } from './farmLayoutData'
import { focusFarmSceneArea as focusArea,farmViewKey,rememberFarmScene,restoreFarmScene,type FarmSceneMemory } from './farmViewMemory'
import type { FarmHeatmap } from './farmHeatmap'
import { farmHeatmapCamera, farmOverviewCamera } from './farmOverviewCamera'
import { FloorLineOverlay, type DrawFloorLines, type FloorLineRoom } from './FloorLineOverlay'
import { FloorSensorMarkers } from './FloorSensorMarkers'
import { lazyPlanLayer } from './lazyPlanLayer'
import './farm-plan.css'
const EMPTY_MAPS:FarmMaps={}
const outlineHeightM = .07
// The plan renders surfaces only. The shared renderer requires a bound volume texture.
const emptyVolume: VolumeField = {width:1, height:1, layers:1, pixels:new Uint8Array(4), bounds:[1,1,1], levels:[], contours:[]}

function farmPivot(plan:ReturnType<typeof farmPlanScene>, zone?:ReturnType<typeof farmPlanScene>['zones'][number] | null):Vec3 {
  const bounds=zoneBounds(zone || {polygon:plan.zones.flatMap(z=>z.polygon)})
  const center={xM:(bounds.minX+bounds.maxX)/2,yM:(bounds.minY+bounds.maxY)/2}
  const pivot=zone && !pointInPolygon(center,zone.polygon) ? zone.label : center
  return planToScene(pivot.xM,pivot.yM,outlineHeightM,siteDimensions(plan))
}

type ScreenPoint = { x: number; y: number }

function chooseLabelX(anchor: ScreenPoint, halfWidth: number, labelWidth: number, labelHeight: number, sensors: ScreenPoint[]) {
  const left = anchor.x - halfWidth + labelWidth / 2
  const right = anchor.x + halfWidth - labelWidth / 2
  const nearby = sensors.filter(sensor => Math.abs(sensor.y - anchor.y) < labelHeight / 2 + 12)
  const clearance = labelWidth / 2 + 12
  const candidates = [anchor.x, ...nearby.flatMap(p => [p.x - clearance, p.x + clearance])]
  return candidates.filter(x => left <= x && x <= right && nearby.every(p => Math.abs(p.x - x) >= clearance - .01))
    .sort((a, b) => Math.abs(a - anchor.x) - Math.abs(b - anchor.x))[0]
}

function labelSpace(anchor: ScreenPoint, outline: ScreenPoint[], vertical: boolean) {
  const x = vertical ? anchor.y : anchor.x, y = vertical ? anchor.x : anchor.y
  let half = Infinity
  outline.forEach((start, i) => {
    const end = outline[(i + 1) % outline.length]
    const ax = vertical ? start.y : start.x, ay = vertical ? start.x : start.y
    const bx = vertical ? end.y : end.x, by = vertical ? end.x : end.y
    if ((ay > y) !== (by > y)) half = Math.min(half, Math.abs(ax + (y-ay)*(bx-ax)/(by-ay) - x))
  })
  return Number.isFinite(half) ? half : 0
}

function projectFloorSensors(elements: Map<string, HTMLDivElement>, matrix: Float32Array, width: number, height: number, dimensions: { widthM: number; lengthM: number }) {
  const byArea = new Map<string, ScreenPoint[]>()
  for (const el of elements.values()) {
    const point = project(planToScene(Number(el.dataset.x), Number(el.dataset.y), .015, dimensions), matrix, width, height)
    const onScreen = point.visible && point.x >= 0 && point.x <= width && point.y >= 0 && point.y <= height
    el.style.visibility = onScreen ? 'visible' : 'hidden'
    el.style.setProperty('--sensor-x', `${point.x}px`)
    el.style.setProperty('--sensor-y', `${point.y}px`)
    el.dataset.above = String(point.y > height / 2)
    if (onScreen && el.dataset.areaId) {
      const points = byArea.get(el.dataset.areaId)
      if (points) points.push(point)
      else byArea.set(el.dataset.areaId, [point])
    }
  }
  return byArea
}

export default function FarmPlanScene({plan:source,areas,onAreaSelect,selectedAreaId,isolatedAreaId,floorMode=false,floorHeatmap,farmHeatmap,maps=EMPTY_MAPS,cameraMemory,cameraScope,comparison,monitoringActive=true}: {farmHeatmap?:FarmHeatmap|null;floorMode?:boolean;floorHeatmap?:FloorHeatmap|null;cameraMemory?:FarmSceneMemory;cameraScope?:string;maps?:FarmMaps;plan:FarmPlanDocument;areas:FarmArea[];onAreaSelect?:(areaId:string)=>void;selectedAreaId?:string|null;isolatedAreaId?:string|null;comparison?:Record<string,FarmAreaComparison>;monitoringActive?:boolean}){
  // Scope only the rendered document; retain original coordinates and all persisted layouts.
  const document=useMemo(()=>isolatedAreaId ? {...source,areas:source.areas.filter(a=>a.id===isolatedAreaId)} : source,[source,isolatedAreaId])
  const plan=useMemo(()=>farmPlanScene(document),[document])
  const {language}=useInterfaceLanguage(),lt=language==='lt'
  const [zoomPercent, setZoomPercent] = useState(100)
  const [hovered,setHovered]=useState<string|null>(null)
  const [ready,setReady]=useState(false),[failed,setFailed]=useState(false)
  const hoverAreaId=!isolatedAreaId && onAreaSelect && document.areas.some(a=>a.id===hovered) ? hovered : null
  const equipmentMesh = useMemo(() => lazyPlanLayer(() => {
    const farm = wholeFarmSceneMesh(source, maps)
    return isolatedAreaId ? isolateFarmArea(farm, isolatedAreaId) : farm
  }), [source, maps, isolatedAreaId])
  const mesh=useMemo(()=>{
    if (!floorMode) return equipmentMesh()
    const room = farmFloorMesh(document)
    if (farmHeatmap) return textureFarmFloors(room, id => farmHeatmap.areas.get(id)?.region)
    const area = document.areas[0]
    if (!floorHeatmap || !area) return room
    const bounds = zoneBounds(area)
    return textureFarmFloor(room, planToScene(bounds.minX,bounds.minY,0,source.dimensions),floorHeatmap.widthM,floorHeatmap.lengthM)
  },[equipmentMesh,floorMode,farmHeatmap,floorHeatmap,document,source.dimensions])
  const emphasis=farmSceneEmphasis(hoverAreaId,!!comparison,selectedAreaId)
  const highlight = floorMode ? null : emphasis.areaId, opacity = floorMode ? 1 : emphasis.opacity
  const geometry=useMemo(()=>highlightFarmArea(mesh,highlight,!!comparison),[mesh,highlight,comparison])
  const field=useMemo(()=>({...emptyVolume,floorRaster:floorMode ? farmHeatmap?.image ?? floorHeatmap?.image : undefined,surfaces:geometry.surfaces,surfaceOpacity:opacity}),[geometry,opacity,floorMode,floorHeatmap,farmHeatmap])
  const dimensions=useMemo(()=>siteDimensions(plan),[plan])
  const host=useRef<HTMLDivElement>(null),scene=useRef<LivingScene|null>(null)
  const [ownMemory]=useState<FarmSceneMemory>(()=>new Map()),memory=cameraMemory || ownMemory
  const cameraAreaId=isolatedAreaId || (comparison ? null : selectedAreaId)
  const viewKey=(floorMode ? 'heatmap:' : '') + farmViewKey(cameraAreaId)
  const latest=useRef({plan,mesh,geometry,field,cameraAreaId,viewKey,floorMode,comparing:!!comparison})
  const autoFrame=useRef(true)
  const orbitPivot=useRef<Vec3|null>(null)
  const suppressLabelClick=useRef(false)
  const projection=useRef<{matrix:Float32Array;width:number;height:number}|null>(null)
  const sensorElements = useRef(new Map<string, HTMLDivElement>())
  const redrawLines = useRef<DrawFloorLines | null>(null)
  const registerLines = useCallback((draw: DrawFloorLines | null) => {
    redrawLines.current = draw
    if (draw && projection.current) draw(projection.current)
  }, [])
  const lineRooms = useMemo((): FloorLineRoom[] => document.areas.flatMap(area => {
    const tile = farmHeatmap?.areas.get(area.id)
    if (tile) return [{ area, lengthM: tile.region.lengthM, lines: tile.lines }]
    return isolatedAreaId === area.id && floorHeatmap ? [{ area, lengthM: floorHeatmap.lengthM, lines: floorHeatmap.lines }] : []
  }), [document.areas, farmHeatmap, floorHeatmap, isolatedAreaId])
  const polygons=useRef(new Map<string,SVGPolygonElement>()),labels=useRef(new Map<string,HTMLButtonElement>())
  const down=useRef<{x:number;y:number;id:number;moved:boolean;areaId?:string}|null>(null)
  const fitView = useCallback(() => {
    if (!scene.current || !host.current) return
    const current = latest.current
    const viewport = {width: host.current.clientWidth, height: host.current.clientHeight}
    const view = current.floorMode ? farmHeatmapCamera(current.plan, viewport)
      : current.comparing ? farmOverviewCamera(current.plan, viewport, current.mesh.vertices) : null
    if (view) scene.current.restoreCamera(view)
    else focusArea(scene.current, current.plan, current.cameraAreaId)
  }, [])
  const saveView = useCallback(() => {
    if (!scene.current) return
    const current = latest.current
    rememberFarmScene(memory, current.viewKey, scene.current, siteDimensions(current.plan))
    if (current.floorMode && cameraScope) {
      const {zoom, mapOffset} = scene.current.getCamera()
      if (mapOffset) writeHeatmapViewport(heatmapViewportKey(cameraScope, current.viewKey), {zoom, mapOffset})
    }
  }, [memory, cameraScope])
  const restoreView = useCallback(() => {
    if (!scene.current) return
    const current = latest.current
    autoFrame.current = !restoreFarmScene(memory, current.viewKey, scene.current, siteDimensions(current.plan))
    if (!autoFrame.current) return
    fitView()
    if (current.floorMode && cameraScope) {
      const saved = readHeatmapViewport(heatmapViewportKey(cameraScope, current.viewKey))
      if (saved) {
        scene.current.restoreCamera({...scene.current.getCamera(), ...saved})
        autoFrame.current = false
      }
    }
  }, [memory, cameraScope, fitView])
  useEffect(()=>{
    const previous=siteDimensions(latest.current.plan),changedView=latest.current.viewKey!==viewKey
    if(changedView)saveView()
    // Growing storage bounds changes the scene origin; keep the camera attached to the same space.
    if(previous.widthM!==dimensions.widthM || previous.lengthM!==dimensions.lengthM)scene.current?.shiftOrigin([(previous.widthM-dimensions.widthM)/2,0,(dimensions.lengthM-previous.lengthM)/2])
    latest.current={plan,mesh,geometry,field,cameraAreaId,viewKey,floorMode,comparing:!!comparison}
    scene.current?.update(geometry.vertices,Math.max(dimensions.widthM,dimensions.lengthM),field)
    scene.current?.setPresentation('points')
    if(scene.current && changedView){
      restoreView()
      const room=!comparison && plan.zones.find(zone=>zone.id===cameraAreaId)
      if(room)scene.current.centerOn(farmPivot(plan,room))
    }
  },[plan,mesh,geometry,field,dimensions,cameraAreaId,viewKey,floorMode,saveView,restoreView,comparison])
  useEffect(()=>{
    if(!host.current)return
    let cancelled=false
    const element=host.current
    const frame=()=>{
      if(!autoFrame.current || !latest.current.comparing || !scene.current)return
      fitView()
    }
    const observer=new ResizeObserver(frame)
    observer.observe(element)
    createLivingScene(host.current,(matrix,width,height,zoom)=>{
      setZoomPercent(Math.round(100 / zoom))
      projection.current={matrix,width,height}
      redrawLines.current?.(projection.current)
      const current=latest.current.plan,d=siteDimensions(current)
      const perimeterHeight = latest.current.floorMode ? FARM_FLOOR_HEIGHT_M : outlineHeightM
      const sensorPositions = projectFloorSensors(sensorElements.current, matrix, width, height, d)
      for(const zone of current.zones){
        const outline = zone.polygon.map(p => project(planToScene(p.xM, p.yM, perimeterHeight, d), matrix, width, height))
        polygons.current.get(zone.id)?.setAttribute('points', outline.map(p => `${p.x},${p.y}`).join(' '))
        const button=labels.current.get(zone.id)
        if(button){
          if (button.hasAttribute('data-heatmap-area')) {
            const anchor = project(planToScene(zone.label.xM, zone.label.yM, perimeterHeight, d), matrix, width, height)
            const halfWidth = labelSpace(anchor, outline, false)
            const halfHeight = labelSpace(anchor, outline, true)
            const vertical = halfWidth < 45 && halfHeight > halfWidth * 1.6
            const half = vertical ? halfHeight : halfWidth
            button.dataset.compact = String(vertical || half < 55 || halfHeight < 18)
            button.style.maxWidth = Math.max(12, Math.min(200, 2 * half - 6)) + 'px'
            const sensors = sensorPositions.get(zone.id) || []
            const axis = vertical ? {x:anchor.y, y:anchor.x} : anchor
            const along = chooseLabelX(axis, half - 3, button.offsetWidth, button.offsetHeight,
              vertical ? sensors.map(p => ({x:p.y, y:p.x})) : sensors) ?? axis.x
            button.style.transform = `translate(${vertical ? anchor.x : along}px,${vertical ? along : anchor.y}px) translate(-50%,-50%) rotate(${vertical ? -90 : 0}deg)`
            button.style.visibility = anchor.visible ? 'visible' : 'hidden'
            continue
          }
          button.style.removeProperty('max-width')
          const edge=zone.polygon.map((a,i)=>({xM:(a.xM+zone.polygon[(i+1)%zone.polygon.length].xM)/2,yM:(a.yM+zone.polygon[(i+1)%zone.polygon.length].yM)/2})).sort((a,b)=>a.yM-b.yM)[0]
          const comparing=latest.current.comparing,p=project(planToScene(comparing ? edge.xM : zone.label.xM,comparing ? edge.yM : zone.label.yM,comparing ? .3 : zone.kind==='greenhouse' ? zone.height+.3 : .9,d),matrix,width,height)
          let x=p.x,y=p.y
          if(comparing){
            const w=button.offsetWidth,h=button.offsetHeight
            x=Math.max(w/2+6,Math.min(width-w/2-6,x))
            y=Math.max(h/2+6,Math.min(height-h/2-6,p.y))
          }
          button.style.transform=`translate(${x}px,${y}px) translate(-50%,-50%)`;button.style.visibility=p.visible ? 'visible' : 'hidden'
        }
      }
    },()=>{if(!cancelled)setFailed(true)},{
      surfacesOnly:true,animateIntro:false,elevation:.85,zoom:1.05,
      orbitPivot: ()=>orbitPivot.current,
      mapZoom: { fixedPlan: () => latest.current.floorMode, wholeFarmMesh: () => latest.current.cameraAreaId ? undefined : latest.current.mesh.vertices },
    }).then(renderer=>{
      if(cancelled){renderer.dispose();return}
      scene.current=renderer
      const current=latest.current,d=siteDimensions(current.plan)
      renderer.update(current.geometry.vertices,Math.max(d.widthM,d.lengthM),current.field)
      renderer.setPresentation('points')
      restoreView()
      setReady(true)
    }).catch(()=>{if(!cancelled)setFailed(true)})
    window.addEventListener('pagehide',saveView)
    return ()=>{cancelled=true;window.removeEventListener('pagehide',saveView);observer.disconnect();if(scene.current){saveView();scene.current.dispose();scene.current=null}}
  },[fitView,saveView,restoreView])
  const hit=(event:ReactPointerEvent<HTMLDivElement>)=>{
    if(!projection.current || !host.current)return null
    const rect=host.current.getBoundingClientRect(),view=projection.current
    const point=pickSitePoint(event.clientX-rect.left,event.clientY-rect.top,view.width,view.height,view.matrix,dimensions)
    return point ? plan.zones.toReversed().find(z=>z.areaId && areas.some(a=>a.id===z.areaId) && pointInPolygon(point,z.polygon)) || null : null
  }
  const select=(id?:string)=>{if(id && onAreaSelect){setHovered(null);onAreaSelect(id)}}
  const interactive=(event:ReactPointerEvent<HTMLDivElement>)=>(event.target as Element).closest('button, .nc-farm-camera')
  const pointerDown=(event:ReactPointerEvent<HTMLDivElement>)=>{
    if(event.button!==0 || !event.isPrimary)return
    const control=interactive(event)
    if(control && !control.hasAttribute('data-orbit-area'))return
    const zone=control ? plan.zones.find(z=>z.id===control.getAttribute('data-orbit-area')) : hit(event)
    down.current={x:event.clientX,y:event.clientY,id:event.pointerId,moved:false,areaId:zone?.areaId ?? undefined}
    suppressLabelClick.current=false
    setHovered(zone?.id || null)
    orbitPivot.current=null
    if(!plan.zones.length)return
    autoFrame.current=false
    if(!floorMode)orbitPivot.current=farmPivot(plan,zone)
  }
  const hover=(id:string|null)=>{if(!down.current)setHovered(id)}
  return <div className="nc-farm-scene-shell" data-overview-heatmap-settled={monitoringActive && comparison && (ready || failed) && Object.values(comparison).every(summary=>summary.state!=='loading') ? 'true' : undefined}>
    <div className="nc-farm-scene" ref={host} role="group" aria-label={floorMode && !isolatedAreaId ? (lt ? 'Viso ūkio šilumos žemėlapis' : 'Whole farm heatmap') : floorMode ? lt ? 'Zonos šilumos žemėlapis' : 'Area heatmap' : isolatedAreaId ? lt ? 'Pasirinktos Area 3D vaizdas.' : 'Selected Area 3D view.' : lt ? 'Bendras 3D ūkio planas. Pasirinkite zoną.' : 'Farm 3D plan. Select an Area.'} data-hovered={!!hoverAreaId} data-comparing={!!comparison} data-selected-area={!!comparison && !!selectedAreaId} data-isolated-area={isolatedAreaId || undefined} data-room-layer={isolatedAreaId || farmHeatmap ? floorMode ? 'heatmap' : 'equipment' : undefined} data-floor-ready={floorMode && (floorHeatmap?.hasHeatmap || (farmHeatmap && [...farmHeatmap.areas.values()].some(tile => tile.hasHeatmap))) || undefined}
      onWheelCapture={event=>{if(floorMode || event.altKey)autoFrame.current=false}}
      onPointerDownCapture={pointerDown}
      onPointerMove={event=>{const start=down.current;if(start && (start.id!==event.pointerId || Math.hypot(event.clientX-start.x,event.clientY-start.y)>6)){start.moved=true;autoFrame.current=false}if(event.buttons || interactive(event))return;setHovered(hit(event)?.id || null)}}
      onPointerLeave={()=>hover(null)} onPointerCancel={()=>{down.current=null;setHovered(null)}} onLostPointerCapture={event=>{if(down.current?.id===event.pointerId){down.current=null;setHovered(null)}}}
      onPointerUp={event=>{
        const start=down.current
        if(!start || start.id!==event.pointerId)return
        down.current=null
        const dragged=start.moved || Math.hypot(event.clientX-start.x,event.clientY-start.y)>6
        suppressLabelClick.current=dragged
        if(dragged){setHovered(hit(event)?.id || null);return}
        if(!interactive(event))select(start.areaId)
      }}>
      {floorMode && lineRooms.length>0 && <FloorLineOverlay rooms={lineRooms} dimensions={source.dimensions} onReady={registerLines} />}
      <svg className="nc-farm-zone-outlines" data-floor-perimeter={floorMode || undefined} aria-hidden="true">{plan.zones.map(zone=><polygon key={zone.id} data-map-area={farmHeatmap ? zone.areaId : undefined} data-thermal={farmHeatmap?.areas.get(zone.areaId || '')?.hasHeatmap} data-active={floorMode ? zone.id===hoverAreaId : zone.id===emphasis.areaId} ref={el=>{if(el)polygons.current.set(zone.id,el);else polygons.current.delete(zone.id)}} />)}</svg>
      {floorMode && floorHeatmap && document.areas[0] && <FloorSensorMarkers areaId={document.areas[0].id} floor={floorHeatmap} origin={zoneBounds(document.areas[0])} elements={sensorElements} />}
      {farmHeatmap && document.areas.map(area => {
        const tile = farmHeatmap.areas.get(area.id)
        return tile && <FloorSensorMarkers key={area.id} areaId={area.id} floor={tile} origin={zoneBounds(area)} elements={sensorElements} />
      })}
      {!isolatedAreaId && plan.zones.map(zone=>{
        const area=areas.find(a=>a.id===zone.areaId),name=area?.name || zone.name
        const tile = farmHeatmap?.areas.get(zone.id)
        return <button type="button" key={zone.id} className="nc-farm-zone-label" data-orbit-area={zone.id} data-heatmap-area={tile ? zone.id : undefined} aria-label={tile ? name + ' · ' + tile.caption : undefined} title={tile ? name + ' · ' + tile.caption : area ? name : `${name} · ${lt ? 'Neišsaugota' : 'Unsaved'}`} ref={el=>{if(el)labels.current.set(zone.id,el);else labels.current.delete(zone.id)}} disabled={!area || !onAreaSelect} data-hovered={zone.id===hoverAreaId} data-muted={!comparison && !!hoverAreaId && zone.id!==hoverAreaId} data-selected={zone.id===selectedAreaId} aria-pressed={selectedAreaId===undefined ? undefined : zone.id===selectedAreaId} onPointerEnter={()=>hover(zone.id)} onPointerLeave={()=>hover(null)} onFocus={()=>hover(zone.id)} onBlur={()=>hover(null)} onClick={event=>{if(!event.detail || !suppressLabelClick.current)select(area?.id)}}><span>{name}</span>{tile && <small>{tile.caption}</small>}</button>
      })}
      <div className="nc-farm-camera" role="group" aria-label={lt ? 'Žemėlapio valdymas' : 'Map controls'} onPointerEnter={() => hover(null)}>
        <button type="button" aria-label={lt ? 'Priartinti' : 'Zoom in'} title={lt ? 'Priartinti' : 'Zoom in'}
          disabled={!ready || failed} onClick={() => { autoFrame.current = false; scene.current?.zoom(.85) }}>+</button>
        <input type="range" className="nc-farm-zoom-slider" aria-orientation="vertical"
          aria-label={lt ? 'Žemėlapio mastelis' : 'Map zoom'} aria-valuetext={zoomPercent + '%'}
          title={(lt ? 'Žemėlapio mastelis' : 'Map zoom') + ' · ' + zoomPercent + '%'}
          min={Math.round(100 / sceneZoomLimits.farthest)} max={Math.round(100 / sceneZoomLimits.nearest)}
          value={zoomPercent} disabled={!ready || failed}
          onChange={event => {
            const percent = event.currentTarget.valueAsNumber
            autoFrame.current = false
            setZoomPercent(percent)
            scene.current?.setZoom(100 / percent)
          }} />
        <button type="button" aria-label={lt ? 'Atitolinti' : 'Zoom out'} title={lt ? 'Atitolinti' : 'Zoom out'}
          disabled={!ready || failed} onClick={() => { autoFrame.current = false; scene.current?.zoom(1.18) }}>−</button>
        <button type="button" className="nc-fit-camera" aria-label={lt ? 'Sutalpinti vaizdą' : 'Fit view'}
          title={lt ? 'Sutalpinti vaizdą' : 'Fit view'} disabled={!ready || failed} onClick={() => {
            if (!scene.current) return
            scene.current.reset()
            autoFrame.current = true
            fitView()
          }}><i className="fa-solid fa-expand" aria-hidden="true" /></button>
      </div>
      {!plan.buildings.length && ready && <p className="nc-farm-scene-empty">{lt ? 'Pridėkite pirmą Area plano redaktoriuje.' : 'Add the first Area in the plan editor.'}</p>}
      {!ready && !failed && <div className="nc-farm-scene-status" role="status">{lt ? 'Kraunamas ūkio planas…' : 'Loading farm plan…'}</div>}
      {failed && <div className="nc-farm-scene-status" role="status"><p>{lt ? 'Šioje naršyklėje 3D vaizdas nepasiekiamas. Zonas galite pasirinkti sąraše.' : '3D is unavailable in this browser. Select an Area below.'}</p><div>{plan.zones.filter(z=>z.areaId).map(z=><button type="button" key={z.id} onPointerEnter={()=>setHovered(z.id)} onPointerLeave={()=>setHovered(null)} onFocus={()=>setHovered(z.id)} onBlur={()=>setHovered(null)} onClick={()=>select(z.areaId)}>{areas.find(a=>a.id===z.areaId)?.name || z.name}</button>)}</div></div>}
    </div>
    {onAreaSelect && !isolatedAreaId && !comparison && <nav className="nc-farm-zone-list" aria-label={lt ? 'Plano erdvės' : 'Plan Areas'}>{plan.zones.filter(z=>z.areaId && areas.some(a=>a.id===z.areaId)).map(z=><button type="button" key={z.id} onPointerEnter={()=>setHovered(z.id)} onPointerLeave={()=>setHovered(null)} onFocus={()=>setHovered(z.id)} onBlur={()=>setHovered(null)} onClick={()=>select(z.areaId)}>{areas.find(a=>a.id===z.areaId)!.name}<i className="fa-solid fa-arrow-right" /></button>)}</nav>}
  </div>
}
