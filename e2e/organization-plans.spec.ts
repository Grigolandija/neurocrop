import { expect, test } from '@playwright/test'

test('platform plan changes apply to the active organization', async ({ page }) => {
  const api = 'http://organization-plans.test'
  let plan = 'research'
  const writes: unknown[] = []

  await page.route('**/runtime-config.js*', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `window.NEUROCROP_CONFIG={apiBaseUrl:'${api}'};`,
  }))
  await page.route(`${api}/**`, async (route) => {
    const request = route.request()
    const { pathname } = new URL(request.url())
    let json: unknown = {}
    if (pathname === '/auth/me') {
      json = { user: { id: 'admin', email: 'admin@example.test', name: 'Platform admin', role: 'owner',
        isPlatformAdmin: true, organizationId: 'farm', organizationName: 'Test farm', organizationPlan: plan } }
    }
    if (pathname === '/areas') json = { areas: [{ id: 'lab', name: 'Test farm' }] }
    if (pathname === '/platform/organizations') {
      json = { organizations: [{ id: 'farm', name: 'Test farm', plan, status: 'active' }] }
    }
    if (pathname === '/platform/organizations/farm/plan') {
      const body = request.postDataJSON()
      writes.push(body)
      plan = body.plan
      json = { id: 'farm', plan }
    }
    if (pathname === '/research/areas/lab') json = { experiments: [], nodes: [] }
    if (pathname === '/research/calibrations') json = { records: [], nodes: [], next: null }
    await route.fulfill({ json })
  })

  await page.goto('/admin')
  await page.locator('[data-product-choice="greenhouse"]').click()
  const planField = page.getByRole('combobox', { name: 'Organization plan for Test farm' })
  await expect(planField).toHaveValue('research')
  await expect(planField.locator('option[value="control"]')).toBeDisabled()
  await planField.selectOption('monitoring')
  expect(writes).toEqual([])
  await page.getByRole('row', { name: /Test farm/ }).getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Organization plan saved.')).toBeVisible()
  expect(writes).toEqual([{ plan: 'monitoring', expectedPlan: 'research' }])
  await expect(planField).toHaveValue('monitoring')
  await page.getByRole('button', { name: 'Diagnostics', exact: true }).click()
  await expect(page.getByText('Diagnostics is available on Intelligence and Research plans.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Research', exact: true })).toHaveCount(0)

  plan = 'intelligence'
  await page.reload()
  await expect(page.getByRole('button', { name: 'Generate report' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Research', exact: true })).toHaveCount(0)

  plan = 'research'
  await page.reload()
  await page.getByRole('button', { name: 'Research', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Experiments' })).toBeVisible()
  await page.getByRole('button', { name: 'Calibration history', exact: true }).click()
  await expect(page.getByText('No calibration records.')).toBeVisible()
})
