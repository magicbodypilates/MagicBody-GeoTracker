import { beforeEach, describe, expect, it } from "vitest";
import {
  _clearListRankCache,
  listRankBucket,
  listRankCacheKey,
  resolveListRanks,
  type ClassifyFn,
} from "@/lib/server/list-rank-rescore";

const TERMS = ["매직바디", "국제재활필라테스협회", "magicbody"];
/** 분류기에 보낼 수 있는 응답(20자 이상 · 브랜드 포함). tag 로 서로 다른 응답을 만든다. */
const ans = (tag: string) => `${tag} — 국내 교육기관으로는 KPA, 리본필라테스, 매직바디 등이 있습니다.`;
const A = ans("A");
const B = ans("B");
const C = ans("C");
const req = (answerText: string, brandTerms = TERMS) => ({ answerText, brandTerms });

type Rank = number | null | "fail" | "throw" | "invalid" | "missing";

/** 응답 본문별로 정한 결과를 돌려주는 대역. */
function fakeClassifier(ranks: Record<string, Rank>, delayMs = 0) {
  const calls: { answerText: string; brandName: string; brandAliases?: string[] }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fn = (async (p: { answerText: string; brandName: string; brandAliases?: string[] }) => {
    calls.push(p);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    inFlight -= 1;
    const r = ranks[p.answerText];
    const head = { sentiment: "neutral" as const, isTopRanked: false, isStronglyRecommended: false };
    if (r === "throw") throw new Error("boom");
    if (r === "fail" || r === undefined) return null;
    if (r === "invalid") return { ...head, listRank: null, listRankValid: false };
    if (r === "missing") return head;
    return { ...head, listRank: r, listRankValid: true };
  }) as ClassifyFn;
  return { fn, calls, maxInFlight: () => maxInFlight };
}

beforeEach(() => _clearListRankCache());

describe("소개 순서 재판정 — 같은 응답은 한 번 · 상한 · 실패는 남김", () => {
  it("배치 안 같은 응답은 1회만 부르고 결과를 요청 순서대로 돌려준다", async () => {
    const c = fakeClassifier({ [A]: 4, [B]: 2, [C]: null });
    const { outcomes, stats } = await resolveListRanks([req(A), req(B), req(A), req(C)], { budget: null, classify: c.fn });
    expect(c.calls.map((x) => x.answerText)).toEqual([A, B, C]);
    expect(c.calls[0].brandName).toBe("매직바디");
    expect(c.calls[0].brandAliases).toEqual(["국제재활필라테스협회", "magicbody"]);
    expect(outcomes).toEqual([
      { status: "ok", listRank: 4, fromCache: false },
      { status: "ok", listRank: 2, fromCache: false },
      { status: "ok", listRank: 4, fromCache: false },
      { status: "ok", listRank: null, fromCache: false },
    ]);
    expect(stats).toEqual({ needed: 4, cacheHits: 0, calls: 3, failed: 0, notVisible: 0, overLimit: 0, distribution: { "4+": 2, "2": 1, null: 1 } });
  });

  it("성공한 판정은 다음 호출에서 다시 쓰고(호출 0회), 실패는 남기지 않아 다시 부른다", async () => {
    const c = fakeClassifier({ [A]: 1, [B]: "fail" });
    await resolveListRanks([req(A), req(B)], { budget: null, classify: c.fn });
    const second = await resolveListRanks([req(A), req(B)], { budget: null, classify: c.fn });
    expect(c.calls.map((x) => x.answerText)).toEqual([A, B, B]);
    expect(second.outcomes).toEqual([{ status: "ok", listRank: 1, fromCache: true }, { status: "failed" }]);
    expect(second.stats).toMatchObject({ cacheHits: 1, calls: 1, failed: 1 });
  });

  it("순서 필드가 형식이 잘못됐거나 없는 응답은 정상 null 과 달리 실패 — 메모리에 남기지 않는다(검수 2번)", async () => {
    const c = fakeClassifier({ [A]: "invalid", [B]: "missing", [C]: null });
    const r = await resolveListRanks([req(A), req(B), req(C)], { budget: null, classify: c.fn });
    expect(r.outcomes).toEqual([{ status: "failed" }, { status: "failed" }, { status: "ok", listRank: null, fromCache: false }]);
    expect(r.stats).toMatchObject({ calls: 3, failed: 2, distribution: { null: 1 } });
    const again = await resolveListRanks([req(A), req(B)], { budget: null, classify: c.fn });
    expect(again.stats).toMatchObject({ cacheHits: 0, calls: 2, failed: 2 });
  });

  it("보낼 본문 상한 안에 브랜드가 없으면 부르지 않고 본문밖으로 남긴다 — 상한도 쓰지 않는다(검수 3번)", async () => {
    const far = "가".repeat(9000) + " 매직바디 과정을 운영합니다.";
    const noBrand = "이 답변에는 대상 브랜드 이름이 전혀 나오지 않습니다. 다른 기관만 소개합니다.";
    const near = "가".repeat(4390) + " 매직바디 과정을 운영합니다." + "나".repeat(500);
    const c = fakeClassifier({ [near]: 4 });
    const r = await resolveListRanks([req(far), req(noBrand), req(near)], { budget: 1, classify: c.fn });
    expect(c.calls.map((x) => x.answerText)).toEqual([near]);
    expect(r.outcomes).toEqual([{ status: "not-visible" }, { status: "not-visible" }, { status: "ok", listRank: 4, fromCache: false }]);
    expect(r.stats).toMatchObject({ calls: 1, notVisible: 2, overLimit: 0, failed: 0 });
  });

  it("상한은 실제 호출 수 — 먼저 온 응답부터 부르고 나머지는 상한 초과 · 상한 0 이면 한 번도 안 부른다", async () => {
    const c = fakeClassifier({ [A]: 1, [B]: 5, [C]: 2 });
    const r = await resolveListRanks([req(A), req(A), req(B), req(C)], { budget: 2, classify: c.fn });
    expect(c.calls.map((x) => x.answerText)).toEqual([A, B]);
    expect(r.outcomes.map((o) => o.status)).toEqual(["ok", "ok", "ok", "over-limit"]);
    expect(r.stats).toMatchObject({ calls: 2, overLimit: 1 });
    const c0 = fakeClassifier({ [C]: 2 });
    const r0 = await resolveListRanks([req(C)], { budget: 0, classify: c0.fn });
    expect(c0.calls).toHaveLength(0);
    expect(r0.outcomes).toEqual([{ status: "over-limit" }]);
  });

  it("분류기가 예외를 던져도 그 응답만 실패로 처리한다", async () => {
    const c = fakeClassifier({ [A]: "throw", [B]: 3 });
    const r = await resolveListRanks([req(A), req(B)], { budget: null, classify: c.fn });
    expect(r.outcomes).toEqual([{ status: "failed" }, { status: "ok", listRank: 3, fromCache: false }]);
  });

  it("동시 호출 수를 지킨다", async () => {
    const ranks: Record<string, Rank> = {};
    for (let i = 0; i < 10; i += 1) ranks[ans(`R${i}`)] = 1;
    const c = fakeClassifier(ranks, 5);
    await resolveListRanks(Object.keys(ranks).map((a) => req(a)), { budget: null, concurrency: 3, classify: c.fn });
    expect(c.calls).toHaveLength(10);
    expect(c.maxInFlight()).toBeLessThanOrEqual(3);
  });

  it("키는 브랜드 용어까지 본다 · 분포 칸은 4 이상을 한 칸으로", () => {
    expect(listRankCacheKey(req(A))).toBe(listRankCacheKey(req(A)));
    expect(listRankCacheKey(req(A))).not.toBe(listRankCacheKey(req(A, ["다른브랜드"])));
    expect([null, 1, 3, 4, 11].map(listRankBucket)).toEqual(["null", "1", "3", "4+", "4+"]);
  });
});
