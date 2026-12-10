import { DEFAULT_HEATMAP_SETTINGS, OBJECT_LIBRARY, type GreenhouseMap, type GreenhouseObject, type ObjectMetadata } from '../greenhouse-map/model'
import { validateMap } from '../greenhouse-map/services/mapRepository'
import { isWallMountedType, snapObjectToMapWall } from '../greenhouse-map/geometry'
import { editableFarmPlan, farmPlanDocument, validateFarmAreaPlan, type FarmPlanDocument } from './farmPlanData'
import { farmEditorMap, invalidFarmEquipmentHeights, invalidFarmObjects, type FarmMaps } from './farmLayoutData'
import { zoneBounds } from '../living-greenhouse/siteDemoModel'

type Layout = Pick<GreenhouseMap, 'gridSizeM' | 'objects' | 'layers' | 'heatmapSettings'>
type PlanFile = { format: 'neurocrop-farm-plan'; version: 1; plan: FarmPlanDocument; layouts: Record<string, Layout> }
export type ImportedFarm = { plan: FarmPlanDocument; maps: FarmMaps }

function fields<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T,K> {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]])) as Pick<T,K>
}

function portableLayout(map: Layout): Layout {
  return {
    gridSizeM: map.gridSizeM,
    heatmapSettings: fields(map.heatmapSettings, [...Object.keys(DEFAULT_HEATMAP_SETTINGS) as (keyof Layout['heatmapSettings'])[], 'manualMin', 'manualMax']),
    layers: map.layers.map(layer => fields(layer, ['id','name','visible','locked','opacity'])),
    objects: map.objects.filter(object => object.type !== 'section-zone' && object.type !== 'sensor-node').map((object, index) => {
      const source = object.metadata || {}
      const metadata: ObjectMetadata = fields(source, ['color','notes'])
      if (source.wallMount) metadata.wallMount = fields(source.wallMount, ['wall','edgeIndex','offsetM'])
      if (source.door) metadata.door = fields(source.door, ['type','heightM'])
      if (source.equipmentPlacement) metadata.equipmentPlacement = fields(source.equipmentPlacement, ['mount','heightM','offsetM'])
      const result: GreenhouseObject = { ...fields(object, ['type','name','xM','yM','widthM','lengthM','rotationDeg','layerId','locked','visible']),
        id: 'object-' + (index + 1), metadata }
      return result
    }),
  }
}

export function exportFarmPlan(source: FarmPlanDocument, maps: FarmMaps): PlanFile {
  const plan = farmPlanDocument(source)
  const layouts: Record<string, Layout> = {}
  plan.areas.forEach((area, index) => {
    const sourceId = area.id
    area.id = 'area-' + (index + 1)
    if (maps[sourceId]) {
      const map = farmEditorMap(source, sourceId, maps)
      // Older drawings stored openings as rectangles, without their contour edge.
      const objects = map.objects.map(o => isWallMountedType(o.type) && !o.metadata.wallMount ? snapObjectToMapWall(o, map) : o)
      layouts[area.id] = portableLayout({...map, objects})
    }
  })
  return { format: 'neurocrop-farm-plan', version: 1, plan, layouts }
}

export function readFarmPlanFile(text: string, lt: boolean): ImportedFarm {
  const invalid = lt ? 'Netinkamas ūkio plano failas.' : 'Invalid farm plan file.'
  const input = JSON.parse(text.replace(/^\uFEFF/, '')) as PlanFile
  if (input?.format !== 'neurocrop-farm-plan' || input.version !== 1 || input.plan?.version !== 2 ||
      !Array.isArray(input.plan.areas) || !input.plan.areas.length || input.plan.areas.length > 80 ||
      !input.layouts || typeof input.layouts !== 'object' || Array.isArray(input.layouts)) throw new Error(invalid)
  const plan = editableFarmPlan(input.plan)
  const ids = new Set(plan.areas.map(area => area.id))
  if (Object.keys(input.layouts).some(id => !ids.has(id))) throw new Error(invalid)
  const maps: FarmMaps = {}
  for (const area of plan.areas) {
    const original = area.id
    area.id = crypto.randomUUID()
    if (!Object.hasOwn(input.layouts, original)) continue
    const layout = input.layouts[original]
    if (!Array.isArray(layout?.objects) || layout.objects.length > 2000 || !Array.isArray(layout.layers) ||
        layout.layers.length > 50 || !layout.heatmapSettings || layout.gridSizeM > 100) throw new Error(invalid)
    const layerIds = new Set(layout.layers.map(layer => layer.id))
    if (layerIds.size !== layout.layers.length || layout.layers.some(l => typeof l.id !== 'string' || !l.id ||
      typeof l.name !== 'string' || typeof l.visible !== 'boolean' || typeof l.locked !== 'boolean' ||
      !Number.isFinite(l.opacity) || l.opacity < 0 || l.opacity > 1)) throw new Error(invalid)
    if (layout.objects.some(o => !OBJECT_LIBRARY.some(entry => entry.type === o.type) || typeof o.name !== 'string' ||
      o.name.length > 200 || typeof o.visible !== 'boolean' || typeof o.locked !== 'boolean' ||
      (o.metadata?.notes != null && typeof o.metadata.notes !== 'string') ||
      (o.metadata?.color != null && typeof o.metadata.color !== 'string'))) throw new Error(invalid)
    for (const object of layout.objects) {
      const placement = object.metadata?.equipmentPlacement
      if (placement && (!['floor','wall','ceiling'].includes(placement.mount) ||
        !Number.isFinite(placement.heightM) || !Number.isFinite(placement.offsetM))) throw new Error(invalid)
    }
    const map = { ...farmEditorMap(plan, area.id, {}), ...portableLayout(layout) }
    for (const object of map.objects) object.id = crypto.randomUUID()
    const result = validateMap(map)
    if (!result.ok) throw new Error(result.error)
    maps[area.id] = result.map
  }
  if (invalidFarmObjects(plan, maps).length || invalidFarmEquipmentHeights(plan, maps).length) throw new Error(invalid)
  return { plan, maps }
}

export function addImportedFarm(current: FarmPlanDocument, imported: FarmPlanDocument): FarmPlanDocument {
  if (!current.areas.length) return imported
  const existing = zoneBounds({polygon: current.areas.flatMap(a => a.polygon)})
  const incoming = zoneBounds({polygon: imported.areas.flatMap(a => a.polygon)})
  let dx = 0, dy = 0
  if (existing.minX < incoming.maxX && existing.maxX > incoming.minX && existing.minY < incoming.maxY && existing.maxY > incoming.minY) {
    dx = existing.maxX + 1 - incoming.minX
    if (incoming.maxX + dx > 10000) { dx = 0; dy = existing.maxY + 1 - incoming.minY }
  }
  const added = imported.areas.map(a => ({ ...a, polygon: a.polygon.map(p => ({xM:p.xM + dx, yM:p.yM + dy})) }))
  const plan = { ...current, dimensions: { widthM: Math.max(current.dimensions.widthM, Math.ceil(incoming.maxX + dx)),
    lengthM: Math.max(current.dimensions.lengthM, Math.ceil(incoming.maxY + dy)) }, areas: [...current.areas, ...added] }
  const error = validateFarmAreaPlan(plan)
  if (error) throw new Error(error)
  return plan
}

