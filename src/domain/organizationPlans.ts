export const organizationPlans = {
  monitoring: 'Monitoring',
  intelligence: 'Intelligence',
  research: 'Research',
} as const

export type OrganizationPlan = keyof typeof organizationPlans
