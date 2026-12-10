import { describe,expect,it } from 'vitest'
import { rectangle } from '../living-greenhouse/siteDemoModel'
import { objectGeometry } from '../living-greenhouse/objectGeometry'
import { snapObjectToMapWall } from '../greenhouse-map/geometry'
import { emptyFarmPlan } from './farmPlanData'
import { farmEditorMap,newFarmObject } from './farmLayoutData'
import { farmSceneEmphasis,highlightFarmArea,isolateFarmArea,textureFarmFloor,textureFarmFloors,wholeFarmGeometry,wholeFarmSceneMesh } from './farmSceneGeometry'

const contains=(haystack:Float32Array,needle:Float32Array)=>{
  for(let i=0;i<=haystack.length-needle.length;i+=6){
    let match=true
    for(let j=0;j<needle.length;j++)if(haystack[i+j]!==needle[j]){match=false;break}
    if(match)return true
  }
  return false
}
function fixture(){
  const plan={...emptyFarmPlan(),areas:['a','b','c'].map((id,i)=>({id,name:id,kind:'room' as const,height:3,polygon:rectangle(i*4,0,4,4)}))}
  const a=farmEditorMap(plan,'a',{}),b=farmEditorMap(plan,'b',{})
  const table=newFarmObject('growing-table',a,{xM:.25,yM:1}),tank=newFarmObject('ibc-tank',b,{xM:1,yM:1})
  a.objects=[{...table,widthM:3,lengthM:1}];b.objects=[tank]
  return {plan,maps:{a,b}}
}

describe('whole-farm hover presentation',()=>{
  it('renders only the selected area map in heatmap mode and keeps the full shell in equipment mode', () => {
    const {plan,maps} = fixture()
    const farm = wholeFarmSceneMesh(plan,maps)
    const room = isolateFarmArea(farm,'b',true)
    const normal = isolateFarmArea(farm,'b')
    expect(normal.ranges.some(range => range.part === 'equipment')).toBe(true)
    expect(normal.ranges.some(range => range.part === undefined)).toBe(true)
    expect(room.ranges).toHaveLength(1)
    expect(room.ranges[0]).toMatchObject({ areaIds: ['b'], part: 'floor' })
    const origin: [number,number,number] = [4-plan.dimensions.widthM/2,0,plan.dimensions.lengthM/2]
    const textured = textureFarmFloor(room,origin,4,4)
    for (const range of room.ranges) {
      for (let i=range.start;i<range.end;i+=6) {
        expect(textured.vertices[i+3]).toBe(-1)
        expect(textured.vertices[i+4]).toBeCloseTo((room.vertices[i]-origin[0])/4)
        expect(textured.vertices[i+5]).toBeCloseTo(1+(room.vertices[i+2]-origin[2])/4)
        expect(room.vertices[i+3]).toBeGreaterThanOrEqual(0)
      }
    }
  })
  it('maps adjacent rooms into separate texture regions and excludes the 3D geometry', () => {
    const {plan,maps} = fixture()
    const surfaces = isolateFarmArea(wholeFarmSceneMesh(plan,maps), null, true)
    const result = textureFarmFloors(surfaces, id => {
      const index = plan.areas.findIndex(area => area.id === id)
      return { origin: [4 * index - plan.dimensions.widthM / 2, 0, plan.dimensions.lengthM / 2],
        widthM: 4, lengthM: 4, u: index / 3, v: 0, du: 1 / 3, dv: 1 }
    })
    expect(result.ranges.map(range => range.areaIds[0])).toEqual(['a','b','c'])
    for (const [index, range] of result.ranges.entries()) {
      expect(range.part).toBe('floor')
      const u = []
      for (let i = range.start; i < range.end; i += 6) {
        expect(result.vertices[i + 3]).toBe(-1)
        u.push(result.vertices[i + 4])
      }
      expect(Math.min(...u)).toBeCloseTo(index / 3)
      expect(Math.max(...u)).toBeCloseTo((index + 1) / 3)
    }
  })
  it('keeps the farm solid when unselected, then moderately fades neighbours without a colour wash',()=>{
    const {plan,maps}=fixture(),mesh=wholeFarmSceneMesh(plan,maps)
    const idle=highlightFarmArea(mesh,farmSceneEmphasis(null,true).areaId)
    expect(idle.vertices).toBe(mesh.vertices)
    expect(idle.surfaces).toHaveLength(0)
    const hovering=farmSceneEmphasis('b',true,'a'),preview=highlightFarmArea(mesh,hovering.areaId)
    expect(hovering.opacity).toBe(.2)
    const tank=objectGeometry({...maps.b.objects[0],xM:maps.b.objects[0].xM+4},plan.dimensions,3)
    expect(contains(preview.vertices,tank)).toBe(true)
    expect(contains(preview.surfaces,objectGeometry(maps.a.objects[0],plan.dimensions,3))).toBe(true)
    const selected=farmSceneEmphasis(null,true,'a'),focused=highlightFarmArea(mesh,selected.areaId)
    expect(selected.opacity).toBe(.3)
    expect(contains(focused.vertices,objectGeometry(maps.a.objects[0],plan.dimensions,3))).toBe(true)
    expect(contains(focused.surfaces,tank)).toBe(true)
    const editing=farmSceneEmphasis('a',false)
    expect(highlightFarmArea(mesh,editing.areaId).surfaces.length).toBeGreaterThan(0)
  })
  it('subdues only lamps at rest and restores the hovered Area lamps and equipment without changing materials',()=>{
    const {plan,maps}=fixture()
    const lampA={...newFarmObject('lamp',maps.a,{xM:.5,yM:1}),widthM:2,lengthM:.6}
    const lampB={...newFarmObject('lamp',maps.b,{xM:.5,yM:1}),widthM:2,lengthM:.6}
    maps.a.objects.push(lampA);maps.b.objects.push(lampB)
    const snapshot=JSON.stringify({plan,maps}),mesh=wholeFarmSceneMesh(plan,maps),original=new Float32Array(mesh.vertices)
    const lamp=objectGeometry(lampA,plan.dimensions,3),neighbourLamp=objectGeometry({...lampB,xM:lampB.xM+4},plan.dimensions,3)
    const table=objectGeometry(maps.a.objects[0],plan.dimensions,3),tank=objectGeometry({...maps.b.objects[0],xM:maps.b.objects[0].xM+4},plan.dimensions,3)
    const idle=highlightFarmArea(mesh,null,true)
    expect(farmSceneEmphasis(null,true).opacity).toBe(.25)
    expect(contains(idle.surfaces,lamp)).toBe(true);expect(contains(idle.surfaces,neighbourLamp)).toBe(true)
    expect(contains(idle.vertices,lamp)).toBe(false)
    expect(contains(idle.vertices,table)).toBe(true);expect(contains(idle.vertices,tank)).toBe(true)
    const hover=highlightFarmArea(mesh,'a',true)
    expect(contains(hover.vertices,lamp)).toBe(true);expect(contains(hover.vertices,table)).toBe(true)
    expect(contains(hover.surfaces,neighbourLamp)).toBe(true);expect(contains(hover.surfaces,tank)).toBe(true)
    expect(highlightFarmArea(mesh,null,true)).toEqual(idle)
    expect(highlightFarmArea(mesh,null).vertices).toBe(mesh.vertices)
    expect(mesh.vertices).toEqual(original);expect(JSON.stringify({plan,maps})).toBe(snapshot)
  })
  it('tints only Area floors for comparison without changing equipment, positions or stored plans',()=>{
    const {plan,maps}=fixture(),snapshot=JSON.stringify({plan,maps}),original=wholeFarmSceneMesh(plan,maps),tinted=wholeFarmSceneMesh(plan,maps,{a:[.2,.4,.6]})
    expect(tinted.vertices.length).toBe(original.vertices.length)
    for(let i=0;i<original.vertices.length;i+=6)expect([...tinted.vertices.subarray(i,i+3)]).toEqual([...original.vertices.subarray(i,i+3)])
    expect([...tinted.vertices.subarray(3,6)]).toEqual([expect.closeTo(.2),expect.closeTo(.4),expect.closeTo(.6)])
    expect(contains(tinted.vertices,objectGeometry(maps.a.objects[0],plan.dimensions,3))).toBe(true)
    expect(JSON.stringify({plan,maps})).toBe(snapshot)
  })
  it('keeps the hovered Area equipment solid and moves other equipment into the transparent pass',()=>{
    const {plan,maps}=fixture(),mesh=wholeFarmSceneMesh(plan,maps),hover=highlightFarmArea(mesh,'a')
    const table=objectGeometry(maps.a.objects[0],plan.dimensions,3)
    const tank=objectGeometry({...maps.b.objects[0],xM:maps.b.objects[0].xM+4},plan.dimensions,3)
    expect(contains(hover.vertices,table)).toBe(true)
    expect(contains(hover.surfaces,tank)).toBe(true)
    expect(contains(hover.vertices,tank)).toBe(false)
    expect(contains(hover.surfaces,table)).toBe(false)
    expect(hover.vertices.length+hover.surfaces.length).toBe(mesh.vertices.length)
  })
  it('restores every original vertex when the pointer leaves without changing saved layouts',()=>{
    const {plan,maps}=fixture(),snapshot=JSON.stringify({plan,maps}),mesh=wholeFarmSceneMesh(plan,maps),original=new Float32Array(mesh.vertices)
    highlightFarmArea(mesh,'a');highlightFarmArea(mesh,'b')
    expect(highlightFarmArea(mesh,null).vertices).toBe(mesh.vertices)
    expect(highlightFarmArea(mesh,null).surfaces).toHaveLength(0)
    expect(highlightFarmArea(mesh,'deleted-area').vertices).toBe(mesh.vertices)
    expect(mesh.vertices).toEqual(original)
    expect(mesh.vertices).toEqual(wholeFarmGeometry(plan,maps))
    expect(JSON.stringify({plan,maps})).toBe(snapshot)
  })
  it('isolates a room with its shared door while removing neighbouring rooms and equipment',()=>{
    const {plan,maps}=fixture(),door=snapObjectToMapWall(newFarmObject('door',maps.a,{xM:3.8,yM:2}),maps.a,1)
    maps.a.objects.push(door)
    const mesh=wholeFarmSceneMesh(plan,maps),isolated=isolateFarmArea(mesh,'b')
    const sharedDoor=objectGeometry(door,plan.dimensions,3)
    const neighbourTable=objectGeometry(maps.a.objects[0],plan.dimensions,3)
    const ownTank=objectGeometry({...maps.b.objects[0],xM:maps.b.objects[0].xM+4},plan.dimensions,3)
    expect(contains(isolated.vertices,sharedDoor)).toBe(true)
    expect(contains(isolated.vertices,ownTank)).toBe(true)
    expect(contains(isolated.vertices,neighbourTable)).toBe(false)
    expect(isolated.vertices.length).toBeLessThan(mesh.vertices.length)
    expect(isolated.ranges.every(range=>range.areaIds.includes('b'))).toBe(true)
    expect(isolated.ranges[0].start).toBe(0)
    expect(isolated.ranges.at(-1)!.end).toBe(isolated.vertices.length)
    expect(highlightFarmArea(isolated,'b',true).surfaces).toHaveLength(0)
    expect(isolateFarmArea(mesh,'removed').vertices).toHaveLength(0)
  })
  it('keeps a shared door solid from either adjacent Area, but fades it for a different room',()=>{
    const {plan,maps}=fixture(),door=snapObjectToMapWall(newFarmObject('door',maps.a,{xM:3.8,yM:2}),maps.a,1)
    maps.a.objects.push(door)
    const mesh=wholeFarmSceneMesh(plan,maps),model=objectGeometry(door,plan.dimensions,3)
    expect(contains(highlightFarmArea(mesh,'a').vertices,model)).toBe(true)
    expect(contains(highlightFarmArea(mesh,'b').vertices,model)).toBe(true)
    expect(contains(highlightFarmArea(mesh,'c').surfaces,model)).toBe(true)
  })
})
