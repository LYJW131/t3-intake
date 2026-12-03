import { setTimeout as sleep } from "node:timers/promises";

import type { FetchLike } from "./jev-triage.ts";
import type { ReasoningEffort } from "./types.ts";

export const DEFAULT_MAGPIE_BASE_URL = "http://127.0.0.1:3425/v1";
export const DEFAULT_FAST_MODEL = "anthropic/claude-haiku-5-5";
export const DEFAULT_L1_MODEL = "anthropic/claude-sonnet-5-5";

export interface ChatToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  toolChoice?: "auto" | "required" | { type: "function"; function: { name: string } };
  maxTokens?: number;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  responseFormat?: { type: "json_object" };
}

export interface ChatCompletionResult {
  ok: boolean;
  model: string;
  content: string | null;
  toolCalls: ChatToolCall[];
  finishReason: string | null;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
  error: string | null;
}

export interface LlmClientConfig {
  baseUrl?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number) => Promise<unknown>;
}

function estimateCostUsd(model: string, promptTokens: number, completionTokens: number): number {
  const lower = model.toLowerCase();
  if (lower.includes("haiku-5-5") || lower.includes("flash-lite")) {
    return (promptTokens * 0.1 + completionTokens * 0.5) / 1_000_000;
  }
  if (lower.includes("deepseek-flash")) {
    return (promptTokens * 0.15 + completionTokens * 0.6) / 1_000_000;
  }
  if (lower.includes("gemini-4-hydrogen")) {
    return (promptTokens * 1.5 + completionTokens * 7.5) / 1_000_000;
  }
  if (lower.includes("gemini-4-neon")) {
    return (promptTokens * 3.0 + completionTokens * 15.0) / 1_000_000;
  }
  if (lower.includes("sonnet")) {
    return (promptTokens * 2.0 + completionTokens * 10.0) / 1_000_000;
  }
  return (promptTokens * 1.0 + completionTokens * 4.0) / 1_000_000;
}

export interface LlmClient {
  chat(req: ChatCompletionRequest): Promise<ChatCompletionResult>;
}

export function createMagpieLlmClient(config: LlmClientConfig = {}): LlmClient {
  const baseUrl = (config.baseUrl || process.env.MAGPIE_BASE_URL || DEFAULT_MAGPIE_BASE_URL).replace(/\/+$/, "");
  const apiKey = config.apiKey || process.env.MAGPIE_API_KEY || "magpie";
  const timeoutMs = config.timeoutMs ?? 45_000;
  const fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const sleepImpl = config.sleepImpl ?? sleep;

  return {
    async chat(req: ChatCompletionRequest): Promise<ChatCompletionResult> {
      const started = Date.now();
      const body: Record<string, unknown> = {
        model: req.model,
        messages: req.messages,
        max_tokens: req.maxTokens ?? 1024,
        temperature: req.temperature ?? 0,
      };
      if (req.tools && req.tools.length > 0) {
        body.tools = req.tools;
        if (req.toolChoice) body.tool_choice = req.toolChoice;
      }
      if (req.responseFormat) {
        body.response_format = req.responseFormat;
      }
      if (req.reasoningEffort) {
        body.reasoning_effort = req.reasoningEffort;
      }

      let lastError = "Unknown LLM error";
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const response = await fetchImpl(`${baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (response.ok) {
            const data = (await response.json()) as {
              model?: string;
              choices?: Array<{
                finish_reason?: string;
                message?: { content?: string | null; tool_calls?: ChatToolCall[] };
              }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            };
            const choice = data.choices?.[0];
            const promptTokens = Number(data.usage?.prompt_tokens ?? 0);
            const completionTokens = Number(data.usage?.completion_tokens ?? 0);
            const usedModel = data.model ?? req.model;
            return {
              ok: true,
              model: usedModel,
              content: choice?.message?.content ?? null,
              toolCalls: choice?.message?.tool_calls ?? [],
              finishReason: choice?.finish_reason ?? null,
              promptTokens,
              completionTokens,
              estimatedCostUsd: estimateCostUsd(usedModel, promptTokens, completionTokens),
              latencyMs: Date.now() - started,
              error: null,
            };
          }
          const text = (await response.text()).slice(0, 400);
          lastError = `HTTP ${response.status} ${text}`;
          if (attempt < 3 && (response.status === 429 || response.status === 503 || response.status === 529)) {
            await sleepImpl(attempt * 1000);
            continue;
          }
          break;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          if (attempt < 3) {
            await sleepImpl(attempt * 500);
            continue;
          }
        }
      }

      return {
        ok: false,
        model: req.model,
        content: null,
        toolCalls: [],
        finishReason: null,
        promptTokens: 0,
        completionTokens: 0,
        estimatedCostUsd: 0,
        latencyMs: Date.now() - started,
        error: lastError,
      };
    },
  };
}

/** Extracts the first JSON object from an LLM text response (handles optional ```json fences). */
export function parseJsonObjectFromLlm(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : trimmed) ?? "";
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        const sliced = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
        if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) {
          return sliced as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}
