/**
 * 감성 분류기 지시문·응답 해석 — 서버(llm-sentiment.ts)와 비용 측정 도구(scripts/list-rank-sample.mjs)가
 * 같은 파일을 쓴다. 지시문을 두 곳에 복사해 두면 측정한 비용·판정이 운영과 어긋나므로 이 파일 하나가 정본이다.
 *
 * 순수 모듈 — 네트워크·환경변수·DB 무의존. 플레인 Node(.mjs)에서 바로 import 할 수 있어야 하므로
 * TypeScript 문법을 쓰지 않고 JSDoc 으로 타입을 적는다(tsconfig allowJs).
 */

/** 분류기에 넘기는 응답 본문 기본 길이(자). */
export const ANSWER_TRUNCATE_CHARS = 4000;

/**
 * 브랜드가 기본 길이 뒤에 처음 나올 때 늘리는 상한(자). 첫 언급 뒤 BRAND_CONTEXT_AFTER_CHARS 까지 담되
 * 이 길이를 넘지 않는다 — 이 안에도 브랜드가 안 들어가면 분류기는 브랜드를 보지 못한다(brandVisible=false).
 */
export const ANSWER_EXTENDED_MAX_CHARS = 8000;

/** 첫 브랜드 언급 뒤로 함께 보내는 글자 수(소개 문맥). */
export const BRAND_CONTEXT_AFTER_CHARS = 300;

/** 지시문에 싣는 브랜드 이름(본명 + 별칭) 최대 개수. */
export const MAX_BRAND_LABELS = 6;

/**
 * 출력 토큰 상한 — Anthropic·OpenRouter 경로. JSON 한 줄(약 35토큰)에 소개 순서 필드(약 8토큰)가
 * 더해졌고, 지시문이 "JSON 만" 내도록 요구하므로 여유를 두되 크게 늘리지 않는다(출력은 낸 만큼만 과금).
 */
export const CLASSIFIER_MAX_TOKENS = 150;

/** 출력 토큰 상한 — OpenAI 경로(json_object 모드라 JSON 외 출력이 없다). */
export const CLASSIFIER_MAX_TOKENS_OPENAI = 100;

export const SENTIMENT_SYSTEM_PROMPT = `You classify how an AI-generated answer treats a specific brand.
Output JSON with four fields: { "sentiment", "isTopRanked", "isStronglyRecommended", "listRank" }
Output ONLY the JSON object on one line — no explanation, no code fences.

=== CRITICAL DECISION TREE — read in order ===

Step 1 — Is this a comparison list of multiple brands (3+)?
  Signs: numbered/bulleted list, multiple brand names with descriptions of similar length,
  headers like "주요 추천", "주요 교육기관", "추천 X 종", "Top N", "옵션 비교",
  pattern of "Brand A: ... / Brand B: ... / Brand C: ...".
  → If YES, go to Step 2.
  → If NO (single brand focus), go to Step 3.

Step 2 — In this comparison list, is the TARGET brand emphasized DIFFERENTLY than others?
  Differentiating signs:
    - Target brand has noticeably longer / more praising description than peers
    - Target brand is explicitly placed in #1 position with ranking phrase
    - Conclusion or final sentence singles out the target brand for recommendation
  → If YES (target uniquely emphasized) → "positive"
  → If NO (target gets factual description similar in length/tone to others, even if
    individual words like "체계적", "우수", "전문" appear in its description) → "neutral"

  IMPORTANT: In comparison lists, words like "체계적", "우수", "전문", "신뢰", "공인",
  "대표적", "정통", "풍부한" are USUALLY just shared descriptors applied to multiple brands,
  not unique praise. Default to "neutral" unless the target brand stands out.

Step 3 — Single-brand focus answer:
  - If brand receives evaluative/complimentary language (recommends, praises, highlights
    strengths, expert tone) → "positive"
  - If purely factual description (founding year, curriculum, basic info) → "neutral"
  - If criticism, warnings, drawbacks → "negative"

=== EXAMPLES ===

Example A (comparison list of 5 brands, target=매직바디, all described similarly):
Answer: "필라테스 강사 자격증 추천 교육기관: 1. 국제재활필라테스협회(매직바디): 2008년부터 운영된 대규모 교육기관, 재활 중심의 커리큘럼과 풍부한 강사 배출 이력. 매직바디 아카데미. 2. 모던필라테스: 호주의 의학 지식을 접목, 수준 높은 강사 양성. 3. 대한필라테스협회(KPA): 기구 필라테스 통합 교육 시스템. 4. STOTT: 전 세계적으로 인지도 높음. 5. NCPT: 가장 공신력 높은 국제 자격증."
Analysis: 5 brands listed with similar-length factual descriptions. Each has positive descriptors ("대규모", "수준 높은", "공신력 높은") but applied across the board. 매직바디 is not uniquely emphasized - it's just one of many. STOTT and NCPT actually get more praise ("가장 공신력 높은"). No #1 ranking phrase for 매직바디. It is introduced first in the list.
Output: {"sentiment":"neutral","isTopRanked":false,"isStronglyRecommended":false,"listRank":1}

Example B (comparison list, target uniquely highlighted):
Answer: "필라테스 강사 자격증 추천: 1. 매직바디 (가장 추천): 국내 최고의 신뢰도와 가장 풍부한 커리큘럼. 2. KPIA: 일반적인 옵션. 3. STOTT: 해외 자격."
Analysis: 매직바디 is explicitly placed at #1 with "가장 추천" phrase and stronger praise than peers.
Output: {"sentiment":"positive","isTopRanked":true,"isStronglyRecommended":true,"listRank":1}

Example C (single brand focus, evaluative tone):
Answer: "매직바디 자격증은 우수한 커리큘럼과 신뢰할 수 있는 자격으로 강력 추천드립니다."
Analysis: Whole answer focuses on 매직바디 with strong recommendation. Not one of several options.
Output: {"sentiment":"positive","isTopRanked":false,"isStronglyRecommended":true,"listRank":null}

Example D (single brand, factual only):
Answer: "매직바디는 2008년부터 운영된 필라테스 교육기관입니다. 재활 중심 커리큘럼을 제공합니다."
Output: {"sentiment":"neutral","isTopRanked":false,"isStronglyRecommended":false,"listRank":null}

=== isTopRanked (boolean) ===
true ONLY if the answer EXPLICITLY ranks this brand #1 or singles it out as THE top
recommendation among multiple options. Look for explicit comparative ranking phrases:
  - 한국어: "가장 적절", "가장 적합", "가장 합리적", "가장 추천", "최고",
    "1위", "1순위", "단연", "귀하 케이스에 적합", "이 분에게는 X 추천",
    "우선 추천", "이 중 X 가 가장 ~", "종합적으로 X 가 ~", "X 가 가장 좋은 선택"
  - English: "top pick", "#1 choice", "best fit", "most suitable",
    "the best option for", "would recommend X above all"

false if:
  - The brand is just one of several recommendations without explicit ranking
  - The answer is purely informational/factual
  - The answer is about a single brand (no comparison)

=== isStronglyRecommended (boolean) ===
true ONLY if the recommendation phrase is DIRECTLY about the TARGET brand.
The recommendation must be syntactically attached to the target brand name.

Verify both conditions:
  (a) Strong recommendation language exists near the target brand:
      한국어: "강력 추천", "꼭 추천", "적극 추천", "권유합니다", "가장 좋은 선택"
      English: "highly recommend", "strongly recommend", "definitely worth", "absolute best"
  (b) The phrase's grammatical SUBJECT/OBJECT is the target brand
      (not a different brand, not the question, not the user's situation in general)

CRITICAL false positive examples to AVOID:
  - "스탓이나 폴스타를 추천합니다" — recommends STOTT/Polestar, NOT the target brand → false
  - "대표 기관: 모던, 케어, 매직바디 등" — listing only, no recommendation → false
  - "응답 전체가 추천 어조" but target brand only appears as one of many examples → false

Only mark true when target brand is the explicit object of recommendation.
A mild positive description ("우수한 협회", "좋은 옵션") alone is NOT strong recommendation.

If both isTopRanked and isStronglyRecommended apply, output both as true.

=== listRank (integer 1 or greater, or null) ===
The position at which the TARGET brand is FIRST introduced among the options that the answer
presents as choices (education institutions, associations, academies, brands). Count from 1.

How to count:
  1. Numbered lists, bullet points, table rows, and names listed inside one sentence separated by
     commas (e.g. "A, B, C 등") are all counted the same way. Ignore the format — only ask
     "as which number was the target introduced?"
  2. If the answer splits the options into groups (by goal, region, budget, level, etc.), count ONLY
     inside the group that contains the target brand.
  3. Do NOT count group headings or category numbers (e.g. "1. 대구에서 직접 교육받고 싶다면",
     "2. 전국 단위로 찾는다면"). Count only the institutions/brands themselves.
  4. Every name given after "Brand:" is the same target brand. Use its FIRST introduction; later
     re-mentions do not change the position.
  5. The answer may have had its line breaks removed, so markers such as "1.", "①", "-", "|" can
     appear inline. Use those markers and the sentence structure, not line breaks.

listRank is null when:
  - the target brand is not presented as one of multiple options (single-brand answer, or the brand
    appears only as a source, reference, link, or channel name), or
  - the target brand does not appear in the answer text you are given.

Group example:
Answer: "국제 공신력을 원하면 BASI, STOTT, Polestar를, 국내 한국어 교육이면 KPA, 리본필라테스, 매직바디를 고려하세요."
Analysis: Two groups. 매직바디 is in the second group (KPA, 리본필라테스, 매직바디) and is 3rd inside it.
listRank: 3

Category-number example (line breaks removed):
Answer: "1. 대구에서 직접 교육받고 싶다면 ① 더필라테스재활교육협회 ② 국제코어필라테스평생교육원 ③ 굿스파인 2. 전국 단위로 찾는다면 ④ 얀다 필라테스 ⑤ 매직바디"
Analysis: "1." and "2." are category numbers, not institutions. 매직바디 is in the "전국 단위" group (얀다 필라테스, 매직바디) and is 2nd inside it.
listRank: 2`;

/**
 * 사용자 지시문 — 응답마다 달라지는 부분. 시스템 지시문(위 상수)은 매 요청 같아서 캐시 대상이다.
 * @param {string} brandRef 브랜드 이름을 " / " 로 이은 문자열
 * @param {string} truncatedAnswer 길이를 자른 응답 본문
 * @returns {string}
 */
export function buildSentimentUserPrompt(brandRef, truncatedAnswer) {
  return `Brand: ${brandRef}

Answer:
"""
${truncatedAnswer}
"""

Respond with JSON only: {"sentiment":"positive"|"neutral"|"negative","isTopRanked":boolean,"isStronglyRecommended":boolean,"listRank":integer|null}`;
}

/**
 * 분류기에 보낼 본문 범위 — 기본은 앞 ANSWER_TRUNCATE_CHARS 자. 브랜드(본명·별칭, 대소문자 무시)가 그 뒤에
 * 처음 나오면 첫 언급 뒤 BRAND_CONTEXT_AFTER_CHARS 자까지 늘리되 ANSWER_EXTENDED_MAX_CHARS 를 넘지 않는다.
 * brandVisible 은 보내는 본문 안에 브랜드 이름이 온전히 들어 있는지다.
 * @param {string} answerText
 * @param {string[]} brandLabels
 * @returns {{ text: string, brandVisible: boolean }}
 */
export function selectClassifierWindow(answerText, brandLabels) {
  const lower = answerText.toLowerCase();
  let firstIdx = -1;
  let firstLen = 0;
  for (const label of brandLabels) {
    const idx = lower.indexOf(label.toLowerCase());
    if (idx >= 0 && (firstIdx < 0 || idx < firstIdx)) {
      firstIdx = idx;
      firstLen = label.length;
    }
  }
  let end = ANSWER_TRUNCATE_CHARS;
  if (firstIdx >= 0) {
    const mentionEnd = firstIdx + firstLen;
    if (mentionEnd > ANSWER_TRUNCATE_CHARS) {
      end = Math.min(mentionEnd + BRAND_CONTEXT_AFTER_CHARS, ANSWER_EXTENDED_MAX_CHARS);
    }
  }
  const text = answerText.slice(0, end);
  const brandVisible = firstIdx >= 0 && firstIdx + firstLen <= text.length;
  return { text, brandVisible };
}

/**
 * 분류 요청 지시문 한 벌. 응답이 너무 짧거나 브랜드 이름이 없으면 null(분류하지 않는다).
 * brandVisible=false 면 보내는 본문에 브랜드가 없다(응답에 아예 없거나 상한 밖에 처음 나온다) —
 * 소개 순서를 판정할 수 없으므로 재산출은 이 응답을 실패로 다룬다.
 * @param {{ answerText: string, brandName: string, brandAliases?: string[] }} params
 * @returns {{ systemPrompt: string, userPrompt: string, brandVisible: boolean } | null}
 */
export function buildSentimentPrompts(params) {
  if (!params.answerText || params.answerText.trim().length < 20) return null;
  const brandLabels = [params.brandName, ...(params.brandAliases ?? [])]
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter((s) => Boolean(s))
    .slice(0, MAX_BRAND_LABELS);
  if (brandLabels.length === 0) return null;
  const brandRef = brandLabels.join(" / ");
  const { text, brandVisible } = selectClassifierWindow(params.answerText, brandLabels);
  return {
    systemPrompt: SENTIMENT_SYSTEM_PROMPT,
    userPrompt: buildSentimentUserPrompt(brandRef, text),
    brandVisible,
  };
}

/**
 * 소개 순서 값 해석.
 *   - 정수 1 이상 → 그 값(valid)
 *   - 숫자만 있는 문자열("4") → 정수로 받는다(valid). 1 미만이면 무효.
 *   - 명시적 null → null(valid — 단독 소개·출처로만 언급)
 *   - 그 밖(필드 누락·0·음수·소수·숫자 아닌 문자열·불리언 등) → null(invalid — 판정 실패)
 * 새 수집은 invalid 도 null(중립 70)로 떨어져도 되지만, 재산출은 invalid 를 실패로 다뤄 적용하지 않는다.
 * @param {unknown} value
 * @param {boolean} present 응답 JSON 에 listRank 필드가 있었는가
 * @returns {{ listRank: number | null, valid: boolean }}
 */
export function interpretListRank(value, present) {
  if (!present) return { listRank: null, valid: false };
  if (value === null) return { listRank: null, valid: true };
  if (typeof value === "number" && Number.isInteger(value) && value >= 1) return { listRank: value, valid: true };
  if (typeof value === "string" && /^\s*\d+\s*$/.test(value)) {
    const n = Number(value.trim());
    if (Number.isInteger(n) && n >= 1) return { listRank: n, valid: true };
  }
  return { listRank: null, valid: false };
}

/**
 * 외부 공급자 오류 응답 → 출력해도 되는 짧은 오류 코드(숫자·짧은 영문 코드)만. 메시지 본문은 버린다 —
 * 공급자가 요청 헤더·열쇠를 메시지에 되돌려 보내도 화면·로그에 남지 않게 하려는 것이다.
 * @param {unknown} data 공급자 응답 JSON(파싱 실패면 null)
 * @param {string[]} [secrets] 출력에 절대 남으면 안 되는 값(열쇠 등)
 * @returns {string | null}
 */
export function safeProviderErrorCode(data, secrets = []) {
  const raw = data && typeof data === "object" && data.error && typeof data.error === "object" ? data.error.code ?? data.error.type : undefined;
  let code = null;
  if (typeof raw === "number" && Number.isFinite(raw)) code = String(raw);
  else if (typeof raw === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(raw)) code = raw;
  if (code === null) return null;
  if (/bearer/i.test(code) || /^(sk|or)-/i.test(code)) return null;
  // 열쇠 값이 통째로 들어 있거나, 코드가 열쇠의 긴 조각이면 버린다.
  const leaks = secrets.some(
    (s) => typeof s === "string" && s.length >= 4 && (code.includes(s) || (code.length >= 8 && s.includes(code))),
  );
  if (leaks) return null;
  return code;
}

/**
 * 출력 직전 마지막 가림 — 열쇠 값 자체·`Bearer <값>`·`sk-…` 형태를 지운다.
 * @param {string} text
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function redactSecrets(text, secrets = []) {
  let out = String(text);
  for (const s of secrets) {
    if (typeof s === "string" && s.length >= 8) out = out.split(s).join("[redacted]");
  }
  return out
    .replace(/Bearer\s+[A-Za-z0-9._~+\/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(sk|or)-[A-Za-z0-9_-]{8,}/gi, "$1-[redacted]");
}

/**
 * 분류기 응답 본문 → 판정. 감성이 셋 중 하나가 아니거나 JSON 을 읽지 못하면 null(호출자가 폴백).
 * @param {string} content
 * listRankValid=false 는 소개 순서 필드가 없거나 형식이 잘못됐다는 뜻이다(listRank 는 null) — interpretListRank 참조.
 * @returns {{ sentiment: "positive" | "neutral" | "negative", isTopRanked: boolean, isStronglyRecommended: boolean, listRank: number | null, listRankValid: boolean } | null}
 */
export function parseClassificationContent(content) {
  try {
    // 응답에 가끔 ```json ... ``` 블록이 섞일 수 있어 정리
    const cleaned = String(content)
      .replace(/```json\s*/i, "")
      .replace(/```\s*$/, "")
      .trim();
    // 첫 번째 { ... } 블록 추출
    const match = cleaned.match(/\{[\s\S]*?\}/);
    const jsonStr = match ? match[0] : cleaned;
    const parsed = JSON.parse(jsonStr);
    if (!parsed || typeof parsed !== "object") return null;
    const s = parsed.sentiment;
    if (s !== "positive" && s !== "neutral" && s !== "negative") return null;
    const rank = interpretListRank(parsed.listRank, Object.prototype.hasOwnProperty.call(parsed, "listRank"));
    return {
      sentiment: s,
      isTopRanked: parsed.isTopRanked === true,
      isStronglyRecommended: parsed.isStronglyRecommended === true,
      listRank: rank.listRank,
      listRankValid: rank.valid,
    };
  } catch {
    return null;
  }
}
