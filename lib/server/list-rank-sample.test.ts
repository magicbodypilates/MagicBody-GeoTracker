import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TERMS,
  OPENROUTER_ENDPOINT,
  buildRequestBody,
  parseEnvFile,
  parseInputLines,
  parseSampleArgs,
  runSample,
} from "../../scripts/list-rank-sample.mjs";
import { CLASSIFIER_MAX_TOKENS, SENTIMENT_SYSTEM_PROMPT } from "./llm-sentiment-prompt.mjs";

const FAKE_KEY = "fake-key-for-unit-test-only";

describe("비용 측정 도구 — 입력·설정 해석", () => {
  it(".env 본문: 주석·export·따옴표·줄 끝 주석", () => {
    const env = parseEnvFile(
      ["# 주석", "export OPENROUTER_KEY=\"abc def\"", "OPENROUTER_MODEL=anthropic/claude-haiku-4.5 # 운영 모델", "EMPTY=", "BAD LINE"].join("\n"),
    );
    expect(env.get("OPENROUTER_KEY")).toBe("abc def");
    expect(env.get("OPENROUTER_MODEL")).toBe("anthropic/claude-haiku-4.5");
    expect(env.get("EMPTY")).toBe("");
    expect(env.has("BAD LINE")).toBe(false);
  });

  it("인자: 기본 브랜드 용어 · --terms · --model · 모르는 인자는 오류", () => {
    expect(parseSampleArgs([])).toEqual({ terms: DEFAULT_TERMS, model: null, help: false });
    expect(parseSampleArgs(["--terms", "매직바디, MagicBody", "--model", "x/y"])).toEqual({ terms: ["매직바디", "MagicBody"], model: "x/y", help: false });
    expect(() => parseSampleArgs(["--terms", " , "])).toThrow();
    expect(() => parseSampleArgs(["--apply"])).toThrow();
  });

  it("입력 줄: 형식이 맞는 줄만 표본으로 · 못 읽은 줄은 줄 번호만", () => {
    const { rows, errors } = parseInputLines(
      ['{"id":"r1","provider":"chatgpt","prompt_text":"q","answer":"본문"}', "", "{깨진 줄", '{"id":"r2"}', '{"answer":"번호 없음"}'].join("\n"),
    );
    expect(rows).toEqual([
      { id: "r1", provider: "chatgpt", promptText: "q", answer: "본문" },
      { id: "line-5", provider: "", promptText: "", answer: "번호 없음" },
    ]);
    expect(errors).toEqual([
      { line: 3, reason: "json-parse" },
      { line: 4, reason: "missing-answer" },
    ]);
  });

  it("요청 본문은 서버와 같은 지시문·캐시 표시·출력 상한 + 비용 응답 요청", () => {
    const body = buildRequestBody({ systemPrompt: SENTIMENT_SYSTEM_PROMPT, userPrompt: "u", model: "m" });
    expect(body).toMatchObject({ model: "m", temperature: 0, max_tokens: CLASSIFIER_MAX_TOKENS, usage: { include: true } });
    expect(body.messages[0].content[0]).toEqual({ type: "text", text: SENTIMENT_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } });
  });
});

describe("비용 측정 도구 — 가짜 응답으로 판정·비용 합계(실제 외부 호출 없음)", () => {
  it("줄마다 결과 · 합계·건당 평균 · 실패 종류 · 열쇠는 어디에도 출력하지 않는다", async () => {
    const answerOk = "국내 교육기관으로는 KPA, 리본필라테스, STOTT, 매직바디 등이 있습니다.";
    const answer429 = "필라테스 자격증은 매직바디와 KPA 가 대표적입니다. 과정은 서로 다릅니다.";
    const answerParse = "매직바디는 재활 필라테스 강사 과정을 운영합니다. 기수제로 진행합니다.";
    const answer401 = "필라테스 강사 과정은 매직바디, 리본필라테스 등에서 운영합니다. 기간은 서로 다릅니다.";
    const answerInvalid = "국내 교육기관: 리본필라테스, KPA, 매직바디. 각 과정의 수업 시간은 다릅니다.";
    const answerFar = "가".repeat(9000) + " 매직바디 과정";
    const fetchImpl = vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
      expect(url).toBe(OPENROUTER_ENDPOINT);
      expect(init.headers.Authorization).toBe(`Bearer ${FAKE_KEY}`);
      const body = JSON.parse(init.body);
      expect(body.messages[0].content[0].text).toBe(SENTIMENT_SYSTEM_PROMPT);
      const user: string = body.messages[1].content;
      if (user.includes(answer429)) {
        return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "rate limited" } }), { status: 429 });
      }
      if (user.includes(answer401)) {
        // 공급자가 오류 메시지·코드에 요청 헤더와 열쇠를 되돌려 보낸 경우(검수 5번)
        return new Response(
          JSON.stringify({ error: { code: FAKE_KEY, message: `Invalid header Authorization: Bearer ${FAKE_KEY}` } }),
          { status: 401 },
        );
      }
      if (user.includes(answerInvalid)) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"sentiment":"neutral","isTopRanked":false,"isStronglyRecommended":false,"listRank":-1}' } }],
            usage: { cost: 0.0003 },
          }),
          { status: 200 },
        );
      }
      if (user.includes(answerParse)) {
        return new Response(JSON.stringify({ choices: [{ message: { content: "모르겠습니다" } }], usage: { cost: 0.0004 } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"sentiment":"neutral","isTopRanked":false,"isStronglyRecommended":false,"listRank":4}' } }],
          usage: { cost: 0.0021, prompt_tokens: 2500, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 2000 } },
        }),
        { status: 200 },
      );
    });
    const lines: string[] = [];
    let t = 0;
    const summary = await runSample({
      rows: [
        { id: "a", provider: "chatgpt", answer: answerOk },
        { id: "b", provider: "gemini", answer: answer429 },
        { id: "c", provider: "google_ai", answer: "짧음" },
        { id: "d", provider: "perplexity", answer: answerParse },
        { id: "e", provider: "chatgpt", answer: answer401 },
        { id: "f", provider: "gemini", answer: answerInvalid },
        { id: "g", provider: "perplexity", answer: answerFar },
      ],
      terms: ["매직바디", "국제재활필라테스협회"],
      apiKey: FAKE_KEY,
      model: "anthropic/claude-haiku-4.5",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      write: (l: string) => lines.push(l),
      now: () => (t += 1000),
    });
    expect(fetchImpl).toHaveBeenCalledTimes(5); // 짧은 응답·본문 상한 밖 브랜드는 부르지 않는다
    const results = lines.filter((l) => l.startsWith("RESULT ")).map((l) => JSON.parse(l.slice(7)));
    expect(results[0]).toMatchObject({ id: "a", ok: true, listRank: 4, sentiment: "neutral", isTopRanked: false, cost: 0.0021, cachedTokens: 2000 });
    expect(results[1]).toMatchObject({ id: "b", ok: false, error: "http-429", code: "rate_limit_exceeded", cost: null });
    expect(results[1].detail).toBeUndefined();
    expect(results[2]).toMatchObject({ id: "c", ok: false, error: "not-classified", cost: 0 });
    expect(results[3]).toMatchObject({ id: "d", ok: false, error: "parse", cost: 0.0004 });
    expect(results[4]).toMatchObject({ id: "e", ok: false, error: "http-401", cost: null });
    expect(results[4].code).toBeUndefined(); // 열쇠가 든 코드는 버린다
    expect(results[5]).toMatchObject({ id: "f", ok: false, error: "list-rank-invalid", cost: 0.0003 });
    expect(results[6]).toMatchObject({ id: "g", ok: false, error: "brand-not-visible", cost: 0 });
    expect(summary).toMatchObject({
      rows: 7,
      ok: 1,
      failed: 6,
      calls: 5,
      costKnown: 5,
      totalCost: 0.0028,
      listRankDistribution: { "4+": 1 },
      errors: { "http-429": 1, "http-401": 1, "not-classified": 1, "brand-not-visible": 1, "list-rank-invalid": 1, parse: 1 },
    });
    expect(summary.avgCostPerCall).toBeCloseTo(0.0028 / 5, 8);
    expect(lines[lines.length - 1].startsWith("SUMMARY ")).toBe(true);
    expect(lines.join("\n")).not.toContain(FAKE_KEY);
    expect(lines.join(" ")).not.toContain("Invalid header");
  });
});
