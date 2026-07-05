/**
 * Shared sophistication derivation from observable signals.
 *
 * Most sources don't publish an explicit sophistication rating (and MITRE's
 * STIX field is unreliable), so workers infer it from what the record shows:
 * breadth of TTPs, campaign history, tooling, and state sponsorship.
 */

export function deriveSophistication(params: {
  ttpsCount: number
  campaignsCount: number
  toolsCount: number
  isStateSponsored: boolean
}): string {
  const { ttpsCount, campaignsCount, toolsCount, isStateSponsored } = params
  const score = ttpsCount + campaignsCount * 2 + toolsCount * 0.5 + (isStateSponsored ? 10 : 0)
  if (score >= 30 && isStateSponsored) return "Nation-State Elite"
  if (score >= 20) return "Very High"
  if (score >= 10) return "High"
  if (score >= 4) return "Medium"
  return "Low"
}
