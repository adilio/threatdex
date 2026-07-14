/**
 * MISP threat-actor galaxy connector.
 *
 * Feature-flagged: skips gracefully if MISP_URL / MISP_API_KEY are not set.
 * Fetches the curated "Threat Actor" galaxy clusters from the configured MISP
 * instance via /galaxy_clusters/restSearch and normalises each cluster into a
 * ThreatActorData record.
 *
 * API reference: https://www.misp-project.org/openapi/#tag/GalaxyClusters
 *
 * Usage:
 *   MISP_URL=https://misp.example MISP_API_KEY=<key> npx tsx workers/misp-sync.ts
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
function mispUrl(): string | undefined {
  return process.env.MISP_URL
}

function mispApiKey(): string | undefined {
  return process.env.MISP_API_KEY
}

export function isConfigured(): boolean {
  return Boolean(mispUrl() && mispApiKey())
}

/** Per-request timeout — a slow MISP instance must not hang the sync. */
const REQUEST_TIMEOUT_MS = 60_000
/** Page size for restSearch; large instances are fetched incrementally. */
const PAGE_SIZE = 500
/** Hard cap on pages (PAGE_SIZE * MAX_PAGES clusters) as a runaway guard. */
const MAX_PAGES = 40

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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MispCluster = Record<string, any>

/** Meta values in MISP galaxies can be a scalar or an array; normalise to array. */
function metaList(value: unknown): string[] {
  if (value == null) return []
  if (Array.isArray(value)) return value.map(String).filter(Boolean)
  return [String(value)].filter(Boolean)
}

/** First scalar out of a possibly-array meta value. */
function metaScalar(value: unknown): string | undefined {
  const list = metaList(value)
  return list.length > 0 ? list[0] : undefined
}

const MOTIVE_MAP: Record<string, string> = {
  espionage: "espionage",
  "information theft and espionage": "espionage",
  "financial crime": "financial",
  "financial gain": "financial",
  financial: "financial",
  sabotage: "sabotage",
  "denial of service": "sabotage",
  hacktivism: "hacktivism",
  ideology: "hacktivism",
  military: "military",
}

export function mapMotivations(values: string[]): string[] {
  const mapped = new Set<string>()
  for (const value of values) {
    const key = value.trim().toLowerCase()
    if (MOTIVE_MAP[key]) {
      mapped.add(MOTIVE_MAP[key])
      continue
    }
    for (const [needle, motivation] of Object.entries(MOTIVE_MAP)) {
      if (key.includes(needle)) mapped.add(motivation)
    }
  }
  // The canonical schema requires at least one motivation; espionage is the
  // dominant default for curated threat-actor galaxies (matches mitre-sync).
  return mapped.size > 0 ? Array.from(mapped) : ["espionage"]
}

/**
 * Normalise one galaxy cluster into a ThreatActorData record.
 * Returns null for clusters that don't look like a usable actor entry.
 */
export function parseCluster(cluster: MispCluster): ThreatActorData | null {
  const name = String(cluster["value"] ?? "").trim()
  if (!name || name.length > 60) return null

  const meta: MispCluster = cluster["meta"] ?? {}

  const aliases = metaList(meta["synonyms"]).filter((a) => a !== name)
  const countryCode = metaScalar(meta["country"])
  const stateSponsor = metaScalar(meta["cfr-suspected-state-sponsor"])
  const sectors = metaList(meta["cfr-target-category"])
  const geographies = metaList(meta["cfr-suspected-victims"])
  const motivation = mapMotivations([
    ...metaList(meta["motive"]),
    ...metaList(meta["cfr-type-of-incident"]),
  ])

  const isStateSponsored = Boolean(stateSponsor) ||
    /state[- ]sponsored|nation[- ]state/i.test(String(cluster["description"] ?? ""))

  const sophistication = deriveSophistication({
    ttpsCount: 0,
    campaignsCount: 0,
    toolsCount: 0,
    isStateSponsored,
  })

  const baseUrl = mispUrl()
  const sources: SourceAttribution[] = [
    {
      source: "misp",
      sourceId: cluster["uuid"] ? String(cluster["uuid"]) : undefined,
      fetchedAt: nowIso(),
      url: baseUrl ? `${baseUrl.replace(/\/$/, "")}/galaxy_clusters/view/${cluster["uuid"] ?? ""}` : undefined,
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
    country: stateSponsor ?? undefined,
    countryCode: countryCode && countryCode.length === 2 ? countryCode.toUpperCase() : undefined,
    motivation,
    threatLevel,
    sophistication,
    sectors,
    geographies,
    tools: [],
    ttps: [],
    campaigns: [],
    description: String(cluster["description"] ?? "").trim() || `Threat actor tracked in the MISP threat-actor galaxy as ${name}.`,
    rarity,
    sources,
    tlp: "WHITE",
    lastUpdated: nowIso(),
  }
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

/** One bounded restSearch page: timeout per attempt, transient errors retried. */
async function fetchClusterPage(page: number): Promise<MispCluster[]> {
  const url = `${mispUrl()!.replace(/\/$/, "")}/galaxy_clusters/restSearch`

  return withRetry(async () => {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response = await fetch(url, {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: mispApiKey()!,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          returnFormat: "json",
          galaxy_type: "threat-actor",
          page,
          limit: PAGE_SIZE,
        }),
      })

      if (!response.ok) {
        throw new Error(`MISP restSearch failed: HTTP ${response.status}`)
      }

      const payload = await response.json()
      const rows: MispCluster[] = Array.isArray(payload)
        ? payload
        : Array.isArray(payload?.response)
          ? payload.response
          : []

      return rows
        .map((row) => (row["GalaxyCluster"] ?? row) as MispCluster)
        .filter((c) => c && typeof c === "object")
    } finally {
      clearTimeout(timeout)
    }
  }, {
    onRetry: ({ attempt, delayMs, error }) =>
      console.warn(`MISP restSearch page ${page} failed (${errorMessage(error)}), retrying in ${delayMs}ms (attempt ${attempt})`),
  })
}

export async function fetchThreatActorClusters(): Promise<MispCluster[]> {
  const clusters: MispCluster[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await fetchClusterPage(page)
    clusters.push(...batch)
    // A short page means the instance has no more results.
    if (batch.length < PAGE_SIZE) break
    if (page === MAX_PAGES) {
      console.warn(`MISP returned ${MAX_PAGES} full pages — stopping at the page cap`)
    }
  }
  return clusters
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/** Full fetch → normalise → dedup/upsert pass. Returns the upserted count. */
export async function runSync(): Promise<number> {
  const logId = await logSyncStart("misp")
  let recordsSynced = 0

  try {
    const clusters = await fetchThreatActorClusters()
    console.log(`Fetched ${clusters.length} threat-actor clusters from MISP`)

    for (const cluster of clusters) {
      try {
        const actor = parseCluster(cluster)
        if (!actor) continue

        const result = await upsertActorPreservingMedia(actor)
        if (result.error) {
          console.warn(`Upsert error for ${actor.canonicalName}:`, result.error)
        } else {
          recordsSynced++
        }
      } catch (e) {
        console.warn(`Failed to process cluster ${cluster["uuid"] ?? "unknown"} — skipping:`, e)
      }
    }

    await logSyncComplete(logId, recordsSynced)
    console.log(`MISP sync complete — ${recordsSynced} actors upserted`)
    return recordsSynced
  } catch (e) {
    await logSyncError(logId, String(e))
    throw e
  }
}

async function main(): Promise<void> {
  if (!isConfigured()) {
    console.log("MISP_URL / MISP_API_KEY not set — skipping MISP sync")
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
