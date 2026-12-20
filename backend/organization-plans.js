export const ORGANIZATION_PLANS = Object.freeze(['monitoring', 'intelligence', 'research']);

export const DIAGNOSTICS_PLANS = Object.freeze(['intelligence', 'research']);

const featurePlans = Object.freeze({
  diagnostics: DIAGNOSTICS_PLANS,
  research: ['research'],
});

export function requireOrganizationFeature(feature) {
  const plans = featurePlans[feature];
  return (req, res, next) => {
    if (!plans.includes(req.user?.organizationPlan)) {
      return res.status(403).json({
        error: { code: 'PLAN_REQUIRED', message: 'This feature is unavailable on the active organization plan.' },
      });
    }
    next();
  };
}
