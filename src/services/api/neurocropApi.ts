import { downloadFile, invalidateRequestCache, isApiConnected, queryString, request } from './client'

type Payload = Record<string, unknown>

const json = (payload: Payload) => JSON.stringify(payload)
// Analysis scans up to 30 days of readings; keep ordinary API calls at 15 seconds.
const diagnosticTimeoutMs = 90_000
const encoded = (value: string) => encodeURIComponent(value)
const structuralMutation = async <T = unknown>(path: string, options: RequestInit) => {
  const result = await request<T>(path, options)
  // A GET may have started after the mutation request invalidated the cache but
  // before the server committed it. Clear that potentially stale result again.
  invalidateRequestCache()
  return result
}

export const neurocropApi = {
  isConnected: isApiConnected,
  register: (payload: Payload) => request('/auth/register', { method: 'POST', body: json(payload) }),
  getInvitationStatus: (token: string) => request(`/auth/invitations/${encoded(token)}`),
  acceptInvitation: (payload: Payload) => request('/auth/accept-invite', { method: 'POST', body: json(payload) }),
  login: (email: string, password: string) => request('/auth/login', { method: 'POST', body: json({ email, password }) }),
  requestPasswordReset: (email: string) => request('/auth/forgot-password', { method: 'POST', body: json({ email }) }),
  resetPassword: (token: string, newPassword: string) => request('/auth/reset-password', { method: 'POST', body: json({ token, newPassword }) }),
  logout: () => request('/auth/logout', { method: 'POST' }),
  getCurrentUser: () => request('/auth/me', { cache: 'no-store' }),
  changePassword: (payload: Payload) => request('/auth/change-password', { method: 'POST', body: json(payload) }),
  getSessions: () => request('/auth/sessions'),
  revokeSession: (id: string) => request(`/auth/sessions/${encoded(id)}`, { method: 'DELETE' }),
  getOrganizations: () => request('/auth/organizations'),
  switchOrganization: (organizationId: string) => request('/auth/switch-organization', { method: 'POST', body: json({ organizationId }) }),
  getTeam: () => request('/team', { cache: 'no-store' }),
  updatePresence: () => request('/presence', { method: 'POST' }),
  updateTeamMemberRole: (id: string, role: string) => request(`/team/${encoded(id)}/role`, { method: 'PATCH', body: json({ role }) }),
  removeTeamMember: (id: string) => request(`/team/${encoded(id)}`, { method: 'DELETE' }),
  updateCurrentOrganization: (payload: Payload) => request('/organization', { method: 'PATCH', body: json(payload) }),
  getInvitations: () => request('/invitations'),
  inviteMember: (payload: Payload) => request('/invitations', { method: 'POST', body: json(payload) }),
  revokeInvitation: (id: string) => request(`/invitations/${encoded(id)}`, { method: 'DELETE' }),
  getPlatformOrganizations: () => request('/platform/organizations'),
  setPlatformOrganizationPlan: (id: string, plan: string, expectedPlan: string) =>
    structuralMutation(`/platform/organizations/${encoded(id)}/plan`, {
      method: 'PATCH',
      body: json({ plan, expectedPlan }),
    }),
  getPlatformIntegrations: () => request('/platform/integrations'),
  getPlatformGatewayUpdates: () => request('/platform/gateway-updates', { cache: 'no-store' }),
  assignPlatformGateway: (gatewayId: string, organizationId: string | null) => request(`/platform/gateways/${encoded(gatewayId)}/organization`, { method: 'PATCH', body: json({ organizationId }) }),
  deletePlatformGateway: (gatewayId: string) => request(`/platform/gateways/${encoded(gatewayId)}?confirm=delete`, { method: 'DELETE' }),
  schedulePlatformGatewayUpdate: (gatewayId: string) => request(`/platform/gateways/${encoded(gatewayId)}/update`, { method: 'POST' }),
  updatePlatformGatewayRollout: (payload: Payload) => request('/platform/gateway-updates/policy', { method: 'PATCH', body: json(payload) }),
  getPlatformOrganizationNodes: (id: string) => request(`/platform/organizations/${encoded(id)}/nodes`),
  getPlatformOrganizationMembers: (id: string) => request(`/platform/organizations/${encoded(id)}/members`),
  createPlatformOrganization: (payload: Payload) => request('/platform/organizations', { method: 'POST', body: json(payload) }),
  archivePlatformOrganization: (id: string) => request(`/platform/organizations/${encoded(id)}/archive`, { method: 'PATCH' }),
  restorePlatformOrganization: (id: string) => request(`/platform/organizations/${encoded(id)}/restore`, { method: 'PATCH' }),
  deletePlatformOrganization: (id: string) => request(`/platform/organizations/${encoded(id)}?confirm=delete`, { method: 'DELETE' }),
  getPlatformUsers: () => request('/platform/users'),
  getOrganizationRequests: (status = 'pending') => request(`/platform/organization-requests${queryString({ status })}`),
  approveOrganizationRequest: (id: string) => request(`/platform/organization-requests/${encoded(id)}/approve`, { method: 'POST' }),
  rejectOrganizationRequest: (id: string) => request(`/platform/organization-requests/${encoded(id)}/reject`, { method: 'POST' }),
  grantPlatformAdmin: (payload: Payload) => request('/platform/admins', { method: 'POST', body: json(payload) }),
  revokePlatformAdmin: (id: string) => request(`/platform/admins/${encoded(id)}`, { method: 'DELETE' }),
  setPlatformUserActive: (id: string, active: boolean) => request(`/platform/users/${encoded(id)}/status`, { method: 'PATCH', body: json({ active }) }),
  movePlatformUser: (id: string, payload: Payload) => request(`/platform/users/${encoded(id)}/organization`, { method: 'PATCH', body: json(payload) }),
  deletePlatformUser: (id: string) => request(`/platform/users/${encoded(id)}?confirm=delete`, { method: 'DELETE' }),
  getDiagnosticComparison: (params: Payload) => request(`/diagnostics/comparison${queryString(params)}`, { cache: 'no-store', timeoutMs: diagnosticTimeoutMs }),
  getDiagnosticFarms: () => request('/diagnostics/farms', { cache: 'no-store' }),
  createDiagnosticFarm: (payload: Payload) => request('/diagnostics/farms', { method: 'POST', body: json(payload) }),
  assignDiagnosticFarm: (areaId: string, farmId: string) => request(`/diagnostics/areas/${encoded(areaId)}/farm`, { method: 'POST', body: json({ farmId }) }),
  getAreaDiagnostics: (areaId: string, params: Payload, signal?: AbortSignal) => request(`/diagnostics/areas/${encoded(areaId)}${queryString(params)}`, { cache: 'no-store', signal, timeoutMs: diagnosticTimeoutMs }),
  getDiagnosticReports: () => request('/diagnostic-reports', { cache: 'no-store' }),
  getDiagnosticReport: (id: string) => request(`/diagnostic-reports/${encoded(id)}`, { cache: 'no-store' }),
  createDiagnosticReport: (payload: Payload) => request('/diagnostic-reports', { method: 'POST', body: json(payload), timeoutMs: diagnosticTimeoutMs }),
  downloadDiagnosticCsv: (id: string) => downloadFile(`/diagnostic-reports/${encoded(id)}/export.csv`, 'neurocrop-diagnostic.csv'),
  getDiagnosticSchedule: (areaId: string) => request(`/diagnostics/areas/${encoded(areaId)}/schedule`, { cache: 'no-store' }),
  saveDiagnosticSchedule: (areaId: string, payload: Payload) => request(`/diagnostics/areas/${encoded(areaId)}/schedule`, { method: 'POST', body: json(payload) }),
  createDiagnosticCalibration: (payload: Payload) => request('/diagnostics/calibrations', { method: 'POST', body: json(payload) }),
  getResearchArea: <T>(areaId: string, signal?: AbortSignal) =>
    request<T>(`/research/areas/${encoded(areaId)}`, { signal, cache: 'no-store' }),
  saveResearchExperiment: <T>(areaId: string, id: string | undefined, payload: Payload) =>
    structuralMutation<T>(`/research/areas/${encoded(areaId)}/experiments${id ? `/${encoded(id)}` : ''}`, {
      method: id ? 'PATCH' : 'POST',
      body: json(payload),
    }),
  getResearchResults: <T>(areaId: string, id: string, metric: string, signal?: AbortSignal) =>
    request<T>(`/research/areas/${encoded(areaId)}/experiments/${encoded(id)}/results${queryString({ metric })}`, { signal, cache: 'no-store' }),
  getCalibrationHistory: <T>(node: string, after: string, signal?: AbortSignal) =>
    request<T>(`/research/calibrations${queryString({ node, after })}`, { signal, cache: 'no-store' }),
  createDiagnosticCycle: (payload: Payload) => request('/diagnostics/cycles', { method: 'POST', body: json(payload) }),
  createControllerEvent: (payload: Payload) => request('/diagnostics/controller-events', { method: 'POST', body: json(payload) }),
  getDashboard: () => request('/dashboard'),
  getAreaTemperatureWorkflow: () => request('/actions/temperature', { cache: 'no-store' }),
  getTodayActions: (sectionId?: string) => request(`/actions/today${queryString({ sectionId })}`),
  getActionHistory: (limit = 20) => request(`/actions/history${queryString({ limit })}`),
  getActionOverviewSummary: (areaId?: string) => request(`/actions/overview-summary${queryString({ areaId })}`),
  submitTodayActionFeedback: (actionId: string, payload: Payload) => request(`/actions/today/${encoded(actionId)}/feedback`, { method: 'POST', body: json(payload) }),
  assignTodayAction: (actionId: string, payload: Payload) => request(`/actions/today/${encoded(actionId)}/assignment`, { method: 'POST', body: json(payload) }),
  resetActions: () => request('/actions/reset', { method: 'DELETE', body: json({ confirm: 'RESET' }) }),
  getAlerts: (status = 'all') => request(`/alerts${queryString({ status })}`),
  acknowledgeAlert: (id: string, payload: Payload = {}) => request(`/alerts/${encoded(id)}/acknowledge`, { method: 'POST', body: json(payload) }),
  snoozeAlert: (id: string, payload: Payload) => request(`/alerts/${encoded(id)}/snooze`, { method: 'POST', body: json(payload) }),
  resolveAlert: (id: string, payload: Payload = {}) => request(`/alerts/${encoded(id)}/resolve`, { method: 'POST', body: json(payload) }),
  getPushConfig: () => request('/push/config', { cache: 'no-store' }),
  getNotificationPreferences: () => request('/notification-preferences', { cache: 'no-store' }),
  updateNotificationPreferences: (payload: Payload) => request('/notification-preferences', { method: 'PATCH', body: json(payload) }),
  savePushSubscription: (payload: Payload) => request('/push/subscriptions', { method: 'POST', body: json(payload) }),
  deletePushSubscription: (endpoint: string) => request('/push/subscriptions', { method: 'DELETE', body: json({ endpoint }) }),
  getInterventions: (params: Payload) => request(`/interventions${queryString(params)}`),
  createIntervention: (payload: Payload) => request('/interventions', { method: 'POST', body: json(payload) }),
  updateInterventionOutcome: (id: string, payload: Payload) => request(`/interventions/${encoded(id)}/outcome`, { method: 'PATCH', body: json(payload) }),
  getCropProfiles: () => request('/crop-profiles'),
  simulateAgronomicScenario: (payload: Payload) => request('/simulator/agronomic', { method: 'POST', body: json(payload) }),
  getLatestReadings: (sectionId: string) => request(`/readings/latest${queryString({ sectionId })}`, { cache: 'no-store' }),
  getLatestReadingsBatch: (sectionIds: string[]) => request(`/readings/latest-batch${queryString({ sectionIds: sectionIds.join(',') })}`, { cache: 'no-store' }),
  getHistoryMovedNodes: (params: Payload) => request(`/history/moved-nodes${queryString(params)}`),
  getHistory: (params: Payload) => request(`/history${queryString(params)}`),
  getNodeHistoryMetrics: (params: Payload) => request(`/history/node-metrics${queryString(params)}`),
  getSectionAnalytics: (params: Payload) => request(`/analytics/section${queryString(params)}`),
  getSectionDynamics: (sectionId: string) => request(`/analytics/dynamics${queryString({ sectionId })}`),
  getSiteComparison: (params: Payload) => request(`/analytics/site-comparison${queryString(params)}`),
  downloadMeasurements: (params: Payload, format: 'xlsx' | 'csv') => downloadFile(
    `/exports/measurements.csv${queryString({ ...params, format, layout: 'table' })}`,
    `neurocrop-measurements.${format}`,
    format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : undefined,
  ),
  getAreas: () => request('/areas'),
  getFarmPlan: () => request('/farm-plan', { cache: 'no-store' }),
  saveFarmPlan: (payload: Payload) => structuralMutation('/farm-plan', { method: 'PATCH', body: json(payload) }),
  getGreenhouseMap: (areaId: string) => request(`/areas/${encoded(areaId)}/map`, { cache: 'no-store' }),
  getGreenhouseMapHistory: (areaId: string, params: Payload = {}) => request(`/areas/${encoded(areaId)}/map/history${queryString(params)}`),
  saveGreenhouseMap: (areaId: string, payload: Payload) => request(`/areas/${encoded(areaId)}/map`, { method: 'PATCH', body: json(payload) }),
  assignMapNodeSection: (areaId: string, devEui: string, sectionId: string) => request(`/areas/${encoded(areaId)}/map/nodes/${encoded(devEui)}/section`, { method: 'PATCH', body: json({ sectionId }) }),
  getSections: (areaId?: string) => request(`/sections${queryString({ areaId })}`),
  getAreaCultivation: (areaId:string) => request(`/areas/${encoded(areaId)}/cultivation`, { cache: 'no-store' }),
  saveAreaCultivation: (areaId:string,cropProfile:string|null) => structuralMutation(`/areas/${encoded(areaId)}/cultivation`, {method:'PATCH',body:json({cropProfile})}),
  getNodes: (sectionId?: string) => request(`/nodes${queryString({ sectionId })}`),
  createArea: (payload: Payload) => structuralMutation('/areas', { method: 'POST', body: json(payload) }),
  renameArea: (id:string,name:string,expectedName:string) => structuralMutation(`/areas/${encoded(id)}/name`,{method:'PATCH',body:json({name,expectedName})}),
  updateArea: (id: string, payload: Payload) => structuralMutation(`/areas/${encoded(id)}`, { method: 'PATCH', body: json(payload) }),
  setAreaMapEnabled: (id: string, enabled: boolean) => structuralMutation(`/areas/${encoded(id)}/map-status`, { method: 'PATCH', body: json({ enabled }) }),
  deleteArea: (id: string, options: { keepSections?: boolean } = {}) => structuralMutation(`/areas/${encoded(id)}${queryString({ keepSections: options.keepSections ? 'true' : undefined })}`, { method: 'DELETE' }),
  createSection: (payload: Payload) => structuralMutation('/sections', { method: 'POST', body: json(payload) }),
  updateSection: (id: string, payload: Payload) => structuralMutation(`/sections/${encoded(id)}`, { method: 'PATCH', body: json(payload) }),
  deleteSection: (id: string) => structuralMutation(`/sections/${encoded(id)}`, { method: 'DELETE' }),
  updateNode: (devEui: string, payload: Payload) => structuralMutation(`/nodes/${encoded(devEui)}`, { method: 'PATCH', body: json(payload) }),
  getNodeUplinks: (devEui: string) => request(`/nodes/${encoded(devEui)}/uplinks`, { cache: 'no-store' }),
  getNodeSensors: (devEui: string) => request(`/nodes/${encoded(devEui)}/sensors`),
  updateNodeSensor: (devEui: string, port: string, payload: Payload) => request(`/nodes/${encoded(devEui)}/sensors/${encoded(port)}`, { method: 'PATCH', body: json(payload) }),
  updateSensorHeight: (devEui: string, port: string, heightCm: number | null) => request(`/nodes/${encoded(devEui)}/sensors/${encoded(port)}/height`, { method: 'PATCH', body: json({ heightCm }) }),
  createCropProfile: (payload: Payload) => request('/crop-profiles', { method: 'POST', body: json(payload) }),
  updateCropProfile: (id: string, payload: Payload) => request(`/crop-profiles/${encoded(id)}`, { method: 'PATCH', body: json(payload) }),
  duplicateCropProfile: (id: string, payload: Payload = {}) => request(`/crop-profiles/${encoded(id)}/duplicate`, { method: 'POST', body: json(payload) }),
  deleteCropProfile: (id: string, options: { replacementProfileId?: string } = {}) => request(`/crop-profiles/${encoded(id)}`, {
    method: 'DELETE',
    body: options.replacementProfileId ? json({ replacementProfileId: options.replacementProfileId }) : undefined,
  }),
  registerNode: (payload: Payload) => structuralMutation('/nodes/claim', { method: 'POST', body: json(payload) }),
  deleteNode: (devEui: string, options: { history?: 'keep' | 'delete' } = {}) => structuralMutation(`/nodes/${encoded(devEui)}${queryString({ history: options.history || 'keep' })}`, { method: 'DELETE' }),
}

export async function prefetchWorkspaceData() {
  // Prime only data shared by the main operational workspaces. Settings,
  // organization, alerts and history fetch their data when opened.
  await Promise.allSettled([
    neurocropApi.getDashboard(),
    neurocropApi.getAreas(),
    neurocropApi.getSections(),
    neurocropApi.getNodes(),
    neurocropApi.getCropProfiles(),
    neurocropApi.getTodayActions(),
  ])
}

export async function prefetchWorkspaceRouteData(route: string) {
  const requestsByRoute: Record<string, Array<() => Promise<unknown>>> = {
    '/': [neurocropApi.getDashboard, neurocropApi.getAreas, neurocropApi.getSections, neurocropApi.getNodes, neurocropApi.getCropProfiles, neurocropApi.getTodayActions],
    '/areas': [neurocropApi.getAreas, neurocropApi.getSections, neurocropApi.getNodes],
    '/sections': [neurocropApi.getAreas, neurocropApi.getSections, neurocropApi.getNodes, neurocropApi.getCropProfiles],
    '/nodes': [neurocropApi.getAreas, neurocropApi.getSections, neurocropApi.getNodes],
    '/greenhouse-live': [neurocropApi.getAreas],
    '/readings': [neurocropApi.getAreas, neurocropApi.getSections, neurocropApi.getNodes, neurocropApi.getCropProfiles],
    '/history': [neurocropApi.getDashboard, neurocropApi.getAreas, neurocropApi.getSections, neurocropApi.getNodes, neurocropApi.getCropProfiles],
    '/alerts': [() => neurocropApi.getAlerts('all')],
    '/actions': [neurocropApi.getTodayActions, () => neurocropApi.getActionHistory(100)],
    '/crop-profiles': [neurocropApi.getCropProfiles, neurocropApi.getSections],
    '/simulator': [neurocropApi.getCropProfiles],
    '/settings': [neurocropApi.getCurrentUser, neurocropApi.getTeam, neurocropApi.getInvitations, neurocropApi.getSessions, neurocropApi.getNotificationPreferences],
    '/organization': [neurocropApi.getOrganizations, neurocropApi.getTeam, neurocropApi.getAreas, neurocropApi.getSections, neurocropApi.getNodes],
  }
  await Promise.allSettled((requestsByRoute[route] || []).map((requestData) => requestData()))
}
