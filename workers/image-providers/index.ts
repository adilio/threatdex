/**
 * Image generation provider abstraction.
 *
 * Supports multiple image generation providers:
 * - Hugging Face Inference (free tier available)
 * - OpenAI DALL-E (legacy, for compatibility)
 */

export interface ImageProvider {
  name: string
  generate(prompt: string): Promise<Buffer | null>
}

export interface ImageProviderOptions {
  size?: `${number}x${number}`
  quality?: "standard" | "hd"
  style?: "vivid" | "natural"
}

/**
 * Select every configured provider, in precedence order.
 *
 * This is THE provider path (documented in docs/ARCHITECTURE.md):
 * 1. Hugging Face (HF_API_KEY) — primary; FLUX models, free tier.
 * 2. OpenAI DALL-E (OPENAI_API_KEY) — explicit fallback when configured.
 *
 * Generation attempts each provider with bounded retries and falls through
 * to the next on exhaustion — see generateWithFallback().
 */
export async function selectProviderChain(): Promise<ImageProvider[]> {
  const chain: ImageProvider[] = []
  if (process.env.HF_API_KEY) {
    const { huggingFaceProvider } = await import("./huggingface.js")
    chain.push(huggingFaceProvider())
  }
  if (process.env.OPENAI_API_KEY) {
    const { openAiProvider } = await import("./openai.js")
    chain.push(openAiProvider())
  }
  if (chain.length === 0) {
    throw new Error(
      "No image provider API key found. Set one of: HF_API_KEY or OPENAI_API_KEY"
    )
  }
  return chain
}

export interface GenerationResult {
  bytes: Buffer
  provider: string
}

/**
 * Generate an image through the provider chain with bounded retries.
 *
 * Per provider: up to maxAttempts tries with exponential backoff on
 * TRANSIENT errors only (429/5xx/timeouts/network). Non-transient errors and
 * exhausted retries fall through to the next provider. Returns null only
 * when every configured provider has failed — total work is strictly
 * bounded by (providers × maxAttempts).
 */
export async function generateWithFallback(
  prompt: string,
  providers: ImageProvider[],
  retry: { maxAttempts?: number; baseDelayMs?: number; sleep?: (ms: number) => Promise<void> } = {}
): Promise<GenerationResult | null> {
  const { withRetry, errorMessage } = await import("../shared/retry.js")

  for (const provider of providers) {
    try {
      const bytes = await withRetry(
        async () => {
          const result = await provider.generate(prompt)
          if (!result) {
            throw new Error(`${provider.name} returned no image data`)
          }
          return result
        },
        {
          maxAttempts: retry.maxAttempts ?? 3,
          baseDelayMs: retry.baseDelayMs,
          sleep: retry.sleep,
          onRetry: ({ attempt, delayMs, error }) =>
            console.warn(
              `${provider.name} generation failed (${errorMessage(error)}); ` +
                `retrying in ${delayMs}ms (attempt ${attempt})`
            ),
        }
      )
      return { bytes, provider: provider.name }
    } catch (error) {
      console.warn(
        `${provider.name} exhausted or failed permanently (${errorMessage(error)}) — ` +
          (providers.indexOf(provider) < providers.length - 1
            ? "falling back to the next provider"
            : "no providers left")
      )
    }
  }

  return null
}

/**
 * Select a specific provider by name.
 * Useful for --provider CLI flag override.
 */
export async function getProviderByName(name: string): Promise<ImageProvider | null> {
  switch (name.toLowerCase()) {
    case "hf":
    case "huggingface":
      if (process.env.HF_API_KEY) {
        const { huggingFaceProvider } = await import("./huggingface.js")
        return huggingFaceProvider()
      }
      return null
    case "openai":
    case "dall-e":
      if (process.env.OPENAI_API_KEY) {
        const { openAiProvider } = await import("./openai.js")
        return openAiProvider()
      }
      return null
    default:
      return null
  }
}
