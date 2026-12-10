/**
 * LLM 기반 brand sentiment + ranking signal 분류기.
 *
 * 반환 필드:
 *   - sentiment: "positive" | "neutral" | "negative"
 *   - isTopRanked: 응답이 brand 를 명시적 1위로 콕 집어 추천 (일반 검색 보너스 트리거)
 *   - isStronglyRecommended: 응답이 brand 를 강한 추천 어조로 권유 (brand 명 검색 보너스 트리거)
 *   - listRank: 여러 선택지 중 대상 브랜드가 (그 브랜드가 든 묶음 안에서) 처음 소개된 순서 · 없으면 null
 *     (같은 호출에서 함께 판정한다 — 추가 호출 없음. 가시성 v19a 의 중립 분기가 읽는다)
 *
 * Provider 선택:
 *   LLM_PROVIDER=openrouter → OpenRouter 통한 Claude (OPENROUTER_KEY 재활용, prompt caching 지원)
 *   LLM_PROVIDER=claude     → Anthropic 직접 (claude-haiku-4-5, 비용 최저)
 *   LLM_PROVIDER=openai (기본) → OpenAI gpt-4o-mini
 *
 * 환경변수:
 *   - LLM_PROVIDER          (선택, 기본 "openai")
 *   - ANTHROPIC_API_KEY     (provider=claude 시 필수)
 *   - ANTHROPIC_API_MODEL   (선택, 기본 "claude-haiku-4-5-20251001")
 *   - OPENROUTER_KEY        (provider=openrouter 시 필수)
 *   - OPENROUTER_MODEL      (선택, 기본 "anthropic/claude-haiku-4.5")
 *   - OPENAI_API_KEY        (provider=openai 시 필수)
 *   - OPENAI_API_URL / OPENAI_API_MODEL (선택)
 *
 * 타임아웃 8초 — 실패 시 null 반환 → 호출자가 키워드 휴리스틱으로 폴백.
 */

import Anthropic from "@anthropic-ai/sdk";
import {
  CLASSIFIER_MAX_TOKENS,
  CLASSIFIER_MAX_TOKENS_OPENAI,
  buildSentimentPrompts,
  parseClassificationContent,
  redactSecrets,
  safeProviderErrorCode,
} from "./llm-sentiment-prompt.mjs";

/**
 * 예외 메시지 → 로그에 남겨도 되는 문자열. 열쇠 값·`Bearer <값>`·`sk-…` 형태를 가리고 길이를 자른다
 * (SDK·네트워크 오류 메시지에 요청 정보가 섞여 오더라도 서버 로그에 남지 않게 한다).
 */
function safeErrorText(err: unknown, apiKey: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "unknown";
  return redactSecrets(raw, [apiKey]).slice(0, 200);
}

export type LlmSentiment = "positive" | "neutral" | "negative";

export type LlmClassification = {
  sentiment: LlmSentiment;
  isTopRanked: boolean;
  isStronglyRecommended: boolean;
  /**
   * 소개 순서 필드가 형식대로 왔는가 — false 면 필드가 없었거나 값이 잘못됐다(listRank 는 null).
   * 새 수집은 그대로 null(중립 70)로 쓰고, 재산출은 실패로 다뤄 적용하지 않는다. 선택 필드인 이유는
   * listRank 와 같다(분류기 응답 해석은 항상 값을 채운다).
   */
  listRankValid?: boolean;
  /**
   * 소개 순서 — 답변이 여러 기관을 선택지로 소개할 때 대상 브랜드가 (그 브랜드가 든 묶음 안에서)
   * 처음 소개된 순서(1부터). 단독 소개·출처로만 언급이면 null. 분류기 응답 해석은 항상 값을 채운다
   * (정수 1 이상만, 나머지는 null). 선택 필드인 이유 — 판정을 직접 만드는 기존 호출부·시험 대역이
   * 이 값을 몰라도 그대로 컴파일되게 하려는 것이다(없으면 null 과 같다).
   */
  listRank?: number | null;
};

const LLM_PROVIDER = (process.env.LLM_PROVIDER || "openai").toLowerCase();
const OPENAI_API_URL = process.env.OPENAI_API_URL ?? "https://api.openai.com/v1";
const OPENAI_MODEL = process.env.OPENAI_API_MODEL || "gpt-4o-mini";
const ANTHROPIC_MODEL = process.env.ANTHROPIC_API_MODEL || "claude-haiku-4-5-20251001";
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "anthropic/claude-haiku-4.5";
const TIMEOUT_MS = 8_000;

export async function classifySentiment(params: {
  answerText: string;
  brandName: string;
  brandAliases?: string[];
}): Promise<LlmClassification | null> {
  // 지시문은 llm-sentiment-prompt.mjs 하나가 정본이다(비용 측정 도구와 같은 문장을 쓴다).
  const prompts = buildSentimentPrompts(params);
  if (!prompts) return null;
  const { systemPrompt, userPrompt } = prompts;

  // Provider 분기
  if (LLM_PROVIDER === "openrouter") {
    return classifyWithOpenRouter(systemPrompt, userPrompt);
  }
  if (LLM_PROVIDER === "claude") {
    return classifyWithClaude(systemPrompt, userPrompt);
  }
  return classifyWithOpenAI(systemPrompt, userPrompt);
}

/** 응답 본문 → 판정. 해석 규칙은 llm-sentiment-prompt.mjs 의 parseClassificationContent 가 정본이다. */
export function parseClassification(content: string): LlmClassification | null {
  return parseClassificationContent(content);
}

async function classifyWithOpenAI(
  systemPrompt: string,
  userPrompt: string,
): Promise<LlmClassification | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(`${OPENAI_API_URL}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        response_format: { type: "json_object" },
        temperature: 0,
        max_tokens: CLASSIFIER_MAX_TOKENS_OPENAI,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });

    if (!res.ok) {
      console.warn(`[llm-sentiment][openai] HTTP ${res.status} — 폴백`);
      return null;
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) return null;
    return parseClassification(content);
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      console.warn("[llm-sentiment][openai] 타임아웃 — 폴백");
    } else {
      console.warn("[llm-sentiment][openai] 실패:", safeErrorText(err, apiKey));
    }
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * OpenRouter 통한 Claude 호출 — OpenAI 호환 /chat/completions 사용.
 * Anthropic prompt caching: system 메시지를 content array 로 보내면서 cache_control: ephemeral 적용.
 * 응답의 usage.cache_read_input_tokens / usage.cache_creation_input_tokens 로 캐시 동작 검증.
 */
async function classifyWithOpenRouter(
  systemPrompt: string,
  userPrompt: string,
): Promise<LlmClassification | null> {
  const apiKey = process.env.OPENROUTER_KEY;
  if (!apiKey) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        // OpenRouter 추천 헤더 — 사용량 통계/모델 라우팅에 활용
        "HTTP-Referer": "https://cms.magicbodypilates.co.kr/geo-tracker",
        "X-Title": "MagicBody GeoTracker",
      },
      body: JSON.stringify({
        model: OPENROUTER_MODEL,
        temperature: 0,
        max_tokens: CLASSIFIER_MAX_TOKENS,
        // Anthropic prompt caching — system content array + cache_control: ephemeral.
        // OpenRouter 가 Anthropic 으로 패스스루하면서 캐시 적용.
        messages: [
          {
            role: "system",
            content: [
              {
                type: "text",
                text: systemPrompt,
                cache_control: { type: "ephemeral" },
              },
            ],
          },
          { role: "user", content: userPrompt },
        ],
      }),
    });

    if (!res.ok) {
      // 공급자 오류 메시지 본문은 남기지 않는다 — 상태 코드와 짧은 오류 코드만(열쇠·헤더 되돌림 방지).
      const errBody: unknown = await res.json().catch(() => null);
      const code = safeProviderErrorCode(errBody, [apiKey]);
      console.warn(`[llm-sentiment][openrouter] HTTP ${res.status}${code ? ` code=${code}` : ""} — 폴백`);
      return null;
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };

    // 캐시 히트 검증 로그 — Anthropic 패스스루 필드 또는 OpenAI 호환 필드 모두 확인
    const u = data.usage ?? {};
    const cacheRead =
      u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0;
    const cacheCreate = u.cache_creation_input_tokens ?? 0;
    if (cacheRead > 0 || cacheCreate > 0) {
      console.log(
        `[llm-sentiment][openrouter] cache: read=${cacheRead} create=${cacheCreate} prompt=${u.prompt_tokens ?? "?"} comp=${u.completion_tokens ?? "?"}`,
      );
    } else {
      console.log(
        `[llm-sentiment][openrouter] no-cache: prompt=${u.prompt_tokens ?? "?"} comp=${u.completion_tokens ?? "?"}`,
      );
    }

    const content = data.choices?.[0]?.message?.content;
    if (!content) return null;
    return parseClassification(content);
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      console.warn("[llm-sentiment][openrouter] 타임아웃 — 폴백");
    } else {
      console.warn("[llm-sentiment][openrouter] 실패:", safeErrorText(err, apiKey));
    }
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function classifyWithClaude(
  systemPrompt: string,
  userPrompt: string,
): Promise<LlmClassification | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;

  const client = new Anthropic({ apiKey, timeout: TIMEOUT_MS });

  try {
    // prompt caching: 시스템 프롬프트는 매 요청 동일 → cache_control 로 90% 비용 절감.
    // 다건 분류 시 system prompt 만 한 번 캐시에 올라가고 나머지는 재사용.
    const response = await client.messages.create({
      model: ANTHROPIC_MODEL,
      max_tokens: CLASSIFIER_MAX_TOKENS,
      temperature: 0,
      system: [
        {
          type: "text",
          text: systemPrompt,
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [{ role: "user", content: userPrompt }],
    });

    const block = response.content[0];
    if (!block || block.type !== "text") return null;
    return parseClassification(block.text);
  } catch (err) {
    console.warn("[llm-sentiment][claude] 실패:", safeErrorText(err, apiKey));
    return null;
  }
}
