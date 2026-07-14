import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import {
  fetchThreatActorClusters,
  isConfigured,
  mapMotivations,
  parseCluster,
  runSync,
} from "../../workers/misp-sync"
import { ThreatActorSchema } from "../../app/schema"

const { mockUpsert, mockLogStart, mockLogComplete, mockLogError } = vi.hoisted(() => ({
  mockUpsert: vi.fn(async () => ({ error: null })),
  mockLogStart: vi.fn(async () => 42),
  mockLogComplete: vi.fn(async () => undefined),
  mockLogError: vi.fn(async () => undefined),
}))

vi.mock("../../workers/shared/upsert", () => ({
  upsertActorPreservingMedia: mockUpsert,
}))

vi.mock("../../workers/shared/supabase", () => ({
  logSyncStart: mockLogStart,
  logSyncComplete: mockLogComplete,
  logSyncError: mockLogError,
}))

const apt28Cluster = {
  uuid: "5b4ee3ea-eee3-4c8e-8323-85ae32658754",
  value: "APT28",
  description:
    "The Sofacy Group is a state-sponsored cyber espionage group attributed to the Russian military intelligence agency GRU.",
  source: "MISP Project",
  meta: {
    synonyms: ["Sofacy", "Fancy Bear", "Pawn Storm"],
    country: "RU",
    "cfr-suspected-state-sponsor": "Russian Federation",
    "cfr-suspected-victims": ["Germany", "United States"],
    "cfr-target-category": ["Government", "Military"],
    "cfr-type-of-incident": "Espionage",
  },
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

describe("MISP sync", () => {
  it("is not configured without MISP_URL / MISP_API_KEY", () => {
    // Test env has neither var set — the worker must skip, never crash
    expect(isConfigured()).toBe(false)
  })

  it("normalises a galaxy cluster into a schema-conformant ThreatActor", () => {
    const actor = parseCluster(apt28Cluster)

    expect(actor).not.toBeNull()
    // Zod schema is the canonical contract — parse must not throw
    const parsed = ThreatActorSchema.parse(actor)

    expect(parsed.id).toBe("apt28")
    expect(parsed.canonicalName).toBe("APT28")
    expect(parsed.aliases).toContain("Fancy Bear")
    expect(parsed.country).toBe("Russian Federation")
    expect(parsed.countryCode).toBe("RU")
    expect(parsed.motivation).toContain("espionage")
    expect(parsed.sectors).toEqual(["Government", "Military"])
    expect(parsed.geographies).toEqual(["Germany", "United States"])
    expect(parsed.sources[0].source).toBe("misp")
    expect(parsed.sources[0].sourceId).toBe(apt28Cluster.uuid)
  })

  it("treats state-sponsored clusters as high sophistication", () => {
    const actor = parseCluster(apt28Cluster)
    expect(actor?.sophistication).toBe("High")
    expect(actor?.threatLevel).toBeGreaterThanOrEqual(3)
  })

  it("handles scalar meta values and missing meta gracefully", () => {
    const actor = parseCluster({
      uuid: "u-1",
      value: "Mustang Panda",
      description: "",
      meta: { country: "CN", synonyms: "Bronze President" },
    })

    expect(actor).not.toBeNull()
    const parsed = ThreatActorSchema.parse(actor)
    expect(parsed.aliases).toEqual(["Bronze President"])
    expect(parsed.countryCode).toBe("CN")
    expect(parsed.description.length).toBeGreaterThan(0)
  })

  it("rejects clusters without a usable name", () => {
    expect(parseCluster({ uuid: "u-2", value: "" })).toBeNull()
    expect(parseCluster({ uuid: "u-3", value: "x".repeat(80) })).toBeNull()
  })

  it("maps motive strings onto the canonical motivation vocabulary", () => {
    expect(mapMotivations(["Espionage", "Financial crime"])).toEqual([
      "espionage",
      "financial",
    ])
    expect(mapMotivations(["Denial of service"])).toEqual(["sabotage"])
    expect(mapMotivations(["Unknown thing"])).toEqual(["espionage"])
  })
})

describe("MISP fetch → normalise → upsert (mocked upstream)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.MISP_URL = "https://misp.example"
    process.env.MISP_API_KEY = "test-key"
  })

  afterEach(() => {
    delete process.env.MISP_URL
    delete process.env.MISP_API_KEY
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("runs the full sync: fetches, normalises, and upserts each cluster", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ response: [{ GalaxyCluster: apt28Cluster }, { GalaxyCluster: { uuid: "junk", value: "" } }] }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const synced = await runSync()

    expect(synced).toBe(1)
    expect(mockUpsert).toHaveBeenCalledTimes(1)
    const upserted = (mockUpsert.mock.calls[0] as unknown[])[0] as { id: string }
    expect(upserted.id).toBe("apt28")
    // The upserted record must be schema-conformant, not just parseable
    expect(() => ThreatActorSchema.parse(upserted)).not.toThrow()
    expect(mockLogStart).toHaveBeenCalledWith("misp")
    expect(mockLogComplete).toHaveBeenCalledWith(42, 1)
    expect(mockLogError).not.toHaveBeenCalled()

    // The request itself is bounded and paginated
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("https://misp.example/galaxy_clusters/restSearch")
    expect(init.signal).toBeInstanceOf(AbortSignal)
    const body = JSON.parse(String(init.body))
    expect(body.page).toBe(1)
    expect(body.limit).toBeGreaterThan(0)
  })

  it("pages through large instances until a short page arrives", async () => {
    const fullPage = Array.from({ length: 500 }, (_, i) => ({
      GalaxyCluster: { uuid: `u-${i}`, value: `Actor ${i}` },
    }))
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { page } = JSON.parse(String(init.body))
      return jsonResponse({ response: page === 1 ? fullPage : [{ GalaxyCluster: apt28Cluster }] })
    })
    vi.stubGlobal("fetch", fetchMock)

    const clusters = await fetchThreatActorClusters()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(clusters).toHaveLength(501)
    const pages = fetchMock.mock.calls.map((c) => JSON.parse(String((c[1] as RequestInit).body)).page)
    expect(pages).toEqual([1, 2])
  })

  it("retries transient upstream errors and then succeeds", async () => {
    vi.useFakeTimers()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 503))
      .mockResolvedValueOnce(jsonResponse({ response: [{ GalaxyCluster: apt28Cluster }] }))
    vi.stubGlobal("fetch", fetchMock)

    const pending = fetchThreatActorClusters()
    await vi.advanceTimersByTimeAsync(1000) // first backoff
    const clusters = await pending

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(clusters).toHaveLength(1)
  })

  it("does not retry non-transient errors and records the sync failure", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}, 401))
    vi.stubGlobal("fetch", fetchMock)

    await expect(runSync()).rejects.toThrow(/HTTP 401/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mockLogError).toHaveBeenCalled()
    expect(mockUpsert).not.toHaveBeenCalled()
  })

  it("keeps syncing when a single upsert fails", async () => {
    const other = { uuid: "u-9", value: "Turla", meta: {} }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ response: [{ GalaxyCluster: apt28Cluster }, { GalaxyCluster: other }] }),
      ),
    )
    mockUpsert
      .mockResolvedValueOnce({ error: "boom" as unknown as null })
      .mockResolvedValueOnce({ error: null })

    const synced = await runSync()

    expect(mockUpsert).toHaveBeenCalledTimes(2)
    expect(synced).toBe(1)
    expect(mockLogComplete).toHaveBeenCalledWith(42, 1)
  })
})
