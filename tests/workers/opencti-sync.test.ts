import { describe, expect, it } from "vitest"
import {
  isConfigured,
  mapMotivations,
  mapSophistication,
  parseIntrusionSet,
} from "../../workers/opencti-sync"
import { ThreatActorSchema } from "../../app/schema"

const lazarusNode = {
  id: "0e9ecbde-1234-4f0f-bf6c-aaaaaaaaaaaa",
  standard_id: "intrusion-set--4f0f0e9e-1111-2222-3333-444444444444",
  name: "Lazarus Group",
  description:
    "North Korean state-sponsored intrusion set responsible for financially motivated operations and espionage.",
  aliases: ["HIDDEN COBRA", "Guardians of Peace", "Lazarus Group"],
  first_seen: "2009-01-01T00:00:00.000Z",
  last_seen: "2026-03-01T00:00:00.000Z",
  primary_motivation: "organizational-gain",
  secondary_motivations: ["ideology"],
  sophistication: "expert",
  resource_level: "government",
  created: "2020-01-01T00:00:00.000Z",
  modified: "2026-03-02T00:00:00.000Z",
}

describe("OpenCTI sync", () => {
  it("is not configured without OPENCTI_URL / OPENCTI_API_KEY", () => {
    expect(isConfigured()).toBe(false)
  })

  it("normalises an intrusion set into a schema-conformant ThreatActor", () => {
    const actor = parseIntrusionSet(lazarusNode)

    expect(actor).not.toBeNull()
    const parsed = ThreatActorSchema.parse(actor)

    expect(parsed.id).toBe("lazarus-group")
    expect(parsed.canonicalName).toBe("Lazarus Group")
    expect(parsed.aliases).toEqual(["HIDDEN COBRA", "Guardians of Peace"])
    expect(parsed.motivation).toEqual(["financial", "hacktivism"])
    expect(parsed.sophistication).toBe("Very High")
    expect(parsed.firstSeen).toBe("2009")
    expect(parsed.lastSeen).toBe("2026")
    expect(parsed.sources[0].source).toBe("opencti")
    expect(parsed.sources[0].sourceId).toBe(lazarusNode.standard_id)
  })

  it("derives sophistication from resource level when the STIX field is absent", () => {
    const actor = parseIntrusionSet({
      ...lazarusNode,
      sophistication: null,
    })

    // resource_level=government marks it state-sponsored
    expect(actor?.sophistication).toBe("High")
  })

  it("maps the STIX sophistication open vocab onto the ThreatDex scale", () => {
    expect(mapSophistication("none")).toBe("Low")
    expect(mapSophistication("intermediate")).toBe("Medium")
    expect(mapSophistication("advanced")).toBe("High")
    expect(mapSophistication("expert")).toBe("Very High")
    expect(mapSophistication("strategic")).toBe("Nation-State Elite")
    expect(mapSophistication("weird-value")).toBeNull()
    expect(mapSophistication(null)).toBeNull()
  })

  it("maps STIX motivations onto the canonical vocabulary and drops unknowns", () => {
    expect(mapMotivations(["organizational-gain", "dominance", "unpredictable"])).toEqual([
      "financial",
      "military",
    ])
  })

  it("rejects nodes without a usable name", () => {
    expect(parseIntrusionSet({ ...lazarusNode, name: "" })).toBeNull()
    expect(parseIntrusionSet({ ...lazarusNode, name: "y".repeat(80) })).toBeNull()
  })

  it("falls back to created/modified years when first/last seen are absent", () => {
    const actor = parseIntrusionSet({
      ...lazarusNode,
      first_seen: null,
      last_seen: null,
    })
    expect(actor?.firstSeen).toBe("2020")
    expect(actor?.lastSeen).toBe("2026")
  })
})
