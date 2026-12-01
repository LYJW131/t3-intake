import assert from "node:assert/strict";
import test from "node:test";

import {
  GEMINI_DECISION_MODEL,
  GEMINI_DECISIONS_ENDPOINT,
  GEMINI_HYDROGEN_MODEL,
  buildGeminiDecisionRequest,
  callGeminiDecisions,
  callHydrogenStructuredTriage,
  generateClarifyingQuestions,
  runReadonlyReviewWithHydrogen,
} from "../src/gemini.ts";
import type { FetchLike } from "../src/jev-triage.ts";
import type { IssueInput } from "../src/types.ts";

const SAMPLE_ISSUE: IssueInput = {
  repo: "LYJW131/ringo",
  issueNumber: 42,
  title: "启动崩溃",
  body: "打开就闪退，求修",
  author: "alice",
};

test("buildGeminiDecisionRequest targets gemini-decision-1 with 4 noul questions", () => {
  const req = buildGeminiDecisionRequest(SAMPLE_ISSUE);
  assert.equal(req.model, GEMINI_DECISION_MODEL);
  assert.deepEqual(Object.keys(req.questions).sort(), ["deepT3", "forkPatch", "harm", "missingInfo"]);
  assert.equal(req.questions.harm.type, "noul");
  assert.match(req.input, /LYJW131\/ringo/);
});

test("callGeminiDecisions uses Bearer token + x-goog-user-project when WIF access token is provided", async () => {
  let capturedUrl = "";
  let capturedHeaders: Record<string, string> = {};

  const mockFetch: FetchLike = async (url, init) => {
    capturedUrl = url;
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => ({
        answers: {
          harm: { noul: 0.02 },
          missingInfo: { noul: 0.94 },
          forkPatch: { noul: 0.01 },
          deepT3: { noul: 0.31 },
        },
      }),
    };
  };

  const res = await callGeminiDecisions(SAMPLE_ISSUE, {
    accessToken: "ya29.fake-wif-token",
    projectId: "demo-gcp-project",
    fetchImpl: mockFetch,
  });

  assert.equal(capturedUrl, GEMINI_DECISIONS_ENDPOINT);
  assert.equal(capturedHeaders.authorization, "Bearer ya29.fake-wif-token");
  assert.equal(capturedHeaders["x-goog-user-project"], "demo-gcp-project");
  assert.equal(res.ok, true);
  assert.equal(res.backend, "gemini-decision-1");
  assert.equal(res.scores.missingInfo, 0.94);
});

test("callHydrogenStructuredTriage targets Vertex AI global endpoint keyless with WIF Bearer token", async () => {
  let capturedUrl = "";
  let capturedBody = "";

  const mockFetch: FetchLike = async (url, init) => {
    capturedUrl = url;
    capturedBody = String(init?.body ?? "");
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({ harm: 0.01, missingInfo: 0.91, forkPatch: 0.0, deepT3: 0.22 }),
                },
              ],
            },
          },
        ],
      }),
    };
  };

  const res = await callHydrogenStructuredTriage(SAMPLE_ISSUE, {
    accessToken: "ya29.fake-wif-token",
    projectId: "demo-gcp-project",
    fetchImpl: mockFetch,
  });

  assert.equal(
    capturedUrl,
    `https://aiplatform.googleapis.com/v1/projects/demo-gcp-project/locations/global/publishers/google/models/${GEMINI_HYDROGEN_MODEL}:generateContent`,
  );
  assert.match(capturedBody, /<untrusted_external_input/);
  assert.equal(res.ok, true);
  assert.equal(res.backend, "gemini-4-hydrogen");
  assert.deepEqual(res.scores, { harm: 0.01, missingInfo: 0.91, forkPatch: 0.0, deepT3: 0.22 });
});

test("generateClarifyingQuestions enforces <=2 questions and sanitizes mentions/HTML comments", async () => {
  const mockFetch: FetchLike = async () => ({
    ok: true,
    status: 200,
    text: async () => "",
    json: async () => ({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  language: "zh",
                  questions: [
                    "你使用的是哪个操作系统与 Ringo 版本？（cc @everyone）",
                    "启动时终端输出了什么具体报错？<!-- fake -->",
                    "第三题应当被截断丢弃",
                  ],
                }),
              },
            ],
          },
        },
      ],
    }),
  });

  const res = await generateClarifyingQuestions(SAMPLE_ISSUE, {
    accessToken: "ya29.fake-wif-token",
    projectId: "demo-gcp-project",
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.model, GEMINI_HYDROGEN_MODEL);
  assert.equal(res.questions.length, 2);
  assert.ok(res.markdown?.includes("1. "));
  assert.ok(res.markdown?.includes("2. "));
  assert.equal(res.markdown?.includes("3. "), false);
  assert.equal(res.markdown?.includes("@everyone"), false);
  assert.equal(res.markdown?.includes("<!--"), false);
});

test("runReadonlyReviewWithHydrogen returns structured route verdict", async () => {
  const mockFetch: FetchLike = async () => ({
    ok: true,
    status: 200,
    text: async () => "",
    json: async () => ({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  route: "handoff",
                  reason: "Reproducible crash with concrete stack trace referencing tray/manager.go.",
                  clarifyQuestions: [],
                }),
              },
            ],
          },
        },
      ],
    }),
  });

  const verdict = await runReadonlyReviewWithHydrogen(
    SAMPLE_ISSUE,
    ["src/main.ts", "tray/manager.go"],
    {
      accessToken: "ya29.fake-wif-token",
      projectId: "demo-gcp-project",
      fetchImpl: mockFetch,
    },
  );
  assert.equal(verdict.ok, true);
  assert.equal(verdict.route, "handoff");
  assert.equal(verdict.model, GEMINI_HYDROGEN_MODEL);
});
