import { objectInsideOutline } from '../../../backend/area-map-outline.js'
import { siteGeometry } from './siteDemoGeometry'
import { heatmapColorAt, type HeatmapColorMode } from '../greenhouse-map/heatmap/heatmapColorScale'
import { METRICS } from '../greenhouse-map/model'
import { getStableScale } from '../greenhouse-map/heatmap/heatmapMetrics'
import type { GreenhouseMap, MetricKey } from '../greenhouse-map/model'
import { measuredSensors, spatialClimateMetrics } from './livingData'
import type { Vec3 } from './sceneMath'
import type { LivingView } from './spatialEvidence'
import { createVolumeGrid } from './volumeGrid'
import { climateContours, type ClimateContour } from './climateContours'
import { areaWallSurfaces,equipmentMountCeiling } from './wallSurfaces'
import { objectGeometry } from './objectGeometry'

type Color = [number, number, number]
export type VolumeField = { floorRaster?: ImageData; width: number; height: number; layers: number; pixels: Uint8Array; bounds: Vec3; levels: number[]; contours: ClimateContour[]; palette?: Float32Array; roofSlope?: number; surfaces?: Float32Array; surfaceOpacity?: number; slicePlane?: [number, number, number, number] }
export function climateColor(value: number, min: number, max: number): Color {
  const stops: Color[] = [[.10, .42, .90], [.06, .78, .86], [.89, .89, .45], [1, .57, .18], [.94, .22, .25]]
  const t = Math.max(0, Math.min(.99999, (value - min) / (max - min || 1))) * 4
  const i = Math.floor(t)
  return stops[i].map((c, j) => c + (stops[i + 1][j] - c) * (t - i)) as Color
}

export function sceneGeometry(map: GreenhouseMap, metric: MetricKey, at: number, scaleOverride?: { min: number; max: number }, options: {view:LivingView; attentionIds?:Set<string>;topography?:boolean;schematic?:boolean;colorMode?:HeatmapColorMode;soilEcDepthCm?:number} = {view:'volume'}) {
  const data: number[] = []
  const w = map.dimensions.widthM, l = map.dimensions.lengthM, size = Math.max(w, l)
  const sensors = measuredSensors(map, metric, at, options.soilEcDepthCm)
  const polygonal=map.shape.type==='polygon'
  const roofSlope=options.schematic || (polygonal && map.farmPlanGeometry?.kind!=='greenhouse') ? 0 : .32
  // An illustrative roof must not cut off a Node whose measured height is known.
  // A configured greenhouse height remains authoritative.
  const nodeEnvelope = sensors.reduce((height,s)=>s.heightM===null ? height : Math.max(height,(s.heightM+.3)/(1-roofSlope*Math.min(1,Math.abs(s.object.yM+s.object.lengthM/2-l/2)/(l/2)))),0)
  const h = map.dimensions.heightM || Math.max(Math.min(5, Math.max(2.5, size * .17)),nodeEnvelope)
  const white: Color = [.39, .55, .50], steel: Color = [.25, .37, .34]
  const triangle = (a: Vec3, b: Vec3, c: Vec3, color: Color, shade = 1) => {
    for (const p of [a, b, c]) data.push(...p, ...color.map(n => n * shade))
  }
  const quad = (a: Vec3, b: Vec3, c: Vec3, d: Vec3, color: Color, shade = 1) => { triangle(a, b, c, color, shade); triangle(a, c, d, color, shade) }
  const box = (cx: number, cy: number, cz: number, bw: number, bh: number, bl: number, color: Color, rotation = 0) => {
    const cs = Math.cos(rotation), sn = Math.sin(rotation)
    const p = (x: number, y: number, z: number): Vec3 => [cx + x * cs - z * sn, cy + y, cz + x * sn + z * cs]
    const a = bw / 2, b = bh / 2, c = bl / 2
    quad(p(-a,b,-c),p(a,b,-c),p(a,b,c),p(-a,b,c),color)
    quad(p(-a,-b,c),p(a,-b,c),p(a,b,c),p(-a,b,c),color,.68)
    quad(p(a,-b,-c),p(-a,-b,-c),p(-a,b,-c),p(a,b,-c),color,.82)
    quad(p(-a,-b,-c),p(-a,-b,c),p(-a,b,c),p(-a,b,-c),color,.6)
    quad(p(a,-b,c),p(a,-b,-c),p(a,b,-c),p(a,b,c),color,.78)
  }
  const beam = (a: Vec3, b: Vec3, r: number, color: Color) => {
    const d = b.map((v, i) => v - a[i]) as Vec3
    const len = Math.hypot(...d)
    const u: Vec3 = Math.abs(d[1]) > len * .95 ? [r,0,0] : [-d[2] / Math.hypot(d[0],d[2]) * r,0,d[0] / Math.hypot(d[0],d[2]) * r]
    const v: Vec3 = [(d[1]*u[2]-d[2]*u[1])/len,(d[2]*u[0]-d[0]*u[2])/len,(d[0]*u[1]-d[1]*u[0])/len]
    const p = (o: Vec3, s: number, t: number): Vec3 => o.map((n,i) => n + u[i]*s + v[i]*t) as Vec3
    quad(p(a,-1,-1),p(a,1,-1),p(b,1,-1),p(b,-1,-1),color,.8)
    quad(p(a,1,-1),p(a,1,1),p(b,1,1),p(b,1,-1),color)
    quad(p(a,1,1),p(a,-1,1),p(b,-1,1),p(b,1,1),color,.68)
    quad(p(a,-1,1),p(a,-1,-1),p(b,-1,-1),p(b,-1,1),color,.85)
  }
  if(map.shape.type==='polygon'){
    const shell=siteGeometry(null,'temperature',{version:1,dimensions:map.dimensions,rooms:[],zones:[],buildings:[{id:'area',name:map.name,height:h,greenhouse:map.farmPlanGeometry?.kind==='greenhouse',open:map.farmPlanGeometry?.kind==='zone',polygon:map.shape.points}]},{illustrateEquipment:false,showGround:false})
    for(const value of shell)data.push(value)
  }else{
  // Floating architectural plinth and recessed floor grid.
  box(0,options.schematic ? -.12 : -.30,0,w + (options.schematic ? .35 : .8),options.schematic ? .18 : .5,l + (options.schematic ? .35 : .8),options.schematic ? [.79,.83,.78] : [.73,.79,.73])
  box(0,-.04,0,w,.06,l,[.84,.87,.82])
  const step = Math.max(1, Math.ceil(size / 35))
  for (let x = 0; x <= w; x += step) box(x-w/2,0,0,.012,.012,l,[.76,.81,.75])
  for (let z = 0; z <= l; z += step) box(0,0,z-l/2,w,.012,.012,[.76,.81,.75])
  }
  for(const value of areaWallSurfaces(map,h,roofSlope,true))data.push(value)
  const values = sensors.flatMap(s => s.value === null ? [] : [s.value])
  const stableScale = scaleOverride || getStableScale(values, metric)
  const observedRange: [number, number] = values.length ? [Math.min(...values), Math.max(...values)] : [stableScale.min, stableScale.max]
  // Preserve subtle contrasts instead of quantizing a narrow measured range
  // into one atlas value inside a much wider absolute scale.
  const scale = options.colorMode === 'contrast' && observedRange[0] < observedRange[1]
    ? { min: observedRange[0], max: observedRange[1] } : stableScale
  const palette = new Float32Array(Array.from({length:33}, (_,i) => {
    const value = scale.min + (scale.max - scale.min) * i / 32
    const color = options.colorMode ? heatmapColorAt(value, METRICS[metric], observedRange, options.colorMode).map(v=>v/255) : climateColor(value,scale.min,scale.max)
    return [...color, 1]
  }).flat())
  const grid = createVolumeGrid(map, options.view==='volume' && spatialClimateMetrics.has(metric) ? sensors : [], h, roofSlope)
  // Layers are stored in a 2D atlas for identical WebGPU and WebGL rendering.
  const pixels = new Uint8Array(grid.width*grid.depth*grid.layers*4)
  for(let i=0;i<grid.values.length;i++) {
    if(!grid.mask[i])continue
    const normalized=Math.max(0,Math.min(1,(grid.values[i]-scale.min)/(scale.max-scale.min || 1)))
    if(options.topography){
      const scalar=Math.round(normalized*65535)
      pixels.set([scalar>>8,scalar&255,Math.round(grid.confidence[i]*255),255],i*4)
    }else pixels.set([Math.round(normalized*255),Math.round(grid.confidence[i]*255),grid.extrapolated[i]*255,255],i*4)
  }
  // Show actual measured levels automatically, never a user-selected height.
  const heights=sensors.filter(s=>s.value!==null && s.heightM!==null && s.heightM<=h).map(s=>s.heightM!).sort((a,b)=>a-b)
  const levels=heights.filter((height,i)=>!i || height-heights[i-1]>.15)
  const shownLevels=levels.length<=8 ? levels : Array.from({length:8},(_,i)=>levels[Math.round(i*(levels.length-1)/7)])
  const volume: VolumeField = {width:grid.width,height:grid.depth,layers:grid.layers,pixels,palette,bounds:[w,l,h],roofSlope,levels:shownLevels,contours:options.topography ? climateContours(grid,[w,l,h],scale) : []}
  // All saved equipment types share the same detailed mesh library in live and demo views.
  const visibleLayers = new Set(map.layers.filter(layer => layer.visible).map(layer => layer.id))
  for (const object of map.objects) {
    if (!object.visible || !visibleLayers.has(object.layerId) || (polygonal && !objectInsideOutline(object,map))) continue
    const mesh = objectGeometry(object, map.dimensions, h, equipmentMountCeiling(object,map.dimensions,h,roofSlope))
    // Avoid argument-count limits on large layouts.
    for (const value of mesh) data.push(value)
  }
  if(!polygonal){
  if(options.schematic){
    // A generic room boundary, not an invented architectural greenhouse roof.
    const line:Color=[.72,.77,.71],r=.008
    for(const z of [-l/2,l/2]){
      beam([-w/2,h,z],[w/2,h,z],r,line)
    }
    for(const x of [-w/2,w/2]){
      beam([x,h,-l/2],[x,h,l/2],r,line)
      for(const z of [-l/2,l/2])beam([x,0,z],[x,h,z],r*.65,line)
    }
    const axis:Vec3=[-w/2-.35,0,l/2]
    beam(axis,[axis[0],h,axis[2]],r,[.42,.52,.45])
    for(let y=0;y<=h;y++)beam([axis[0]-.07,y,axis[2]],[axis[0]+.07,y,axis[2]],r,[.42,.52,.45])
  }else{
  const eave = h*.68, r = Math.max(.015, Math.min(.04,size*.0015))
  const frames = Math.min(14,Math.max(3,Math.ceil(w/3)))
  for (let i=0;i<=frames;i++) {
    const x=-w/2+w*i/frames
    for (const z of [-l/2,l/2]) beam([x,.01,z],[x,eave,z],r,white)
    beam([x,eave,-l/2],[x,h,0],r,white); beam([x,h,0],[x,eave,l/2],r,white)
    if (i===0 || i===frames) beam([x,eave,-l/2],[x,eave,l/2],r*.6,steel)
  }
  for (const [y,z] of [[eave,-l/2],[h,0],[eave,l/2],[eave+(h-eave)*.5,-l/4],[eave+(h-eave)*.5,l/4]]) beam([-w/2,y,z],[w/2,y,z],r*.7,white)
  }
  }
  return { vertices: new Float32Array(data), volume, sensors, scale, height: h, volumeReady: grid.mask.some(Boolean), knownHeights: grid.knownCount, heightRange: grid.heightRange, coverage: grid.mask.filter(Boolean).length / Math.max(1,grid.mask.length), modeledFraction:grid.extrapolated.filter(Boolean).length/Math.max(1,grid.mask.filter(Boolean).length) }
}
