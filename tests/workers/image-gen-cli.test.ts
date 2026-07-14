/**
 * CLI option handling for the image worker's actor query — specifically that
 * --force actually reaches actors that already have images (the batch query
 * previously always filtered to image_url IS NULL, so --force processed zero
 * imaged actors).
 */

import { describe, expect, it, vi, beforeEach } from "vitest"

const { isCalls, mockQuery } = vi.hoisted(() => {
  const isCalls: Array<[string, unknown]> = []
  // Chainable stub mimicking the supabase query builder; awaiting it (then)
  // resolves with a canned actor list.
  const mockQuery: Record<string, unknown> = {}
  Object.assign(mockQuery, {
    from: vi.fn(() => mockQuery),
    select: vi.fn(() => mockQuery),
    eq: vi.fn(() => mockQuery),
    maybeSingle: vi.fn(async () => ({ data: null, error: null })),
    is: vi.fn((column: string, value: unknown) => {
      isCalls.push([column, value])
      return mockQuery
    }),
    limit: vi.fn(() => mockQuery),
    then: (resolve: (v: unknown) => void) =>
      resolve({
        data: [
          { id: "sandworm", rarity: "MYTHIC", threat_level: 10, image_url: "https://img/x.png" },
          { id: "apt28", rarity: "LEGENDARY", threat_level: 9, image_url: null },
        ],
        error: null,
      }),
  })
  return { isCalls, mockQuery }
})

vi.mock("../../workers/shared/supabase", () => ({
  getSupabase: () => mockQuery,
}))

import { fetchActors } from "../../workers/image-gen"

describe("image-gen batch actor query", () => {
  beforeEach(() => {
    isCalls.length = 0
    vi.clearAllMocks()
  })

  it("fetches only image-less actors by default", async () => {
    await fetchActors({})
    expect(isCalls).toEqual([["image_url", null]])
  })

  it("--force fetches imaged actors too, so regeneration can proceed", async () => {
    const actors = await fetchActors({ force: true })
    expect(isCalls).toEqual([])
    // Both actors (with and without an existing image) are candidates
    expect(actors.map((a) => a.id).sort()).toEqual(["apt28", "sandworm"])
  })
})
