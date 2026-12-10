import { afterEach, describe, expect, it, vi } from "vitest";
import { parseClassification } from "@/lib/server/llm-sentiment";
import {
  ANSWER_TRUNCATE_CHARS,
  CLASSIFIER_MAX_TOKENS,
  CLASSIFIER_MAX_TOKENS_OPENAI,
  ANSWER_EXTENDED_MAX_CHARS,
  BRAND_CONTEXT_AFTER_CHARS,
  SENTIMENT_SYSTEM_PROMPT,
  buildSentimentPrompts,
  interpretListRank,
  redactSecrets,
  safeProviderErrorCode,
  selectClassifierWindow,
} from "@/lib/server/llm-sentiment-prompt.mjs";

const ANSWER = "필라테스 강사 자격증 추천: 1. KPA 2. 리본 3. STOTT 4. 매직바디 — 각각 과정 길이가 다릅니다.";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("응답 해석 — 소개 순서(listRank): 정상 값·정상 null·판정 실패를 구분한다", () => {
  const json = (extra: string) => `{"sentiment":"neutral","isTopRanked":false,"isStronglyRecommended":false${extra}}`;
  const base = { sentiment: "neutral", isTopRanked: false, isStronglyRecommended: false };

  it("정수 1 이상과 숫자만 있는 문자열은 정수로 받는다", () => {
    expect(parseClassification(json(',"listRank":1'))).toEqual({ ...base, listRank: 1, listRankValid: true });
    expect(parseClassification(json(',"listRank":4'))).toEqual({ ...base, listRank: 4, listRankValid: true });
    expect(parseClassification(json(',"listRank":"4"'))).toEqual({ ...base, listRank: 4, listRankValid: true });
    expect(parseClassification(json(',"listRank":" 7 "'))).toEqual({ ...base, listRank: 7, listRankValid: true });
  });

  it("명시적 null 은 정상 null(단독 소개·출처로만 언급)", () => {
    expect(parseClassification(json(',"listRank":null'))).toEqual({ ...base, listRank: null, listRankValid: true });
  });

  it("필드 누락·0·음수·소수·숫자 아닌 문자열·불리언은 판정 실패(listRank null · listRankValid false) — 감성은 살린다", () => {
    for (const extra of ["", ',"listRank":0', ',"listRank":-2', ',"listRank":2.5', ',"listRank":"abc"', ',"listRank":"0"', ',"listRank":"2.5"', ',"listRank":true']) {
      expect(parseClassification(json(extra))).toEqual({ ...base, listRank: null, listRankValid: false });
    }
    expect(interpretListRank(Number.NaN, true)).toEqual({ listRank: null, valid: false });
    expect(interpretListRank(3, false)).toEqual({ listRank: null, valid: false });
  });

  it("코드 블록·뒤따르는 설명이 있어도 첫 JSON 을 읽는다 · 감성이 틀리거나 JSON 이 잘리면 null", () => {
    expect(parseClassification("```json\n" + json(',"listRank":2') + "\n```")?.listRank).toBe(2);
    expect(parseClassification(json(',"listRank":3') + "\nAnalysis: grouped list ...")?.listRank).toBe(3);
    expect(parseClassification('{"sentiment":"great","isTopRanked":false}')).toBeNull();
    expect(parseClassification('{"sentiment":"neutral","isTopRanked":fal')).toBeNull();
  });
});

describe("분류기에 보낼 본문 범위 — 브랜드가 4,000자 뒤에 처음 나오면 늘린다(상한 8,000자)", () => {
  const LABELS = ["매직바디", "국제재활필라테스협회"];
  const filler = (n: number) => "가".repeat(n);

  it("브랜드가 앞 4,000자 안에 있으면 4,000자 그대로", () => {
    const w = selectClassifierWindow(filler(100) + "매직바디" + filler(9000), LABELS);
    expect(w.text.length).toBe(ANSWER_TRUNCATE_CHARS);
    expect(w.brandVisible).toBe(true);
  });

  it("4,390자 위치에 처음 나오면 그 언급 뒤 300자까지 담는다", () => {
    const answer = filler(4390) + "매직바디" + filler(5000);
    const w = selectClassifierWindow(answer, LABELS);
    expect(w.text.length).toBe(4390 + 4 + BRAND_CONTEXT_AFTER_CHARS);
    expect(w.text).toContain("매직바디");
    expect(w.brandVisible).toBe(true);
    const p = buildSentimentPrompts({ answerText: answer, brandName: "매직바디" });
    expect(p?.brandVisible).toBe(true);
    expect(p?.userPrompt).toContain("매직바디" + filler(BRAND_CONTEXT_AFTER_CHARS));
  });

  it("별칭이 먼저 나오면 별칭 기준 · 대소문자 무시", () => {
    const w = selectClassifierWindow(filler(5000) + "MAGICBODY" + filler(3000), ["매직바디", "magicbody"]);
    expect(w.text.length).toBe(5000 + 9 + BRAND_CONTEXT_AFTER_CHARS);
    expect(w.brandVisible).toBe(true);
  });

  it("상한을 넘으면 8,000자에서 자른다 — 그 안에 이름이 온전히 들어가면 보인다, 아니면 안 보인다", () => {
    const inside = selectClassifierWindow(filler(7990) + "매직바디" + filler(100), LABELS);
    expect(inside.text.length).toBe(ANSWER_EXTENDED_MAX_CHARS);
    expect(inside.brandVisible).toBe(true);
    const cut = selectClassifierWindow(filler(7998) + "매직바디" + filler(100), LABELS);
    expect(cut.text.length).toBe(ANSWER_EXTENDED_MAX_CHARS);
    expect(cut.brandVisible).toBe(false);
    expect(buildSentimentPrompts({ answerText: filler(9000) + "매직바디", brandName: "매직바디" })?.brandVisible).toBe(false);
  });

  it("브랜드가 아예 없으면 4,000자 · 안 보임", () => {
    const w = selectClassifierWindow(filler(6000), LABELS);
    expect(w.text.length).toBe(ANSWER_TRUNCATE_CHARS);
    expect(w.brandVisible).toBe(false);
  });
});

describe("오류 출력 가림 — 공급자 메시지 본문은 버리고 짧은 코드만, 열쇠·Bearer·sk- 는 지운다", () => {
  // 가짜 열쇠 — 소스에 열쇠 모양 문자열을 그대로 두지 않으려고 실행 중에 조립한다.
  const KEY = ["sk", "or", "v1", "fake".repeat(6) + "0000"].join("-");
  it("짧은 영문·숫자 코드만 남긴다", () => {
    expect(safeProviderErrorCode({ error: { code: 429, message: "rate limited" } })).toBe("429");
    expect(safeProviderErrorCode({ error: { code: "rate_limit_exceeded" } })).toBe("rate_limit_exceeded");
    expect(safeProviderErrorCode({ error: { message: `Authorization: Bearer ${KEY}` } })).toBeNull();
    expect(safeProviderErrorCode({ error: { code: `Bearer ${KEY}` } }, [KEY])).toBeNull();
    expect(safeProviderErrorCode({ error: { code: KEY } }, [KEY])).toBeNull();
    expect(safeProviderErrorCode({ error: { code: ["sk", "abcdefgh"].join("-") } })).toBeNull();
    expect(safeProviderErrorCode(null)).toBeNull();
  });
  it("열쇠 값·Bearer 값·sk- 형태를 지운다", () => {
    const other = ["sk", "ant", "abcdefghijkl"].join("-");
    const text = `401 Authorization: Bearer ${KEY} key=${KEY} other ${other}`;
    const out = redactSecrets(text, [KEY]);
    expect(out).not.toContain(KEY);
    expect(out).not.toContain("abcdefghijkl");
    expect(out).toContain("401");
  });
});

describe("지시문 — 소개 순서 규칙과 예시가 시스템 지시문(캐시 대상)에 들어 있다", () => {
  it("묶음 안에서 세기·분류 번호 제외·한 줄로 붙은 답변·단독 소개 null", () => {
    expect(SENTIMENT_SYSTEM_PROMPT).toContain('"listRank"');
    expect(SENTIMENT_SYSTEM_PROMPT).toContain("count ONLY");
    expect(SENTIMENT_SYSTEM_PROMPT).toContain("Do NOT count group headings or category numbers");
    expect(SENTIMENT_SYSTEM_PROMPT).toContain("line breaks removed");
    expect(SENTIMENT_SYSTEM_PROMPT).toContain("listRank: 3");
    expect(SENTIMENT_SYSTEM_PROMPT).toContain("listRank: 2");
    expect(SENTIMENT_SYSTEM_PROMPT).toContain("Output ONLY the JSON object");
  });

  it("사용자 지시문만 응답마다 달라진다 · 짧은 응답·브랜드 없음은 분류하지 않는다 · 본문은 4000자까지", () => {
    const p = buildSentimentPrompts({ answerText: ANSWER, brandName: "매직바디", brandAliases: ["국제재활필라테스협회"] });
    expect(p?.systemPrompt).toBe(SENTIMENT_SYSTEM_PROMPT);
    expect(p?.userPrompt).toContain("Brand: 매직바디 / 국제재활필라테스협회");
    expect(p?.userPrompt).toContain('"listRank":integer|null');
    expect(buildSentimentPrompts({ answerText: "짧다", brandName: "매직바디" })).toBeNull();
    expect(buildSentimentPrompts({ answerText: ANSWER, brandName: " ", brandAliases: [] })).toBeNull();
    const long = buildSentimentPrompts({ answerText: "가".repeat(ANSWER_TRUNCATE_CHARS + 500), brandName: "매직바디" });
    expect(long?.userPrompt).toContain("가".repeat(ANSWER_TRUNCATE_CHARS));
    expect(long?.userPrompt).not.toContain("가".repeat(ANSWER_TRUNCATE_CHARS + 1));
  });
});

describe("분류 호출 — 같은 호출에서 소개 순서까지 받는다(추가 호출 없음)", () => {
  it("OpenRouter: 시스템 지시문 캐시 표시 유지 · 출력 상한 · 응답의 순서를 돌려준다", async () => {
    vi.stubEnv("LLM_PROVIDER", "openrouter");
    vi.stubEnv("OPENROUTER_KEY", "test-key-not-real");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"sentiment":"neutral","isTopRanked":false,"isStronglyRecommended":false,"listRank":4}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { classifySentiment } = await import("@/lib/server/llm-sentiment");
    const r = await classifySentiment({ answerText: ANSWER, brandName: "매직바디", brandAliases: ["국제재활필라테스협회"] });
    expect(r).toEqual({ sentiment: "neutral", isTopRanked: false, isStronglyRecommended: false, listRank: 4, listRankValid: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body.max_tokens).toBe(CLASSIFIER_MAX_TOKENS);
    expect(body.messages[0].content[0]).toEqual({ type: "text", text: SENTIMENT_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } });
    expect(body.messages[1].content).toContain("Brand: 매직바디 / 국제재활필라테스협회");
  });

  it("OpenAI: JSON 모드 출력 상한 · 순서 필드가 없는 응답은 null + 판정 실패 표시", async () => {
    vi.stubEnv("LLM_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", "test-key-not-real");
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: '{"sentiment":"positive","isTopRanked":true,"isStronglyRecommended":false}' } }] }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { classifySentiment } = await import("@/lib/server/llm-sentiment");
    const r = await classifySentiment({ answerText: ANSWER, brandName: "매직바디" });
    expect(r).toEqual({ sentiment: "positive", isTopRanked: true, isStronglyRecommended: false, listRank: null, listRankValid: false });
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body.max_tokens).toBe(CLASSIFIER_MAX_TOKENS_OPENAI);
  });
});

describe("서버 오류 로그 — 공급자 메시지·열쇠를 남기지 않는다", () => {
  const KEY = "or-test-key-not-real-0123456789";
  it("OpenRouter HTTP 오류: 상태 코드와 짧은 코드만 · 메시지 본문(열쇠 되돌림)은 버린다", async () => {
    vi.stubEnv("LLM_PROVIDER", "openrouter");
    vi.stubEnv("OPENROUTER_KEY", KEY);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: 401, message: `No auth: Authorization: Bearer ${KEY}` } }), { status: 401 }),
      ),
    );
    const { classifySentiment } = await import("@/lib/server/llm-sentiment");
    expect(await classifySentiment({ answerText: ANSWER, brandName: "매직바디" })).toBeNull();
    const logged = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("HTTP 401");
    expect(logged).toContain("code=401");
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain("No auth");
  });

  it("예외 메시지에 열쇠가 섞여도 가린다", async () => {
    vi.stubEnv("LLM_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", KEY);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error(`connect failed (headers: Authorization: Bearer ${KEY}, raw=${KEY})`);
      }),
    );
    const { classifySentiment } = await import("@/lib/server/llm-sentiment");
    expect(await classifySentiment({ answerText: ANSWER, brandName: "매직바디" })).toBeNull();
    const logged = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("connect failed");
    expect(logged).not.toContain(KEY);
  });
});
