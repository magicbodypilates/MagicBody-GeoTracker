/**
 * automation-runner.test.ts — 순수함수로 뽑아 둔 경로의 단위 테스트.
 *
 * automation-runner.ts 의 대부분은 DB·Bright Data 스크레이퍼·LLM 호출에 의존해 이 파일에서
 * 직접 단위 테스트할 수 없다(그 계약은 route.test.ts 류의 통합 테스트 영역). 여기서는
 * 순수 함수로 뽑아 둔 두 가지만 다룬다.
 *
 *   1. resolveScoringProfile(계획 v2 §4-5 D8′) — 워크스페이스가 지금 쓰는 세트·버전·
 *      유튜브 판정 적용 여부를 전부 결정한다. 잘못되면 전체 수집 경로의 점수 계약이 깨진다.
 *   2. resolveCitationJudgment(계획 geotracker-youtube-press-scoring-260923 §4-1·§4-2·
 *      §4-5 + 2026-09-23 3차 개정 — 제3자 인용 판정 재설계) — runOneProviderForPrompt 안에서
 *      소유 유튜브 인용 병합 + 제3자 인용 증거(언론·블로그·소셜)를 계산해 runs INSERT 컬럼
 *      5개(hasCitationOnly 는 컬럼이 아니라 calcVisibilityFull 입력)를 만드는 블록. 실제
 *      수집 배선에서 유일한 테스트 사각지대였다.
 *
 * 순수 · DB 무의존.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Citation } from "@/components/dashboard/types";
import {
  DEFAULT_SCORING_SWITCH,
  SCORING_PROFILES,
  _resetScoringSwitchWarnings,
  buildAutoRunValues,
  buildScoringContext,
  computeDailyRollupWindow,
  resolveScoringProfile,
  resolveCitationJudgment,
  type AutoRunTarget,
  type ScoringSetSwitch,
  type CitationJudgmentInput,
} from "./automation-runner";
import { buildCollectionBrandTerms } from "./branded-query-filter";
import { SCORING_SET_SWITCH_VALUES, type BrandConfig, type ScoringSnapshot } from "@/drizzle/schema";
import type { LlmClassification } from "./llm-sentiment";

describe("resolveScoringProfile — 계획 §4-5 (세트·버전) 쌍 선택자", () => {
  it("미지정(undefined) → 기본값 v14a(꺼짐)", () => {
    const p = resolveScoringProfile(undefined);
    expect(p).toEqual({ setId: "v14a", version: 14, applyOwnedCitationJudgment: false });
  });

  it("\"v15a\" → 켜짐", () => {
    const p = resolveScoringProfile("v15a");
    expect(p).toEqual({ setId: "v15a", version: 15, applyOwnedCitationJudgment: true });
  });

  it("\"v14a\" 명시 → 꺼짐과 동일", () => {
    expect(resolveScoringProfile("v14a")).toEqual(resolveScoringProfile(undefined));
  });

  it("\"v16a\"·\"v17a\" → 선언된 프로파일 그대로 (2026-09-25 결함 D2 — 예전엔 v14a 로 조용히 떨어졌다)", () => {
    expect(resolveScoringProfile("v16a")).toEqual({ setId: "v16a", version: 16, applyOwnedCitationJudgment: true });
    expect(resolveScoringProfile("v17a")).toEqual({ setId: "v17a", version: 17, applyOwnedCitationJudgment: true });
  });

  it("허용 값 정본 목록(SCORING_SET_SWITCH_VALUES)의 모든 값이 자기 세트로 풀린다 — 누락·폴백 없음", () => {
    expect(Object.keys(SCORING_PROFILES).sort()).toEqual([...SCORING_SET_SWITCH_VALUES].sort());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const v of SCORING_SET_SWITCH_VALUES) expect(resolveScoringProfile(v).setId).toBe(v);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  describe("모르는 값(오타·아직 없는 세대)은 기본값(v14a)으로 — 값마다 경고 1회", () => {
    beforeEach(() => _resetScoringSwitchWarnings());
    afterEach(() => vi.restoreAllMocks());

    it("같은 값은 여러 번 불러도 경고 1회, 다른 값은 따로 1회", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const unknownA = "v99a" as unknown as ScoringSetSwitch;
      const unknownB = "V17A" as unknown as ScoringSetSwitch; // 대소문자 오타도 모르는 값
      expect(resolveScoringProfile(unknownA)).toEqual(SCORING_PROFILES.v14a);
      expect(resolveScoringProfile(unknownA)).toEqual(SCORING_PROFILES.v14a);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("v99a");
      expect(resolveScoringProfile(unknownB)).toEqual(SCORING_PROFILES.v14a);
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it("미지정(undefined·null·빈 문자열)은 경고 없이 기본값", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(resolveScoringProfile(undefined)).toEqual(SCORING_PROFILES.v14a);
      expect(resolveScoringProfile(null)).toEqual(SCORING_PROFILES.v14a);
      expect(resolveScoringProfile("")).toEqual(SCORING_PROFILES.v14a);
      expect(warn).not.toHaveBeenCalled();
    });

    it("프로토타입 이름(toString·__proto__)은 선언된 키가 아니다 → 기본값 + 경고", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(resolveScoringProfile("toString")).toEqual(SCORING_PROFILES.v14a);
      expect(resolveScoringProfile("__proto__")).toEqual(SCORING_PROFILES.v14a);
      expect(warn).toHaveBeenCalledTimes(2);
    });
  });

  it("세트 id 와 버전은 항상 쌍으로만 움직인다 — v14a/14 · v15a/15 · v16a/16 · v17a/17", () => {
    const expected: Record<string, number> = { v14a: 14, v15a: 15, v16a: 16, v17a: 17, v18a: 18, v19a: 19 };
    for (const key of Object.keys(SCORING_PROFILES) as ScoringSetSwitch[]) {
      const p = SCORING_PROFILES[key];
      expect(p.setId).toBe(key);
      expect(p.version).toBe(expected[key]);
    }
  });

  it("꺼짐 프로파일만 applyOwnedCitationJudgment=false — v14a 의 인용 배점이 0 이 아니므로", () => {
    expect(SCORING_PROFILES.v14a.applyOwnedCitationJudgment).toBe(false);
    expect(SCORING_PROFILES.v15a.applyOwnedCitationJudgment).toBe(true);
    expect(SCORING_PROFILES.v16a.applyOwnedCitationJudgment).toBe(true);
    expect(SCORING_PROFILES.v17a.applyOwnedCitationJudgment).toBe(true);
  });

  it("DEFAULT_SCORING_SWITCH 는 v14a — 기본이 항상 옛 동작", () => {
    expect(DEFAULT_SCORING_SWITCH).toBe("v14a");
  });
});

/**
 * resolveCitationJudgment — 소유 유튜브 인용 병합 + 언론 인용 증거 계산(독립 검수 지적 반영).
 *
 * ⚠️ 이 저장소는 PUBLIC 이다 — 실제 브랜드 용어·매체 도메인·클라이언트 지표를 쓰지 않는다.
 * press-domain-match.test.ts 와 동일한 관례로 브랜드 용어는 가짜 값, 매체 도메인은 IANA
 * 예약 TLD(.example)만 사용한다. 유튜브 video-ID 도 공개적으로 널리 쓰이는 자리표시자
 * (dQw4w9WgXcQ 등, citation-url-aggregate-owned.test.ts 와 동일)만 사용한다.
 */
function citation(p: Partial<Citation>): Citation {
  return { url: "", domain: "", title: "", description: "", ...p };
}

const JUDGMENT_BRAND_TERMS = ["매직테스트", "MagicTest"];
/** 언론 인용 판정에서 "우리 소유"로 제외돼야 하는 공식 웹사이트 — 2026-09-23 개정. */
const JUDGMENT_WEBSITES = ["https://mysite.example"];
const OWNED_VIDEO_ID = "dQw4w9WgXcQ";
const OTHER_VIDEO_ID = "aBcD_eF-123";

/** 기본값 = 스위치 꺼짐 + 인용 없음(실제 배선의 가장 흔한 케이스). 필요한 필드만 override. */
function baseJudgmentInput(overrides: Partial<CitationJudgmentInput> = {}): CitationJudgmentInput {
  return {
    citations: [],
    scoringProfile: SCORING_PROFILES.v14a,
    ownedVideoIds: new Set<string>(),
    websites: [],
    brandTerms: JUDGMENT_BRAND_TERMS,
    hasBodyUrl: false,
    citedBrandDomains: [],
    ...overrides,
  };
}

describe("resolveCitationJudgment — 소유 유튜브 인용(스위치 켜짐 v15a)", () => {
  it("소유 목록에 있는 유튜브 인용 → citedOwnedVideoIds 에 video-ID 포함", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [citation({ url: `https://www.youtube.com/watch?v=${OWNED_VIDEO_ID}` })],
        scoringProfile: SCORING_PROFILES.v15a,
        ownedVideoIds: new Set([OWNED_VIDEO_ID]),
      }),
    );
    expect(r.citedOwnedVideoIds).toEqual([OWNED_VIDEO_ID]);
  });

  it("소유 목록에 없는 유튜브 인용 → citedOwnedVideoIds 빈 배열", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [citation({ url: `https://www.youtube.com/watch?v=${OTHER_VIDEO_ID}` })],
        scoringProfile: SCORING_PROFILES.v15a,
        ownedVideoIds: new Set([OWNED_VIDEO_ID]),
      }),
    );
    expect(r.citedOwnedVideoIds).toEqual([]);
  });

  it("같은 영상의 다른 URL 형태(watch·youtu.be) 는 같은 video-ID 로 병합(dedup)", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [
          citation({ url: `https://www.youtube.com/watch?v=${OWNED_VIDEO_ID}` }),
          citation({ url: `https://youtu.be/${OWNED_VIDEO_ID}` }),
        ],
        scoringProfile: SCORING_PROFILES.v15a,
        ownedVideoIds: new Set([OWNED_VIDEO_ID]),
      }),
    );
    expect(r.citedOwnedVideoIds).toEqual([OWNED_VIDEO_ID]);
  });

  it("ownedVideoIds 가 빈 Set 이면 스위치가 켜져 있어도 항상 빈 배열(조회 안전 — 소유 영상 미등록/미갱신 시 기존 동작 불변)", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [citation({ url: `https://www.youtube.com/watch?v=${OWNED_VIDEO_ID}` })],
        scoringProfile: SCORING_PROFILES.v15a,
        ownedVideoIds: new Set(),
      }),
    );
    expect(r.citedOwnedVideoIds).toEqual([]);
  });
});

describe("resolveCitationJudgment — 소유 유튜브 인용(스위치 꺼짐 v14a, 기본값) — 기존 동작과 동일", () => {
  it("소유 목록에 있는 유튜브 인용이어도 스위치가 꺼져 있으면 citedOwnedVideoIds 는 항상 빈 배열", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [citation({ url: `https://www.youtube.com/watch?v=${OWNED_VIDEO_ID}` })],
        scoringProfile: SCORING_PROFILES.v14a,
        ownedVideoIds: new Set([OWNED_VIDEO_ID]),
      }),
    );
    expect(r.citedOwnedVideoIds).toEqual([]);
  });

  it("스위치 꺼짐 + 소유 영상 인용만 있고 브랜드 도메인 인용·본문 URL 없음 → hasCitationOnly 는 false (소유 인용이 반영되지 않는다)", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [citation({ url: `https://www.youtube.com/watch?v=${OWNED_VIDEO_ID}` })],
        scoringProfile: SCORING_PROFILES.v14a,
        ownedVideoIds: new Set([OWNED_VIDEO_ID]),
        hasBodyUrl: false,
        citedBrandDomains: [],
      }),
    );
    expect(r.hasCitationOnly).toBe(false);
  });

  it("같은 입력이라도 스위치만 다르면 hasCitationOnly 결과가 갈린다(온/오프 대조 — v14a 의 인용 배점이 0 이 아니므로 §4-5)", () => {
    const input = {
      citations: [citation({ url: `https://www.youtube.com/watch?v=${OWNED_VIDEO_ID}` })],
      ownedVideoIds: new Set([OWNED_VIDEO_ID]),
      hasBodyUrl: false,
      citedBrandDomains: [],
    };
    const off = resolveCitationJudgment(baseJudgmentInput({ ...input, scoringProfile: SCORING_PROFILES.v14a }));
    const on = resolveCitationJudgment(baseJudgmentInput({ ...input, scoringProfile: SCORING_PROFILES.v15a }));
    expect(off.hasCitationOnly).toBe(false);
    expect(on.hasCitationOnly).toBe(true);
  });
});

describe("resolveCitationJudgment — hasCitationOnly (참고자료에만 등장 판정)", () => {
  it("본문에 URL 있으면(hasBodyUrl=true) 브랜드·소유 인용이 있어도 항상 false", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [citation({ url: `https://www.youtube.com/watch?v=${OWNED_VIDEO_ID}` })],
        scoringProfile: SCORING_PROFILES.v15a,
        ownedVideoIds: new Set([OWNED_VIDEO_ID]),
        hasBodyUrl: true,
        citedBrandDomains: ["brand-site.example"],
      }),
    );
    expect(r.hasCitationOnly).toBe(false);
  });

  it("본문에 URL 없고 브랜드 도메인 인용만 있어도 true", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        hasBodyUrl: false,
        citedBrandDomains: ["brand-site.example"],
      }),
    );
    expect(r.hasCitationOnly).toBe(true);
  });

  it("본문 URL·브랜드 도메인 인용·소유 영상 인용 전부 없으면 false", () => {
    const r = resolveCitationJudgment(baseJudgmentInput());
    expect(r.hasCitationOnly).toBe(false);
  });
});

describe("resolveCitationJudgment — 제3자 인용 증거: 언론 (2026-09-23 3차 개정: 브랜드 언급 + 우리 소유 아님 + 비소셜 호스트, 스위치와 무관하게 항상 계산)", () => {
  it("제목에 브랜드 용어가 있는 제3자 인용 → hasPressCitation=true, citedPressDomains 에 도메인 기록", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [citation({ url: "https://press-wire.example/a", title: "매직테스트 소식" })],
      }),
    );
    expect(r.hasPressCitation).toBe(true);
    expect(r.citedPressDomains).toEqual(["press-wire.example"]);
    expect(r.citedSocialDomains).toEqual([]);
  });

  it("설명에만 브랜드 용어가 있어도 매칭된다(제목·설명 구분 없음 — 구 allowlist 판정과 차이점)", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [
          citation({
            url: "https://press-wire.example/a",
            title: "무관한 제목",
            description: "매직테스트 언급",
          }),
        ],
      }),
    );
    expect(r.hasPressCitation).toBe(true);
    expect(r.citedPressDomains).toEqual(["press-wire.example"]);
  });

  it("브랜드 용어가 전혀 없으면 미매칭(등록 매체 개념이 없어졌으므로 도메인은 무엇이든 상관없다)", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [citation({ url: "https://press-wire.example/a", title: "무관한 기사" })],
      }),
    );
    expect(r.hasPressCitation).toBe(false);
    expect(r.citedPressDomains).toEqual([]);
  });

  it("우리 공식 웹사이트 인용은 브랜드 언급이 있어도 언론 증거에서 제외된다", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [citation({ url: "https://mysite.example/notice", title: "매직테스트 공지" })],
        websites: JUDGMENT_WEBSITES,
      }),
    );
    expect(r.hasPressCitation).toBe(false);
    expect(r.citedPressDomains).toEqual([]);
  });

  it("스위치가 꺼져 있어도(v14a) 소유 유튜브 영상 인용은 언론·소셜 증거에서 제외된다 — citedOwnedVideoIds 는 비어도 이중계산은 막힌다", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [
          citation({ url: `https://www.youtube.com/watch?v=${OWNED_VIDEO_ID}`, title: "매직테스트 후기 영상" }),
        ],
        scoringProfile: SCORING_PROFILES.v14a,
        ownedVideoIds: new Set([OWNED_VIDEO_ID]),
      }),
    );
    // 스위치가 꺼져 있으므로 점수용 필드는 그대로 빈 배열(기존 계약 유지).
    expect(r.citedOwnedVideoIds).toEqual([]);
    // 그러나 제3자 인용 증거 계산은 ownedVideoIds 를 그대로 받아 우리 영상을 걸러낸다 —
    // automation-runner.ts 가 executeSchedule 에서 ownedVideoIds 를 스위치와 무관하게 항상
    // 로드하도록 바뀐 이유다.
    expect(r.hasPressCitation).toBe(false);
    expect(r.citedPressDomains).toEqual([]);
    expect(r.citedSocialDomains).toEqual([]);
  });

  it("스위치가 꺼져 있어도(v14a) 언론 증거는 그대로 계산된다 — 배점은 0 이라 점수에 영향 없지만 증거는 쌓인다", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [citation({ url: "https://press-wire.example/a", title: "매직테스트 소식" })],
        scoringProfile: SCORING_PROFILES.v14a,
      }),
    );
    expect(r.hasPressCitation).toBe(true);
    expect(r.citedPressDomains).toEqual(["press-wire.example"]);
  });
});

describe("resolveCitationJudgment — 제3자 인용 증거: 블로그·소셜 추천 (2026-09-23 3차 개정 — 직전 개정의 통째 제외를 되돌림)", () => {
  it("⭐ 핵심 변경 — 소유가 아닌 유튜브 영상 인용은 더는 통째로 버려지지 않고 citedSocialDomains 에 남는다", () => {
    // 직전 개정(2차)에서는 소셜 플랫폼(SOCIAL_PLATFORM_DOMAINS)을 소유 판정보다 먼저 통째로
    // 제외해 hasPressCitation=false·citedPressDomains=[] 이면서 어느 증거 컬럼에도 안 남았다.
    // 이번 3차 개정은 언론이 아니라 "블로그·소셜 추천"으로 분류해 citedSocialDomains 에
    // 남긴다 — 점수(hasPressCitation)에는 여전히 영향이 없다(배점 대상이 아니므로).
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [
          citation({ url: `https://www.youtube.com/watch?v=${OTHER_VIDEO_ID}`, title: "매직테스트 리뷰" }),
        ],
        ownedVideoIds: new Set([OWNED_VIDEO_ID]), // 다른 영상만 소유
      }),
    );
    expect(r.hasPressCitation).toBe(false);
    expect(r.citedPressDomains).toEqual([]);
    expect(r.citedSocialDomains).toEqual(["youtube.com"]);
  });

  it("남의 소셜 게시물(인스타그램 등)은 브랜드 언급이 있으면 citedSocialDomains 에 남는다(언론과 별도 집계)", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [
          citation({ url: "https://www.instagram.com/p/CxAbCdEfGhI/", title: "매직테스트 후기 게시물" }),
        ],
      }),
    );
    expect(r.hasPressCitation).toBe(false);
    expect(r.citedPressDomains).toEqual([]);
    expect(r.citedSocialDomains).toEqual(["instagram.com"]);
  });

  it("우리 소유 유튜브 영상 인용은 소셜 증거에서도 제외된다(중복 계산 방지)", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [
          citation({ url: `https://www.youtube.com/watch?v=${OWNED_VIDEO_ID}`, title: "매직테스트 영상" }),
        ],
        ownedVideoIds: new Set([OWNED_VIDEO_ID]),
      }),
    );
    expect(r.citedSocialDomains).toEqual([]);
  });

  it("스위치가 꺼져 있어도(v14a) 소셜 증거는 그대로 계산된다 — 배점 대상이 아니므로 점수에 영향 없지만 증거는 쌓인다", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [citation({ url: "https://www.instagram.com/p/AbCdEfGhIjK/", title: "매직테스트 추천" })],
        scoringProfile: SCORING_PROFILES.v14a,
      }),
    );
    expect(r.citedSocialDomains).toEqual(["instagram.com"]);
  });
});

describe("resolveCitationJudgment — 종합 배선 시나리오 (실제 runOneProviderForPrompt 혼합 입력)", () => {
  it("브랜드 도메인 인용 + 소유 유튜브 인용 + 언론 인용 + 블로그·소셜 인용이 섞여 있어도 필드가 각각 독립적으로 계산된다(v15a)", () => {
    const r = resolveCitationJudgment(
      baseJudgmentInput({
        citations: [
          citation({ url: `https://www.youtube.com/watch?v=${OWNED_VIDEO_ID}` }),
          citation({ url: "https://press-wire.example/a", title: "매직테스트 소식" }),
          citation({ url: "https://www.instagram.com/p/CxAbCdEfGhI/", title: "매직테스트 추천 게시물" }),
        ],
        scoringProfile: SCORING_PROFILES.v15a,
        ownedVideoIds: new Set([OWNED_VIDEO_ID]),
        hasBodyUrl: false,
        citedBrandDomains: ["brand-site.example"],
      }),
    );
    expect(r.citedOwnedVideoIds).toEqual([OWNED_VIDEO_ID]);
    expect(r.hasCitationOnly).toBe(true); // 브랜드 도메인 인용만으로도 이미 true
    expect(r.hasPressCitation).toBe(true);
    expect(r.citedPressDomains).toEqual(["press-wire.example"]);
    expect(r.citedSocialDomains).toEqual(["instagram.com"]);
    expect(r.hasSocialCitation).toBe(true);
  });

  it("INSERT 컬럼 3개 + calcVisibilityFull 입력 3개 = 6개 키 계약 — 반환 객체가 정확히 이 여섯 키만 갖는다", () => {
    const r = resolveCitationJudgment(baseJudgmentInput());
    expect(Object.keys(r).sort()).toEqual(
      [
        "citedOwnedVideoIds",
        "citedPressDomains",
        "citedSocialDomains",
        "hasSocialCitation",
        "hasCitationOnly",
        "hasPressCitation",
      ].sort(),
    );
  });
});

/**
 * computeDailyRollupWindow — 하루 집계 날짜(계획 geotracker-collect-speed-260924 Step 2 · 부록 D #1).
 * 예전에는 날짜 문자열을 `d - 1` 로 만들어 매달 1일에 "YYYY-MM-00" 이 되어 그날 집계가 실패했다.
 */
describe("computeDailyRollupWindow — 어제(KST) 날짜와 구간", () => {
  it("매달 1일 — 2026-10-01 00:30 KST → 2026-09-30 (예전 버그: 2026-10-00)", () => {
    const w = computeDailyRollupWindow(new Date("2026-10-01T00:30:00+09:00"));
    expect(w.dateStr).toBe("2026-09-30");
    expect(w.fromUtc.toISOString()).toBe("2026-09-29T15:00:00.000Z");
    expect(w.toUtc.toISOString()).toBe("2026-09-30T15:00:00.000Z");
  });

  it("3월 1일 — 2026-03-01 00:30 KST → 2026-02-28 (윤년 아님)", () => {
    expect(computeDailyRollupWindow(new Date("2026-03-01T00:30:00+09:00")).dateStr).toBe("2026-02-28");
  });

  it("윤년 3월 1일 — 2028-03-01 00:30 KST → 2028-02-29", () => {
    expect(computeDailyRollupWindow(new Date("2028-03-01T00:30:00+09:00")).dateStr).toBe("2028-02-29");
  });

  it("해 넘김 — 2027-01-01 00:30 KST → 2026-12-31", () => {
    expect(computeDailyRollupWindow(new Date("2027-01-01T00:30:00+09:00")).dateStr).toBe("2026-12-31");
  });

  it("평일 — 2026-09-24 10:00 KST → 2026-09-23, 구간은 정확히 24시간", () => {
    const w = computeDailyRollupWindow(new Date("2026-09-24T10:00:00+09:00"));
    expect(w.dateStr).toBe("2026-09-23");
    expect(w.toUtc.getTime() - w.fromUtc.getTime()).toBe(24 * 3600_000);
  });

  it("UTC 로는 전날이지만 KST 로는 오늘인 시각 — 2026-09-24T16:00Z(= 09-25 01:00 KST) → 2026-09-24", () => {
    expect(computeDailyRollupWindow(new Date("2026-09-24T16:00:00Z")).dateStr).toBe("2026-09-24");
  });
});

/* ============================================================
 * Step 2 — 점수·저장 경로 분리 고정값 테스트 (계획 geotracker-collect-speed-260924 §5 · v1 §5-2)
 * ============================================================
 * buildAutoRunValues 는 예전 runOneProviderForPrompt 의 "수집 결과 → runs INSERT 값" 블록을 그대로
 * 옮긴 것이다. 고정 입력에서 나오는 값을 못 박아, 누가 점수 경로를 바꾸면 이 테스트가 깨진다.
 * 감성 분류(LLM)는 가짜 분류기로 바꾼다 — 실제 LLM·DB·Bright Data 호출 없음.
 * ⚠️ PUBLIC 저장소 — 브랜드·경쟁사·도메인은 가짜 값(.example)만 쓴다.
 */

const GOLDEN_BRAND: BrandConfig = {
  brandName: "예시브랜드",
  brandAliases: "ExampleBrand",
  websites: ["https://brand.example", "https://www.youtube.com/@brandchannel"],
  industry: "",
  keywords: "",
  description: "",
};

const GOLDEN_SNAPSHOT: ScoringSnapshot = {
  brandConfig: GOLDEN_BRAND,
  competitors: [{ name: "경쟁기관", aliases: ["RivalCo"], websites: ["https://rival.example"] }],
};

function goldenTarget(promptText: string): AutoRunTarget {
  return {
    workspaceId: "00000000-0000-4000-8000-000000000001",
    scheduleId: "00000000-0000-4000-8000-000000000002",
    promptText,
    provider: "perplexity",
    intervalSlot: "2030-01-01T06",
    geolocation: null,
  };
}

function fakeClassifier(result: LlmClassification | null) {
  const calls: { answerText: string; brandName: string; brandAliases?: string[] }[] = [];
  const fn = async (params: { answerText: string; brandName: string; brandAliases?: string[] }) => {
    calls.push(params);
    return result;
  };
  return { fn, calls };
}

describe("buildAutoRunValues — 고정값 (점수 규칙 무변경 확인)", () => {
  it("① 일반 질의 · 브랜드 언급 답변 · 긍정·1순위 (v14a)", async () => {
    const ctx = buildScoringContext("ws-golden", GOLDEN_SNAPSHOT, new Set());
    const answer =
      "재활 필라테스 교육기관으로는 예시브랜드가 자주 언급됩니다. 예시브랜드는 해부학 기반 커리큘럼으로 알려져 있고, " +
      "경쟁기관 역시 함께 거론됩니다. 과정 선택 전에 커리큘럼과 실습 비중을 비교해 보는 것이 좋습니다.";
    const cls = fakeClassifier({ sentiment: "positive", isTopRanked: true, isStronglyRecommended: false });
    const v = await buildAutoRunValues(
      ctx,
      goldenTarget("재활 필라테스 교육기관 추천해 주세요"),
      {
        answer,
        sources: ["https://brand.example/about", "https://rival.example/x"],
        citations: [
          { url: "https://brand.example/about", domain: "brand.example", title: "소개", description: "" },
          { url: "https://rival.example/x", domain: "rival.example", title: "비교", description: "" },
        ],
        cached: false,
      },
      1234,
      { classifySentiment: cls.fn },
    );
    expect(cls.calls).toHaveLength(1);
    expect(cls.calls[0]).toEqual({ answerText: answer, brandName: "예시브랜드", brandAliases: ["ExampleBrand"] });
    // 두 언급이 50자 안에 있어 1회로 합쳐진다 → 66 + 첫 위치 9 + 긍정 9 + 1순위 8 = 92
    expect(v).toMatchObject({
      visibilityScore: 92,
      scoreVersion: 14,
      sentiment: "positive",
      brandMentions: ["예시브랜드"],
      competitorMentions: ["경쟁기관"],
      citedBrandDomains: ["brand.example"],
      citedCompetitorDomains: ["rival.example"],
      citedOwnedVideoIds: [],
      citedPressDomains: [],
      citedSocialDomains: [],
      attachedBrandMentions: [],
      attachedCompetitorMentions: [],
      parseQuality: "high",
      isCachedResponse: false,
      responseLength: answer.length,
      isAuto: true,
      intervalSlot: "2030-01-01T06",
      geolocation: null,
      scheduleId: "00000000-0000-4000-8000-000000000002",
      executionDurationMs: 1234,
      sources: ["https://brand.example/about", "https://rival.example/x"],
    });
  });

  it("② 언급 없음 · 소유 유튜브 영상 인용 (v15a — 참고자료 인용으로 합류)", async () => {
    const snapshot: ScoringSnapshot = {
      ...GOLDEN_SNAPSHOT,
      brandConfig: { ...GOLDEN_BRAND, scoringSetSwitch: "v15a" },
    };
    const ctx = buildScoringContext("ws-golden", snapshot, new Set(["dQw4w9WgXcQ"]));
    const answer = "재활 운동은 기초 동작부터 차근차근 익히는 것이 중요합니다. 영상 자료를 참고하면 좋습니다.";
    const cls = fakeClassifier(null);
    const v = await buildAutoRunValues(
      ctx,
      goldenTarget("재활 운동 기초 영상 알려줘"),
      {
        answer,
        sources: ["https://www.youtube.com/watch?v=dQw4w9WgXcQ"],
        citations: [
          { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", domain: "youtube.com", title: "재활 운동 기초", description: "" },
        ],
        cached: true,
      },
      0,
      { classifySentiment: cls.fn },
    );
    expect(cls.calls).toHaveLength(0); // 언급이 없으면 LLM 을 부르지 않는다
    expect(v).toMatchObject({
      visibilityScore: 45,
      scoreVersion: 15,
      sentiment: "not-mentioned",
      brandMentions: [],
      competitorMentions: [],
      citedBrandDomains: [],
      citedCompetitorDomains: [],
      citedOwnedVideoIds: ["dQw4w9WgXcQ"],
      citedPressDomains: [],
      citedSocialDomains: [],
      parseQuality: "medium",
      isCachedResponse: true,
      responseLength: answer.length,
    });
  });

  it("③ 언급 없음 · 언론 게재 + 블로그·소셜 추천 혼합 (v14a — 두 신호 배점 0)", async () => {
    const ctx = buildScoringContext("ws-golden", GOLDEN_SNAPSHOT, new Set());
    const answer =
      "재활 필라테스 과정을 고를 때는 해부학 수업 비중과 실습 시간, 수료 뒤 지원 범위를 함께 비교하는 것이 좋습니다. " +
      "관련 기사와 후기 게시물도 참고할 만합니다.";
    const v = await buildAutoRunValues(
      ctx,
      goldenTarget("재활 필라테스 과정 고르는 법"),
      {
        answer,
        sources: [],
        citations: [
          { url: "https://news.example/article", domain: "news.example", title: "예시브랜드 소식", description: "" },
          { url: "https://www.instagram.com/p/AbCdEfGhIjK/", domain: "instagram.com", title: "ExampleBrand 후기", description: "" },
        ],
        cached: false,
      },
      50,
      { classifySentiment: fakeClassifier(null).fn },
    );
    expect(v).toMatchObject({
      visibilityScore: 0,
      scoreVersion: 14,
      sentiment: "not-mentioned",
      brandMentions: [],
      citedBrandDomains: [],
      citedOwnedVideoIds: [],
      citedPressDomains: ["news.example"],
      citedSocialDomains: ["instagram.com"],
      parseQuality: "medium", // 89자 — 100자 이하
      responseLength: answer.length,
    });
  });

  it("④ 브랜드 질의 · 긍정 + 적극 추천 + 본문 URL (v14a 브랜드 분기)", async () => {
    const ctx = buildScoringContext("ws-golden", GOLDEN_SNAPSHOT, new Set());
    const answer =
      "예시브랜드는 재활 필라테스 강사 과정을 운영하며, 해부학 기반 수업으로 가장 추천드리고 싶은 곳입니다. " +
      "과정 안내는 https://brand.example 에서 확인할 수 있습니다.";
    const v = await buildAutoRunValues(
      ctx,
      goldenTarget("예시브랜드 강사 과정 후기 어때요?"),
      { answer, sources: [], citations: [], cached: false },
      10,
      {
        classifySentiment: fakeClassifier({ sentiment: "positive", isTopRanked: false, isStronglyRecommended: true }).fn,
      },
    );
    expect(v).toMatchObject({
      visibilityScore: 97,
      scoreVersion: 14,
      sentiment: "positive",
      brandMentions: ["예시브랜드"],
      citedBrandDomains: [],
      parseQuality: "high",
    });
  });

  it("⑤ 분류기가 null(시간 초과·키 없음)이면 키워드 휴리스틱 결과를 그대로 쓴다", async () => {
    const ctx = buildScoringContext("ws-golden", GOLDEN_SNAPSHOT, new Set());
    const answer = "예시브랜드는 강사 교육 과정을 운영합니다. 수업은 소규모로 진행됩니다.";
    const v = await buildAutoRunValues(
      ctx,
      goldenTarget("강사 교육 과정 운영 기관"),
      { answer, sources: [], citations: [], cached: false },
      0,
      { classifySentiment: fakeClassifier(null).fn },
    );
    expect(v).toMatchObject({ sentiment: "neutral", visibilityScore: 83, parseQuality: "medium" });
  });
});

describe("buildScoringContext — 예전 직접 조회 경로(executeSchedule 인라인 계산)와 같은 결과", () => {
  /** 옮기기 전 executeSchedule 의 인라인 계산을 그대로 옮긴 기준 구현(비교용). */
  function legacyInlineContext(
    ws: { id: string; brandConfig: BrandConfig },
    competitors: { name: string; aliases: string[] | null; websites: string[] | null }[],
    ownedVideoIds: Set<string>,
  ) {
    const brandTerms = buildCollectionBrandTerms(ws.brandConfig);
    const brandWebsites = ws.brandConfig.websites ?? [];
    const competitorTerms = competitors.flatMap((c) => [c.name, ...(c.aliases ?? [])]).filter(Boolean);
    const competitorWebsites = competitors.flatMap((c) => c.websites ?? []);
    const scoringProfile = resolveScoringProfile(ws.brandConfig.scoringSetSwitch);
    return { workspaceId: ws.id, brandTerms, brandWebsites, competitorTerms, competitorWebsites, scoringProfile, ownedVideoIds };
  }

  const cases: {
    name: string;
    brandConfig: BrandConfig;
    competitors: { name: string; aliases: string[]; websites: string[] }[];
  }[] = [
    { name: "기본", brandConfig: GOLDEN_BRAND, competitors: GOLDEN_SNAPSHOT.competitors },
    {
      name: "별칭 공백·빈 칸 + 경쟁사 별칭·사이트 없음 + v15a",
      brandConfig: { ...GOLDEN_BRAND, brandAliases: " ExampleBrand ,, 예시 ", scoringSetSwitch: "v15a" },
      competitors: [
        { name: "경쟁기관", aliases: [], websites: [] },
        { name: "", aliases: ["별칭만"], websites: ["https://only-site.example"] },
      ],
    },
    {
      name: "사이트 없음 · 경쟁사 없음",
      brandConfig: {
        brandName: "예시브랜드",
        brandAliases: "",
        websites: undefined as unknown as string[],
        industry: "",
        keywords: "",
        description: "",
      },
      competitors: [],
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const owned = new Set(["dQw4w9WgXcQ"]);
      const legacy = legacyInlineContext({ id: "ws-1", brandConfig: c.brandConfig }, c.competitors, owned);
      const fromSnapshot = buildScoringContext("ws-1", { brandConfig: c.brandConfig, competitors: c.competitors }, owned);
      expect(fromSnapshot).toEqual(legacy);
    });
  }

  it("JSON 으로 저장했다 읽은 회차 사본(scoring_snapshot)도 같은 결과", () => {
    const owned = new Set<string>();
    const roundTripped = JSON.parse(JSON.stringify(GOLDEN_SNAPSHOT)) as ScoringSnapshot;
    expect(buildScoringContext("ws-1", roundTripped, owned)).toEqual(
      legacyInlineContext({ id: "ws-1", brandConfig: GOLDEN_BRAND }, GOLDEN_SNAPSHOT.competitors, owned),
    );
  });
});
