import { expect, test, type Page } from '@playwright/test'

async function setup(page: Page, role = 'owner') {
  const api = 'http://structure.test'
  const now = new Date().toISOString()
  const profilesByArea: Record<string, string | null> = {north:'tomato',south:'cucumber'}
  const areas = [
    { id: 'north', name: 'North greenhouse', kind: 'Greenhouse', location: 'Kaunas', map_enabled: true, map_configured: true },
    { id: 'south', name: 'South greenhouse', kind: 'Greenhouse', location: 'Kaunas' },
    { id: 'trial', name: 'Trial greenhouse', kind: 'Greenhouse', location: 'Vilnius' },
  ]
  const sections = [
    { id: 'tomato', name: 'Tomato zone', areaId: 'north', profileId: 'tomato', reportingCount: 1, lastReceivedAt: now },
    { id: 'cucumber', name: 'Cucumber zone', areaId: 'south', profileId: 'cucumber', reportingCount: 0, lastReceivedAt: new Date(Date.now() - 86400000).toISOString() },
    { id: 'free', name: 'Herbs', areaId: '', profileId: '', reportingCount: 0 },
    { id: 'trial-zone', name: 'Trial zone', areaId: 'trial', profileId: 'missing', reportingCount: 0 },
  ]
  const farmAreas = areas.map((area,index)=>({id:area.id,name:area.name,kind:'room',height:3,polygon:[{xM:index*10,yM:0},{xM:index*10+8,yM:0},{xM:index*10+8,yM:5},{xM:index*10,yM:5}]}))
  let revision=1
  let farmDocument={version:2,name:'Test farm',dimensions:{widthM:50,lengthM:34},areas:farmAreas}
  const nodes = [
    { devEui: '0011223344556677', areaId: 'north', sectionId: 'tomato', name: 'NSN-000001', lastReceivedAt: now, transportStatus: 'live' },
    { devEui: '0011223344556688', areaId: 'south', sectionId: 'cucumber', name: 'NSN-000002', transportStatus: 'offline' },
  ]
  await page.route('**/runtime-config.js*', r => r.fulfill({ contentType: 'application/javascript', body: `window.NEUROCROP_CONFIG={apiBaseUrl:'${api}'};` }))
  await page.route(`${api}/**`, async route => {
    const url=new URL(route.request().url()),path=url.pathname
    let data: unknown = {}
    if (path === '/auth/me') data = { user: { id: 'structure-user', email: 'test@example.test', name: 'Test', role, organizationId: 'test' } }
    if (path === '/areas') data = { areas:areas.map(a=>({...a,crop_profile:profilesByArea[a.id]})) }
    if (path === '/farm-plan') {
      if(route.request().method()==='PATCH'){
        farmDocument=route.request().postDataJSON().plan
        revision++
        for(const a of farmDocument.areas)if(!areas.some(old=>old.id===a.id))areas.push({id:a.id,name:a.name,kind:a.kind,location:''})
      }
      data={draftScope:'test:structure-user',revision,updatedAt:now,plan:farmDocument,areas,layouts:[],permissions:{canEdit:role!=='viewer'},capabilities:{replaceDrawing:true}}
    }
    if(path==='/nodes/claim' && route.request().method()==='POST'){
      const claim=route.request().postDataJSON()
      nodes.push({devEui:claim.devEui,areaId:claim.areaId,sectionId:'',name:claim.devEui,transportStatus:'offline'})
    }
    if (path === '/sections' && route.request().method()==='POST') {
      const body=route.request().postDataJSON()
      const newGroup={id:'new-group',name:body.name,areaId:body.areaId,profileId:'',reportingCount:0}
      sections.push(newGroup)
      return route.fulfill({status:201,json:{section:newGroup}})
    }
    if (path.startsWith('/sections/') && route.request().method()==='PATCH') {
      const group=sections.find(item=>item.id===path.split('/').pop())!
      group.areaId=route.request().postDataJSON().areaId
      return route.fulfill({json:{section:group}})
    }
    if (path === '/sections') data = {sections:[...areas.map(area=>({id:`scope-${area.id}`,area_id:area.id,name:area.name,is_area_default:true,nodes:0})),...sections.map(group=>({...group,area_id:group.areaId,area_name:areas.find(area=>area.id===group.areaId)?.name,nodes:nodes.filter(node=>node.sectionId===group.id).length,crop_profile:group.profileId}))].filter(group=>!url.searchParams.get('areaId') || group.area_id===url.searchParams.get('areaId'))}
    const area=areas.find(area=>path.startsWith(`/areas/${area.id}/`))
    if(area && path.endsWith('/name') && route.request().method()==='PATCH'){
      const {name, expectedName}=route.request().postDataJSON()
      if(expectedName!==area.name)return route.fulfill({status:409,json:{error:{message:'Name changed'}}})
      area.name=name
      return route.fulfill({json:{area:{id:area.id,name}}})
    }
    if(area && path.endsWith('/cultivation')) {
      if(route.request().method()==='PATCH')profilesByArea[area.id]=route.request().postDataJSON().cropProfile
      data={areaId:area.id,defaultSectionId:'scope-'+area.id,cropProfile:profilesByArea[area.id] || null}
    }
    if(area && path.endsWith('/map'))data={area,mapEnabled:true,map:null,nodes:nodes.filter(node=>node.areaId===area.id),revision:0,updatedAt:null,permissions:{canEdit:true}}
    if (path === '/nodes') data = { nodes }
    if (path === '/dashboard') data = { sites: areas.map((a, i) => ({ ...a, zones: [{ ...sections[i], mainCondition:i===1 ? {metricId:'airTemp',value:15,target:[18,23]} : null, overall: { state: ['optimal', 'critical', 'warning'][i], score: [95, 32, 68][i] } }] })) }
    if (path === '/crop-profiles') data = { profiles: [{ id: 'tomato', name: 'Tomatoes', crop: 'Tomato', stage: 'Vegetative' }, { id: 'cucumber', name: 'Cucumbers', crop: 'Cucumber' }] }
    await route.fulfill({ json: data })
  })
  await page.goto('/areas')
  await page.locator('[data-product-choice="greenhouse"]').click()
  await expect(page.locator('.nc-area-row')).toHaveCount(3)
}

test('area rows stay compact and status opens only when there is supporting evidence', async ({page})=>{
  await setup(page)
  const south=page.locator('.nc-area-row').filter({hasText:'South greenhouse'})
  await south.locator('.nc-area-name').click()
  await expect(page.locator('.nc-area-detail')).toHaveCount(0)
  await expect(south.locator('.nc-area-name')).not.toHaveAttribute('aria-expanded',/./)
  await expect(page.locator('.nc-area-row').filter({hasText:'Trial greenhouse'}).locator('.nc-area-health button')).toHaveCount(0)
  const badge=south.locator('.nc-area-health button')
  await badge.focus()
  await page.keyboard.press('Enter')
  const note=south.locator('[popover]')
  await expect(note).toBeVisible()
  await expect(note).toContainText('Air temperature 15 °C — below target (18–23 °C)')
  await page.keyboard.press('Escape')
  await expect(note).toBeHidden()
  await badge.click()
  await page.locator('.nc-area-list-head').click()
  await expect(note).toBeHidden()
})

test('an owner manages growing groups from Edit area',async({page})=>{
  await setup(page)
  const open=page.getByRole('button',{name:'Edit area · North greenhouse',exact:true})
  const groups=page.locator('.nc-area-optional-groups > summary')
  await open.click()
  await groups.click()
  const panel=page.getByRole('region',{name:'Growing groups · North greenhouse',exact:true})
  await panel.getByLabel('New group name').fill('Seedlings')
  await panel.getByRole('button',{name:'Create group'}).click()
  await expect(panel.getByRole('status')).toContainText('Seedlings')
  await panel.getByRole('button',{name:'Existing group'}).click()
  await expect(panel.getByLabel('Choose group').locator('option[value="scope-south"]')).toHaveCount(0)
  await panel.getByLabel('Choose group').selectOption('cucumber')
  await expect(panel).toContainText('South greenhouse → North greenhouse')
  await expect(panel).toContainText('Nodes moving with this group: 1')
  await panel.getByRole('button',{name:'Move group'}).click()
  await expect(panel.getByRole('status')).toContainText('Cucumber zone is assigned to North greenhouse')
  await expect(panel.getByLabel('Choose group').locator('option[value="cucumber"]')).toHaveCount(0)
  await expect(page.locator('.nc-area-optional-groups > summary')).toContainText('3')
  await panel.getByLabel('Choose group').selectOption('free')
  await panel.getByRole('button',{name:'Assign group',exact:true}).click()
  await expect(panel.getByRole('status')).toContainText('Herbs is assigned to North greenhouse')
  await expect(page.locator('.nc-area-optional-groups > summary')).toContainText('4')
  await expect(page).toHaveURL(/\/areas$/)
  await page.reload()
  await open.click()
  await groups.click()
  await expect(panel).toContainText('Cucumber zone')
  await expect(panel).toContainText('Seedlings')
})
test('rename from the directory, cancel with Escape, and keep filters when returning from a node', async ({page})=>{
  await setup(page)
  const rename = page.getByRole('button',{name:'Edit area · North greenhouse',exact:true})
  await rename.click()
  const name = page.getByRole('textbox',{name:'Area name',exact:true})
  const modal=page.getByRole('dialog',{name:'Edit area'})
  const box=await modal.boundingBox()
  const viewport=page.viewportSize()!
  expect(Math.abs(box!.x+box!.width/2-viewport.width/2)).toBeLessThan(2)
  expect(Math.abs(box!.y+box!.height/2-viewport.height/2)).toBeLessThan(2)
  await name.fill('Discard me')
  await name.press('Escape')
  await expect(rename).toBeFocused()
  await rename.click()
  await modal.getByLabel('Area crop profile',{exact:true}).selectOption('cucumber')
  await name.fill('North nursery')
  await name.press('Enter')
  const row=page.locator('.nc-area-row').filter({has:page.getByRole('button',{name:'Edit area · North nursery',exact:true})})
  await expect(row).toBeVisible()
  await page.reload()
  await expect(row.locator('.nc-area-kind')).toHaveText('Cucumbers')
  await row.locator('.nc-area-nodes-link').click()
  await expect(page.getByRole('combobox',{name:'Area',exact:true})).toHaveValue('north')
  const search=page.getByRole('searchbox')
  await search.fill('000001')
  await page.locator('.nc-node-identity').first().click()
  await page.locator('.node-detail-breadcrumbs').getByRole('button',{name:'Nodes'}).click()
  await expect(search).toHaveValue('000001')
  await expect(page.getByRole('combobox',{name:'Area',exact:true})).toHaveValue('north')
  await page.getByRole('combobox',{name:'Area',exact:true}).selectOption('south')
  await page.getByRole('button',{name:'Register node'}).click()
  await expect(page.getByRole('dialog').getByRole('combobox',{name:'Area',exact:true})).toHaveValue('south')
})

test('add the first sensor directly to the chosen area', async ({page}) => {
  await setup(page)
  const row = page.locator('.nc-area-row').filter({hasText:'Trial greenhouse'})
  await expect(page.getByRole('button', {name:/Actions for /})).toHaveCount(0)
  await row.getByRole('button', {name:'Add sensor'}).click()
  const modal = page.getByRole('dialog', {name:'Connect a sensor node'})
  await expect(modal.getByRole('combobox', {name:'Area', exact:true})).toHaveValue('trial')
  await modal.getByLabel('DevEUI').fill('0011223344556699')
  const claim = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/nodes/claim'))
  await modal.getByRole('button', {name:'Register node', exact:true}).click()
  expect((await claim).postDataJSON()).toEqual({areaId:'trial',sectionId:null,devEui:'0011223344556699'})
  await expect(modal).toBeHidden()
  await expect(page).toHaveURL(/\/nodes\?area=trial$/)
  await page.reload()
  await expect(page.getByRole('combobox', {name:'Area',exact:true})).toHaveValue('trial')
  await expect(modal).toHaveCount(0)
})

test('area deletion requires confirmation and cancelling preserves the edit draft', async ({page}) => {
  await setup(page)
  const deletes: string[] = []
  await page.route('**/areas/trial?*', async route => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    deletes.push(route.request().url())
    await route.fulfill({ json: {} })
  })
  await page.getByRole('button', {name:'Edit area · Trial greenhouse'}).click()
  const editor = page.getByRole('dialog', {name:'Edit area'})
  await editor.getByLabel('Area name').fill('Unsaved draft')
  await editor.getByRole('button', {name:'Delete area'}).click()
  const confirm = page.getByRole('dialog', {name:/Delete.*Trial greenhouse/})
  await expect(confirm.getByRole('radio').first()).toBeChecked()
  await confirm.getByRole('button', {name:'Cancel'}).click()
  await expect(editor.getByLabel('Area name')).toHaveValue('Unsaved draft')
  expect(deletes).toEqual([])
  await editor.getByRole('button', {name:'Delete area'}).click()
  await confirm.getByRole('button', {name:'Delete area'}).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(deletes).toEqual(['http://structure.test/areas/trial?keepSections=true'])
})

test('area groups are read-only for a viewer',async({page})=>{
  await setup(page,'viewer')
  await expect(page.locator('.nc-area-list-head')).toContainText('Sensors')
  await expect(page.locator('.nc-area-row .nc-area-coverage')).toHaveText(['1 of 1 reporting','0 of 1 reporting','No sensors'])
  await expect(page.locator('.nc-area-row').last().locator('.nc-area-coverage button')).toHaveCount(0)
  await expect(page.getByRole('button',{name:/Edit area/})).toHaveCount(0)
  await expect(page.getByRole('button',{name:'Growing groups · North greenhouse',exact:true})).toHaveCount(0)
})
test('Areas retain responsive controls and old Sections links open optional cultivation groups in the Farm plan', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await setup(page)
  await page.screenshot({ path: test.info().outputPath('neurocrop-areas-redesign.png'), animations: 'disabled' })
  await page.locator('.nc-structure-summary').getByRole('button', { name: /Need attention/ }).click()
  await expect(page.locator('.nc-area-row')).toHaveCount(2)
  await expect(page.locator('.nc-area-list')).toContainText('South greenhouse')
  await expect(page.locator('.nc-area-list')).toContainText('Trial greenhouse')
  await expect(page.locator('.nc-structure-summary').getByRole('button', { name: /Need attention/ })).toHaveAttribute('aria-pressed', 'true')
  await page.locator('.nc-structure-footer').getByRole('button', { name: 'Clear filters' }).click()
  await expect(page.locator('.nc-area-row')).toHaveCount(3)
  await page.locator('.nc-areas-search input').fill('missing')
  await expect(page.getByRole('heading', { name: 'No matching areas' })).toBeVisible()
  await page.locator('.nc-structure-footer').getByRole('button', { name: 'Clear filters' }).click()
  await expect(page.locator('[data-sidebar-action="zones"]')).toHaveCount(0)
  await page.goto('/sections?area=north')
  await expect(page).toHaveURL(/\/farm-plan\?cultivation=1&area=north$/)
  await expect(page.locator('.nfa-editor')).toBeVisible()
  const cultivation=page.getByRole('region',{name:'Cultivation',exact:true})
  await expect(cultivation).toBeVisible()
  await expect(cultivation.getByRole('combobox',{name:'Area crop profile',exact:true})).toHaveValue('tomato')
  await expect(cultivation.getByLabel('New group name')).toBeHidden()
  const groupsButton=page.getByRole('button',{name:'Crop profile',exact:true})
  await groupsButton.click()
  await expect(cultivation).toHaveCount(0)
  await groupsButton.click()
  await cultivation.locator('summary').filter({hasText:'Growing groups (optional)'}).click()
  await expect(cultivation.getByLabel('New group name')).toBeVisible()
  await expect(cultivation.getByLabel('Group',{exact:true})).toHaveValue('Tomato zone')
  await expect(cultivation.locator('form').filter({has:page.getByLabel('Group',{exact:true})}).getByRole('combobox',{name:'Crop profile',exact:true})).toHaveValue('tomato')
  await page.setViewportSize({width:1024,height:900})
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
  await expect(cultivation.getByRole('combobox',{name:'Area crop profile',exact:true})).toBeVisible()
  await page.setViewportSize({width:1440,height:1000})
  await page.locator('[data-sidebar-action="sites"]:visible').click()
  await expect(page.locator('.nc-area-row')).toHaveCount(3)
  for (const width of [1440, 1024, 768]) {
    await page.setViewportSize({ width, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await expect(page.locator('.nc-area-name').first()).toBeVisible()
  }
  await page.setViewportSize({ width: 1024, height: 900 })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: test.info().outputPath('neurocrop-areas-redesign-compact.png'), animations: 'disabled' })
  expect(errors).toEqual([])
})

test('plan file operations preview counts, undo imports and restore a downloaded draft',async({page})=>{
  await setup(page)
  await page.goto('/farm-plan')
  const menu=page.getByText('Plan file',{exact:true})
  const button=(name:string)=>page.getByRole('button',{name,exact:true})
  const shapes=page.locator('.nfa-shape')
  await menu.click()
  const download=page.waitForEvent('download')
  await button('Export plan').click()
  const path=await (await download).path()
  await page.getByLabel('Farm plan file').setInputFiles(path!)
  await expect(page.getByRole('dialog')).toContainText('3 → 6')
  await button('Add to plan').click()
  await expect(shapes).toHaveCount(6)
  await button('Undo').click()
  await expect(shapes).toHaveCount(3)
  await button('Redo').click()
  await expect(shapes).toHaveCount(6)
  await button('Area list').click()
  const backup=page.waitForEvent('download')
  await button('Download draft').click()
  const backupPath=await (await backup).path()
  await button('Discard my changes').click()
  await page.goto('/farm-plan')
  await expect(shapes).toHaveCount(3)
  await menu.click()
  const chooser=page.waitForEvent('filechooser')
  await button('Restore draft').click()
  await (await chooser).setFiles(backupPath!)
  await expect(page.getByRole('dialog')).toContainText('3 → 6')
  await button('Restore').click()
  await expect(shapes).toHaveCount(6)
})
test('new area is saved with its size, registration keeps the room and search keeps its filter',async({page})=>{
  await setup(page)
  await page.goto('/farm-plan')
  const btn=(name:string)=>page.getByRole('button',{name,exact:true})
  await page.getByTitle('Add Area',{exact:true}).click()
  const modal=page.getByRole('dialog',{name:'New area'})
  await modal.getByLabel('Area name').fill('Propagation')
  await modal.getByRole('combobox',{name:'Type',exact:true}).selectOption('greenhouse')
  await modal.getByLabel('Width, m').fill('9')
  await modal.getByRole('button',{name:'Create and open area'}).click()
  await expect(modal).toBeHidden()
  const area=page.getByLabel('Selected Area')
  const id=await area.inputValue()
  await expect(area.locator('option:checked')).toHaveText('Propagation')
  await expect(page.getByRole('region',{name:'Area properties'}).getByLabel('Width, m')).toHaveValue('9')
  await btn('Nodes').last().click()
  const picker=page.locator('.nfa-node-picker')
  await picker.getByLabel('Node filter').selectOption('height')
  await picker.getByRole('searchbox').fill('unknown')
  await expect(picker.getByLabel('Node filter')).toHaveValue('height')
  await picker.getByRole('button',{name:'Register new node'}).click()
  const reg=page.getByRole('dialog',{name:'Register node'})
  await reg.getByLabel('DevEUI').fill('0011223344556699')
  const req=page.waitForRequest(r=>r.method()==='POST' && r.url().endsWith('/nodes/claim'))
  await reg.getByRole('button',{name:'Register',exact:true}).click()
  expect((await req).postDataJSON().areaId).toBe(id)
  await expect(reg).toBeHidden()
  await expect(page).toHaveURL(/\/farm-plan$/)
  await expect(picker.getByRole('button',{name:/0011223344556699.*Place in drawing/})).toBeVisible()
})
test('viewers can inspect a 2D room and switch to 3D without edit controls',async({page})=>{
  await setup(page,'viewer')
  await page.goto('/farm-plan')
  await expect(page.locator('.nfa-shape')).toHaveCount(3)
  await page.locator('.nfa-shape').first().click()
  await expect(page.locator('.nfa-shape')).toHaveCount(1)
  await expect(page.locator('.nfa-command-bar')).toHaveCount(0)
  await page.getByRole('button',{name:'3D preview'}).click()
  await expect(page.locator('.nfa-3d-view')).toBeVisible()
  await page.getByRole('button',{name:'2D drawing'}).click()
  await expect(page.getByRole('button',{name:'Fit Area'})).toBeVisible()
})
test('placing equipment keeps the library open and duplication and measurements follow selection',async({page})=>{
  await setup(page);await page.goto('/farm-plan')
  await page.getByLabel('Selected Area').selectOption('north')
  const btn=(name:string)=>page.getByRole('button',{name,exact:true})
  await btn('Equipment').click()
  const library=page.getByRole('group',{name:'Add an object'})
  await library.getByRole('button',{name:'Growing table',exact:true}).click()
  await page.locator('svg.nfa-canvas').press('Enter')
  await expect(library).toBeVisible()
  await expect(page.locator('.nfa-measure-value')).toHaveCount(3)
  await btn('All dimensions').click()
  expect(await page.locator('.nfa-measure-value').count()).toBeGreaterThan(3)
  await btn('Duplicate').click()
  await expect(page.locator('.nfa-gear [data-type="growing-table"]')).toHaveCount(2)
  await btn('Undo').click()
  await expect(page.locator('.nfa-gear [data-type="growing-table"]')).toHaveCount(1)
})
