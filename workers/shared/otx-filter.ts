/**
 * OTX actor-name filtering.
 *
 * OTX pulses are often article-shaped even when tagged with "apt" or
 * "threat-actor". Keep ingestion to names that look like actor aliases, not
 * report headlines.
 */

const ACTOR_CODE_RE =
  /^(?:apt(?:-?c)?[\s-]?\d+|ta[\s-]?\d+|fin[\s-]?\d+|unc[\s-]?\d+|uat[\s-]?\d+|storm[\s-]?\d+|g\d{4,}|grp[\s-]?\d+|lac[\s-]?\d+)$/i

const PROPER_ACTOR_RE =
  /^(?:[A-Z][A-Za-z0-9@]*(?:[-'][A-Za-z0-9@]+)?)(?:\s+(?:[A-Z][A-Za-z0-9@]*(?:[-'][A-Za-z0-9@]+)?)){0,3}$/

const CAMEL_ALIAS_RE = /^[A-Z][a-z]+(?:[A-Z][a-z0-9]+){1,3}$/

const SENTENCE_WORDS =
  /\b(a|an|and|as|by|for|from|in|inside|into|of|on|to|using|via|with|against|after|before|over|under|the|analysis|advisory|attack|attacks|backdoor|campaign|campaigns|chronology|delivers|deployed|detected|discovered|expands|exploitation|fake|implant|implants|infects|latest|leverages|malware|new|operation|phishing|reveals|targeted|targeting|targets|techniques|uncovers|unmasking|updated|uses)\b/i

const GENERIC_TAGS = new Set([
  "apt",
  "threat-actor",
  "threat actor",
  "intrusion-set",
  "intrusion set",
  "nation-state",
  "nation state",
  "malware",
  "phishing",
  "campaign",
])

function normalizeSpaces(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

export function isGenericOtxTag(tag: string): boolean {
  return GENERIC_TAGS.has(tag.trim().toLowerCase())
}

/**
 * Check if a string is plausible as a threat actor alias.
 */
export function looksLikeActorName(name: string): boolean {
  const trimmed = normalizeSpaces(name)
  if (trimmed.length < 2 || trimmed.length > 50) return false
  if (/[|:!?"]/.test(trimmed)) return false

  const wordCount = trimmed.split(/\s+/).length
  if (wordCount > 4) return false

  if (ACTOR_CODE_RE.test(trimmed)) return true
  if (CAMEL_ALIAS_RE.test(trimmed) && !SENTENCE_WORDS.test(trimmed)) return true

  if (SENTENCE_WORDS.test(trimmed)) return false
  return PROPER_ACTOR_RE.test(trimmed)
}

/**
 * Clean titles that are already actor names, without trying to infer a name
 * from a headline. Tags are the reliable place for aliases.
 */
export function cleanPulseName(name: string): string {
  return normalizeSpaces(
    name
      .replace(/\s*[-\u2013\u2014:]\s*(campaign|operation|activity|ioc|indicator).*$/i, "")
      .replace(/^(threat\s+actor|apt\s+group|group|actor)\s*:\s*/i, "")
  )
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type OtxNamePulse = Record<string, any>

/**
 * Extract a candidate actor name from OTX pulse metadata.
 *
 * Tags are checked first so real group enrichment is preserved. Title fallback
 * only accepts titles that are already clean actor aliases.
 */
export function extractActorCandidate(pulse: OtxNamePulse): string | null {
  const tags: string[] = ((pulse["tags"] ?? []) as string[])
    .map((tag) => normalizeSpaces(String(tag)))
    .filter(Boolean)

  for (const tag of tags) {
    if (!isGenericOtxTag(tag) && looksLikeActorName(tag)) return tag
  }

  const title = cleanPulseName(String(pulse["name"] ?? ""))
  return looksLikeActorName(title) ? title : null
}

/**
 * Conservative DB cleanup predicate for rows already polluted by old OTX syncs.
 */
export function isLikelyPollutedOtxActorName(name: string): boolean {
  return !looksLikeActorName(name)
}

// ---------------------------------------------------------------------------
// Known-actor resolution (T2 hardening)
//
// Article-shaped pulses frequently EMBED a real actor name ("Nice Try Tonto
// Team", "Konni APT CISAC Lure"). The shape filter alone can never win that
// arms race — instead, resolve titles against the actors we already know and
// attach the pulse to the existing record rather than minting a junk row.
// ---------------------------------------------------------------------------

export interface KnownActorRef {
  id: string
  canonicalName: string
  matchKeys: string[]
}

function toMatchKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

const GENERIC_MATCH_KEYS = new Set([
  "apt",
  "group",
  "team",
  "bear",
  "panda",
  "spider",
  "threat actor",
  "malware",
  "operation",
])

/** Build a substring-match index from actor rows (id, canonical_name, aliases). */
export function buildKnownActorIndex(
  rows: Array<{ id: string; canonical_name: string; aliases?: string[] | null }>
): KnownActorRef[] {
  const index: KnownActorRef[] = []
  for (const row of rows) {
    const keys = new Set<string>()
    for (const name of [row.canonical_name, ...(row.aliases ?? [])]) {
      if (!name) continue
      const key = toMatchKey(String(name))
      // Short or generic keys create false positives ("TA", "Bear", "APT")
      if (key.length < 4 || GENERIC_MATCH_KEYS.has(key)) continue
      keys.add(key)
    }
    if (keys.size > 0) {
      index.push({
        id: row.id,
        canonicalName: row.canonical_name,
        matchKeys: Array.from(keys),
      })
    }
  }
  return index
}

/**
 * Find the known actor whose name/alias appears as a whole-word substring of
 * the text. The longest key wins so "Tonto Team" beats a shorter overlap.
 */
export function matchKnownActor(
  text: string,
  known: KnownActorRef[]
): KnownActorRef | null {
  const haystack = ` ${toMatchKey(text)} `
  let best: KnownActorRef | null = null
  let bestKeyLength = 0

  for (const actor of known) {
    for (const key of actor.matchKeys) {
      if (key.length <= bestKeyLength) continue
      if (haystack.includes(` ${key} `)) {
        best = actor
        bestKeyLength = key.length
      }
    }
  }

  return best
}

/**
 * Whether a TITLE-derived candidate may create a brand-new actor row.
 * Tags are trusted (curated by pulse authors); titles are not — an unresolved
 * multi-word title is almost always a headline, so creation fails closed and
 * only compact names or recognised actor-code shapes pass.
 */
export function titleCandidateAllowed(name: string): boolean {
  const trimmed = normalizeSpaces(name)
  if (ACTOR_CODE_RE.test(trimmed)) return true
  return trimmed.split(/\s+/).length <= 2
}

export interface ActorCandidate {
  name: string
  origin: "tag" | "title"
}

/** Like extractActorCandidate, but reports whether the name came from a tag or the title. */
export function extractActorCandidateWithOrigin(pulse: OtxNamePulse): ActorCandidate | null {
  const tags: string[] = ((pulse["tags"] ?? []) as string[])
    .map((tag) => normalizeSpaces(String(tag)))
    .filter(Boolean)

  for (const tag of tags) {
    if (!isGenericOtxTag(tag) && looksLikeActorName(tag)) return { name: tag, origin: "tag" }
  }

  const title = cleanPulseName(String(pulse["name"] ?? ""))
  return looksLikeActorName(title) ? { name: title, origin: "title" } : null
}
