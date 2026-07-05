import { describe, expect, it } from "vitest"
import { isConfigured, mapMotivations, parseCluster } from "../../workers/misp-sync"
import { ThreatActorSchema } from "../../app/schema"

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
