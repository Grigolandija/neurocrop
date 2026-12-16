import type { GreenhouseMap } from './model'
import type { AreaMapNode } from './services/areaMapRepository'

// A saved drawing describes positions. The area's current inventory decides who owns them.
export function savedAreaPositions(map: GreenhouseMap, nodes: AreaMapNode[], areaId: string, keepPlanned = false) {
  const assigned = new Map<string, AreaMapNode>()
  for (const node of nodes) {
    const id = node.devEui?.trim().toLowerCase()
    if (id && (!node.areaId || node.areaId === areaId)) assigned.set(id, node)
  }
  const placed = new Set<string>()
  const objects = map.objects.filter(object => {
    if (object.type !== 'sensor-node') return true
    const id = object.metadata.sensor?.devEui?.trim().toLowerCase()
    if (!id) return keepPlanned && !!object.metadata.plannedSensorPosition
    if (!assigned.has(id) || placed.has(id)) return false
    placed.add(id)
    return true
  })
  return {
    map: { ...map, objects },
    placedNodes: Array.from(placed, id => assigned.get(id)!),
    unplacedNodes: Array.from(assigned).filter(([id]) => !placed.has(id)).map(([,node]) => node),
  }
}
