type Viewport = { zoom: number; mapOffset: [number, number] }

export function heatmapViewportKey(scope: string, view: string) {
  return 'neurocrop.heatmap.camera.v1:' + JSON.stringify([scope, view])
}

export function readHeatmapViewport(key: string): Viewport | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (saved && Number.isFinite(saved.zoom) && saved.zoom > 0 && Array.isArray(saved.mapOffset)
      && saved.mapOffset.length === 2 && saved.mapOffset.every(Number.isFinite)) return saved
  } catch { /* Start with the fitted plan. */ }
  return null
}

export function writeHeatmapViewport(key: string, view: Viewport) {
  try { sessionStorage.setItem(key, JSON.stringify(view)) } catch { /* Navigation still works in memory. */ }
}
