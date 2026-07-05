import { describe, expect, it, vi } from "vitest"
import { generateWithFallback, type ImageProvider } from "../../workers/image-providers/index"

const noSleep = () => Promise.resolve()

function provider(name: string, impl: () => Promise<Buffer | null>): ImageProvider {
  return { name, generate: vi.fn(impl) }
}

describe("generateWithFallback", () => {
  it("returns the first provider's bytes on success", async () => {
    const a = provider("a", async () => Buffer.from("img-a"))
    const b = provider("b", async () => Buffer.from("img-b"))

    const result = await generateWithFallback("prompt", [a, b], { sleep: noSleep })

    expect(result?.provider).toBe("a")
    expect(result?.bytes.toString()).toBe("img-a")
    expect(b.generate).not.toHaveBeenCalled()
  })

  it("retries transient failures with bounded attempts, then succeeds", async () => {
    let calls = 0
    const flaky = provider("flaky", async () => {
      calls++
      if (calls < 3) throw new Error("503 Service Unavailable")
      return Buffer.from("eventually")
    })

    const result = await generateWithFallback("prompt", [flaky], {
      maxAttempts: 3,
      sleep: noSleep,
    })

    expect(result?.provider).toBe("flaky")
    expect(calls).toBe(3)
  })

  it("falls back to the next provider when the first is exhausted", async () => {
    const down = provider("down", async () => {
      throw new Error("504 Gateway Timeout")
    })
    const backup = provider("backup", async () => Buffer.from("saved"))

    const result = await generateWithFallback("prompt", [down, backup], {
      maxAttempts: 2,
      sleep: noSleep,
    })

    expect(result?.provider).toBe("backup")
    expect(down.generate).toHaveBeenCalledTimes(2)
  })

  it("does not retry non-transient errors — falls straight to the next provider", async () => {
    const unauthorized = provider("unauthorized", async () => {
      throw new Error("401 invalid api key")
    })
    const backup = provider("backup", async () => Buffer.from("saved"))

    const result = await generateWithFallback("prompt", [unauthorized, backup], {
      maxAttempts: 4,
      sleep: noSleep,
    })

    expect(result?.provider).toBe("backup")
    expect(unauthorized.generate).toHaveBeenCalledTimes(1)
  })

  it("returns null when every provider fails — total work stays bounded", async () => {
    const a = provider("a", async () => {
      throw new Error("timeout")
    })
    const b = provider("b", async () => {
      throw new Error("timeout")
    })

    const result = await generateWithFallback("prompt", [a, b], {
      maxAttempts: 2,
      sleep: noSleep,
    })

    expect(result).toBeNull()
    expect(a.generate).toHaveBeenCalledTimes(2)
    expect(b.generate).toHaveBeenCalledTimes(2)
  })

  it("treats a null return as a non-transient provider failure", async () => {
    const empty = provider("empty", async () => null)
    const backup = provider("backup", async () => Buffer.from("saved"))

    const result = await generateWithFallback("prompt", [empty, backup], { sleep: noSleep })

    expect(result?.provider).toBe("backup")
    expect(empty.generate).toHaveBeenCalledTimes(1)
  })
})
