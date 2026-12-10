import { expect, test, type Page } from '@playwright/test'
import { apiBaseUrl, authenticate } from './support/session'
import { graphicsOptions } from './support/graphics'
import type { FarmPlanDocument } from '../src/features/farm-plan/farmPlanData'
import type { GreenhouseMap } from '../src/features/greenhouse-map/model'

test.use(graphicsOptions)

type SavedFarm = { plan: FarmPlanDocument; revision: number; layouts: { areaId: string; map: GreenhouseMap }[] }
const devEui = '00000000000000c1'

async function get<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(`${apiBaseUrl}${path}`)
  expect(response.ok(), await response.text()).toBe(true)
  return response.json() as Promise<T>
}

async function enterNumber(page: Page, label: string, value: string) {
  const field = page.getByLabel(label, { exact: true })
  await field.fill(value)
  await field.press('Enter')
  await expect(field).toHaveValue(value)
}

test('a grower creates Areas, saves equipment and Node height, reloads, and opens the same layout in Overview', async ({ page }) => {
  test.setTimeout(120000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    localStorage.setItem('neurocrop-interface-language-v1', 'en')
    Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true })
  })
  await authenticate(page, 'tenant-authoring@ci.neurocrop.test')
  const initial = await get<SavedFarm>(page, '/farm-plan')
  // This tenant belongs only to this scenario, including retries. Never alter
  // tenant A/B fixtures used by the other integration and browser tests.
  for (const area of initial.plan.areas || []) {
    const response = await page.request.delete(`${apiBaseUrl}/areas/${area.id}?keepSections=true`)
    expect(response.ok(), await response.text()).toBe(true)
  }
  await page.goto('/farm-plan')
  const editor = page.locator('.nfa-editor')
  const save = editor.locator('.nc-farm-save')
  const properties = page.getByRole('region', { name: 'Area properties', exact: true })
  const object = page.getByRole('region', { name: 'Object properties', exact: true })
  const created: string[] = []
  try {
    await editor.getByTitle('Add Area', { exact: true }).click()
    const newArea = page.getByRole('dialog',{name:'New area'})
    await newArea.getByLabel('Area name').fill('Propagation room')
    await newArea.getByRole('button',{name:'Create and open area'}).click()
    await properties.getByRole('tab', { name: 'Dimensions', exact: true }).click()
    await enterNumber(page, 'Height, m', '4')
    await save.click()
    await expect(save).toHaveText('Saved')
    let farm = await get<SavedFarm>(page, '/farm-plan')
    expect(farm.plan.areas).toHaveLength(1)
    const areaId = farm.plan.areas[0].id
    created.push(areaId)
    expect(farm.plan.areas[0]).toMatchObject({ name: 'Propagation room', height: 4 })

    await editor.getByRole('button', { name: 'Equipment', exact: true }).click()
    await page.getByRole('group', { name: 'Add an object', exact: true }).getByRole('button', { name: 'Growing table', exact: true }).click()
    await editor.locator('svg.nfa-canvas').press('Enter')
    await editor.getByRole('button', { name: 'Properties', exact: true }).click()
    await object.getByLabel('Width m', { exact: true }).fill('2')
    await object.getByLabel('Width m', { exact: true }).press('Enter')
    await object.getByLabel('Length m', { exact: true }).fill('1')
    await object.getByLabel('Length m', { exact: true }).press('Enter')
    await object.getByRole('tab', { name: 'Position', exact: true }).click()
    await object.getByLabel('Rotation °', { exact: true }).fill('90')
    await object.getByLabel('Rotation °', { exact: true }).press('Enter')
    await editor.getByRole('button', { name: 'Copy', exact: true }).click()
    await editor.getByRole('button', { name: 'Paste', exact: true }).click()
    await expect(editor.locator('.nfa-gear [data-type="growing-table"]')).toHaveCount(2)
    await editor.getByRole('button', { name: 'Delete from drawing', exact: true }).click()
    await expect(editor.locator('.nfa-gear [data-type="growing-table"]')).toHaveCount(1)

    await editor.getByRole('button', { name: 'Equipment', exact: true }).click()
    await page.getByRole('group', { name: 'Add an object', exact: true }).getByRole('button', { name: 'Lamp', exact: true }).click()
    await editor.locator('svg.nfa-canvas').press('Enter')
    await editor.getByRole('button', { name: 'Properties', exact: true }).click()
    await object.getByRole('tab', { name: 'Mounting', exact: true }).click()
    await object.getByRole('combobox').selectOption('ceiling')
    await object.getByLabel('Ceiling clearance m', { exact: true }).fill('0.3')
    await object.getByLabel('Ceiling clearance m', { exact: true }).press('Enter')

    await editor.getByRole('button', { name: 'Nodes', exact: true }).click()
    await editor.getByRole('combobox', { name: 'Node filter', exact: true }).selectOption('unassigned')
    await editor.getByRole('button', { name: 'CI Authoring Node — Assign to this Area', exact: true }).click()
    await editor.getByRole('button', { name: 'Assign and place', exact: true }).click()
    await expect(editor.locator('.nfa-node-picker')).toBeVisible()
    const nodeInspector = editor.locator('.nfa-node-inspector')
    const heightField = nodeInspector.getByLabel('Height above floor, m', { exact:true })
    const height = Number(await heightField.inputValue()) === 1.75 ? '1.65' : '1.75'
    await heightField.fill(height)
    await nodeInspector.getByRole('button', { name: 'Save node location', exact: true }).click()
    await expect(nodeInspector.getByRole('status')).toHaveText('Location saved.')
    await expect(heightField).toHaveValue(height)
    await expect(save).toHaveText('Saved')
    farm = await get<SavedFarm>(page, '/farm-plan')
    const layout = farm.layouts.find(layout => layout.areaId === areaId)!.map
    expect(layout.objects.find(item => item.type === 'growing-table')).toMatchObject({ widthM: 2, lengthM: 1, rotationDeg: 90 })
    expect(layout.objects.find(item => item.type === 'lamp')?.metadata.equipmentPlacement).toMatchObject({ mount: 'ceiling', offsetM: .3 })
    expect(layout.objects.find(item => item.type === 'sensor-node')?.metadata.sensor?.devEui).toBe(devEui)
    const nodes = await get<{ nodes: { devEui: string; installationHeightCm: number }[] }>(page, '/nodes')
    expect(nodes.nodes.find(node => node.devEui === devEui)?.installationHeightCm).toBe(Math.round(Number(height)*100))

    await editor.getByTitle('Add Area', { exact: true }).click()
    await newArea.getByLabel('Area name').fill('Second room')
    await newArea.getByRole('button',{name:'Create and open area'}).click()
    await expect(newArea).toBeHidden()
    await expect(save).toHaveText('Saved')
    farm = await get<SavedFarm>(page, '/farm-plan')
    created.push(...farm.plan.areas.filter(area => area.id !== areaId).map(area => area.id))
    expect(farm.plan.areas).toHaveLength(2)
    await page.reload()
    await editor.getByRole('combobox', { name: 'Selected Area', exact: true }).selectOption(areaId)
    await expect(editor.locator('[data-type="growing-table"]')).toHaveCount(1)
    await expect(editor.locator('[data-type="lamp"]')).toHaveCount(1)
    await expect(editor.locator('[data-type="sensor-node"]')).toHaveCount(1)

    await page.goto('/')
    const scene = page.locator('.nc-farm-scene')
    await expect(scene.locator('canvas')).toBeVisible()
    await page.getByRole('combobox', { name: 'Choose an Area to inspect', exact: true }).selectOption(areaId)
    await expect(scene).toHaveAttribute('data-isolated-area', areaId)
    await expect(page.locator('.nc-farm-area-summary')).toContainText('Propagation room')
    await page.getByRole('button', { name: 'Open 2D map', exact: true }).click()
    const layers = page.getByRole('group', {name:'Room view'})
    await expect(layers.getByRole('button', {name:'2D heatmap'})).toHaveAttribute('aria-pressed', 'true')
    await expect(scene).toHaveAttribute('data-room-layer','heatmap')
    const marker = scene.getByRole('button', {name:'CI Authoring Node', exact:true})
    await marker.hover()
    await expect(scene.getByRole('tooltip')).toContainText('CI Authoring Node')
    const loaded = await get<{ map: GreenhouseMap }>(page, `/areas/${areaId}/map`)
    expect(loaded.map.objects.map(item => [item.id, item.xM, item.yM, item.rotationDeg])).toEqual(layout.objects.map(item => [item.id, item.xM, item.yM, item.rotationDeg]))
    await layers.getByRole('button', { name: 'Equipment', exact: true }).click()
    await expect(scene).toHaveAttribute('data-room-layer','equipment')
    await expect(scene).toHaveAttribute('data-isolated-area',areaId)
    await page.getByRole('button', { name: 'Back to whole farm', exact: true }).click()
    await expect(scene).not.toHaveAttribute('data-isolated-area', areaId)
    await page.goto('/farm-plan')
    const download = page.waitForEvent('download')
    await page.getByText('Plan file',{exact:true}).click()
    await page.getByRole('button', {name:'Export plan'}).click()
    const exportedPath = await (await download).path()
    expect(exportedPath).toBeTruthy()
    const dialog = page.getByRole('dialog')
    const file = page.getByLabel('Farm plan file', {exact:true})
    await file.setInputFiles(exportedPath!)
    await expect(dialog.getByRole('radio',{name:'Add areas to the existing plan'})).toBeChecked()
    await dialog.getByRole('button',{name:'Add to plan'}).click()
    await save.click()
    await expect(save).toHaveText('Saved')
    const appended = await get<SavedFarm>(page,'/farm-plan')
    expect(appended.plan.areas).toHaveLength(4)
    created.push(...appended.plan.areas.map(area=>area.id))
    await file.setInputFiles(exportedPath!)
    await dialog.getByRole('radio',{name:'Replace the entire drawing'}).check()
    await dialog.getByRole('button',{name:'Replace drawing'}).click()
    await save.click()
    await expect(save).toHaveText('Saved')
    await page.reload()
    const replaced = await get<SavedFarm>(page,'/farm-plan')
    expect(replaced.plan.areas).toHaveLength(2)
    expect(replaced.plan.areas.every(area=>!created.includes(area.id))).toBe(true)
    expect(replaced.layouts.flatMap(layout=>layout.map.objects.map(object=>object.type))).toContain('growing-table')
    expect(replaced.layouts.flatMap(layout=>layout.map.objects.map(object=>object.type))).not.toContain('sensor-node')
    await page.goto('/nodes')
    const assignment = page.getByRole('combobox',{name:'Change area · CI Authoring Node'})
    await expect(assignment).toHaveValue(areaId)
    const moved = page.waitForResponse(response=>new URL(response.url()).pathname.toLowerCase().endsWith('/nodes/'+devEui) && response.request().method()==='PATCH')
    await assignment.selectOption(replaced.plan.areas[0].id)
    expect((await moved).ok()).toBe(true)
    await page.reload()
    await expect(assignment).toHaveValue(replaced.plan.areas[0].id)
    expect(errors).toEqual([])
  } finally {
    const latest = await get<SavedFarm>(page, '/farm-plan')
    for (const id of new Set([...created, ...(latest.plan.areas || []).map(area => area.id)])) {
      const response = await page.request.delete(`${apiBaseUrl}/areas/${id}?keepSections=true`)
      expect([200, 404]).toContain(response.status())
    }
  }
})
