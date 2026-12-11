import { planToScene, type Vec3 } from '../living-greenhouse/sceneMath'
import { siteDimensions, zoneBounds, type SitePlan } from '../living-greenhouse/siteDemoModel'
import { fitSceneCamera } from '../living-greenhouse/sceneFraming'

/** Frame the actual farm envelope, with its long side across the available viewport. */
export function farmOverviewCamera(plan: SitePlan, viewport: { width: number; height: number }, vertices?: Float32Array) {
  const dimensions = siteDimensions(plan)
  const points: Vec3[] = []
  if (vertices?.length) for (let i = 0; i < vertices.length; i += 6) points.push([vertices[i], vertices[i + 1], vertices[i + 2]])
  else for (const zone of plan.zones) for (const p of zone.polygon) points.push(planToScene(p.xM, p.yM, 0, dimensions), planToScene(p.xM, p.yM, zone.height, dimensions))
  return fitSceneCamera(points, viewport, { x: 24, y: 24 }, true)
}

export function farmHeatmapCamera(plan: SitePlan, viewport: { width: number; height: number }) {
  if (!plan.zones.length || viewport.width <= 0 || viewport.height <= 0) return null
  const bounds = zoneBounds({polygon: plan.zones.flatMap(zone => zone.polygon)})
  const target = planToScene((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2, 0, siteDimensions(plan))
  const padding = Math.min(24, Math.min(viewport.width, viewport.height) / 8)
  const metresPerPixel = Math.max(
    (bounds.maxX - bounds.minX) / (viewport.width - 2 * padding),
    (bounds.maxY - bounds.minY) / (viewport.height - 2 * padding),
  )
  return {target, extent: Math.max(1, metresPerPixel * viewport.height), zoom: 1, azimuth: 0, elevation: Math.PI / 2}
}
