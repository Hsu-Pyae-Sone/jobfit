import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

// The Gemini client is replaced by a fake, so no network is used.
const generateContent = vi.fn();
vi.mock("@google/genai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@google/genai")>();
  return {
    ...actual,
    GoogleGenAI: class {
      models = { generateContent };
    },
  };
});

describe("AI provider: Gemini option and per-account access", () => {
  let ai: typeof import("@/lib/server/ai");
  let genai: typeof import("@google/genai");

  beforeAll(async () => {
    process.env.CAREERFIT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "careerfit-ai-provider-"));
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    process.env.GEMINI_API_KEY = "test-key-not-used";
    process.env.GEMINI_RETRY_DELAY_MS = "0";
    ai = await import("@/lib/server/ai");
    genai = await import("@google/genai");
    const ctx = await import("@/lib/server/context");
    await ctx.store().profileUpdate({ aiConsentAt: new Date().toISOString() });
  });

  afterEach(() => {
    delete process.env.GEMINI_FALLBACK_MODELS;
    delete process.env.AI_PROVIDER;
    delete process.env.AI_ALLOWED_EMAILS;
    delete process.env.GEMINI_MODEL;
    delete process.env.ANTHROPIC_API_KEY;
    generateContent.mockReset();
  });

  const Schema = z.object({ answer: z.string() });
  const content = [{ type: "text" as const, text: "Resume text" }];

  it("chooses the provider from the keys that are set", () => {
    expect(ai.aiProvider()).toBe("gemini");
    process.env.ANTHROPIC_API_KEY = "test-key-not-used";
    expect(ai.aiProvider()).toBe("anthropic");
    process.env.AI_PROVIDER = "gemini";
    expect(ai.aiProvider()).toBe("gemini");
  });

  it("uses a Gemini model by default and GEMINI_MODEL when set", () => {
    expect(ai.activeModel()).toBe("gemini-3.8-flash");
    process.env.GEMINI_MODEL = "gemini-custom";
    expect(ai.activeModel()).toBe("gemini-custom");
  });

  it("converts text, images and PDFs to Gemini parts", () => {
    const parts = ai.toGeminiParts([
      { type: "text", text: "hello" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1n" } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "cGRm" } },
    ]);
    expect(parts).toEqual([
      { text: "hello" },
      { inlineData: { mimeType: "image/png", data: "aW1n" } },
      { inlineData: { mimeType: "application/pdf", data: "cGRm" } },
    ]);
  });

  it("limits AI to the accounts in AI_ALLOWED_EMAILS", () => {
    expect(ai.aiAllowedFor("anyone@example.com")).toBe(true);
    process.env.AI_ALLOWED_EMAILS = "Me@Example.com, other@example.com";
    expect(ai.aiAllowedFor("me@example.com")).toBe(true);
    expect(ai.aiAllowedFor("someone@example.com")).toBe(false);
  });

  it("returns Gemini's JSON after checking it against the schema", async () => {
    generateContent.mockResolvedValue({ text: '{"answer":"ok"}', candidates: [{ finishReason: "STOP" }] });
    await expect(ai.runStructured(Schema, "system prompt", content, { cache: false })).resolves.toEqual({ answer: "ok" });
    const request = generateContent.mock.calls[0][0];
    expect(request.model).toBe("gemini-3.8-flash");
    expect(request.contents).toEqual([{ role: "user", parts: [{ text: "Resume text" }] }]);
    expect(request.config).toMatchObject({ systemInstruction: "system prompt", responseMimeType: "application/json" });
    expect(request.config.responseJsonSchema).toMatchObject({ type: "object", additionalProperties: false, required: ["answer"] });
  });

  it("asks Gemini to think briefly by default, and GEMINI_THINKING changes it", async () => {
    generateContent.mockResolvedValue({ text: '{"answer":"ok"}', candidates: [{ finishReason: "STOP" }] });
    await ai.runStructured(Schema, "system", content, { cache: false });
    expect(generateContent.mock.calls[0][0].config.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
    process.env.GEMINI_THINKING = "medium";
    expect(ai.geminiThinkingLevel()).toBe("MEDIUM");
    process.env.GEMINI_THINKING = "nonsense";
    expect(ai.geminiThinkingLevel()).toBe("LOW");
    delete process.env.GEMINI_THINKING;
  });

  it("rejects an answer that doesn't match the schema", async () => {
    generateContent.mockResolvedValue({ text: '{"wrong":1}', candidates: [{ finishReason: "STOP" }] });
    await expect(ai.runStructured(Schema, "system", content, { cache: false })).rejects.toMatchObject({ status: 502 });
  });

  it("reports cut-off and blocked answers", async () => {
    generateContent.mockResolvedValue({ text: "{", candidates: [{ finishReason: "MAX_TOKENS" }] });
    await expect(ai.runStructured(Schema, "system", content, { cache: false })).rejects.toMatchObject({ status: 422, message: expect.stringContaining("cut off") });
    generateContent.mockResolvedValue({ text: "", promptFeedback: { blockReason: "SAFETY" } });
    await expect(ai.runStructured(Schema, "system", content, { cache: false })).rejects.toMatchObject({ status: 422, message: expect.stringContaining("declined") });
  });

  it("explains a used-up free quota", async () => {
    generateContent.mockRejectedValue(new genai.ApiError({ message: "RESOURCE_EXHAUSTED", status: 429 }));
    await expect(ai.runStructured(Schema, "system", content, { cache: false })).rejects.toMatchObject({
      status: 429,
      message: expect.stringContaining("free Gemini quota"),
    });
  });

  it("explains a rejected Gemini key instead of showing Google's raw error", async () => {
    generateContent.mockRejectedValue(
      new genai.ApiError({ message: '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}', status: 400 }),
    );
    await expect(ai.runStructured(Schema, "system", content, { cache: false })).rejects.toMatchObject({
      status: 503,
      message: "The Gemini API key was rejected. Check GEMINI_API_KEY.",
    });
  });

  it("ignores spaces and quotes pasted around the Gemini key", () => {
    process.env.GEMINI_API_KEY = '  "test-key-not-used"\n';
    expect(ai.aiProvider()).toBe("gemini");
    process.env.GEMINI_API_KEY = "  ";
    expect(ai.aiProvider()).toBe(null);
    process.env.GEMINI_API_KEY = "test-key-not-used";
  });

  const busy = () => new genai.ApiError({ message: '{"error":{"code":503,"message":"This model is currently experiencing high demand."}}', status: 503 });
  const ok = { text: '{"answer":"ok"}', candidates: [{ finishReason: "STOP" }] };
  const modelsCalled = () => generateContent.mock.calls.map((c) => c[0].model);

  it("retries once when Google is busy", async () => {
    generateContent.mockRejectedValueOnce(busy()).mockResolvedValueOnce(ok);
    await expect(ai.runStructured(Schema, "system", content, { cache: false })).resolves.toEqual({ answer: "ok" });
    expect(modelsCalled()).toEqual(["gemini-3.8-flash", "gemini-3.8-flash"]);
  });

  it("switches to the backup model when the main one stays busy", async () => {
    generateContent.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy()).mockResolvedValueOnce(ok);
    await expect(ai.runStructured(Schema, "system", content, { cache: false })).resolves.toEqual({ answer: "ok" });
    expect(modelsCalled()).toEqual(["gemini-3.8-flash", "gemini-3.8-flash", "gemini-3.5-flash"]);
  });

  it("goes straight to the backup model when the main model's free quota is used up", async () => {
    generateContent.mockRejectedValueOnce(new genai.ApiError({ message: "RESOURCE_EXHAUSTED", status: 429 })).mockResolvedValueOnce(ok);
    await expect(ai.runStructured(Schema, "system", content, { cache: false })).resolves.toEqual({ answer: "ok" });
    expect(modelsCalled()).toEqual(["gemini-3.8-flash", "gemini-3.5-flash"]);
  });

  it("reports the main model's problem when every model fails", async () => {
    generateContent.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy()).mockRejectedValueOnce(new genai.ApiError({ message: "not found", status: 404 }));
    await expect(ai.runStructured(Schema, "system", content, { cache: false })).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining("busy or unavailable"),
    });
  });

  it("does not retry a rejected key", async () => {
    generateContent.mockRejectedValue(new genai.ApiError({ message: "API key not valid", status: 400 }));
    await expect(ai.runStructured(Schema, "system", content, { cache: false })).rejects.toMatchObject({ status: 503 });
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it("caps Gemini's answer length so a runaway answer can't use up the time limit", async () => {
    generateContent.mockResolvedValue(ok);
    await ai.runStructured(Schema, "system", content, { cache: false });
    expect(generateContent.mock.calls[0][0].config.maxOutputTokens).toBe(12000);
    expect(ai.geminiMaxOutputTokens(4000)).toBe(4000);
    process.env.GEMINI_MAX_OUTPUT_TOKENS = "20000";
    expect(ai.geminiMaxOutputTokens()).toBe(20000);
    delete process.env.GEMINI_MAX_OUTPUT_TOKENS;
  });

  it("lets GEMINI_FALLBACK_MODELS choose the backup models", () => {
    process.env.GEMINI_FALLBACK_MODELS = "model-b, model-c, gemini-3.8-flash";
    expect(ai.geminiModels()).toEqual(["gemini-3.8-flash", "model-b", "model-c"]);
    process.env.GEMINI_FALLBACK_MODELS = "";
    expect(ai.geminiModels()).toEqual(["gemini-3.8-flash"]);
  });

  it("names Google in the consent message when Gemini is used", () => {
    expect(ai.aiConsentMessage()).toContain("Google's Gemini API");
  });
});
