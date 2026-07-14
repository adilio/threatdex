/**
 * OpenCTI intrusion-set connector.
 *
 * Feature-flagged: skips gracefully if OPENCTI_URL / OPENCTI_API_KEY are not
 * set. Pages through the configured OpenCTI instance's intrusion sets over
 * GraphQL and normalises each into a ThreatActorData record.
 *
 * API reference: https://docs.opencti.io/latest/deployment/integrations/
 *
 * Usage:
 *   OPENCTI_URL=https://opencti.example OPENCTI_API_KEY=<key> npx tsx workers/opencti-sync.ts
 */

import { logSyncStart, logSyncComplete, logSyncError } from "./shared/supabase.js"
import { upsertActorPreservingMedia } from "./shared/upsert.js"
import { computeThreatLevel, computeRarity } from "./shared/rarity.js"
import { deriveSophistication } from "./shared/sophistication.js"
import { withRetry, errorMessage } from "./shared/retry.js"
import type { ThreatActorData, SourceAttribution } from "./shared/models.js"

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Read lazily so tests (and callers) can set the environment before use.
function openCtiUrl(): string | undefined {
  return process.env.OPENCTI_URL
}

function openCtiApiKey(): string | undefined {
  return process.env.OPENCTI_API_KEY
}

const PAGE_SIZE = 100
/** Per-request timeout — a slow OpenCTI instance must not hang the sync. */
const REQUEST_TIMEOUT_MS = 60_000
/** Hard cap on pages (PAGE_SIZE * MAX_PAGES intrusion sets) as a runaway guard. */
const MAX_PAGES = 200

export function isConfigured(): boolean {
  return Boolean(openCtiUrl() && openCtiApiKey())
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nowIso(): string {
  return new Date().toISOString()
}

function slugifyActor(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
}

function extractYear(dateStr: string | null | undefined): string | undefined {
  if (!dateStr) return undefined
  const m = String(dateStr).match(/^(\d{4})/)
  return m ? m[1] : undefined
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OpenCtiIntrusionSet = Record<string, any>

/** STIX 2.1 sophistication open vocab → ThreatDex scale. */
const SOPHISTICATION_MAP: Record<string, string> = {
  none: "Low",
  minimal: "Low",
  intermediate: "Medium",
  advanced: "High",
  expert: "Very High",
  innovator: "Nation-State Elite",
  strategic: "Nation-State Elite",
}

export function mapSophistication(value: string | null | undefined): string | null {
  if (!value) return null
  return SOPHISTICATION_MAP[String(value).trim().toLowerCase()] ?? null
}

/** STIX attack-motivation open vocab (plus common free text) → ThreatDex motivations. */
const MOTIVATION_MAP: Record<string, string> = {
  "organizational-gain": "financial",
  "personal-gain": "financial",
  financial: "financial",
  ideology: "hacktivism",
  hacktivism: "hacktivism",
  dominance: "military",
  military: "military",
  espionage: "espionage",
  sabotage: "sabotage",
  revenge: "sabotage",
}

export function mapMotivations(values: Array<string | null | undefined>): string[] {
  const mapped = new Set<string>()
  for (const value of values) {
    if (!value) continue
    const key = String(value).trim().toLowerCase()
    if (MOTIVATION_MAP[key]) mapped.add(MOTIVATION_MAP[key])
  }
  // The canonical schema requires at least one motivation; espionage is the
  // dominant default for tracked intrusion sets (matches mitre-sync).
  return mapped.size > 0 ? Array.from(mapped) : ["espionage"]
}

/**
 * Normalise one OpenCTI intrusion set into a ThreatActorData record.
 * Returns null for entries without a usable name.
 */
export function parseIntrusionSet(node: OpenCtiIntrusionSet): ThreatActorData | null {
  const name = String(node["name"] ?? "").trim()
  if (!name || name.length > 60) return null

  const aliases: string[] = (node["aliases"] ?? [])
    .map((a: unknown) => String(a).trim())
    .filter((a: string) => a && a !== name)

  const motivation = mapMotivations([
    node["primary_motivation"],
    ...((node["secondary_motivations"] ?? []) as string[]),
  ])

  const isStateSponsored =
    String(node["resource_level"] ?? "").toLowerCase() === "government" ||
    /state[- ]sponsored|nation[- ]state/i.test(String(node["description"] ?? ""))

  const sophistication =
    mapSophistication(node["sophistication"]) ??
    deriveSophistication({
      ttpsCount: 0,
      campaignsCount: 0,
      toolsCount: 0,
      isStateSponsored,
    })

  const baseUrl = openCtiUrl()
  const sources: SourceAttribution[] = [
    {
      source: "opencti",
      sourceId: node["standard_id"] ? String(node["standard_id"]) : undefined,
      fetchedAt: nowIso(),
      url:
        baseUrl && node["id"]
          ? `${baseUrl.replace(/\/$/, "")}/dashboard/threats/intrusion_sets/${node["id"]}`
          : undefined,
    },
  ]

  const threatLevel = computeThreatLevel({
    sophistication,
    ttpsCount: 0,
    campaignsCount: 0,
  })

  const rarity = computeRarity({
    threatLevel,
    sophistication,
    sourcesCount: sources.length,
  })

  return {
    id: slugifyActor(name),
    canonicalName: name,
    aliases,
    motivation,
    threatLevel,
    sophistication,
    firstSeen: extractYear(node["first_seen"]) ?? extractYear(node["created"]),
    lastSeen: extractYear(node["last_seen"]) ?? extractYear(node["modified"]),
    sectors: [],
    geographies: [],
    tools: [],
    ttps: [],
    campaigns: [],
    description:
      String(node["description"] ?? "").trim() ||
      `Intrusion set tracked in OpenCTI as ${name}.`,
    rarity,
    sources,
    tlp: "WHITE",
    lastUpdated: nowIso(),
  }
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

const INTRUSION_SETS_QUERY = `
  query ThreatDexIntrusionSets($first: Int!, $after: ID) {
    intrusionSets(first: $first, after: $after) {
      edges {
        node {
          id
          standard_id
          name
          description
          aliases
          first_seen
          last_seen
          primary_motivation
          secondary_motivations
          sophistication
          resource_level
          created
          modified
        }
      }
      pageInfo {
        endCursor
        hasNextPage
      }
    }
  }
`

/** One bounded GraphQL page: timeout per attempt, transient errors retried. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchIntrusionSetPage(cursor: string | null): Promise<any> {
  const url = `${openCtiUrl()!.replace(/\/$/, "")}/graphql`

  return withRetry(async () => {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response: Response = await fetch(url, {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${openCtiApiKey()}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          query: INTRUSION_SETS_QUERY,
          variables: { first: PAGE_SIZE, after: cursor },
        }),
      })

      if (!response.ok) {
        throw new Error(`OpenCTI GraphQL request failed: HTTP ${response.status}`)
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const payload: any = await response.json()
      if (payload.errors?.length) {
        throw new Error(`OpenCTI GraphQL errors: ${JSON.stringify(payload.errors)}`)
      }
      return payload
    } finally {
      clearTimeout(timeout)
    }
  }, {
    onRetry: ({ attempt, delayMs, error }) =>
      console.warn(`OpenCTI GraphQL page failed (${errorMessage(error)}), retrying in ${delayMs}ms (attempt ${attempt})`),
  })
}

async function* iterIntrusionSets(): AsyncGenerator<OpenCtiIntrusionSet> {
  let cursor: string | null = null

  for (let page = 0; page < MAX_PAGES; page++) {
    const payload = await fetchIntrusionSetPage(cursor)

    const connection = payload?.data?.intrusionSets
    const edges: Array<{ node: OpenCtiIntrusionSet }> = connection?.edges ?? []

    for (const edge of edges) {
      if (edge?.node) yield edge.node
    }

    if (!connection?.pageInfo?.hasNextPage) return
    cursor = connection.pageInfo.endCursor
    if (!cursor) return
  }
  console.warn(`OpenCTI returned ${MAX_PAGES} pages — stopping at the page cap`)
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/** Full fetch → normalise → dedup/upsert pass. Returns the upserted count. */
export async function runSync(): Promise<number> {
  const logId = await logSyncStart("opencti")
  let recordsSynced = 0

  try {
    for await (const node of iterIntrusionSets()) {
      try {
        const actor = parseIntrusionSet(node)
        if (!actor) continue

        const result = await upsertActorPreservingMedia(actor)
        if (result.error) {
          console.warn(`Upsert error for ${actor.canonicalName}:`, result.error)
        } else {
          recordsSynced++
        }
      } catch (e) {
        console.warn(`Failed to process intrusion set ${node["id"] ?? "unknown"} — skipping:`, e)
      }
    }

    await logSyncComplete(logId, recordsSynced)
    console.log(`OpenCTI sync complete — ${recordsSynced} actors upserted`)
    return recordsSynced
  } catch (e) {
    await logSyncError(logId, String(e))
    throw e
  }
}

async function main(): Promise<void> {
  if (!isConfigured()) {
    console.log("OPENCTI_URL / OPENCTI_API_KEY not set — skipping OpenCTI sync")
    return
  }
  await runSync()
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
}
