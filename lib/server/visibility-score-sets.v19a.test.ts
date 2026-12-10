import { describe, it, expect } from "vitest";
import {
  SCORE_SETS,
  SCORE_SET_IDS,
  calcVisibilityFromText,
  calcVisibilityWithSet,
  type Sentiment,
  type VisibilityInputs,
} from "@/lib/server/visibility-score-sets";
import { calcVisibilityFull, resolveScoringProfile, SCORING_PROFILES } from "@/lib/server/automation-runner";

const MB = ["매직바디", "국제재활필라테스협회", "magicbody"];
const LINK_ONLY = "자격증 과정은 협회마다 다릅니다. 참고: www.magicbodypilates.co.kr\nYouTube ·매직바디 | 국제재활필라테스협회 +1";
const PROSE = "추천 기관: 매직바디 (국제재활필라테스협회) 특징: 재활 중심 커리큘럼.";

const base = (over: Partial<VisibilityInputs> = {}): VisibilityInputs => ({
  mentions: 1,
  firstPos: 10,
  hasBodyUrl: false,
  hasCitationOnly: false,
  sentiment: "neutral",
  isTopRanked: false,
  isStronglyRecommended: false,
  isBrandedQuery: false,
  hasPressCitation: false,
  ...over,
});
const zero = { mentions: 0, firstPos: -1, sentiment: "not-mentioned" as Sentiment };

describe("v19a — 2026-12-10 사장님 결정 배점", () => {
  const set = SCORE_SETS.v19a;

  it("본문 언급: 1순위 95 · 긍정 85 · 부정 30 은 순서와 무관", () => {
    for (const listRank of [null, 1, 3, 4, 9]) {
      expect(calcVisibilityWithSet(base({ isTopRanked: true, sentiment: "neutral", listRank }), set)).toBe(95);
      expect(calcVisibilityWithSet(base({ sentiment: "positive", listRank }), set)).toBe(85);
      expect(calcVisibilityWithSet(base({ sentiment: "negative", listRank }), set)).toBe(30);
    }
  });

  it("중립 소개: 1～3번째 70 · 4번째 이하 60 · 순서 모름(null·생략) 70", () => {
    expect(calcVisibilityWithSet(base({ listRank: 1 }), set)).toBe(70);
    expect(calcVisibilityWithSet(base({ listRank: 3 }), set)).toBe(70);
    expect(calcVisibilityWithSet(base({ listRank: 4 }), set)).toBe(60);
    expect(calcVisibilityWithSet(base({ listRank: 12 }), set)).toBe(60);
    expect(calcVisibilityWithSet(base({ listRank: null }), set)).toBe(70);
    expect(calcVisibilityWithSet(base(), set)).toBe(70);
    // 감성이 비었는데 본문 언급이 있는 드문 행도 중립으로 본다(v18a 와 같은 규칙) — 순서도 같이 적용
    expect(calcVisibilityWithSet(base({ sentiment: "not-mentioned", listRank: 4 }), set)).toBe(60);
  });

  it("언급 0: 본문 URL 20 · 출처 인용 20 · 언론 40 · 블로그·소셜 30 · 없음 0 · 여럿이면 최댓값", () => {
    expect(calcVisibilityWithSet(base({ ...zero, hasBodyUrl: true }), set)).toBe(20);
    expect(calcVisibilityWithSet(base({ ...zero, hasCitationOnly: true }), set)).toBe(20);
    expect(calcVisibilityWithSet(base({ ...zero, hasPressCitation: true }), set)).toBe(40);
    expect(calcVisibilityWithSet(base({ ...zero, hasSocialCitation: true }), set)).toBe(30);
    expect(calcVisibilityWithSet(base(zero), set)).toBe(0);
    expect(calcVisibilityWithSet(base({ ...zero, hasCitationOnly: true, hasSocialCitation: true }), set)).toBe(30);
    expect(calcVisibilityWithSet(base({ ...zero, hasBodyUrl: true, hasPressCitation: true }), set)).toBe(40);
  });

  it("링크만(원문 언급 있음 · 본문 언급 0): 최소 20 · 소셜 30 · 언론 40 · 1순위·감성·순서는 무시", () => {
    const linkOnly = { mentions: 2, proseMentions: 0, isTopRanked: true, sentiment: "positive" as Sentiment, listRank: 9 };
    expect(calcVisibilityWithSet(base(linkOnly), set)).toBe(20);
    expect(calcVisibilityWithSet(base({ ...linkOnly, hasSocialCitation: true }), set)).toBe(30);
    expect(calcVisibilityWithSet(base({ ...linkOnly, hasPressCitation: true }), set)).toBe(40);
  });

  it("브랜드명 질문 분기는 v17a·v18a 와 완전히 같다(순서와 무관)", () => {
    const bools = [false, true];
    for (const sentiment of ["positive", "neutral", "negative", "not-mentioned"] as Sentiment[])
      for (const isStronglyRecommended of bools)
        for (const hasBodyUrl of bools)
          for (const hasCitationOnly of bools)
            for (const hasPressCitation of bools)
              for (const hasSocialCitation of bools)
                for (const listRank of [null, 1, 5]) {
                  const inp = base({ isBrandedQuery: true, sentiment, isStronglyRecommended, hasBodyUrl, hasCitationOnly, hasPressCitation, hasSocialCitation, listRank });
                  expect(calcVisibilityWithSet(inp, SCORE_SETS.v19a)).toBe(calcVisibilityWithSet(inp, SCORE_SETS.v17a));
                  expect(calcVisibilityWithSet(inp, SCORE_SETS.v19a)).toBe(calcVisibilityWithSet(inp, SCORE_SETS.v18a));
                }
  });

  it("텍스트 진입점·수집 래퍼 — 순서 인자는 맨 끝 선택 인자", () => {
    const t = (text: string, sentiment: Sentiment, top: boolean, listRank: number | null) =>
      calcVisibilityFromText(text, MB, false, false, sentiment, top, false, false, SCORE_SETS.v19a, false, false, listRank);
    expect(t(LINK_ONLY, "neutral", false, 6)).toBe(20);
    expect(t(PROSE, "neutral", false, 6)).toBe(60);
    expect(t(PROSE, "neutral", false, 2)).toBe(70);
    expect(t(PROSE, "neutral", false, null)).toBe(70);
    expect(calcVisibilityFull(PROSE, MB, false, false, "neutral", false, false, false, "v19a", false, false, 4)).toBe(60);
    expect(calcVisibilityFull(PROSE, MB, false, false, "neutral", false, false, false, "v19a")).toBe(70);
  });
});

describe("v19a 를 뺀 모든 세트는 순서(listRank)를 읽지 않는다 — v18a 이하 결과 불변", () => {
  it("입력 격자 전체에서 순서를 줘도 점수가 같다", () => {
    const sets = SCORE_SET_IDS.filter((id) => id !== "v19a");
    expect(sets).toContain("v18a");
    let checked = 0;
    for (const id of sets)
      for (const sentiment of ["positive", "neutral", "negative", "not-mentioned"] as Sentiment[])
        for (const isTopRanked of [false, true])
          for (const isBrandedQuery of [false, true])
            for (const [mentions, proseMentions] of [[0, 0], [2, 0], [2, 2]] as [number, number][]) {
              const inp = base({ sentiment, isTopRanked, isBrandedQuery, mentions, proseMentions, hasCitationOnly: true });
              const plain = calcVisibilityWithSet(inp, SCORE_SETS[id]);
              for (const listRank of [null, 1, 4, 10]) {
                expect(calcVisibilityWithSet({ ...inp, listRank }, SCORE_SETS[id])).toBe(plain);
                checked += 1;
              }
            }
    expect(checked).toBeGreaterThan(1000);
  });

  it("v18a 세트 값은 2026-11-19 확정값 그대로(새 필드 없음)", () => {
    expect(SCORE_SETS.v18a.mentionTiers).toEqual({ topRanked: 95, positive: 85, neutral: 70, negative: 30, linkOnlyFloor: 35 });
    expect([SCORE_SETS.v18a.genNoMentionBodyUrl, SCORE_SETS.v18a.genNoMentionCitation, SCORE_SETS.v18a.genNoMentionPress, SCORE_SETS.v18a.genNoMentionSocial]).toEqual([35, 35, 40, 30]);
  });

  it("v19a 는 v18a 와 다섯 값만 다르다(본문 URL·인용·링크만 20 + 하위 순위 60·기준 4)", () => {
    const { mentionTiers: t18, ...rest18 } = SCORE_SETS.v18a;
    const { mentionTiers: t19, ...rest19 } = SCORE_SETS.v19a;
    expect({ ...rest19, genNoMentionBodyUrl: 35, genNoMentionCitation: 35 }).toEqual(rest18);
    expect(t19).toEqual({ ...t18, linkOnlyFloor: 20, neutralLowerRank: 60, lowerRankFrom: 4 });
  });

  it("스위치 v18a 로 두면 분류기가 순서를 내도 지금과 같다 · v19a 는 버전 19", () => {
    expect(calcVisibilityFull(PROSE, MB, false, false, "neutral", false, false, false, "v18a", false, false, 7)).toBe(70);
    expect(calcVisibilityFull(LINK_ONLY, MB, false, false, "neutral", false, false, false, "v18a", false, false, 7)).toBe(35);
    expect(resolveScoringProfile("v19a")).toEqual({ setId: "v19a", version: 19, applyOwnedCitationJudgment: true });
    expect(SCORING_PROFILES.v18a).toEqual({ setId: "v18a", version: 18, applyOwnedCitationJudgment: true });
  });
});
