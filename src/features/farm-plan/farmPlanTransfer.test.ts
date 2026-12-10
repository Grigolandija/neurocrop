import {describe, expect, it} from 'vitest'
import {rectangle} from '../living-greenhouse/siteDemoModel'
import {emptyFarmPlan, type FarmPlanDocument} from './farmPlanData'
import {farmEditorMap, newFarmObject} from './farmLayoutData'
import {exportFarmPlan, readFarmPlanFile, addImportedFarm} from './farmPlanTransfer'

const plan: FarmPlanDocument={...emptyFarmPlan(),name:'North farm',areas:[
  {id:'private-area',name:'Room A',height:4,kind:'room',polygon:rectangle(1,2,12,8)}]}
const map=farmEditorMap(plan,'private-area',{})
map.objects=[newFarmObject('fan',map), newFarmObject('sensor-node',map,{xM:2,yM:3},
  {devEui:'0102030405060708',nodeId:'source-id',sectionId:'source-section',status:'online',sensors:[],measurements:{airTemperatureC:18}})]

describe('portable farm drawing',()=>{
  it('copies the equipment and excludes every sensor position',()=>{
    const file=exportFarmPlan(plan,{'private-area':map})
    const json=JSON.stringify(file)
    for(const field of ['private-area','source-id','source-section','0102030405060708','measurements']) expect(json).not.toContain(field)
    const copy=readFarmPlanFile(json,false),area=copy.plan.areas[0],layout=copy.maps[area.id]
    expect(area.id).not.toBe(plan.areas[0].id)
    expect(area.polygon).toEqual(plan.areas[0].polygon)
    expect(layout.objects.map(o=>[o.type,o.xM,o.yM])).toEqual([[map.objects[0].type,map.objects[0].xM,map.objects[0].yM]])
    expect(json).not.toContain('sensor-node')
    expect(map.objects).toHaveLength(2)
    expect(exportFarmPlan(copy.plan,{[area.id]:layout})).toEqual(file)
  })
  it('drops sensor placeholders from previously exported files',()=>{
    const file=exportFarmPlan(plan,{'private-area':map})
    file.layouts['area-1'].objects.push({...map.objects[1],metadata:{plannedSensorPosition:true}})
    const copy=readFarmPlanFile(JSON.stringify(file),false)
    expect(copy.maps[copy.plan.areas[0].id].objects.map(o=>o.type)).toEqual(['fan'])
  })
  it('adds a second copy without deleting or overlapping existing rooms',()=>{
    const copy=readFarmPlanFile(JSON.stringify(exportFarmPlan(plan,{})),false)
    const added=addImportedFarm(plan,copy.plan)
    expect(added.areas[0]).toEqual(plan.areas[0])
    expect(Math.min(...added.areas[1].polygon.map(p=>p.xM))).toBeGreaterThan(13)
    expect(copy.plan.areas[0].polygon).toEqual(plan.areas[0].polygon)
  })
  it('rejects unknown versions and invalid layouts before changing the drawing',()=>{
    const file=exportFarmPlan(plan,{'private-area':map})
    expect(()=>readFarmPlanFile(JSON.stringify({...file, version:2}),false)).toThrow()
    file.layouts['area-1'].objects[0].xM=200
    expect(()=>readFarmPlanFile(JSON.stringify(file),false)).toThrow()
  })
})

