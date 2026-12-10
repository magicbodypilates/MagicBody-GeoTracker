/**
 * visibility-rescore-jobs.test.ts — 잡 레지스트리 계약.
 *
 * 이 파일이 지키는 핵심은 **대상 창의 물리적 경계**다. 창 정의가 흔들리면 대상이 아닌
 * 구간까지 값이 바뀐다. 그래서 경계는 마이크로초 단위로 고정한다.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import {
  RESCORE_JOBS,
  RESCORE_JOB_IDS,
  REPRO_SET_BY_VERSION,
  buildVerificationWindows,
  configFingerprint,
  isRescoreJobId,
  jobHash,
  ownedVideoListFingerprint,
  downstreamJobPaths,
  preflightAcceptedVersions,
  reproSetForVersion,
  type RescoreJobId,
} from "./visibility-rescore-jobs";
import { SCORE_SETS, isScoreSetId } from "./visibility-score-sets";

const ms = (iso: string) => new Date(iso).getTime();

/** 반차 구간 [from, to) 포함 판정 — 라우트 SQL(gte/lt)과 같은 의미. */
function inWindow(iso: string, jobId: RescoreJobId): boolean {
  const job = RESCORE_JOBS[jobId];
  const t = ms(iso);
  if (t < ms(job.fromUtc)) return false;
  if (job.toUtc !== null && t >= ms(job.toUtc)) return false;
  return true;
}

describe("잡 id 는 닫힌 집합", () => {
  it("등록된 열 잡만 통과(2026-09-24 v17 · 2026-11-19 v18 · 2026-12-10 v19 추가)", () => {
    expect(RESCORE_JOB_IDS.sort()).toEqual([
      "v11",
      "v12",
      "v12t",
      "v13",
      "v14",
      "v15",
      "v16",
      "v17",
      "v18",
      "v19",
    ]);
    for (const id of RESCORE_JOB_IDS) expect(isRescoreJobId(id)).toBe(true);
    expect(isRescoreJobId("v15")).toBe(true);
    expect(isRescoreJobId("v16")).toBe(true);
    expect(isRescoreJobId("v17")).toBe(true);
    expect(isRescoreJobId("v18")).toBe(true);
    expect(isRescoreJobId("v19")).toBe(true);
    expect(isRescoreJobId("v20")).toBe(false);
    expect(isRescoreJobId("v14t")).toBe(false);
    expect(isRescoreJobId("v13t")).toBe(false);
    expect(isRescoreJobId("v15t")).toBe(false);
    expect(isRescoreJobId("V14")).toBe(false);
    expect(isRescoreJobId("V11")).toBe(false);
    expect(isRescoreJobId("V13")).toBe(false);
    expect(isRescoreJobId("")).toBe(false);
    expect(isRescoreJobId(11)).toBe(false);
    expect(isRescoreJobId(null)).toBe(false);
    expect(isRescoreJobId({ toString: () => "v11" })).toBe(false);

    // `in` 연산자로 검사하면 프로토타입 체인의 속성이 전부 통과한다.
    // 요청이 선언된 잡만 고른다는 불변식을 지키는 유일한 관문이므로 여기서 고정한다.
    for (const key of [
      "toString",
      "valueOf",
      "constructor",
      "hasOwnProperty",
      "__proto__",
      "isPrototypeOf",
      "propertyIsEnumerable",
    ]) {
      expect(isRescoreJobId(key)).toBe(false);
    }
  });
});

describe("잡 정의 불변식", () => {
  it("모든 잡이 자동 수집만 대상으로 하고 목표 세트가 레지스트리에 있다", () => {
    for (const id of RESCORE_JOB_IDS) {
      const job = RESCORE_JOBS[id];
      expect(job.autoOnly).toBe(true);
      expect(isScoreSetId(job.targetSet)).toBe(true);
      expect(job.sourceVersions.length).toBeGreaterThan(0);
      // 소스 버전은 전부 재현 가능한 세트를 가리켜야 한다.
      for (const v of job.sourceVersions) expect(reproSetForVersion(v)).not.toBeNull();
      // 목표 버전은 소스 버전과 겹치지 않아야 멱등(재실행 시 대상에서 빠진다).
      expect(job.sourceVersions).not.toContain(job.targetVersion);
      // 진단 세트도 전부 실재해야 한다.
      for (const s of job.diagnosticSets) expect(isScoreSetId(s)).toBe(true);
    }
  });

  it("REPRO_SET_BY_VERSION 은 8·10·12·14·15·16·17 을 매핑한다(11·13·112 는 재산출 대상 밖) — D0-b", () => {
    expect(REPRO_SET_BY_VERSION).toEqual({
      8: "legacy8",
      10: "full10",
      12: "v12b",
      14: "v14a",
      15: "v15a",
      16: "v16a",
      17: "v17a", // 2026-11-19 — v18 의 소스 버전
      18: "v18a", // 2026-12-10 — v19 의 소스 버전
    });
    // 12 는 v14 잡의, 14 는 v15 잡의, 15 는 v16 잡의, 16 은 v17 잡의 소스 버전이라
    // 재현 세트가 반드시 있어야 한다.
    expect(reproSetForVersion(12)).toBe("v12b");
    expect(reproSetForVersion(14)).toBe("v14a"); // D0-b — 등록 전엔 여기가 null 이었다
    expect(reproSetForVersion(15)).toBe("v15a"); // 2026-09-23 — v16 을 위해 신규 등록
    expect(reproSetForVersion(16)).toBe("v16a"); // 2026-09-24 — v17 을 위해 신규 등록
    expect(reproSetForVersion(11)).toBeNull();
    expect(reproSetForVersion(13)).toBeNull();
    expect(reproSetForVersion(17)).toBe("v17a"); // 2026-11-19 — v18 을 위해 신규 등록
    expect(reproSetForVersion(18)).toBe("v18a"); // 2026-12-10 — v19 를 위해 신규 등록
    expect(reproSetForVersion(19)).toBeNull(); // 19는 목표 버전일 뿐 아직 소스가 된 잡이 없다
    expect(reproSetForVersion(112)).toBeNull();
    expect(reproSetForVersion(114)).toBeNull();
    expect(reproSetForVersion(0)).toBeNull();
  });

  it("운영 잡 둘의 창은 겹치지 않는다", () => {
    const v11 = RESCORE_JOBS.v11;
    const v12 = RESCORE_JOBS.v12;
    expect(v11.toUtc).not.toBeNull();
    expect(ms(v11.toUtc as string)).toBeLessThanOrEqual(ms(v12.fromUtc));
  });

  it("workspaceScope — 운영 잡 7개 · 카나리 1개", () => {
    expect(RESCORE_JOBS.v11.workspaceScope).toBe("production");
    expect(RESCORE_JOBS.v12.workspaceScope).toBe("production");
    expect(RESCORE_JOBS.v13.workspaceScope).toBe("production");
    expect(RESCORE_JOBS.v14.workspaceScope).toBe("production");
    expect(RESCORE_JOBS.v15.workspaceScope).toBe("production");
    expect(RESCORE_JOBS.v16.workspaceScope).toBe("production");
    expect(RESCORE_JOBS.v17.workspaceScope).toBe("production");
    expect(RESCORE_JOBS.v12t.workspaceScope).toBe("non-production");
  });

  it("targetVersion 은 잡마다 고유하다(원장에서 어느 잡이 쓴 값인지 구분된다)", () => {
    const byVersion = new Map<number, string[]>();
    for (const id of RESCORE_JOB_IDS) {
      const v = RESCORE_JOBS[id].targetVersion;
      byVersion.set(v, [...(byVersion.get(v) ?? []), id]);
    }
    // v12 · v12t 는 스코프만 다른 같은 잡이므로 같은 버전을 공유한다.
    expect(byVersion.get(12)?.sort()).toEqual(["v12", "v12t"]);
    expect(byVersion.get(11)).toEqual(["v11"]);
    expect(byVersion.get(13)).toEqual(["v13"]);
    expect(byVersion.get(14)).toEqual(["v14"]);
    expect(byVersion.get(15)).toEqual(["v15"]);
    expect(byVersion.get(16)).toEqual(["v16"]);
  });

  it("applyOwnedCitationJudgment — v15 만 true, 나머지는 없거나(undefined) false(v16·v17 포함)", () => {
    // v11~v14·v16·v17 은 필드 자체를 생략한다(jobHash 가 job 객체 전체를 해시하므로, 이미
    // 운영에 적용된 잡에 필드를 추가하면 지문이 바뀐다 — 아래 "지문 고정 앵커" 참조). v16·
    // v17 은 이 필드가 아니라 reproFromStoredEvidence 로 새 판정을 반영한다(아래 별도 테스트).
    for (const id of RESCORE_JOB_IDS) {
      expect(!!RESCORE_JOBS[id].applyOwnedCitationJudgment).toBe(id === "v15");
    }
    expect(RESCORE_JOBS.v11.applyOwnedCitationJudgment).toBeUndefined();
    expect(RESCORE_JOBS.v14.applyOwnedCitationJudgment).toBeUndefined();
    expect(RESCORE_JOBS.v15.applyOwnedCitationJudgment).toBe(true);
    expect(RESCORE_JOBS.v16.applyOwnedCitationJudgment).toBeUndefined();
    expect(RESCORE_JOBS.v17.applyOwnedCitationJudgment).toBeUndefined();
  });

  it("reproFromStoredEvidence — v16·v17 만 true, 나머지는 없거나(undefined) false", () => {
    for (const id of RESCORE_JOB_IDS) {
      expect(!!RESCORE_JOBS[id].reproFromStoredEvidence).toBe(id === "v16" || id === "v17");
    }
    expect(RESCORE_JOBS.v15.reproFromStoredEvidence).toBeUndefined();
    expect(RESCORE_JOBS.v16.reproFromStoredEvidence).toBe(true);
    expect(RESCORE_JOBS.v17.reproFromStoredEvidence).toBe(true);
  });

  /**
   * v11 과 v13 은 같은 구간을 가리키고 목표만 다르다. 대상 정의가 한쪽에서만 바뀌면
   * 두 잡이 서로 다른 구간을 보게 되므로 여기서 동일성을 고정한다.
   */
  it("v13 은 v11 과 대상 정의가 같고 목표(버전·세트)만 다르다", () => {
    const a = RESCORE_JOBS.v11;
    const b = RESCORE_JOBS.v13;
    const scopeOf = (job: typeof a) => ({
      fromUtc: job.fromUtc,
      toUtc: job.toUtc,
      providers: job.providers,
      sourceVersions: job.sourceVersions,
      informationalOnly: job.informationalOnly,
      autoOnly: job.autoOnly,
      workspaceScope: job.workspaceScope,
      diagnosticSets: job.diagnosticSets,
    });
    expect(scopeOf(b)).toEqual(scopeOf(a));

    expect(b.targetVersion).toBe(13);
    expect(b.targetSet).toBe("full83");
    expect(b.targetVersion).not.toBe(a.targetVersion);
    expect(b.targetSet).not.toBe(a.targetSet);
    expect(SCORE_SETS[b.targetSet]).not.toEqual(SCORE_SETS[a.targetSet]);
    expect(jobHash("v13")).not.toBe(jobHash("v11"));
  });

  /**
   * v14 는 v12 가 이미 12 로 올려 둔 행 중 대상 창 안의 것만 받는다. provider·informationalOnly
   * 는 v12 와 같아야 하고(같은 구간을 가리켜야 하므로), 소스 버전·목표·진단 세트만 다르다.
   */
  it("v14 는 v12 의 부분 구간이며 소스 버전·목표가 다르다", () => {
    const a = RESCORE_JOBS.v12;
    const b = RESCORE_JOBS.v14;
    // 창을 뺀 나머지 대상 조건은 v12 와 같아야 한다(같은 성격의 행을 가리켜야 하므로).
    const scopeOf = (job: typeof a) => ({
      providers: job.providers,
      informationalOnly: job.informationalOnly,
      autoOnly: job.autoOnly,
      workspaceScope: job.workspaceScope,
    });
    expect(scopeOf(b)).toEqual(scopeOf(a));

    // 창은 v12 의 진부분집합이다 — 시작이 늦고 끝은 같다(둘 다 상한 없음).
    expect(new Date(b.fromUtc).getTime()).toBeGreaterThan(new Date(a.fromUtc).getTime());
    expect(b.toUtc).toBe(a.toUtc);
    expect(b.fromUtc).toBe("2026-08-23T15:00:00.000Z"); // KST 2026-08-24 00:00

    expect(b.sourceVersions).toEqual([12]);
    expect(b.sourceVersions).toEqual([a.targetVersion]);
    expect(b.targetVersion).toBe(14);
    expect(b.targetSet).toBe("v14a");
    // 목표 버전이 소스와 겹치지 않아야 재실행이 멱등하다.
    expect(b.sourceVersions).not.toContain(b.targetVersion);
    expect(jobHash("v14")).not.toBe(jobHash("v12"));
  });

  /**
   * v14 의 진단 세트가 비어 있는 것은 의도다 — 소스 버전 12 를 만든 세트는 v12b 하나뿐이고,
   * legacy8·full10 을 진단에 넣으면 우연히 같은 합이 나오는 조합에서 cross-set-ambiguous 가
   * 나 그 행이 조용히 skip 된다. 세부 근거는 visibility-rescore-anomaly-space.test.ts.
   */
  it("v14 의 진단 세트는 비어 있다(소스 세트가 하나뿐이라 교차 진단이 무의미)", () => {
    expect(RESCORE_JOBS.v14.diagnosticSets).toEqual([]);
    expect(RESCORE_JOBS.v11.diagnosticSets).toEqual(["legacy8", "full10"]);
  });

  /**
   * ⛔ D0-b 회귀 고정(계획 v2 §3-2·§5 Step 6) — v15 는 소스 버전 14 하나를 받는다.
   * REPRO_SET_BY_VERSION 에 14 가 없으면 jobHash("v15") 호출 자체가 예외를 던진다
   * (jobHash 의 "재현 세트가 없는 소스 버전" 가드). 이 테스트가 통과한다는 것 자체가
   * D0-b 가 고쳐져 있다는 증거다.
   */
  it("v15 는 소스 버전·목표·진단 세트가 v14 와 다르고, provider·scope 등 나머지 정의는 같다", () => {
    const a = RESCORE_JOBS.v14;
    const b = RESCORE_JOBS.v15;
    const scopeOf = (job: typeof a) => ({
      // 2026-09-23 개정 — fromUtc 는 더 이상 v14 와 같지 않다(아래 별도 테스트). 창을 뺀
      // 나머지 대상 조건만 비교한다(v13/v11·v14/v12 비교 관례와 동일).
      toUtc: job.toUtc,
      providers: job.providers,
      informationalOnly: job.informationalOnly,
      autoOnly: job.autoOnly,
      workspaceScope: job.workspaceScope,
      diagnosticSets: job.diagnosticSets,
    });
    expect(scopeOf(b)).toEqual(scopeOf(a));

    expect(b.sourceVersions).toEqual([14]);
    expect(b.sourceVersions).toEqual([a.targetVersion]);
    expect(b.targetVersion).toBe(15);
    expect(b.targetSet).toBe("v15a");
    expect(b.sourceVersions).not.toContain(b.targetVersion);
    expect(b.applyOwnedCitationJudgment).toBe(true);
    expect(a.applyOwnedCitationJudgment).toBeUndefined();

    // D0-b 회귀 — 예외 없이 해시가 생성된다(등록 전이었다면 여기서 throw 했다).
    expect(() => jobHash("v15")).not.toThrow();
    expect(jobHash("v15")).toMatch(/^[0-9a-f]{12}$/);
    expect(jobHash("v15")).not.toBe(jobHash("v14"));
  });

  /**
   * ⛔ 2026-09-23 사장님 결정 — 과거 구간을 건드리지 않는다. v15 는 더 이상 v14 와 같은
   * 하한(KST 8/24)을 쓰지 않고, KST 2026-09-21 00:00 이후만 대상으로 한다. v14~v15 사이
   * (8/24~9/20)에 저장된 score_version 14 행은 v15 의 대상 밖으로 남아 v14a 점수 그대로
   * 유지된다.
   */
  it("v15 의 대상 창 하한은 v14 보다 늦다(KST 2026-09-21 00:00) — 과거 미소급 결정", () => {
    const a = RESCORE_JOBS.v14;
    const b = RESCORE_JOBS.v15;
    expect(b.fromUtc).toBe("2026-09-20T15:00:00.000Z"); // KST 2026-09-21 00:00
    expect(b.fromUtc).not.toBe(a.fromUtc);
    expect(new Date(b.fromUtc).getTime()).toBeGreaterThan(new Date(a.fromUtc).getTime());
    // 상한은 둘 다 없음(운영 계속 수집 구간을 계속 포함) — 그대로 유지.
    expect(b.toUtc).toBeNull();
    expect(a.toUtc).toBeNull();
  });

  it("v15 의 진단 세트도 v14 와 같은 이유로 비어 있다(소스 세트가 하나뿐)", () => {
    expect(RESCORE_JOBS.v15.diagnosticSets).toEqual([]);
  });

  /**
   * ⛔ 2026-09-23 제3자 인용 판정 재설계 — v16 은 v15 가 이미 15 로 올려 둔 행을 v16a 로
   * 다시 계산한다. v15 자신의 창 정의가 "이미 버전 15인 행은 이 창 안에 있다"를 보장하므로
   * v16 은 그 창을 그대로 복제한다(하한·상한·provider 전부 동일 — v11/v13 관례와 같다).
   */
  it("v16 은 소스 버전·목표·reproFromStoredEvidence 가 v15 와 다르고, 대상 창·provider·scope 등 나머지 정의는 v15 와 완전히 같다", () => {
    const a = RESCORE_JOBS.v15;
    const b = RESCORE_JOBS.v16;
    const scopeOf = (job: typeof a) => ({
      fromUtc: job.fromUtc,
      toUtc: job.toUtc,
      providers: job.providers,
      informationalOnly: job.informationalOnly,
      autoOnly: job.autoOnly,
      workspaceScope: job.workspaceScope,
      diagnosticSets: job.diagnosticSets,
    });
    expect(scopeOf(b)).toEqual(scopeOf(a));

    expect(b.sourceVersions).toEqual([15]);
    expect(b.sourceVersions).toEqual([a.targetVersion]);
    expect(b.targetVersion).toBe(16);
    expect(b.targetSet).toBe("v16a");
    expect(b.sourceVersions).not.toContain(b.targetVersion);
    expect(b.reproFromStoredEvidence).toBe(true);
    expect(a.reproFromStoredEvidence).toBeUndefined();
    expect(b.applyOwnedCitationJudgment).toBeUndefined();

    // D0-b 회귀 — 15 가 REPRO_SET_BY_VERSION 에 없으면 여기서 throw 했다.
    expect(() => jobHash("v16")).not.toThrow();
    expect(jobHash("v16")).toMatch(/^[0-9a-f]{12}$/);
    expect(jobHash("v16")).not.toBe(jobHash("v15"));
  });

  it("v16 의 진단 세트도 v14·v15 와 같은 이유로 비어 있다(소스 세트가 하나뿐)", () => {
    expect(RESCORE_JOBS.v16.diagnosticSets).toEqual([]);
  });

  /**
   * ⛔ 2026-09-24 언론 게재 배점 인상 — v17 은 v16 이 이미 16 으로 올려 둔 행을 v17a 로
   * 다시 계산한다. v16 자신의 창 정의가 "이미 버전 16인 행은 이 창 안에 있다"를 보장하므로
   * v17 은 그 창을 그대로 복제한다(하한·상한·provider 전부 동일 — v11/v13·v15/v16 관례와
   * 같다).
   */
  it("v17 은 소스 버전·목표가 v16 과 다르고, 대상 창·provider·scope·reproFromStoredEvidence 등 나머지 정의는 v16 과 완전히 같다", () => {
    const a = RESCORE_JOBS.v16;
    const b = RESCORE_JOBS.v17;
    const scopeOf = (job: typeof a) => ({
      fromUtc: job.fromUtc,
      toUtc: job.toUtc,
      providers: job.providers,
      informationalOnly: job.informationalOnly,
      autoOnly: job.autoOnly,
      workspaceScope: job.workspaceScope,
      diagnosticSets: job.diagnosticSets,
      reproFromStoredEvidence: job.reproFromStoredEvidence,
    });
    expect(scopeOf(b)).toEqual(scopeOf(a));

    expect(b.sourceVersions).toEqual([16]);
    expect(b.sourceVersions).toEqual([a.targetVersion]);
    expect(b.targetVersion).toBe(17);
    expect(b.targetSet).toBe("v17a");
    expect(b.sourceVersions).not.toContain(b.targetVersion);
    expect(b.reproFromStoredEvidence).toBe(true);
    expect(b.applyOwnedCitationJudgment).toBeUndefined();

    // D0-b 회귀 — 16 이 REPRO_SET_BY_VERSION 에 없으면 여기서 throw 했다.
    expect(() => jobHash("v17")).not.toThrow();
    expect(jobHash("v17")).toMatch(/^[0-9a-f]{12}$/);
    expect(jobHash("v17")).not.toBe(jobHash("v16"));
  });

  it("v17 의 진단 세트도 v14~v16 과 같은 이유로 비어 있다(소스 세트가 하나뿐)", () => {
    expect(RESCORE_JOBS.v17.diagnosticSets).toEqual([]);
  });

  /**
   * ⛔ 2026-09-24 — v11·v13(운영 적용 완료)의 지문이 REPRO_SET_BY_VERSION 에 16 을 새로
   * 등록해도 흔들리지 않는지 직접 고정한다. jobHash 는 잡의 sourceVersions 로 재현 매핑을
   * 좁혀서 넣으므로(payload.reproSets), v11·v13 의 sourceVersions([8, 10])에 16 이 없으면
   * 이 등록은 두 잡의 해시에 아무 영향이 없어야 한다.
   */
  it("REPRO_SET_BY_VERSION 에 16 을 등록해도 이미 적용된 잡(v11·v13)의 지문은 흔들리지 않는다", () => {
    expect(jobHash("v11")).toBe("31f27e90090d");
    expect(jobHash("v13")).toBe("555add07a5c6");
  });

  it("카나리 잡은 운영 잡 v12 와 범위 정의가 동일하다(스코프만 다름)", () => {
    const withoutScope = (job: (typeof RESCORE_JOBS)[RescoreJobId]) => {
      const clone: Record<string, unknown> = { ...job };
      delete clone.workspaceScope;
      return clone;
    };
    expect(withoutScope(RESCORE_JOBS.v12t)).toEqual(withoutScope(RESCORE_JOBS.v12));
  });
});

describe("창 경계 — ±1µs (timestamptz 반차 구간)", () => {
  const cases: { iso: string; job: RescoreJobId; expected: boolean; label: string }[] = [
    // v11 하한
    { iso: "2026-06-25T14:59:59.999999Z", job: "v11", expected: false, label: "하한 -1µs" },
    { iso: "2026-06-25T15:00:00.000000Z", job: "v11", expected: true, label: "하한 정확히" },
    { iso: "2026-06-25T15:00:00.000001Z", job: "v11", expected: true, label: "하한 +1µs" },
    // v11 상한
    { iso: "2026-07-31T14:59:59.999999Z", job: "v11", expected: true, label: "상한 -1µs" },
    { iso: "2026-07-31T15:00:00.000000Z", job: "v11", expected: false, label: "상한 정확히(제외)" },
    { iso: "2026-07-31T15:00:00.000001Z", job: "v11", expected: false, label: "상한 +1µs" },
    // v13 하한 — v11 과 같은 창이므로 같은 경계를 독립으로 고정한다
    { iso: "2026-06-25T14:59:59.999999Z", job: "v13", expected: false, label: "하한 -1µs" },
    { iso: "2026-06-25T15:00:00.000000Z", job: "v13", expected: true, label: "하한 정확히" },
    { iso: "2026-06-25T15:00:00.000001Z", job: "v13", expected: true, label: "하한 +1µs" },
    // v13 상한
    { iso: "2026-07-31T14:59:59.999999Z", job: "v13", expected: true, label: "상한 -1µs" },
    { iso: "2026-07-31T15:00:00.000000Z", job: "v13", expected: false, label: "상한 정확히(제외)" },
    { iso: "2026-07-31T15:00:00.000001Z", job: "v13", expected: false, label: "상한 +1µs" },
    // v12 하한
    { iso: "2026-08-11T14:59:59.999999Z", job: "v12", expected: false, label: "하한 -1µs" },
    { iso: "2026-08-11T15:00:00.000000Z", job: "v12", expected: true, label: "하한 정확히" },
    { iso: "2026-08-11T15:00:00.000001Z", job: "v12", expected: true, label: "하한 +1µs" },
    // v14 하한 — v12 보다 좁은 창(KST 8/24 00:00). 경계를 독립으로 고정한다
    { iso: "2026-08-23T14:59:59.999999Z", job: "v14", expected: false, label: "하한 -1µs" },
    { iso: "2026-08-23T15:00:00.000000Z", job: "v14", expected: true, label: "하한 정확히" },
    { iso: "2026-08-23T15:00:00.000001Z", job: "v14", expected: true, label: "하한 +1µs" },
    // v14 는 v12 구간 중 8/12~8/23 을 건드리지 않는다(그 구간은 버전 12 로 남는다)
    { iso: "2026-08-11T15:00:00.000000Z", job: "v14", expected: false, label: "v12 하한(=8/12) 미포함" },
    { iso: "2026-08-23T00:00:00.000000Z", job: "v14", expected: false, label: "8/23 미포함" },
    // v14 상한 없음 — 이후 시각은 전부 포함
    { iso: "2026-12-31T23:59:59.999999Z", job: "v14", expected: true, label: "상한 없음(먼 미래)" },
    // v14 는 v11·v13 구간(6/26~7/31)을 건드리지 않는다
    { iso: "2026-06-26T00:00:00.000000Z", job: "v14", expected: false, label: "v11·v13 구간" },
    { iso: "2026-07-30T00:00:00.000000Z", job: "v14", expected: false, label: "v11·v13 구간 끝" },
    // v14 는 6/25 이전도 건드리지 않는다
    { iso: "2026-06-01T00:00:00.000000Z", job: "v14", expected: false, label: "6/25 이전" },
    // 보류 구간(8/1~8/11)도 대상 밖
    { iso: "2026-08-01T00:00:00.000000Z", job: "v14", expected: false, label: "보류 구간 시작" },
    { iso: "2026-08-11T14:59:59.999999Z", job: "v14", expected: false, label: "보류 구간 끝" },
    // v15 하한 — 2026-09-23 개정. v14 보다 늦게 시작한다(KST 9/21 00:00). 경계를 독립으로 고정한다.
    { iso: "2026-09-20T14:59:59.999999Z", job: "v15", expected: false, label: "하한 -1µs" },
    { iso: "2026-09-20T15:00:00.000000Z", job: "v15", expected: true, label: "하한 정확히" },
    { iso: "2026-09-20T15:00:00.000001Z", job: "v15", expected: true, label: "하한 +1µs" },
    // v15 상한 없음 — 이후 시각은 전부 포함
    { iso: "2026-12-31T23:59:59.999999Z", job: "v15", expected: true, label: "상한 없음(먼 미래)" },
    // ⛔ 과거 미소급 회귀 고정 — v14 의 하한(8/24)부터 v15 하한 직전(9/20)까지는 v14 target
    // 이지만 v15 target 은 아니다. 이 구간은 score_version 14(v14a)로 그대로 남는다.
    { iso: "2026-08-23T15:00:00.000000Z", job: "v15", expected: false, label: "v14 하한(8/24) 미포함" },
    { iso: "2026-09-01T00:00:00.000000Z", job: "v15", expected: false, label: "8/24~9/20 구간 미포함" },
    { iso: "2026-09-20T14:59:59.999999Z", job: "v14", expected: true, label: "v15 하한 직전도 v14 는 포함(상한 없음)" },
    // v16 하한 — v15 와 완전히 같은 창(사양은 buildVerificationWindows 테스트가 별도 고정).
    { iso: "2026-09-20T14:59:59.999999Z", job: "v16", expected: false, label: "하한 -1µs" },
    { iso: "2026-09-20T15:00:00.000000Z", job: "v16", expected: true, label: "하한 정확히" },
    { iso: "2026-09-20T15:00:00.000001Z", job: "v16", expected: true, label: "하한 +1µs" },
    { iso: "2026-12-31T23:59:59.999999Z", job: "v16", expected: true, label: "상한 없음(먼 미래)" },
  ];

  for (const c of cases) {
    it(`${c.job} ${c.label} → ${c.expected ? "포함" : "제외"}`, () => {
      expect(inWindow(c.iso, c.job)).toBe(c.expected);
    });
  }

  it("보류 구간(대상 창 사이)은 v18·v19 말고는 어느 잡에도 속하지 않는다", () => {
    // v18(2026-11-19 A안)은 KST 8/1 부터 다시 매기는 것이 목적이라 이 구간을 덮는다.
    const samples = [
      "2026-07-31T15:00:00.000Z",
      "2026-08-01T03:00:00.000Z",
      "2026-08-05T12:00:00.000Z",
      "2026-08-11T14:59:59.999Z",
    ];
    for (const iso of samples) {
      for (const id of RESCORE_JOB_IDS) expect(inWindow(iso, id)).toBe(id === "v18" || id === "v19");
    }
    expect(inWindow("2026-07-31T14:59:59.999Z", "v18")).toBe(false);
    expect(inWindow("2026-07-31T14:59:59.999Z", "v19")).toBe(false);
  });

  it("대상 창 이전 구간은 v11 · v13 대상 밖", () => {
    for (const id of ["v11", "v13"] as RescoreJobId[]) {
      expect(inWindow("2026-06-25T14:00:00.000Z", id)).toBe(false);
      expect(inWindow("2026-06-01T00:00:00.000Z", id)).toBe(false);
    }
  });
});

describe("jobHash / configFingerprint", () => {
  it("jobHash 는 12자 hex 이고 잡마다 다르다", () => {
    const hashes = RESCORE_JOB_IDS.map((id) => jobHash(id));
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{12}$/);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it("jobHash 는 같은 입력에 안정적", () => {
    expect(jobHash("v11")).toBe(jobHash("v11"));
  });

  /**
   * 이미 운영에 적용된 잡의 지문 고정 앵커.
   *
   * manifest 의 jobHash 가 현재 정의와 다르면 rollback·reconcile 이 그 파일을 거부한다.
   * 그래서 **새 소스 버전을 등록하는 것만으로 과거 잡의 지문이 흔들리면 안 된다** —
   * jobHash 는 재현 매핑을 그 잡의 sourceVersions 로 좁혀서 넣어 이 성질을 지킨다.
   * 아래 값이 바뀌면 그 잡으로 만든 과거 manifest 가 전부 무효가 된다.
   */
  it("적용 완료된 잡(v11·v13)의 지문은 고정된다 — 과거 manifest 가 계속 유효", () => {
    expect(jobHash("v11")).toBe("31f27e90090d");
    expect(jobHash("v13")).toBe("555add07a5c6");
  });

  it("잡마다 자기 소스 버전의 재현 세트만 지문에 들어간다", () => {
    // v14 는 소스가 12 하나뿐이므로 legacy8·full10 이 바뀌어도 지문이 흔들리지 않는다.
    expect(RESCORE_JOBS.v14.sourceVersions).toEqual([12]);
    expect(RESCORE_JOBS.v11.sourceVersions).toEqual([8, 10]);
    // 소스 버전 집합이 다르면 지문도 다르다.
    expect(jobHash("v14")).not.toBe(jobHash("v11"));
    expect(jobHash("v14")).not.toBe(jobHash("v13"));
  });

  it("configFingerprint 는 순서에 무관하고 내용이 바뀌면 달라진다", () => {
    const a = configFingerprint(["매직바디", "MagicBody"], ["b.example", "a.example"]);
    const b = configFingerprint(["MagicBody", "매직바디"], ["a.example", "b.example"]);
    const c = configFingerprint(["매직바디"], ["a.example", "b.example"]);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{12}$/);
  });

  it("목표 세트 상수가 지문에 들어간다(세트가 바뀌면 해시가 바뀐다)", () => {
    // SCORE_SETS 를 직접 바꾸지 않고, 해시 입력에 세트가 포함됨을 간접 확인:
    // 목표 세트가 다른 두 잡은 해시가 다르다.
    expect(RESCORE_JOBS.v11.targetSet).not.toBe(RESCORE_JOBS.v12.targetSet);
    expect(jobHash("v11")).not.toBe(jobHash("v12"));
    expect(SCORE_SETS[RESCORE_JOBS.v11.targetSet]).not.toEqual(
      SCORE_SETS[RESCORE_JOBS.v12.targetSet],
    );
  });

  it("모든 등록 잡의 해시가 서로 다르다(v15·v16·v17 포함)", () => {
    const hashes = RESCORE_JOB_IDS.map((id) => jobHash(id));
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(hashes.length).toBe(10);
  });
});

/**
 * 계획 v2 §4-4(D6 보강) — 소유 영상 목록 지문. configFingerprint 와 별개 필드로 신설한
 * 이유는 기존 지문의 payload 를 바꾸면 과거 감사 파일과 값이 달라지기 때문이다.
 *
 * ⛔ 2026-09-23 개정 — pressDomainFingerprint 는 제거했다. 매체 도메인 allowlist(설정)
 * 자체가 없어져 지문을 낼 대상이 없다 — 언론 판정은 이제 configFingerprint(브랜드 용어·
 * 웹사이트) + ownedVideoListFingerprint(소유 영상)만으로 전부 재현 가능하다.
 */
describe("ownedVideoListFingerprint", () => {
  it("개수 + 순서 무관 해시를 반환하고 원문을 담지 않는다", () => {
    const a = ownedVideoListFingerprint(["id2", "id1"]);
    const b = ownedVideoListFingerprint(["id1", "id2"]);
    const c = ownedVideoListFingerprint(["id1"]);
    expect(a.count).toBe(2);
    expect(a.hash).toBe(b.hash); // 순서 무관
    expect(a.hash).not.toBe(c.hash);
    expect(c.count).toBe(1);
    expect(a.hash).toMatch(/^[0-9a-f]{12}$/);
  });

  it("ownedVideoListFingerprint 는 빈 목록에서 count 0", () => {
    expect(ownedVideoListFingerprint([])).toMatchObject({ count: 0 });
  });
});

describe("검증 창 — 잡 정의에서 파생", () => {
  it("v11: target · before-target · holdout · other-providers 4종", () => {
    const w = buildVerificationWindows("v11");
    expect(w.map((x) => x.key)).toEqual([
      "target",
      "before-target",
      "holdout",
      "other-providers",
    ]);
    const target = w[0];
    expect(target.fromUtc).toBe(RESCORE_JOBS.v11.fromUtc);
    expect(target.toUtc).toBe(RESCORE_JOBS.v11.toUtc);
    expect(target.providers).toEqual(["google_ai"]);

    const before = w[1];
    expect(before.toUtc).toBe(RESCORE_JOBS.v11.fromUtc);
    expect(ms(before.fromUtc as string)).toBeLessThan(ms(RESCORE_JOBS.v11.fromUtc));

    const holdout = w[2];
    expect(holdout.fromUtc).toBe(RESCORE_JOBS.v11.toUtc);
    expect(holdout.toUtc).toBe(RESCORE_JOBS.v12.fromUtc);

    const others = w[3];
    expect(others.excludeProviders).toEqual(["google_ai"]);
    expect(others.providers).toBeNull();
  });

  it("v13: 검증 창이 v11 과 완전히 같다(대상 정의가 같으므로)", () => {
    expect(buildVerificationWindows("v13")).toEqual(buildVerificationWindows("v11"));
  });

  it("v14: 대상 창이 v12 보다 늦게 시작하고 끝은 같다", () => {
    const a = buildVerificationWindows("v12").find((x) => x.key === "target")!;
    const b = buildVerificationWindows("v14").find((x) => x.key === "target")!;
    expect(ms(b.fromUtc as string)).toBeGreaterThan(ms(a.fromUtc as string));
    expect(b.toUtc).toBe(a.toUtc);
  });

  /**
   * ⛔ 2026-09-23 개정 — v15 의 대상 창 하한이 v14 와 달라졌으므로(과거 미소급 결정) target·
   * before-target 창도 더 이상 v14 와 같지 않다. holdout 창만 잡 정의와 무관하게 고정된
   * 값이라 여전히 같다.
   */
  it("v15: 대상 창 하한이 v14 와 다르고, 상한(null)·holdout 창은 같다", () => {
    const a = buildVerificationWindows("v14");
    const b = buildVerificationWindows("v15");
    const targetA = a.find((x) => x.key === "target")!;
    const targetB = b.find((x) => x.key === "target")!;
    expect(targetB.fromUtc).toBe(RESCORE_JOBS.v15.fromUtc);
    expect(targetB.fromUtc).not.toBe(targetA.fromUtc);
    expect(targetB.toUtc).toBeNull();
    expect(targetB.toUtc).toBe(targetA.toUtc);

    const beforeA = a.find((x) => x.key === "before-target")!;
    const beforeB = b.find((x) => x.key === "before-target")!;
    expect(beforeB.toUtc).toBe(RESCORE_JOBS.v15.fromUtc);
    expect(beforeB.toUtc).not.toBe(beforeA.toUtc);

    const holdoutA = a.find((x) => x.key === "holdout")!;
    const holdoutB = b.find((x) => x.key === "holdout")!;
    expect(holdoutB).toEqual(holdoutA); // holdout 은 잡 정의와 무관하게 고정된 구간이다
  });

  /**
   * v16 은 v15 와 대상 창이 완전히 같은 잡이다(v11/v13 관례와 동일 — 정의를 복제했으므로
   * 검증 창도 완전히 같아야 한다).
   */
  it("v16: 검증 창이 v15 와 완전히 같다(대상 정의가 같으므로)", () => {
    expect(buildVerificationWindows("v16")).toEqual(buildVerificationWindows("v15"));
  });

  /**
   * v17 은 v16 과 대상 창이 완전히 같은 잡이다(v11/v13·v15/v16 관례와 동일 — 정의를
   * 복제했으므로 검증 창도 완전히 같아야 한다).
   */
  it("v17: 검증 창이 v16 과 완전히 같다(대상 정의가 같으므로)", () => {
    expect(buildVerificationWindows("v17")).toEqual(buildVerificationWindows("v16"));
  });

  it("v12: provider 를 좁히지 않으므로 other-providers 창이 없다", () => {
    const w = buildVerificationWindows("v12");
    expect(w.map((x) => x.key)).toEqual(["target", "before-target", "holdout"]);
    expect(w[0].toUtc).toBeNull();
  });

  it("holdout 창은 두 잡 사이 구간과 정확히 일치 — 그 구간을 덮는 v18·v19 는 holdout 창이 없다", () => {
    expect(buildVerificationWindows("v18").map((x) => x.key)).toEqual(["target", "before-target"]);
    expect(buildVerificationWindows("v19").map((x) => x.key)).toEqual(["target", "before-target"]);
    for (const id of RESCORE_JOB_IDS.filter((x) => x !== "v18" && x !== "v19")) {
      const holdout = buildVerificationWindows(id).find((x) => x.key === "holdout");
      expect(holdout?.fromUtc).toBe("2026-07-31T15:00:00.000Z");
      expect(holdout?.toUtc).toBe("2026-08-11T15:00:00.000Z");
    }
  });
});

/* ============================================================
 * Codex 1차 검수 C3·C4 (2026-09-25)
 * ============================================================ */

describe("preflightAcceptedVersions — 뒤 잡 체인으로 이미 앞으로 간 버전은 정상 (C3)", () => {
  it("v15 는 14·15 에 더해 v16·v17 이 만든 16·17 을 인정한다", () => {
    expect(preflightAcceptedVersions("v15")).toEqual([14, 15, 16, 17, 18, 19]);
  });
  it("v16 은 15·16 + 17, v17 은 16·17 — 앞 단계 버전(14)은 인정하지 않는다", () => {
    expect(preflightAcceptedVersions("v16")).toEqual([15, 16, 17, 18, 19]);
    expect(preflightAcceptedVersions("v17")).toEqual([16, 17, 18, 19]);
    expect(preflightAcceptedVersions("v18")).toEqual([10, 12, 14, 17, 18, 19]);
    // v19 — 소스 18 · 목표 19 뿐. 앞 단계(10·12·14·17)가 창에 남아 있으면 범위 밖으로 본다.
    expect(preflightAcceptedVersions("v19")).toEqual([18, 19]);
  });
  it("체인이 없는 잡은 예전과 같다(소스 + 목표)", () => {
    expect(preflightAcceptedVersions("v11")).toEqual([8, 10, 11]);
    expect(preflightAcceptedVersions("v13")).toEqual([8, 10, 13]);
  });
  it("다른 workspaceScope 의 잡은 체인으로 잇지 않는다(비운영 카나리 v12t)", () => {
    expect(preflightAcceptedVersions("v12t")).toEqual([10, 12]);
  });
  it("모든 잡에서 소스·목표 버전을 포함한다", () => {
    for (const id of RESCORE_JOB_IDS) {
      const got = preflightAcceptedVersions(id);
      for (const v of [...RESCORE_JOBS[id].sourceVersions, RESCORE_JOBS[id].targetVersion]) expect(got).toContain(v);
    }
  });
});

describe("재산출 스크립트 허용 잡 = 서버 잡 목록 (C4)", () => {
  it("scripts/visibility-rescore.mjs 의 JOB_IDS 가 RESCORE_JOB_IDS 와 같다", () => {
    const src = readFileSync(resolve(__dirname, "../../scripts/visibility-rescore.mjs"), "utf8");
    const m = /const JOB_IDS = \[([^\]]*)\]/.exec(src);
    expect(m).not.toBeNull();
    const cli = [...(m?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    expect([...cli].sort()).toEqual([...RESCORE_JOB_IDS].sort());
  });
});

describe("downstreamJobPaths — 뒤 버전에 이르는 잡 경로 (N2)", () => {
  it("v15 → 16 ← [v16] · 17 ← [v16, v17]", () => {
    expect(Object.fromEntries(downstreamJobPaths("v15"))).toEqual({
      16: [["v16"]],
      17: [["v16", "v17"]],
      18: [["v16", "v17", "v18"]],
      19: [["v16", "v17", "v18", "v19"]],
    });
  });
  it("v12 → 14 ← [v14] … 17 ← [v14, v15, v16, v17] (행별로 각 잡의 창을 따로 본다)", () => {
    const m = downstreamJobPaths("v12");
    expect(m.get(14)).toEqual([["v14"]]);
    expect(m.get(17)).toEqual([["v14", "v15", "v16", "v17"]]);
  });
  it("뒤 잡이 없으면 빈 지도", () => {
    expect(Object.fromEntries(downstreamJobPaths("v17"))).toEqual({ 18: [["v18"]], 19: [["v18", "v19"]] });
    expect(Object.fromEntries(downstreamJobPaths("v18"))).toEqual({ 19: [["v19"]] });
    expect(downstreamJobPaths("v19").size).toBe(0);
    expect(downstreamJobPaths("v12t").size).toBe(0); // 다른 workspaceScope 는 잇지 않는다
  });
});

describe("v19 잡 — 2026-12-10 v19a(중립 하위 순위 55 · 본문 URL·인용·링크만 15)", () => {
  it("소스 18 → 목표 19 · 세트 v19a · 범위는 v18 과 같다(KST 8/1 부터 · 브랜드명 질문 제외 · 운영만)", () => {
    const v18 = RESCORE_JOBS.v18;
    const v19 = RESCORE_JOBS.v19;
    expect(v19.sourceVersions).toEqual([18]);
    expect(v19.targetVersion).toBe(19);
    expect(v19.targetSet).toBe("v19a");
    expect(v19.fromUtc).toBe(v18.fromUtc);
    expect(v19.toUtc).toBeNull();
    expect(v19.providers).toBeNull();
    expect(v19.informationalOnly).toBe(true);
    expect(v19.autoOnly).toBe(true);
    expect(v19.workspaceScope).toBe("production");
    expect(v19.diagnosticSets).toEqual([]);
  });

  it("판정 경로 경계 = v15 잡 창 시작(새 판정이 처음 적용된 시각, KST 9/21 00:00)", () => {
    expect(RESCORE_JOBS.v19.storedEvidenceFromUtc).toBe(RESCORE_JOBS.v15.fromUtc);
    expect(RESCORE_JOBS.v19.storedEvidenceFromUtc).toBe("2026-09-20T15:00:00.000Z");
    // 다른 잡에는 이 필드가 없다(jobHash 를 흔들지 않는다).
    for (const id of RESCORE_JOB_IDS.filter((x) => x !== "v19")) {
      expect(RESCORE_JOBS[id].storedEvidenceFromUtc).toBeUndefined();
    }
  });

  it("jobHash 는 v18 과 다르고, 재현 매핑 18 을 넣어도 v18 의 지문 계산 입력은 그대로다", () => {
    expect(jobHash("v19")).toMatch(/^[0-9a-f]{12}$/);
    expect(jobHash("v19")).not.toBe(jobHash("v18"));
    // v18 의 소스(10·12·14·17)에는 18 이 없다 — 지문은 소스 버전으로 좁혀 계산된다.
    expect(RESCORE_JOBS.v18.sourceVersions).not.toContain(18);
  });
});
