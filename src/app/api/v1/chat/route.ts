import { NextResponse } from "next/server"
import { validateApiKey } from "@/lib/apiKey"
import { walletService } from "@/lib/wallet"
import { query } from "@/lib/db"
import { sendOpenRouterChat, normalizeChatModelId } from "@/lib/openrouter"

// Default multimodal model (Text + Vision) for Public API /api/v1/chat
const DEFAULT_API_MODEL_ID = "deepseek/deepseek-v4.1-flash-1017"
const DEFAULT_API_MODEL_NAME = "DeepSeek: DeepSeek V4.1 Flash"
const LEGACY_PUBLIC_MODEL_NAME = "nobrain-1.5"

/**
 * Extract clean text from OpenRouter completion message content
 * (handles both string and array-of-parts responses, strips <think> blocks).
 */
function extractResponseText(rawContent: any): string {
  if (typeof rawContent === "string") {
    return rawContent.replace(/<think>[\s\S]*?<\/think>/g, "").trim()
  }
  if (Array.isArray(rawContent)) {
    const joined = rawContent
      .map((part: any) => {
        if (typeof part === "string") return part
        if (typeof part?.text === "string") return part.text
        return ""
      })
      .filter(Boolean)
      .join("\n")
    return joined.replace(/<think>[\s\S]*?<\/think>/g, "").trim()
  }
  if (rawContent == null) return ""
  return String(rawContent).replace(/<think>[\s\S]*?<\/think>/g, "").trim()
}

/**
 * POST /api/v1/chat
 *
 * Request body:
 *   message       string          REQUIRED (unless image_urls/image_url provided)
 *   image_urls    string|string[] OPTIONAL  Public image URLs or data URLs for vision analysis
 *   image_url     string          OPTIONAL  Shorthand for a single image URL
 *   history       array           OPTIONAL  [{role:"user"|"assistant", content:"..."}]
 *   system_prompt string          OPTIONAL  Custom system prompt
 *   model         string          OPTIONAL  Defaults to deepseek/deepseek-v4.1-flash-1017
 *   temperature   number          OPTIONAL  Sampling temperature (default 0.7)
 *   max_tokens    number          OPTIONAL  Max output tokens (default 4096)
 *
 * Headers:
 *   Authorization: Bearer nbr_<key>
 *   Origin / Referer  (domain-protection check)
 *
 * Response:
 *   { success: true, response: string, model: string, usage: { input_tokens, output_tokens } }
 */
export async function POST(req: Request) {
  // ── Auth ──────────────────────────────────────────────────────────────────
  const authHeader = req.headers.get("authorization")
  const originHeader = req.headers.get("origin") || req.headers.get("referer") || null

  const validation = await validateApiKey(authHeader, originHeader)
  if (!validation.valid) {
    return NextResponse.json({ success: false, error: validation.error }, { status: 401 })
  }
  const userId = validation.userId!

  // ── Parse body ────────────────────────────────────────────────────────────
  let body: any
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ success: false, error: "Invalid JSON body." }, { status: 400 })
  }

  const rawMessage: string = typeof body.message === "string" ? body.message.trim() : ""

  // image_urls accepts: string, string[], or omitted
  // image_url (singular) also accepted as shorthand
  const rawImageUrls = body.image_urls ?? body.image_url ?? null
  const imageUrls: string[] = Array.isArray(rawImageUrls)
    ? rawImageUrls.filter((u: any) => typeof u === "string" && u.trim()).map((u: string) => u.trim())
    : typeof rawImageUrls === "string" && rawImageUrls.trim()
      ? [rawImageUrls.trim()]
      : []

  if (!rawMessage && imageUrls.length === 0) {
    return NextResponse.json(
      { success: false, error: "message or image_urls is required." },
      { status: 400 }
    )
  }

  const message = rawMessage || "What is in this image?"

  const rawHistory: Array<{ role: string; content: any; image_url?: string; image_urls?: string[] }> =
    Array.isArray(body.history) ? body.history : []

  // ── Resolve model (always defaults to DeepSeek V4.1 Flash via OpenRouter) ─
  const rawRequestedModel = typeof body.model === "string" ? normalizeChatModelId(body.model) : ""
  const isDefaultOrLegacy =
    !rawRequestedModel ||
    rawRequestedModel === LEGACY_PUBLIC_MODEL_NAME ||
    rawRequestedModel === "deepseek-v4.1-flash" ||
    rawRequestedModel === DEFAULT_API_MODEL_ID

  let modelRecord: any = null

  if (!isDefaultOrLegacy) {
    const rows = await query<any>(
      "SELECT * FROM platform_models WHERE id = ? AND is_active = 1 AND provider = 'openrouter' LIMIT 1",
      [rawRequestedModel]
    )
    if (rows.length > 0) {
      modelRecord = rows[0]
    }
  }

  if (!modelRecord) {
    const defaultRows = await query<any>(
      "SELECT * FROM platform_models WHERE id = ? LIMIT 1",
      [DEFAULT_API_MODEL_ID]
    )
    if (defaultRows.length > 0) {
      modelRecord = defaultRows[0]
    }
  }

  const pricing = walletService.getPricingConfig()
  if (!modelRecord) {
    modelRecord = {
      id: DEFAULT_API_MODEL_ID,
      name: DEFAULT_API_MODEL_NAME,
      provider: "openrouter",
      input_price_per_million: 15,
      output_price_per_million: 72,
      input_text: 1,
      input_image: 1,
      output_text: 1,
      output_image: 0,
    }
  }

  const activeModelId = modelRecord.id || DEFAULT_API_MODEL_ID
  const inputPricePerM = Number(modelRecord.input_price_per_million) || pricing.inputPerMillionPrice
  const outputPricePerM = Number(modelRecord.output_price_per_million) || pricing.outputPerMillionPrice

  // ── Wallet check ──────────────────────────────────────────────────────────
  if (pricing.prepaidOnly) {
    const balance = await walletService.getBalance(userId)
    const minCost =
      (200 / 1_000_000) * inputPricePerM +
      (200 / 1_000_000) * outputPricePerM
    if (balance < minCost) {
      return NextResponse.json(
        { success: false, error: "Insufficient quota. Please recharge your wallet." },
        { status: 402 }
      )
    }
  }

  // ── Build OpenRouter multimodal messages ──────────────────────────────────
  const systemPrompt: string | null =
    typeof body.system_prompt === "string" && body.system_prompt.trim().length > 0
      ? body.system_prompt.trim()
      : null

  const orMessages: Array<{ role: "system" | "user" | "assistant"; content: any }> = []

  if (systemPrompt) {
    orMessages.push({ role: "system", content: systemPrompt })
  }

  for (const h of rawHistory) {
    if (!h) continue
    const role: "user" | "assistant" = h.role === "assistant" ? "assistant" : "user"

    if (Array.isArray(h.content) && h.content.length > 0) {
      orMessages.push({ role, content: h.content })
      continue
    }

    const text = typeof h.content === "string" ? h.content.trim() : ""
    const histImages: string[] = Array.isArray(h.image_urls)
      ? h.image_urls.filter((u) => typeof u === "string" && u.trim())
      : typeof h.image_url === "string" && h.image_url.trim()
        ? [h.image_url.trim()]
        : []

    if (!text && histImages.length === 0) continue

    if (role === "user" && histImages.length > 0 && modelRecord.input_image !== 0) {
      orMessages.push({
        role: "user",
        content: [
          { type: "text", text: text || "Image attached" },
          ...histImages.map((url) => ({ type: "image_url", image_url: { url } })),
        ],
      })
    } else {
      orMessages.push({ role, content: text })
    }
  }

  // Current user turn (text + optional vision images)
  if (imageUrls.length > 0 && modelRecord.input_image !== 0) {
    orMessages.push({
      role: "user",
      content: [
        { type: "text", text: message },
        ...imageUrls.map((url) => ({ type: "image_url", image_url: { url } })),
      ],
    })
  } else {
    orMessages.push({ role: "user", content: message })
  }

  const temperature =
    typeof body.temperature === "number" && Number.isFinite(body.temperature)
      ? Math.min(2, Math.max(0, body.temperature))
      : 0.7

  const maxTokens =
    typeof body.max_tokens === "number" && Number.isFinite(body.max_tokens) && body.max_tokens > 0
      ? Math.min(16384, Math.floor(body.max_tokens))
      : 4096

  // ── Call OpenRouter (DeepSeek V4.1 Flash) ─────────────────────────────────
  try {
    const completion = await sendOpenRouterChat({
      model: activeModelId,
      messages: orMessages,
      temperature,
      maxTokens,
    })

    const rawContent = completion?.choices?.[0]?.message?.content
    const responseText = extractResponseText(rawContent)

    if (!responseText) {
      console.warn("[v1/chat] Empty response content from OpenRouter:", JSON.stringify(completion?.choices?.[0]))
      return NextResponse.json(
        { success: false, error: "AI returned an empty response. Please try again." },
        { status: 502 }
      )
    }

    const inputTokens =
      completion?.usage?.prompt_tokens || Math.max(1, Math.ceil(message.length / 4))
    const outputTokens =
      completion?.usage?.completion_tokens || Math.max(1, Math.ceil(responseText.length / 4))

    if (pricing.prepaidOnly) {
      await walletService
        .deductForChatUsage(userId, inputTokens, outputTokens, {
          inputPerMillionPrice: inputPricePerM,
          outputPerMillionPrice: outputPricePerM,
          modelName: modelRecord.name || DEFAULT_API_MODEL_NAME,
        })
        .catch((err) => {
          console.error("[v1/chat] Wallet deduction error:", err)
        })
    }

    return NextResponse.json({
      success: true,
      response: responseText,
      model: activeModelId,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
      },
    })
  } catch (err: any) {
    console.error("[v1/chat] OpenRouter error:", err?.message)
    return NextResponse.json(
      { success: false, error: err?.message || "AI service error. Please try again." },
      { status: 500 }
    )
  }
}
