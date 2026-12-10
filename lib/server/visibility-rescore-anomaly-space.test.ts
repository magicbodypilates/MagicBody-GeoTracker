/**
 * anomaly 공간 고정 — 정본 세트에서 실제로 나올 수 있는 anomaly 는 무엇인가.
 *
 * 배경: 재산출 엔드포인트 계약 (k) 는 "교차 세트 모호 행이 `cross-set-ambiguous` 로
 * skip 되고 점수가 변하지 않는다" 를 요구한다. 그런데 정본 SCORE_SETS 로는 그런 행을
 * **만들 수 없다** — 일반 분기에서는 `isStronglyRecommended` 가, 브랜드 분기에서는
 * `isTopRanked` 가 점수에 관여하지 않아 재현 조합이 둘이어도 목표 점수가 갈리지 않기
 * 때문이다. 그래서 라우트 레벨 테스트로는 (k) 를 직접 재현할 수 없고, 대신 그 전제인
 * **"정본 세트에서는 ambiguous-target·cross-set-ambiguous 가 구조적으로 발생하지 않는다"**
 * 를 입력 공간 전수로 고정한다.
 *
 * 이 성질이 깨지는 순간(= 세트 상수를 잘못 건드려 두 세트가 서로 다른 목표를 만들 수 있게
 * 되는 순간) 이 테스트가 먼저 터진다. 라우트는 `status !== "resolved"` 를 한 갈래로 묶어
 * anomaly 로 기록하고 그 행을 건너뛰므로, 새 status 가 생겨도 "점수 불변" 쪽은 유지된다.
 *
 * ⛔ D0 수정(계획 v2 §3-3) — resolveWithDiagnostics 는 reproBase·targetBase 를 따로 받는다.
 * 이 파일의 시나리오는 전부 reproBase === targetBase(같은 값)로 호출해 D0 수정 전과 동작이
 * 같음을 고정한다("판정이 안 바뀌는 잡"의 전제를 검증하는 파일이므로 두 입력을 분리할 이유가
 * 없다 — D0 자체가 다른 입력을 만드는 시나리오는 visibility-backfill.test.ts 가 덮는다).
 *
 * 순수 함수만 다룬다 — DB·네트워크 무의존.
 */

import { describe, expect, it } from "vitest";
import {
  SCORE_SETS,
  calcVisibilityWithSet,
  type ScoreSetId,
  type Sentiment,
} from "@/lib/server/visibility-score-sets";
import {
  RANKING_COMBOS,
  resolveWithDiagnostics,
  type BaseVisibilityInputs,
} from "@/lib/server/visibility-backfill";
import { REPRO_SET_BY_VERSION, RESCORE_JOBS } from "@/lib/server/visibility-rescore-jobs";

const DIAGNOSTIC_SETS: ScoreSetId[] = ["legacy8", "full10"];

/** 저장 행에서 복원되는 입력의 전수 공간(플래그 제외). */
function* inputSpace(): Generator<BaseVisibilityInputs> {
  const mentionsList = [0, 1, 2, 3, 5];
  const firstPosList = [-1, 0, 199, 200, 499, 500, 1200];
  const urlList: [boolean, boolean][] = [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ];
  const sentiments: Sentiment[] = ["positive", "neutral", "negative", "not-mentioned"];

  for (const mentions of mentionsList) {
    for (const firstPos of firstPosList) {
      for (const [hasBodyUrl, hasCitationOnly] of urlList) {
        for (const sentiment of sentiments) {
          for (const isBrandedQuery of [false, true]) {
            yield {
              mentions,
              firstPos,
              hasBodyUrl,
              hasCitationOnly,
              sentiment,
              isBrandedQuery,
              hasPressCitation: false,
            };
          }
        }
      }
    }
  }
}

const TARGET_SETS: ScoreSetId[] = ["low60", "v12b", "full83"];
const DECLARED_SETS: ScoreSetId[] = ["legacy8", "full10"];

describe("정본 세트의 anomaly 공간 (계약 k 의 전제)", () => {
  it("선언 세트가 만든 점수는 어떤 목표 세트로도 항상 resolved — ambiguous 계열 0건", () => {
    let checked = 0;
    const statuses = new Map<string, number>();

    for (const base of inputSpace()) {
      for (const declaredSetId of DECLARED_SETS) {
        for (const flags of RANKING_COMBOS) {
          const storedScore = calcVisibilityWithSet(
            { ...base, ...flags },
            SCORE_SETS[declaredSetId],
          );
          for (const targetSetId of TARGET_SETS) {
            const res = resolveWithDiagnostics({
              reproBase: base,
              targetBase: base,
              storedScore,
              declaredSetId,
              diagnosticSetIds: DIAGNOSTIC_SETS,
              targetSetId,
            });
            statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
            checked += 1;
            if (res.status !== "resolved") {
              throw new Error(
                `${res.status} 발생 — declared=${declaredSetId} target=${targetSetId} stored=${storedScore} base=${JSON.stringify(base)}`,
              );
            }
            expect(res.targetScore).not.toBeNull();
          }
        }
      }
    }

    expect(checked).toBeGreaterThan(1000);
    expect([...statuses.keys()]).toEqual(["resolved"]);
  });

  /**
   * v14 잡의 실제 조합 — 선언 세트 v12b · 진단 세트 없음 · 목표 v14a.
   *
   * 이 잡이 고르는 행은 score_version 12 뿐이고, 12 를 쓴 경로(수집 · v12 재산출)는 둘 다
   * v12b 다. 즉 선언 세트가 곧 유일한 후보이므로 입력 전수에서 항상 resolved 여야 한다.
   * 하나라도 resolved 가 아니면 그 행은 점수가 안 바뀐 채 남아 원장이 버전 12·14 로 갈린다.
   */
  it("v14 잡 조합(v12b → v14a · 진단 없음)은 입력 전수에서 항상 resolved", () => {
    const job = RESCORE_JOBS.v14;
    let checked = 0;
    for (const base of inputSpace()) {
      for (const flags of RANKING_COMBOS) {
        const storedScore = calcVisibilityWithSet({ ...base, ...flags }, SCORE_SETS.v12b);
        const res = resolveWithDiagnostics({
          reproBase: base,
          targetBase: base,
          storedScore,
          declaredSetId: "v12b",
          diagnosticSetIds: job.diagnosticSets,
          targetSetId: job.targetSet,
        });
        if (res.status !== "resolved") {
          throw new Error(
            `${res.status} 발생 — stored=${storedScore} base=${JSON.stringify(base)}`,
          );
        }
        expect(res.targetScore).not.toBeNull();
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });

  /**
   * ⛔ D0-b 회귀 고정(계획 v2 §3-2·§5 Step 6) — v15 잡의 실제 조합. 선언 세트 v14a ·
   * 진단 세트 없음 · 목표 v15a. reproBase === targetBase(같은 값)로 호출하므로, v15a 가
   * v14a 와 값이 완전히 같은 이번 판에서는 D0 수정 여부와 무관하게 입력 전수에서 항상
   * resolved 여야 한다 — 이 성질이 깨지면 REPRO_SET_BY_VERSION[14] 등록(D0-b)이 되돌아갔다는
   * 뜻이다(등록이 없으면 이 테스트 자체가 jobHash 단계에서 예외로 실패한다).
   */
  it("v15 잡 조합(v14a → v15a · 진단 없음)은 입력 전수에서 항상 resolved", () => {
    const job = RESCORE_JOBS.v15;
    let checked = 0;
    for (const base of inputSpace()) {
      for (const flags of RANKING_COMBOS) {
        const storedScore = calcVisibilityWithSet({ ...base, ...flags }, SCORE_SETS.v14a);
        const res = resolveWithDiagnostics({
          reproBase: base,
          targetBase: base,
          storedScore,
          declaredSetId: "v14a",
          diagnosticSetIds: job.diagnosticSets,
          targetSetId: job.targetSet,
        });
        if (res.status !== "resolved") {
          throw new Error(
            `${res.status} 발생 — stored=${storedScore} base=${JSON.stringify(base)}`,
          );
        }
        // v15a ≡ v14a(이번 판) 이므로 목표는 항상 저장값과 같다.
        expect(res.targetScore).toBe(storedScore);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });

  /**
   * v14 의 diagnosticSets 가 비어 있는 **근거**를 수치로 고정한다.
   *
   * legacy8·full10 을 진단에 넣으면 우연히 같은 합이 나오는 조합에서 cross-set-ambiguous 가
   * 발생하고, 라우트는 그런 행을 skip 하므로 점수가 안 바뀐 채 남는다. 예: 저장 64 는
   * v12b 로 50(기본)+14(긍정) = 64 (1순위 아님) 이고, full10 으로도 30+18+16 = 64
   * (1순위) 라 목표가 75 / 83 으로 갈린다. 진단을 비우면 이 오탐이 사라진다.
   */
  it("legacy8·full10 을 진단에 넣으면 오탐(cross-set-ambiguous)이 실제로 발생한다", () => {
    let falsePositives = 0;
    for (const base of inputSpace()) {
      for (const flags of RANKING_COMBOS) {
        const storedScore = calcVisibilityWithSet({ ...base, ...flags }, SCORE_SETS.v12b);
        const res = resolveWithDiagnostics({
          reproBase: base,
          targetBase: base,
          storedScore,
          declaredSetId: "v12b",
          diagnosticSetIds: DIAGNOSTIC_SETS,
          targetSetId: "v14a",
        });
        if (res.status === "cross-set-ambiguous") falsePositives += 1;
      }
    }
    expect(falsePositives).toBeGreaterThan(0);

    // 구체 사례 — 저장 64 · 먼 위치 · 긍정 · 단일 언급
    const base: BaseVisibilityInputs = {
      mentions: 1,
      firstPos: 500,
      hasBodyUrl: false,
      hasCitationOnly: false,
      sentiment: "positive",
      isBrandedQuery: false,
      hasPressCitation: false,
    };
    expect(
      calcVisibilityWithSet(
        { ...base, isTopRanked: false, isStronglyRecommended: false },
        SCORE_SETS.v12b,
      ),
    ).toBe(64);
    expect(
      resolveWithDiagnostics({
        reproBase: base,
        targetBase: base,
        storedScore: 64,
        declaredSetId: "v12b",
        diagnosticSetIds: DIAGNOSTIC_SETS,
        targetSetId: "v14a",
      }).status,
    ).toBe("cross-set-ambiguous");
    // 같은 행이 v14 잡의 실제 설정(진단 없음)에서는 정상 해소된다.
    expect(
      resolveWithDiagnostics({
        reproBase: base,
        targetBase: base,
        storedScore: 64,
        declaredSetId: "v12b",
        diagnosticSetIds: RESCORE_JOBS.v14.diagnosticSets,
        targetSetId: "v14a",
      }),
    ).toMatchObject({ status: "resolved", targetScore: 75 });
  });

  it("재현되지 않는 저장 점수는 no-candidate 로만 분류된다(목표 점수 없음)", () => {
    let seen = 0;
    for (const base of inputSpace()) {
      for (const declaredSetId of DECLARED_SETS) {
        const reproducible = new Set(
          RANKING_COMBOS.map((f) =>
            calcVisibilityWithSet({ ...base, ...f }, SCORE_SETS[declaredSetId]),
          ),
        );
        // 어떤 조합으로도 나올 수 없는 점수를 하나 고른다.
        const impossible = [...Array(102).keys()].find((n) => !reproducible.has(n));
        if (impossible === undefined) continue;
        const res = resolveWithDiagnostics({
          reproBase: base,
          targetBase: base,
          storedScore: impossible,
          declaredSetId,
          diagnosticSetIds: DIAGNOSTIC_SETS,
          targetSetId: "low60",
        });
        expect(res.status).toBe("no-candidate");
        expect(res.targetScore).toBeNull();
        seen += 1;
      }
    }
    expect(seen).toBeGreaterThan(1000);
  });

  it("모든 잡의 소스 버전이 전부 재현 세트에 매핑돼 있다(매핑 누락 시 전량 skip 이 된다)", () => {
    for (const jobId of ["v11", "v12", "v12t", "v13", "v14", "v15", "v16", "v17"] as const) {
      for (const version of RESCORE_JOBS[jobId].sourceVersions) {
        expect(REPRO_SET_BY_VERSION[version]).toBeDefined();
      }
    }
  });

  /**
   * ⛔ 2026-09-23 제3자 인용 판정 재설계 — v16 잡의 실제 조합. 선언 세트 v15a · 진단 세트
   * 없음 · 목표 v16a. v16 은 reproFromStoredEvidence 라 reproBase === targetBase(같은 값)로
   * 호출한다(v14·v15 관례와 동일). v15a 와 달리 v16a 는 언론·소셜 배점이 0 이 아니므로
   * (35), 이 조합이 여전히 "선언 세트가 곧 유일한 후보"인지 — 특히 hasPressCitation·
   * hasSocialCitation 이 섞여도 ambiguous-target·cross-set-ambiguous 가 안 생기는지를
   * 이 테스트가 전수로 고정한다.
   *
   * inputSpace() 는 hasPressCitation·hasSocialCitation 을 고정(false)해서 만들므로, 이
   * 두 신호를 덮어써 4가지 조합(언론만·소셜만·둘 다·없음)을 추가로 돈다 — press/social 은
   * "저장된 증거"에서 오는 값이라 ranking 조합처럼 여러 후보를 만들지 않는다(행마다 고정),
   * 그래도 "고정된 값이 있을 때" 모든 (mentions·firstPos·URL·sentiment·branded) 조합에서
   * 여전히 항상 resolved 인지가 이 테스트의 요점이다.
   */
  it("v16 잡 조합(v15a → v16a · 진단 없음)은 언론·소셜 신호 4조합 모두에서 입력 전수 resolved", () => {
    const job = RESCORE_JOBS.v16;
    expect(job.targetSet).toBe("v16a");
    let checked = 0;
    const pressSocialCombos: Array<{ hasPressCitation: boolean; hasSocialCitation: boolean }> = [
      { hasPressCitation: false, hasSocialCitation: false },
      { hasPressCitation: true, hasSocialCitation: false },
      { hasPressCitation: false, hasSocialCitation: true },
      { hasPressCitation: true, hasSocialCitation: true },
    ];
    for (const rawBase of inputSpace()) {
      for (const signal of pressSocialCombos) {
        const base: BaseVisibilityInputs = { ...rawBase, ...signal };
        for (const flags of RANKING_COMBOS) {
          const storedScore = calcVisibilityWithSet({ ...base, ...flags }, SCORE_SETS.v15a);
          const res = resolveWithDiagnostics({
            reproBase: base,
            targetBase: base,
            storedScore,
            declaredSetId: "v15a",
            diagnosticSetIds: job.diagnosticSets,
            targetSetId: job.targetSet,
          });
          if (res.status !== "resolved") {
            throw new Error(
              `${res.status} 발생 — stored=${storedScore} signal=${JSON.stringify(signal)} base=${JSON.stringify(base)}`,
            );
          }
          expect(res.targetScore).not.toBeNull();
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(4000);
  });

  it("v16 — 언론·소셜 신호가 있으면 target(v16a) 점수가 declared(v15a) 점수보다 낮아지지 않는다(언급 0 분기)", () => {
    // 언급 0 분기는 ranking 조합과 무관하게 값이 고정되므로 대표 조합 하나로 충분하다.
    const base: BaseVisibilityInputs = {
      mentions: 0,
      firstPos: -1,
      hasBodyUrl: false,
      hasCitationOnly: false,
      sentiment: "not-mentioned",
      isBrandedQuery: false,
      hasPressCitation: true,
      hasSocialCitation: false,
    };
    const declared = calcVisibilityWithSet(
      { ...base, isTopRanked: false, isStronglyRecommended: false },
      SCORE_SETS.v15a,
    );
    const target = calcVisibilityWithSet(
      { ...base, isTopRanked: false, isStronglyRecommended: false },
      SCORE_SETS.v16a,
    );
    expect(declared).toBe(0); // v15a — 언론 배점 없음
    expect(target).toBe(35); // v16a — 언론 배점 35
    expect(target).toBeGreaterThanOrEqual(declared);
  });

  /**
   * ⛔⛔ 2026-09-24 언론 게재 배점 인상(35→45) — 착수 전 검증 의무 항목.
   *
   * v17 잡은 v16 과 달리 **선언 세트 자체가 cap 에 걸리는 v16a** 다(SCORE_SETS 의
   * "v16a·v17a 는 예외다" 문단 참조 — 브랜드 분기에서 긍정+적극추천+언론(또는 소셜)은
   * 34+48+35=117 로 100 에 cap 된다). v16 잡(선언 세트 v15a)은 이 문제가 없었다 — v15a 는
   * 어떤 분기에서도 cap 에 안 걸린다. v17 이 처음으로 "cap 에 걸리는 세트를 재현(repro)
   * 대상으로 쓰는" 잡이다.
   *
   * 이 테스트가 실제로 증명하는 것 — cap 이 저장 점수(=100)를 여러 다른 원인(예: 34+48+35
   * 도, 다른 조합의 34+48+45+…도)으로 뭉갤 수 있다면 resolveByReproduction 이 후보를
   * 잘못 넓혀 targetScore 가 갈리는 ambiguous-target 이 나야 한다. 아래 전수 루프가 단 한
   * 건도 그런 사례 없이 항상 resolved 로 끝난다는 것을 실제로 돌려서 확인한다(이론적
   * 근거는 SCORE_SETS 상단 문단 — isStronglyRecommended=false 의 합은 어떤 신호
   * 조합에서도 100 미만이라 capped 100 과 혼동되지 않고, isTopRanked 는 브랜드 분기
   * 점수에 아예 관여하지 않는다).
   */
  it("v17 잡 조합(v16a → v17a · 진단 없음)은 언론·소셜 신호 4조합 모두에서 입력 전수 resolved — v16a 의 cap-hit 가 재현을 모호하게 만들지 않는다", () => {
    const job = RESCORE_JOBS.v17;
    expect(job.targetSet).toBe("v17a");
    expect(job.sourceVersions).toEqual([16]);
    let checked = 0;
    let capHitObserved = 0;
    const pressSocialCombos: Array<{ hasPressCitation: boolean; hasSocialCitation: boolean }> = [
      { hasPressCitation: false, hasSocialCitation: false },
      { hasPressCitation: true, hasSocialCitation: false },
      { hasPressCitation: false, hasSocialCitation: true },
      { hasPressCitation: true, hasSocialCitation: true },
    ];
    for (const rawBase of inputSpace()) {
      for (const signal of pressSocialCombos) {
        const base: BaseVisibilityInputs = { ...rawBase, ...signal };
        for (const flags of RANKING_COMBOS) {
          const storedScore = calcVisibilityWithSet({ ...base, ...flags }, SCORE_SETS.v16a);
          if (storedScore === 100 && base.isBrandedQuery) capHitObserved += 1;
          const res = resolveWithDiagnostics({
            reproBase: base,
            targetBase: base,
            storedScore,
            declaredSetId: "v16a",
            diagnosticSetIds: job.diagnosticSets,
            targetSetId: job.targetSet,
          });
          if (res.status !== "resolved") {
            throw new Error(
              `${res.status} 발생 — declared=v16a target=v17a stored=${storedScore} signal=${JSON.stringify(signal)} base=${JSON.stringify(base)}`,
            );
          }
          expect(res.targetScore).not.toBeNull();
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(4000);
    // cap-hit(100) 조합이 실제로 이 입력 공간에 존재한다는 것도 함께 확인한다 — 그렇지
    // 않으면 위 루프가 "cap 에 안 걸리는 쉬운 케이스만 통과했다"는 반증이 안 된다.
    expect(capHitObserved).toBeGreaterThan(0);
  });

  /**
   * 위 전수 테스트가 고정하는 성질을 가장 좁은 구체 사례로도 직접 고정한다 — 브랜드
   * 질의·긍정·적극추천·언론 인용 조합(34+48+35=117→100)이 v17 재산출에서 실제로 어떻게
   * 풀리는지 한눈에 보이게 한다.
   */
  it("v17 — 브랜드 분기 cap 충돌(v16a 34+48+35=117→100) 저장 점수도 no-candidate·ambiguous-target 없이 100(min(127,100))으로 해소된다", () => {
    const base: BaseVisibilityInputs = {
      mentions: 1,
      firstPos: 0,
      hasBodyUrl: false,
      hasCitationOnly: false,
      sentiment: "positive",
      isBrandedQuery: true,
      hasPressCitation: true,
      hasSocialCitation: false,
    };
    // 저장 시점(v16 잡)의 실제 계산 — 긍정(34)+적극추천(48)+언론(35) = 117 → cap 100.
    const storedScore = calcVisibilityWithSet(
      { ...base, isTopRanked: false, isStronglyRecommended: true },
      SCORE_SETS.v16a,
    );
    expect(storedScore).toBe(100);

    // isStronglyRecommended=false 는 같은 신호에서도 100 에 닿지 못한다(34+35=69) — 그래서
    // 위 100 을 재현하는 후보가 strongRec=true 하나로만 좁혀진다(isTopRanked 는 무관).
    const falseRepro = calcVisibilityWithSet(
      { ...base, isTopRanked: false, isStronglyRecommended: false },
      SCORE_SETS.v16a,
    );
    expect(falseRepro).toBe(69);
    expect(falseRepro).not.toBe(storedScore);

    const res = resolveWithDiagnostics({
      reproBase: base,
      targetBase: base,
      storedScore,
      declaredSetId: "v16a",
      diagnosticSetIds: RESCORE_JOBS.v17.diagnosticSets,
      targetSetId: RESCORE_JOBS.v17.targetSet,
    });
    expect(res.status).toBe("resolved");
    // v17a 목표: 34+48+45 = 127 → cap 100 (언론 배점이 45 로 올라도 여전히 cap 에 걸린다).
    expect(res.targetScore).toBe(100);
    expect(res.candidateCount).toBe(2); // isStronglyRecommended=true × isTopRanked(false/true) 2개.
  });

  it("v17 — 소셜(블로그·소셜 추천)은 배점이 그대로(35)라 언론과 달리 cap 충돌 조합이라도 target 이 declared 와 같다", () => {
    const base: BaseVisibilityInputs = {
      mentions: 1,
      firstPos: 0,
      hasBodyUrl: false,
      hasCitationOnly: false,
      sentiment: "positive",
      isBrandedQuery: true,
      hasPressCitation: false,
      hasSocialCitation: true,
    };
    const storedScore = calcVisibilityWithSet(
      { ...base, isTopRanked: false, isStronglyRecommended: true },
      SCORE_SETS.v16a,
    );
    expect(storedScore).toBe(100); // 34+48+35(소셜) = 117 → cap 100, 언론과 동일 구조.

    const res = resolveWithDiagnostics({
      reproBase: base,
      targetBase: base,
      storedScore,
      declaredSetId: "v16a",
      diagnosticSetIds: RESCORE_JOBS.v17.diagnosticSets,
      targetSetId: RESCORE_JOBS.v17.targetSet,
    });
    expect(res.status).toBe("resolved");
    // v17a 의 브랜드 소셜 배점은 v16a 와 같은 35 다 — 34+48+35 = 117 → 여전히 cap 100.
    expect(res.targetScore).toBe(100);
  });

  it("v17 — 언급 0 분기: 언론이 소셜을 앞지른다(45 > 35, v16a 에서는 35=35 로 동률이었다)", () => {
    const base: BaseVisibilityInputs = {
      mentions: 0,
      firstPos: -1,
      hasBodyUrl: false,
      hasCitationOnly: false,
      sentiment: "not-mentioned",
      isBrandedQuery: false,
      hasPressCitation: true,
      hasSocialCitation: false,
    };
    const declaredV16a = calcVisibilityWithSet(
      { ...base, isTopRanked: false, isStronglyRecommended: false },
      SCORE_SETS.v16a,
    );
    const targetV17a = calcVisibilityWithSet(
      { ...base, isTopRanked: false, isStronglyRecommended: false },
      SCORE_SETS.v17a,
    );
    expect(declaredV16a).toBe(35);
    expect(targetV17a).toBe(45);
    expect(targetV17a).toBeGreaterThan(declaredV16a);

    const socialBase: BaseVisibilityInputs = {
      ...base,
      hasPressCitation: false,
      hasSocialCitation: true,
    };
    const socialTarget = calcVisibilityWithSet(
      { ...socialBase, isTopRanked: false, isStronglyRecommended: false },
      SCORE_SETS.v17a,
    );
    expect(socialTarget).toBe(35); // 블로그·소셜 추천은 그대로 35 — 언론(45)보다 낮아졌다(우선순위는 여전히 언론 동일값이 아니라 else-if 순서로 결정).
  });
});

describe("v18 잡 조합 — 소스 버전 10·12·14·17 → v18a (2026-11-19 A안)", () => {
  /**
   * 일반 질의(브랜드명 질문 제외 잡)에서 소스 버전마다 선언 세트로 저장 점수를 만들고, 목표 입력에
   * 본문 언급 수(링크만이면 0)를 더해 v18 이 늘 resolved 로 풀리고 기대 단계값과 같은지 본다.
   * 1순위 플래그는 저장 점수에서 역산되므로 본문 언급 행의 95 도 정확히 복원돼야 한다.
   */
  it("입력 전수에서 항상 resolved · 목표가 단계값과 일치", () => {
    const job = RESCORE_JOBS.v18;
    expect(job.targetSet).toBe("v18a");
    expect(job.informationalOnly).toBe(true);
    const tiers = SCORE_SETS.v18a.mentionTiers!;
    const signals = [
      { hasPressCitation: false, hasSocialCitation: false },
      { hasPressCitation: true, hasSocialCitation: false },
      { hasPressCitation: false, hasSocialCitation: true },
      { hasPressCitation: true, hasSocialCitation: true },
    ];
    let checked = 0;
    for (const version of job.sourceVersions) {
      const declaredSetId = REPRO_SET_BY_VERSION[version];
      // 옛 판정 소스(10·12·14)는 언론·소셜 신호를 보지 않는다.
      const usable = job.storedEvidenceVersions?.includes(version) ? signals : signals.slice(0, 1);
      for (const rawBase of inputSpace()) {
        if (rawBase.isBrandedQuery) continue;
        if (rawBase.mentions > 0 && rawBase.sentiment === "not-mentioned") continue; // 수집 경로에서 생기지 않는 조합
        if (rawBase.mentions === 0 && rawBase.sentiment !== "not-mentioned") continue;
        for (const signal of usable) {
          const reproBase: BaseVisibilityInputs = { ...rawBase, ...signal };
          const proseOptions = rawBase.mentions > 0 ? [0, rawBase.mentions] : [0];
          for (const proseMentions of proseOptions) {
            const targetBase: BaseVisibilityInputs = { ...reproBase, proseMentions };
            for (const flags of RANKING_COMBOS) {
              const storedScore = calcVisibilityWithSet({ ...reproBase, ...flags }, SCORE_SETS[declaredSetId]);
              const res = resolveWithDiagnostics({
                reproBase,
                targetBase,
                storedScore,
                declaredSetId,
                diagnosticSetIds: job.diagnosticSets,
                targetSetId: job.targetSet,
              });
              if (res.status !== "resolved") {
                throw new Error(
                  `${res.status} — v${version} stored=${storedScore} prose=${proseMentions} base=${JSON.stringify(reproBase)}`,
                );
              }
              let expected: number;
              if (proseMentions === 0) {
                const s = SCORE_SETS.v18a;
                // 신호가 여럿이면 최댓값(검수 6번).
                expected = Math.max(
                  reproBase.hasBodyUrl ? s.genNoMentionBodyUrl : 0,
                  reproBase.hasCitationOnly ? s.genNoMentionCitation : 0,
                  reproBase.hasPressCitation ? s.genNoMentionPress! : 0,
                  reproBase.hasSocialCitation ? s.genNoMentionSocial! : 0,
                );
                if (rawBase.mentions > 0) expected = Math.max(expected, tiers.linkOnlyFloor);
              } else if (flags.isTopRanked) {
                expected = tiers.topRanked;
              } else {
                expected =
                  rawBase.sentiment === "positive"
                    ? tiers.positive
                    : rawBase.sentiment === "negative"
                      ? tiers.negative
                      : tiers.neutral;
              }
              expect(res.targetScore).toBe(expected);
              checked += 1;
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(2000);
  });
});

describe("v19 잡 조합 — 소스 버전 18(v18a) → v19a (2026-12-10)", () => {
  /**
   * 일반 질의에서 v18a 로 저장 점수를 만들고(본문 언급 수 포함), 소개 순서(null·1～3·4 이상)를 목표 입력에
   * 넣어 v19 가 늘 resolved 로 풀리고 기대값과 같은지 본다. 1순위 플래그는 저장 점수에서 역산된다.
   * 두 판정 경로(옛 판정 · 저장 증거)는 신호 조합으로 덮는다 — 옛 판정은 언론·소셜이 늘 거짓인 경우다.
   */
  it("입력 전수에서 항상 resolved · 목표가 v19a 기대값과 일치", () => {
    const job = RESCORE_JOBS.v19;
    expect(job.targetSet).toBe("v19a");
    expect(job.sourceVersions).toEqual([18]);
    const declaredSetId = REPRO_SET_BY_VERSION[18];
    expect(declaredSetId).toBe("v18a");
    const t19 = SCORE_SETS.v19a.mentionTiers!;
    const signals = [
      { hasPressCitation: false, hasSocialCitation: false },
      { hasPressCitation: true, hasSocialCitation: false },
      { hasPressCitation: false, hasSocialCitation: true },
      { hasPressCitation: true, hasSocialCitation: true },
    ];
    let checked = 0;
    for (const rawBase of inputSpace()) {
      if (rawBase.isBrandedQuery) continue;
      if (rawBase.mentions > 0 && rawBase.sentiment === "not-mentioned") continue; // 수집 경로에서 생기지 않는 조합
      if (rawBase.mentions === 0 && rawBase.sentiment !== "not-mentioned") continue;
      for (const signal of signals) {
        const proseOptions = rawBase.mentions > 0 ? [0, rawBase.mentions] : [0];
        for (const proseMentions of proseOptions) {
          const reproBase: BaseVisibilityInputs = { ...rawBase, ...signal, proseMentions };
          for (const listRank of [null, 1, 3, 4, 7]) {
            const targetBase: BaseVisibilityInputs = { ...reproBase, listRank };
            for (const flags of RANKING_COMBOS) {
              const storedScore = calcVisibilityWithSet({ ...reproBase, ...flags }, SCORE_SETS[declaredSetId]);
              const res = resolveWithDiagnostics({
                reproBase,
                targetBase,
                storedScore,
                declaredSetId,
                diagnosticSetIds: job.diagnosticSets,
                targetSetId: job.targetSet,
              });
              if (res.status !== "resolved") {
                throw new Error(`${res.status} — stored=${storedScore} prose=${proseMentions} rank=${listRank} base=${JSON.stringify(reproBase)}`);
              }
              let expected: number;
              if (proseMentions === 0) {
                const s = SCORE_SETS.v19a;
                expected = Math.max(
                  reproBase.hasBodyUrl ? s.genNoMentionBodyUrl : 0,
                  reproBase.hasCitationOnly ? s.genNoMentionCitation : 0,
                  reproBase.hasPressCitation ? s.genNoMentionPress! : 0,
                  reproBase.hasSocialCitation ? s.genNoMentionSocial! : 0,
                );
                if (rawBase.mentions > 0) expected = Math.max(expected, t19.linkOnlyFloor);
              } else if (flags.isTopRanked) {
                expected = t19.topRanked;
              } else if (rawBase.sentiment === "positive") {
                expected = t19.positive;
              } else if (rawBase.sentiment === "negative") {
                expected = t19.negative;
              } else {
                expected = listRank !== null && listRank >= t19.lowerRankFrom! ? t19.neutralLowerRank! : t19.neutral;
              }
              expect(res.targetScore).toBe(expected);
              checked += 1;
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(5000);
  });

  it("버전 19 저장 점수 60 은 중립 하위 순위에서만 나온다(브랜드명 질문 분기 포함) — 다음 재산출에서 다른 조합과 겹치지 않는다", () => {
    const sources = new Set<string>();
    for (const rawBase of inputSpace()) {
      for (const hasPressCitation of [false, true])
        for (const hasSocialCitation of [false, true])
          for (const proseMentions of rawBase.mentions > 0 ? [0, rawBase.mentions] : [0])
            for (const listRank of [null, 1, 3, 4, 7])
              for (const flags of RANKING_COMBOS) {
                const inp = { ...rawBase, hasPressCitation, hasSocialCitation, proseMentions, listRank, ...flags };
                if (calcVisibilityWithSet(inp, SCORE_SETS.v19a) !== 60) continue;
                sources.add(
                  JSON.stringify({
                    branded: rawBase.isBrandedQuery,
                    prose: proseMentions > 0,
                    top: flags.isTopRanked,
                    neutralLike: rawBase.sentiment === "neutral" || rawBase.sentiment === "not-mentioned",
                    lowRank: listRank !== null && listRank >= 4,
                  }),
                );
              }
    }
    expect([...sources]).toEqual([JSON.stringify({ branded: false, prose: true, top: false, neutralLike: true, lowRank: true })]);
    // 일반 질의 v19a 점수의 전체 값 집합 — 60·70 이 서로 다른 칸이라 순서 구분이 저장 점수에 남는다.
    const values = new Set<number>();
    for (const rawBase of inputSpace()) {
      if (rawBase.isBrandedQuery) continue;
      for (const proseMentions of rawBase.mentions > 0 ? [0, rawBase.mentions] : [0])
        for (const listRank of [null, 5])
          for (const flags of RANKING_COMBOS)
            for (const hasPressCitation of [false, true])
              for (const hasSocialCitation of [false, true])
                values.add(calcVisibilityWithSet({ ...rawBase, proseMentions, listRank, hasPressCitation, hasSocialCitation, ...flags }, SCORE_SETS.v19a));
    }
    expect([...values].sort((a, b) => a - b)).toEqual([0, 20, 30, 40, 60, 70, 85, 95]);
  });

  it("버전 19 저장 점수 20 은 본문 이름 없는 경우(본문 URL·출처 인용·링크만, 언론·소셜 없음)에서만 나온다(브랜드명 질문 분기 포함)", () => {
    const sources = new Set<string>();
    let hits = 0;
    for (const rawBase of inputSpace()) {
      for (const hasPressCitation of [false, true])
        for (const hasSocialCitation of [false, true])
          for (const proseMentions of rawBase.mentions > 0 ? [0, rawBase.mentions] : [0])
            for (const listRank of [null, 1, 4])
              for (const flags of RANKING_COMBOS) {
                const inp = { ...rawBase, hasPressCitation, hasSocialCitation, proseMentions, listRank, ...flags };
                if (calcVisibilityWithSet(inp, SCORE_SETS.v19a) !== 20) continue;
                hits += 1;
                sources.add(
                  JSON.stringify({
                    branded: rawBase.isBrandedQuery,
                    prose: proseMentions > 0,
                    urlOrCitationOrLinkOnly: rawBase.hasBodyUrl || rawBase.hasCitationOnly || rawBase.mentions > 0,
                    press: hasPressCitation,
                    social: hasSocialCitation,
                  }),
                );
              }
    }
    expect(hits).toBeGreaterThan(0);
    expect([...sources]).toEqual([
      JSON.stringify({ branded: false, prose: false, urlOrCitationOrLinkOnly: true, press: false, social: false }),
    ]);
  });
});
