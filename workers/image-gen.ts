/**
 * AI hero image generation worker.
 *
 * Multi-provider support:
 * - Hugging Face Inference (free tier available)
 * - OpenAI DALL-E (legacy support)
 *
 * Images are persisted to Supabase Storage, not temporary URLs.
 *
 * Usage:
 *   pnpm workers:image                                         # fill missing only
 *   pnpm workers:image -- --actor sandworm --dry-run           # show prompt
 *   pnpm workers:image -- --actor sandworm --force             # regenerate one
 *   pnpm workers:image -- --top 25 --exclude sandworm          # batch top 25
 *   pnpm workers:image -- --limit 10                           # cap batch size
 *   pnpm workers:image -- --provider huggingface               # choose provider
 */

import { parseArgs } from "node:util"
import { createHash } from "node:crypto"
import { getSupabase } from "./shared/supabase.js"
import { withRetry, errorMessage } from "./shared/retry.js"
import { selectProviderChain, getProviderByName, generateWithFallback, type ImageProvider } from "./image-providers/index.js"
import { buildImagePrompt } from "./image-prompts.js"

// ---------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

interface ProcessResult {
  status: "ok" | "skipped" | "failed" | "dry-run"
  error?: string
}

interface CliOptions {
  actor?: string
  top?: string
  limit?: string
  force?: boolean
  dryRun?: boolean
  provider?: string
  exclude?: string[]
}

const rarityRank = { MYTHIC: 4, LEGENDARY: 3, EPIC: 2, RARE: 1 }

function rankActors(
  actors: Record<string, unknown>[]
): Record<string, unknown>[] {
  return [...actors].sort((a, b) => {
    const rarityA = rarityRank[a.rarity as keyof typeof rarityRank] ?? 0
    const rarityB = rarityRank[b.rarity as keyof typeof rarityRank] ?? 0
    if (rarityA !== rarityB) return rarityB - rarityA

    const threatA = (a.threat_level as number | undefined) ?? 0
    const threatB = (b.threat_level as number | undefined) ?? 0
    if (threatA !== threatB) return threatB - threatA

    const sourceCountA = Array.isArray(a.sources) ? a.sources.length : 0
    const sourceCountB = Array.isArray(b.sources) ? b.sources.length : 0
    if (sourceCountA !== sourceCountB) return sourceCountB - sourceCountA

    return String(a.canonical_name ?? "").localeCompare(String(b.canonical_name ?? ""))
  })
}

// ---------------------------------------------------------------------------
// Supabase Storage helpers
// ----------------------------------------------------------------------------

/**
 * Upload image bytes to Supabase Storage and return public URL.
 * Uses hash in path for idempotency — same prompt+seed = same file.
 *
 * Retries transient failures (gateway timeouts, 5xx, network blips) with
 * exponential backoff so a single flaky upload doesn't fail the whole batch.
 */
async function uploadToStorage(
  actorId: string,
  bytes: Buffer
): Promise<{ url: string; path: string } | null> {
  const supabase = getSupabase()
  const hash = createHash("sha1").update(bytes).digest("hex").slice(0, 12)
  const path = `actors/${actorId}/${hash}.png`

  try {
    return await withRetry(
      async () => {
        const { error } = await supabase.storage
          .from("actor-images")
          .upload(path, bytes, {
            contentType: "image/png",
            upsert: false, // Don't overwrite existing images
          })

        // "Already exists" means the bytes already landed — either from a prior
        // run or an earlier attempt whose response timed out after the upload
        // actually applied. Either way it's a success, not a retryable error.
        if (error && !error.message.includes("already exists")) {
          throw new Error(error.message)
        }

        const { data } = supabase.storage.from("actor-images").getPublicUrl(path)
        return { url: data.publicUrl, path }
      },
      {
        onRetry: ({ attempt, delayMs, error }) =>
          console.warn(
            `Storage upload for ${actorId} failed (${errorMessage(error)}); ` +
              `retrying in ${delayMs}ms (attempt ${attempt})`
          ),
      }
    )
  } catch (error) {
    console.error(`Storage upload failed for ${actorId}:`, errorMessage(error))
    return null
  }
}

// ---------------------------------------------------------------------------
// Should-skip logic
// ----------------------------------------------------------------------------

function shouldSkip(actor: Record<string, unknown>, opts: CliOptions): boolean {
  // Force flag overrides everything
  if (opts.force) return false

  // Skip curated actors
  if (actor.image_curated === true) {
    return true
  }

  // Skip if already has an image (unless force is set)
  if (actor.image_url) {
    return true
  }

  return false
}

// ---------------------------------------------------------------------------
// Actor processing
// ----------------------------------------------------------------------------

async function processActor(
  actor: Record<string, unknown>,
  providers: ImageProvider[],
  opts: CliOptions
): Promise<ProcessResult> {
  const actorId = String(actor.id ?? "unknown")

  if (shouldSkip(actor, opts)) {
    return { status: "skipped" }
  }

  const prompt = buildImagePrompt(actor)

  if (opts.dryRun) {
    console.log(`[dry-run] ${actorId}: ${prompt}`)
    return { status: "dry-run" }
  }

  console.log(`Generating image for ${actorId}...`)

  // Generate through the provider chain: bounded retries per provider,
  // explicit fallback to the next configured provider on exhaustion.
  const generated = await generateWithFallback(prompt, providers)
  if (!generated) {
    return { status: "failed", error: "All configured providers failed" }
  }

  // Upload to Supabase Storage
  const storageResult = await uploadToStorage(actorId, generated.bytes)
  if (!storageResult) {
    return { status: "failed", error: "Storage upload failed" }
  }

  // Update database
  const supabase = getSupabase()
  const { error } = await supabase
    .from("actors")
    .update({
      image_url: storageResult.url,
      image_prompt: prompt,
      image_storage_path: storageResult.path,
      image_provider: generated.provider,
      image_generated_at: new Date().toISOString(),
      media_last_updated: new Date().toISOString(),
    })
    .eq("id", actorId)

  if (error) {
    return { status: "failed", error: error.message }
  }

  console.log(`✓ ${actorId}: ${storageResult.url}`)
  return { status: "ok" }
}

// ---------------------------------------------------------------------------
// Actor fetching
// ----------------------------------------------------------------------------

export async function fetchActors(opts: CliOptions): Promise<Record<string, unknown>[]> {
  const supabase = getSupabase()

  // Single actor mode
  if (opts.actor) {
    const { data, error } = await supabase
      .from("actors")
      .select("*")
      .eq("id", opts.actor)
      .maybeSingle()

    if (error || !data) {
      throw new Error(`Actor '${opts.actor}' not found`)
    }
    return [data as Record<string, unknown>]
  }

  // Batch mode
  let query = supabase
    .from("actors")
    .select("*")

  // Only fetch actors without images — unless --force, which must be able to
  // regenerate existing ones (shouldSkip honors --force the same way).
  if (!opts.force) {
    query = query.is("image_url", null)
  }

  // Fetch a wide pool, then rank locally so image generation prioritizes
  // the same high-interest actors as the homepage.
  query = query.limit(1000)

  const { data, error } = await query

  if (error) {
    throw new Error(`Failed to fetch actors: ${error.message}`)
  }

  let actors = rankActors((data ?? []) as Record<string, unknown>[])

  // Apply exclusions
  if (opts.exclude && opts.exclude.length > 0) {
    actors = actors.filter((a) => !opts.exclude!.includes(String(a.id)))
  }

  const resultLimit = parseInt(opts.top ?? opts.limit ?? "100", 10)
  return actors.slice(0, resultLimit)
}

// ---------------------------------------------------------------------------
// Main entry point
// ----------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2)
  const { values } = parseArgs({
    args,
    options: {
      actor: { type: "string" },
      top: { type: "string" },
      limit: { type: "string" },
      force: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      provider: { type: "string" },
      exclude: { type: "string", multiple: true },
    },
    allowPositionals: true,
  })

  const opts: CliOptions = {
    actor: values.actor,
    top: values.top,
    limit: values.limit,
    force: values.force,
    dryRun: values["dry-run"],
    provider: values.provider,
    exclude: values.exclude,
  }

  // Select provider
  let providers: ImageProvider[]
  try {
    if (opts.provider) {
      const named = await getProviderByName(opts.provider)
      if (!named) {
        throw new Error(`Provider '${opts.provider}' not available or API key not set`)
      }
      providers = [named]
    } else {
      providers = await selectProviderChain()
    }
    console.log(`Provider chain: ${providers.map((p) => p.name).join(" -> ")}`)
  } catch (error) {
    console.error((error as Error).message)
    console.log("\nAvailable providers (set API key in environment):")
    console.log("  - Hugging Face (HF_API_KEY)")
    console.log("  - OpenAI DALL-E (OPENAI_API_KEY)")
    process.exit(1)
  }

  // Fetch actors to process
  const actors = await fetchActors(opts)
  console.log(`Processing ${actors.length} actor(s)`)

  // Process each actor
  const results = {
    ok: 0,
    skipped: 0,
    failed: 0,
    "dry-run": 0,
  }

  for (const actor of actors) {
    const result = await processActor(actor, providers, opts)
    results[result.status]++
    if (result.error) {
      console.warn(`  ✗ ${actor.id}: ${result.error}`)
    }
  }

  // Summary
  console.log("\n--- Summary ---")
  for (const [status, count] of Object.entries(results)) {
    if (count > 0) {
      console.log(`${status}: ${count}`)
    }
  }

  if (results.failed > 0) {
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
