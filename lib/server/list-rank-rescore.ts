/**
 * 재산출용 소개 순서(listRank) 판정 — 감성 분류기를 다시 불러 순서만 받는다.
 *
 * 저장된 행에는 소개 순서가 없다(v19a 이전 수집은 판정하지 않았다). 재산출 잡 v19 가 중립 본문
 * 언급 행(v18 점수 70)의 70/60 를 정하려면 분류기를 다시 불러야 하는데, 이건 비용이 드는 외부 호출이다.
 * 그래서 이 모듈이 세 가지를 맡는다.
 *   1. 같은 응답은 한 번만 판정한다 — 배치 안 중복은 묶고, 앞 배치·앞 실행에서 판정한 결과는
 *      프로세스 메모리에 남겨 다시 쓴다(성공만 남긴다. 실패는 다음 sweep 에서 다시 시도된다).
 *   2. 호출 상한(budget)을 지킨다 — 상한을 넘는 행은 부르지 않고 "상한 초과"로 돌려준다.
 *   3. 동시 호출 수를 제한한다(분류기 타임아웃 8초 × 배치 크기로 요청이 끝없이 길어지지 않게).
 *
 * 분류기가 함께 돌려주는 감성·1순위 판정은 쓰지 않는다 — 재산출은 저장된 감성을 그대로 둔다.
 *
 * 실패로 다루는 경우(적용하지 않고 소스 버전 그대로 남긴다 — 다음 sweep 에서 다시 대상이 된다):
 *   - 분류기 실패(타임아웃·HTTP 오류·응답 해석 실패)
 *   - 소개 순서 필드가 없거나 형식이 잘못된 응답(listRankValid=false) — 정상 null(단독 소개)과 구분한다
 *   - 분류기에 보낼 본문 안에 브랜드가 없음(응답 앞부분 상한 밖에 처음 나온다) — 이건 부르지도 않는다
 */

import { createHash } from "crypto";
import { classifySentiment } from "@/lib/server/llm-sentiment";
import { SENTIMENT_SYSTEM_PROMPT, buildSentimentPrompts } from "@/lib/server/llm-sentiment-prompt.mjs";

export type ListRankRequest = {
  /** 응답 본문(저장 원문). */
  answerText: string;
  /** 워크스페이스 브랜드 용어 — 첫 값이 본명, 나머지가 별칭(수집 경로와 같은 순서). */
  brandTerms: readonly string[];
};

export type ListRankOutcome =
  | { status: "ok"; listRank: number | null; fromCache: boolean }
  | { status: "failed" }
  | { status: "not-visible" }
  | { status: "over-limit" };

export type ListRankStats = {
  /** 소개 순서가 필요했던 요청(행) 수. */
  needed: number;
  /** 그중 메모리에 남은 앞선 판정으로 처리한 행 수(호출 없음). */
  cacheHits: number;
  /** 실제로 분류기를 부른 횟수(같은 응답은 1회). */
  calls: number;
  /** 분류기가 실패한 행 수(타임아웃·HTTP 오류·응답 해석 실패·소개 순서 형식 오류). */
  failed: number;
  /** 분류기에 보낼 본문 안에 브랜드가 없어 부르지 않은 행 수(판정 불가 — 실패와 같이 남긴다). */
  notVisible: number;
  /** 호출 상한을 넘어 부르지 않은 행 수. */
  overLimit: number;
  /** 판정된 소개 순서 분포 — 키는 "null"·"1"·"2"·"3"·"4+". 행 단위. */
  distribution: Record<string, number>;
};

export type ClassifyFn = typeof classifySentiment;

/** 메모리에 남기는 판정 최대 개수 — 넘으면 가장 오래된 것부터 버린다. 값 하나는 수십 바이트다. */
const CACHE_MAX_ENTRIES = 50_000;
/** 기본 동시 호출 수. */
const DEFAULT_CONCURRENCY = 4;

const cache = new Map<string, number | null>();

/** 지시문 지문 — 지시문이 바뀌면 키가 달라져 예전 판정을 다시 쓰지 않는다. */
const PROMPT_FINGERPRINT = createHash("sha256").update(SENTIMENT_SYSTEM_PROMPT).digest("hex").slice(0, 12);

/** 같은 지시문 · 같은 브랜드 용어 · 같은 응답이면 같은 키. */
export function listRankCacheKey(req: ListRankRequest): string {
  return createHash("sha256")
    .update(JSON.stringify([PROMPT_FINGERPRINT, [...req.brandTerms], req.answerText]))
    .digest("hex");
}

/** 시험 전용 — 메모리 판정을 비운다. */
export function _clearListRankCache(): void {
  cache.clear();
}

function remember(key: string, value: number | null): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 분포 키 — 4 이상은 한 칸으로 묶는다(v19a 의 기준 순위가 4). */
export function listRankBucket(listRank: number | null): string {
  if (listRank === null) return "null";
  return listRank >= 4 ? "4+" : String(listRank);
}

/**
 * 요청 목록 → 요청마다 판정 결과(같은 순서) + 집계.
 *
 * budget 은 이번 호출에서 허용하는 **실제 분류기 호출 수**다(메모리 재사용은 세지 않는다).
 * null 이면 상한 없음. 상한 안에서는 요청 순서대로(먼저 온 응답부터) 부른다.
 */
export async function resolveListRanks(
  requests: readonly ListRankRequest[],
  opts: { budget: number | null; concurrency?: number; classify?: ClassifyFn },
): Promise<{ outcomes: ListRankOutcome[]; stats: ListRankStats }> {
  const classify = opts.classify ?? classifySentiment;
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);

  const keys = requests.map((r) => listRankCacheKey(r));
  const outcomes: ListRankOutcome[] = new Array(requests.length);
  const stats: ListRankStats = {
    needed: requests.length,
    cacheHits: 0,
    calls: 0,
    failed: 0,
    notVisible: 0,
    overLimit: 0,
    distribution: {},
  };

  // 메모리에 있는 판정은 바로 쓰고, 없는 것만 응답 단위로 묶는다(첫 등장 순서 유지).
  const pendingByKey = new Map<string, number[]>();
  keys.forEach((key, i) => {
    if (cache.has(key)) {
      outcomes[i] = { status: "ok", listRank: cache.get(key) ?? null, fromCache: true };
      stats.cacheHits += 1;
      return;
    }
    const list = pendingByKey.get(key);
    if (list) list.push(i);
    else pendingByKey.set(key, [i]);
  });

  // 분류기에 보낼 본문에 브랜드가 없으면 순서를 판정할 수 없다 — 부르지 않고(상한도 쓰지 않고) 남긴다.
  for (const [key, indexes] of [...pendingByKey.entries()]) {
    const req = requests[indexes[0]];
    const prompts = buildSentimentPrompts({
      answerText: req.answerText,
      brandName: req.brandTerms[0] ?? "",
      brandAliases: req.brandTerms.slice(1),
    });
    if (prompts && prompts.brandVisible) continue;
    for (const i of indexes) outcomes[i] = { status: "not-visible" };
    pendingByKey.delete(key);
  }

  const uniqueKeys = [...pendingByKey.keys()];
  const allowed = opts.budget === null ? uniqueKeys.length : Math.max(0, Math.min(opts.budget, uniqueKeys.length));
  const toCall = uniqueKeys.slice(0, allowed);
  for (const key of uniqueKeys.slice(allowed)) {
    for (const i of pendingByKey.get(key) ?? []) outcomes[i] = { status: "over-limit" };
  }

  let next = 0;
  const worker = async () => {
    while (next < toCall.length) {
      const key = toCall[next];
      next += 1;
      const indexes = pendingByKey.get(key) ?? [];
      const req = requests[indexes[0]];
      stats.calls += 1;
      let result: Awaited<ReturnType<ClassifyFn>> = null;
      try {
        result = await classify({
          answerText: req.answerText,
          brandName: req.brandTerms[0] ?? "",
          brandAliases: req.brandTerms.slice(1),
        });
      } catch {
        // classifySentiment 는 실패를 null 로 돌려주지만, 대역·향후 변경이 던져도 배치 전체를 깨지 않는다.
        result = null;
      }
      // 순서 필드가 없거나 형식이 잘못된 응답은 정상 null(단독 소개)과 다르다 — 실패로 남긴다.
      if (result === null || result.listRankValid === false || result.listRank === undefined) {
        for (const i of indexes) outcomes[i] = { status: "failed" };
        continue;
      }
      const listRank = result.listRank;
      remember(key, listRank);
      for (const i of indexes) outcomes[i] = { status: "ok", listRank, fromCache: false };
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, toCall.length) }, () => worker()));

  for (const o of outcomes) {
    if (o.status === "failed") stats.failed += 1;
    else if (o.status === "not-visible") stats.notVisible += 1;
    else if (o.status === "over-limit") stats.overLimit += 1;
    else {
      const b = listRankBucket(o.listRank);
      stats.distribution[b] = (stats.distribution[b] ?? 0) + 1;
    }
  }
  return { outcomes, stats };
}
