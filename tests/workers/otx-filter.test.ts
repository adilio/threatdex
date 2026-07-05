import { describe, expect, it } from "vitest"
import {
  extractActorCandidate,
  isLikelyPollutedOtxActorName,
  looksLikeActorName,
} from "../../workers/shared/otx-filter"

describe("OTX actor-name filtering", () => {
  it("accepts common actor alias shapes", () => {
    expect(looksLikeActorName("APT28")).toBe(true)
    expect(looksLikeActorName("APT-C-36")).toBe(true)
    expect(looksLikeActorName("UNC5174")).toBe(true)
    expect(looksLikeActorName("UAT-9686")).toBe(true)
    expect(looksLikeActorName("Salt Typhoon")).toBe(true)
    expect(looksLikeActorName("Cloud Atlas")).toBe(true)
    expect(looksLikeActorName("MuddyWater")).toBe(true)
  })

  it("rejects article-title names that old OTX syncs inserted", () => {
    expect(looksLikeActorName("CoolClient backdoor updated, new data stealing tools used")).toBe(false)
    expect(looksLikeActorName("Chronology of MuddyWater APT Attacks Targeting the Middle East")).toBe(false)
    expect(looksLikeActorName("APT Group Expands Toolset With New GoGra Linux Backdoor")).toBe(false)
    expect(looksLikeActorName("Whispering in the dark")).toBe(false)
  })

  it("extracts actor aliases from tags before considering the title", () => {
    expect(
      extractActorCandidate({
        name: "Chronology of MuddyWater APT Attacks Targeting the Middle East",
        tags: ["apt", "threat-actor", "MuddyWater"],
      })
    ).toBe("MuddyWater")
  })

  it("does not infer actors from polluted article titles without a clean alias tag", () => {
    expect(
      extractActorCandidate({
        name: "CoolClient backdoor updated, new data stealing tools used",
        tags: ["apt", "threat-actor"],
      })
    ).toBeNull()

    expect(
      extractActorCandidate({
        name: "Chronology of MuddyWater APT Attacks Targeting the Middle East",
        tags: ["apt", "threat-actor"],
      })
    ).toBeNull()
  })

  it("uses the same predicate for conservative cleanup", () => {
    expect(isLikelyPollutedOtxActorName("CoolClient backdoor updated, new data stealing tools used")).toBe(true)
    expect(isLikelyPollutedOtxActorName("Salt Typhoon")).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// T2 hardening: known-actor resolution + fail-closed title creation.
// The example titles below are real pollution rows observed in production.
// ---------------------------------------------------------------------------

import {
  buildKnownActorIndex,
  matchKnownActor,
  titleCandidateAllowed,
  extractActorCandidateWithOrigin,
} from "../../workers/shared/otx-filter"

const KNOWN = buildKnownActorIndex([
  { id: "tonto-team", canonical_name: "Tonto Team", aliases: ["CactusPete"] },
  { id: "konni", canonical_name: "Konni", aliases: ["APT37 adjacent"] },
  { id: "shell-crew", canonical_name: "Shell Crew", aliases: ["Deep Panda"] },
  { id: "apt42", canonical_name: "APT42", aliases: [] },
  { id: "ta", canonical_name: "TA", aliases: [] }, // too short — must not index
])

describe("matchKnownActor (real production pollution examples)", () => {
  it("resolves 'Nice Try Tonto Team' to Tonto Team", () => {
    expect(matchKnownActor("Nice Try Tonto Team", KNOWN)?.id).toBe("tonto-team")
  })

  it("resolves 'Konni APT CISAC Lure' to Konni", () => {
    expect(matchKnownActor("Konni APT CISAC Lure", KNOWN)?.id).toBe("konni")
  })

  it("resolves 'Shell Crew Variant StreamEx' to Shell Crew", () => {
    expect(matchKnownActor("Shell Crew Variant StreamEx", KNOWN)?.id).toBe("shell-crew")
  })

  it("resolves \"Untangling Iran's APT42 Operations\" to APT42", () => {
    expect(matchKnownActor("Untangling Iran's APT42 Operations", KNOWN)?.id).toBe("apt42")
  })

  it("resolves via aliases too", () => {
    expect(matchKnownActor("CactusPete strikes again", KNOWN)?.id).toBe("tonto-team")
  })

  it("returns null when nothing matches", () => {
    expect(matchKnownActor("Completely Unrelated Report", KNOWN)).toBeNull()
  })

  it("never indexes short or generic keys", () => {
    // 'TA' is 2 chars — a title containing the word 'ta' must not match
    expect(matchKnownActor("Delta Force Update", KNOWN)).toBeNull()
  })
})

describe("titleCandidateAllowed (fail-closed creation from titles)", () => {
  it("allows compact names and actor codes", () => {
    expect(titleCandidateAllowed("Lazarus")).toBe(true)
    expect(titleCandidateAllowed("Mustang Panda")).toBe(true)
    expect(titleCandidateAllowed("APT41")).toBe(true)
    expect(titleCandidateAllowed("UNC 2452")).toBe(true)
  })

  it("rejects unresolved multi-word titles (the production junk class)", () => {
    expect(titleCandidateAllowed("Nice Try Tonto Team")).toBe(false)
    expect(titleCandidateAllowed("Konni APT CISAC Lure")).toBe(false)
    expect(titleCandidateAllowed("Shell Crew Variant StreamEx")).toBe(false)
  })
})

describe("extractActorCandidateWithOrigin", () => {
  it("prefers tags and reports the tag origin", () => {
    const candidate = extractActorCandidateWithOrigin({
      name: "Some long report title about things",
      tags: ["apt", "Mustang Panda"],
    })
    expect(candidate).toEqual({ name: "Mustang Panda", origin: "tag" })
  })

  it("falls back to a clean title with the title origin", () => {
    const candidate = extractActorCandidateWithOrigin({
      name: "Sandworm",
      tags: ["apt"],
    })
    expect(candidate).toEqual({ name: "Sandworm", origin: "title" })
  })
})
