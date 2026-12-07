import "server-only";
import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { ApiError as GeminiApiError, FinishReason, GoogleGenAI, ThinkingLevel, type Part } from "@google/genai";
import { z } from "zod";
import { ctx, store } from "./context";
import { HttpError } from "./errors";

export type AiProvider = "anthropic" | "gemini";

const hasAnthropicKey = () => Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
const geminiKey = () => process.env.GEMINI_API_KEY?.trim().replace(/^["']|["']$/g, "") ?? "";
const hasGeminiKey = () => Boolean(geminiKey());

/**
 * Which AI service this server uses. AI_PROVIDER picks one explicitly; otherwise Claude when its
 * key is set, else Gemini when its key is set, else none.
 */
export function aiProvider(): AiProvider | null {
  const pref = process.env.AI_PROVIDER?.trim().toLowerCase();
  if (pref === "gemini") return hasGeminiKey() ? "gemini" : null;
  if (pref === "anthropic") return hasAnthropicKey() ? "anthropic" : null;
  if (hasAnthropicKey()) return "anthropic";
  if (hasGeminiKey()) return "gemini";
  return null;
}

/** The model the active provider uses (CAREERFIT_MODEL for Claude, GEMINI_MODEL for Gemini). */
export function activeModel(): string {
  return aiProvider() === "gemini"
    ? process.env.GEMINI_MODEL || "gemini-3.8-flash"
    : process.env.CAREERFIT_MODEL || "claude-opus-5-5";
}

export class AiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

/** The server has an AI service set up (for anyone). */
export function aiConfigured(): boolean {
  return aiProvider() !== null;
}

/**
 * AI_ALLOWED_EMAILS (comma-separated) limits AI to those accounts; when it is empty, every
 * account may use AI.
 */
export function aiAllowedFor(email: string): boolean {
  const allowed = (process.env.AI_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return allowed.length === 0 || allowed.includes(email.trim().toLowerCase());
}

/** AI is set up and the current user may use it. Local mode is one person on their own machine. */
export function aiAvailable(): boolean {
  if (!aiConfigured()) return false;
  const c = ctx();
  return c.mode === "local" || aiAllowedFor(c.user.email);
}

function requireAiAvailable(): void {
  if (!aiConfigured()) throw new AiError("AI features aren't set up on this server.", 503);
  if (!aiAvailable()) throw new AiError("AI features aren't available for your account.", 403);
}

let anthropicClient: Anthropic | null = null;
function anthropic(): Anthropic {
  anthropicClient ??= new Anthropic({ maxRetries: 2, timeout: 10 * 60 * 1000 });
  return anthropicClient;
}

let geminiClient: GoogleGenAI | null = null;
function gemini(): GoogleGenAI {
  // Retries are handled in callGemini, so they fit inside the server time limit.
  geminiClient ??= new GoogleGenAI({ apiKey: geminiKey(), httpOptions: { timeout: 10 * 60 * 1000, retryOptions: { attempts: 1 } } });
  return geminiClient;
}

/**
 * Convert a Zod schema to a JSON schema accepted by structured outputs:
 * every object closed (additionalProperties: false) with all properties required.
 */
export function toStrictJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: "draft-2020-12" }) as Record<string, unknown>;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "$schema") continue;
      obj[k] = walk(v);
    }
    if (obj.type === "object" && obj.properties) {
      obj.additionalProperties = false;
      obj.required = Object.keys(obj.properties as object);
    }
    return obj;
  };
  return walk(json) as Record<string, unknown>;
}

export type UserContent = Anthropic.Beta.Messages.BetaContentBlockParam[];

interface RunOptions {
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  maxTokens?: number;
  /**
   * Reuse a stored result for identical inputs (default true). Generative steps the user
   * explicitly re-runs to get a different draft pass false.
   */
  cache?: boolean;
}

const AI_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** Per-user AI requests per day (cache hits are free). */
export function aiDailyLimit(): number {
  const n = Number(process.env.AI_DAILY_LIMIT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 40;
}

export function aiConsentMessage(): string {
  const service = aiProvider() === "gemini" ? "Google's Gemini API" : "Anthropic's Claude API";
  return `AI features send the information you provide to ${service}. Please review and allow this first.`;
}

/** AI calls send personal documents to the AI provider, so the user must have agreed to that. */
export async function requireAiConsent(): Promise<void> {
  const profile = await store().profileGet();
  if (!profile.aiConsentAt) throw new HttpError(428, aiConsentMessage(), { code: "ai_consent_required" });
}

export function aiCacheKey(schema: z.ZodType, system: string, content: UserContent, opts: RunOptions): string {
  const h = createHash("sha256");
  h.update(JSON.stringify([activeModel(), opts.effort ?? "high", opts.maxTokens ?? 0, toStrictJsonSchema(schema), system, content]));
  return `ai:${h.digest("hex")}`;
}

/** Convert the app's message content (text, base64 images and PDFs) to Gemini parts. */
export function toGeminiParts(content: UserContent): Part[] {
  return content.map((block): Part => {
    if (block.type === "text") return { text: block.text };
    if ((block.type === "image" || block.type === "document") && block.source.type === "base64") {
      return { inlineData: { mimeType: block.source.media_type, data: block.source.data } };
    }
    throw new AiError("This kind of input can't be sent to the Gemini API.", 400);
  });
}

/**
 * One structured call: streams (long outputs never hit HTTP timeouts), constrains the
 * response to `schema`, validates it with Zod, and enables server-side refusal fallback.
 */
export async function runStructured<T extends z.ZodType>(
  schema: T,
  system: string,
  content: UserContent,
  opts: RunOptions = {},
): Promise<z.infer<T>> {
  requireAiAvailable();
  await requireAiConsent();
  const s = store();
  const useCache = opts.cache !== false;
  const key = useCache ? aiCacheKey(schema, system, content, opts) : "";
  if (useCache) {
    const hit = schema.safeParse(await s.aiCacheGet<unknown>(key, AI_CACHE_MAX_AGE_MS));
    if (hit.success) return hit.data;
  }
  const used = await s.aiUsageIncrement();
  if (used > aiDailyLimit()) {
    throw new AiError(`You've reached today's limit of ${aiDailyLimit()} AI requests. Your saved work is unaffected; AI features will be available again tomorrow.`, 429);
  }

  const text = aiProvider() === "gemini" ? await callGemini(schema, system, content, opts) : await callAnthropic(schema, system, content, opts);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AiError("The AI returned an unreadable response. Please try again.", 502);
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new AiError("The AI response did not match the expected format. Please try again.", 502);
  }
  if (useCache) await s.aiCacheSet(key, result.data);
  return result.data;
}

const DECLINED = "The AI declined this request. Try rephrasing or removing unusual content from the inputs.";
const CUT_OFF = "The AI response was cut off because the input is very long. Try shortening the resume or job description.";

async function callAnthropic(schema: z.ZodType, system: string, content: UserContent, opts: RunOptions): Promise<string> {
  let message: Anthropic.Beta.Messages.BetaMessage;
  try {
    const stream = anthropic().beta.messages.stream({
      model: activeModel(),
      max_tokens: opts.maxTokens ?? 32000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system,
      messages: [{ role: "user", content }],
      output_config: {
        effort: opts.effort ?? "high",
        format: { type: "json_schema", schema: toStrictJsonSchema(schema) },
      },
    });
    message = await stream.finalMessage();
  } catch (err) {
    throw mapError(err);
  }

  if (message.stop_reason === "refusal") throw new AiError(DECLINED, 422);
  if (message.stop_reason === "max_tokens") throw new AiError(CUT_OFF, 422);
  return message.content
    .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

/**
 * How long Gemini "thinks" before answering. Thinking is slow, and one match analysis makes three
 * requests inside a 5-minute server limit, so the default is LOW. GEMINI_THINKING overrides it
 * (minimal, low, medium or high).
 */
export function geminiThinkingLevel(): ThinkingLevel {
  const levels: Record<string, ThinkingLevel> = {
    minimal: ThinkingLevel.MINIMAL,
    low: ThinkingLevel.LOW,
    medium: ThinkingLevel.MEDIUM,
    high: ThinkingLevel.HIGH,
  };
  return levels[process.env.GEMINI_THINKING?.trim().toLowerCase() ?? ""] ?? ThinkingLevel.LOW;
}

/** Gemini returns JSON constrained to the schema; Zod still validates it afterwards. */
/**
 * Models to try in order: GEMINI_MODEL first, then GEMINI_FALLBACK_MODELS (comma-separated,
 * default gemini-3.5-flash). Google sets free-tier limits per model, so a second model also helps
 * when the first one's quota is used up.
 */
export function geminiModels(): string[] {
  const primary = activeModel();
  const fallbacks = (process.env.GEMINI_FALLBACK_MODELS ?? "gemini-3.5-flash")
    .split(",")
    .map((m) => m.trim())
    .filter((m) => m && m !== primary);
  return [primary, ...fallbacks];
}

/**
 * Gemini sometimes keeps writing a structured answer far past its natural end. A lower ceiling
 * (GEMINI_MAX_OUTPUT_TOKENS, default 12000, thinking included) turns that into a quick "cut off"
 * message instead of a server timeout.
 */
export function geminiMaxOutputTokens(requested = 32000): number {
  const cap = Number(process.env.GEMINI_MAX_OUTPUT_TOKENS);
  return Math.min(requested, Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 12000);
}

/** Busy (500/503) or over quota (429): worth retrying or trying another model. */
const isGeminiBusy = (err: unknown) => err instanceof GeminiApiError && [429, 500, 503].includes(err.status);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function callGemini(schema: z.ZodType, system: string, content: UserContent, opts: RunOptions): Promise<string> {
  const request = {
    contents: [{ role: "user", parts: toGeminiParts(content) }],
    config: {
      systemInstruction: system,
      maxOutputTokens: geminiMaxOutputTokens(opts.maxTokens),
      responseMimeType: "application/json",
      responseJsonSchema: toStrictJsonSchema(schema),
      thinkingConfig: { thinkingLevel: geminiThinkingLevel() },
    },
  };
  const retryDelayMs = Number(process.env.GEMINI_RETRY_DELAY_MS ?? 3000);
  const models = geminiModels();
  let firstError: unknown;
  let response: Awaited<ReturnType<GoogleGenAI["models"]["generateContent"]>> | undefined;

  for (const [i, model] of models.entries()) {
    // One quick retry on the same model when Google is busy; a used-up quota goes straight to the next model.
    for (let attempt = 1; attempt <= 2 && !response; attempt++) {
      const started = Date.now();
      try {
        response = await gemini().models.generateContent({ model, ...request });
        // Timing and token counts only, to diagnose slow requests; never the content.
        const u = response.usageMetadata;
        console.log(
          `[ai] Gemini ${model} answered in ${((Date.now() - started) / 1000).toFixed(1)}s: ${u?.promptTokenCount ?? "?"} in, ` +
            `${u?.candidatesTokenCount ?? "?"} out, ${u?.thoughtsTokenCount ?? 0} thinking, finish ${response.candidates?.[0]?.finishReason ?? "?"}`,
        );
      } catch (err) {
        console.error(`[ai] Gemini ${model} failed after ${((Date.now() - started) / 1000).toFixed(1)}s`);
        if (i === 0) firstError ??= err;
        else console.error(`[ai] Gemini fallback model ${model} failed:`, err instanceof GeminiApiError ? err.status : "no status");
        if (i === 0 && !isGeminiBusy(err)) throw mapGeminiError(err);
        if (!isGeminiBusy(err) || (err as GeminiApiError).status === 429) break;
        if (attempt === 1) await wait(retryDelayMs);
      }
    }
    if (response) break;
  }
  if (!response) throw mapGeminiError(firstError);

  if (response.promptFeedback?.blockReason) throw new AiError(DECLINED, 422);
  const reason = response.candidates?.[0]?.finishReason;
  if (reason === FinishReason.MAX_TOKENS) throw new AiError(CUT_OFF, 422);
  if (reason && reason !== FinishReason.STOP) throw new AiError(DECLINED, 422);
  return response.text ?? "";
}

function mapGeminiError(err: unknown): AiError {
  if (err instanceof AiError) return err;
  // Logged for diagnosis: Google's status and error text only, never the user's documents.
  console.error("[ai] Gemini request failed:", err instanceof GeminiApiError ? err.status : "no status", String((err as Error)?.message ?? err).slice(0, 400));
  if (err instanceof GeminiApiError) {
    // Google reports a wrong key as 400 API_KEY_INVALID rather than 401.
    if (err.status === 401 || err.status === 403 || /API_KEY_INVALID|API key not valid/i.test(err.message)) {
      return new AiError("The Gemini API key was rejected. Check GEMINI_API_KEY.", 503);
    }
    if (err.status === 404) return new AiError("The Gemini model wasn't found. Check GEMINI_MODEL.", 503);
    if (err.status === 429) {
      return new AiError("The free Gemini quota is used up for now. Google limits free requests per minute and per day; try again later.", 429);
    }
    if (err.status === 400) return new AiError(`The AI request was rejected: ${err.message}`, 400);
    if (err.status === 500 || err.status === 503) {
      return new AiError(`Google's Gemini service is busy or unavailable right now (${err.status}). Try again in a minute.`, 503);
    }
    return new AiError(`AI service error (${err.status}). Please try again.`, 502);
  }
  return new AiError("Could not reach the AI service. Check your internet connection.", 502);
}

function mapError(err: unknown): AiError {
  if (err instanceof AiError) return err;
  if (err instanceof Anthropic.AuthenticationError) return new AiError("The Anthropic API key was rejected. Check ANTHROPIC_API_KEY.", 503);
  if (err instanceof Anthropic.PermissionDeniedError) return new AiError("This API key does not have access to the configured model.", 503);
  if (err instanceof Anthropic.RateLimitError) return new AiError("The AI service is rate limited right now. Wait a minute and try again.", 429);
  if (err instanceof Anthropic.BadRequestError) return new AiError(`The AI request was rejected: ${err.message}`, 400);
  if (err instanceof Anthropic.APIConnectionError) return new AiError("Could not reach the AI service. Check your internet connection.", 502);
  if (err instanceof Anthropic.APIError) return new AiError(`AI service error (${err.status ?? "unknown"}). Please try again.`, 502);
  return new AiError("Unexpected error while contacting the AI service.", 500);
}
