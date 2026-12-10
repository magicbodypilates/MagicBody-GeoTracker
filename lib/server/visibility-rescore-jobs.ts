/**
 * 기간별 점수 룰 세트 재산출 잡 정의. 대상 범위·소스 버전·목표 세트는 코드 상수로
 * 고정하며 요청으로 변경할 수 없다.
 *
 * 요청 body 는 잡 id 만 고른다. from/to/provider/version 을 요청으로 받는 순간
 * "이 구간은 물리적으로 대상 밖" 이라는 보장이 코드가 아니라 문서상 약속으로 격하된다.
 *
 * 순수 상수 + 순수 함수. DB 무의존.
 */

import { createHash } from "crypto";
import { SCORE_SETS, type ScoreSetId } from "@/lib/server/visibility-score-sets";

/** 운영/비운영 워크스페이스 구분 — UUID 를 코드에 두지 않고 is_production 으로 판정한다. */
export type WorkspaceScope = "production" | "non-production";

export type RescoreJobId = "v11" | "v12" | "v12t" | "v13" | "v14" | "v15" | "v16" | "v17" | "v18" | "v19";

export type RescoreJob = {
  /** 대상 창 시작(inclusive · timestamptz 비교) */
  fromUtc: string;
  /** 대상 창 끝(exclusive). null = 상한 없음 */
  toUtc: string | null;
  /** null = 전체 provider */
  providers: readonly string[] | null;
  /** 이 score_version 을 가진 행만 처리 */
  sourceVersions: readonly number[];
  /** 교차 재현 진단에 쓰는 소스 세트 후보 */
  diagnosticSets: readonly ScoreSetId[];
  /** 처리 후 기록할 score_version */
  targetVersion: number;
  /** 목표 배점 세트 */
  targetSet: ScoreSetId;
  /** true = 브랜드 명이 포함된 질의는 대상에서 제외 */
  informationalOnly: boolean;
  /** 서버 계산 경로(자동 수집)만 대상 — 리터럴 true 고정 */
  autoOnly: true;
  workspaceScope: WorkspaceScope;
  /**
   * true 면 목표 점수 계산에 **새 판정**(소유 유튜브 인용을 hasCitationOnly 에 접는다)을
   * 적용한다 — 계획 v2 §3-3·D0. **선택 필드로 둔다** — jobHash 는 `job` 객체 전체를
   * 해시하므로, 이미 운영에 적용된 잡(v11·v13)의 정의에 필드 하나만 추가해도 그 잡의
   * jobHash 가 바뀌어 과거 manifest 가 rollback·reconcile 에서 거부된다("지문 고정 앵커"
   * 테스트가 바로 이 드리프트를 잡기 위해 있다). 그래서 v11~v14 는 손대지 않고 생략하며,
   * 생략(undefined)은 false 와 동일하게 취급한다(옛 판정) — v15 만 명시적으로 true.
   */
  applyOwnedCitationJudgment?: boolean;
  /**
   * true 면 reproBase·targetBase **둘 다** 저장 행의 증거 컬럼(citedOwnedVideoIds·
   * citedPressDomains·citedSocialDomains)에서 직접 읽어 만든다 — deriveRowInputs(옛 판정)도
   * deriveNewJudgmentRowInputs(citations·소유 목록에서 새로 판정)도 쓰지 않는다.
   *
   * 왜 필요한가 — v16 의 소스 버전(15)은 이미 "소유 유튜브 인용을 hasCitationOnly 에 접는"
   * 새 판정으로 계산된 행이다. 그 판정을 다시 재현하려면 v15 채점 시점의 소유 영상 목록이
   * 필요한데, 그 목록은 주기적으로 바뀐다(brand_youtube_videos, 주 2회 동기화) — 지금
   * 목록으로 다시 판정하면 그때와 달라질 수 있다(위험 ⓔ). 채점 시점에 이미 저장해 둔 증거
   * 컬럼을 그대로 읽으면 목록이 바뀌어도 "그때 무엇으로 판정했는가"가 보존된다.
   *
   * **선택 필드로 둔다** — v11~v15 는 이 필드 자체를 생략해(undefined) jobHash 가 흔들리지
   * 않는다(applyOwnedCitationJudgment 와 동일한 이유). v16 만 명시적으로 true.
   *
   * v17(2026-09-24 언론 배점 인상)도 같은 이유로 true 를 쓴다 — v17 의 소스 버전(16)도
   * 이미 저장된 증거 컬럼을 그대로 읽는 편이 안전하다(v16 과 동일한 위험 ⓔ 회피 논리).
   * v17 은 신설 잡이라 이 필드를 켜도 다른 잡의 jobHash 가 흔들릴 위험 자체가 없다.
   */
  reproFromStoredEvidence?: boolean;
  /**
   * 소스 버전이 여럿이고 버전마다 판정 경로가 다른 잡(v18)용 — 여기 든 소스 버전의 행만
   * reproFromStoredEvidence 와 같은 경로(저장 증거 컬럼)로 재현·목표 입력을 만들고, 나머지
   * 소스 버전은 옛 판정(deriveRowInputs)으로 만든다. 행의 score_version 으로 고른다.
   * 선택 필드 — 기존 잡(v11~v17)에는 넣지 않아 jobHash 가 흔들리지 않는다.
   */
  storedEvidenceVersions?: readonly number[];
  /**
   * 소스 버전은 하나인데 그 점수를 만든 판정 경로가 행의 **생성 시각**으로 갈리는 잡(v19)용 —
   * 이 시각 이후(같거나 늦은) 행은 저장 증거 경로, 이전 행은 옛 판정(deriveRowInputs) 경로로
   * 재현·목표 입력을 만든다. 행의 created_at 으로 고른다.
   * 선택 필드 — 기존 잡(v11~v18)에는 넣지 않아 jobHash 가 흔들리지 않는다.
   */
  storedEvidenceFromUtc?: string;
  /**
   * 소개 순서(listRank)로 점수가 갈리는 목표 세트(v19a~)에서 순서를 적용하는 첫 시각(v19). 이보다 이른
   * 행은 순서를 보지 않는다 — 분류기를 부르지 않고 순서를 모를 때 값(중립 70)으로 계산한다.
   * 선택 필드 — 기존 잡(v11~v18)에는 넣지 않아 jobHash 가 흔들리지 않는다.
   */
  listRankFromUtc?: string;
};

const DIAGNOSTIC_SETS: readonly ScoreSetId[] = ["legacy8", "full10"];

export const RESCORE_JOBS: Record<RescoreJobId, RescoreJob> = {
  /**
   * 과거 실행 원장의 대조·원복에 필요하므로 정의를 남긴다. 이 잡으로 만들어진 manifest 는
   * 이 정의가 그대로 있어야 rollback·reconcile 이 지문을 맞출 수 있다.
   */
  v11: {
    fromUtc: "2026-06-25T15:00:00.000Z",
    toUtc: "2026-07-31T15:00:00.000Z",
    providers: ["google_ai"],
    sourceVersions: [8, 10],
    diagnosticSets: DIAGNOSTIC_SETS,
    targetVersion: 11,
    targetSet: "low60",
    informationalOnly: true,
    autoOnly: true,
    workspaceScope: "production",
  },
  v12: {
    fromUtc: "2026-08-11T15:00:00.000Z",
    toUtc: null,
    providers: null,
    sourceVersions: [10],
    diagnosticSets: DIAGNOSTIC_SETS,
    targetVersion: 12,
    targetSet: "v12b",
    informationalOnly: false,
    autoOnly: true,
    workspaceScope: "production",
  },
  /** 카나리 전용 — 비운영 워크스페이스에서 적용·원복 경로를 실제로 돌려보기 위한 잡. */
  v12t: {
    fromUtc: "2026-08-11T15:00:00.000Z",
    toUtc: null,
    providers: null,
    sourceVersions: [10],
    diagnosticSets: DIAGNOSTIC_SETS,
    targetVersion: 12,
    targetSet: "v12b",
    informationalOnly: false,
    autoOnly: true,
    workspaceScope: "non-production",
  },
  /**
   * v11 과 대상 창·provider·소스 버전이 완전히 동일하고 목표(버전·세트)만 다른 잡.
   * 대상 정의를 v11 에서 복사해 두 잡이 같은 구간을 가리킨다는 사실을 테스트가 고정한다.
   */
  v13: {
    fromUtc: "2026-06-25T15:00:00.000Z",
    toUtc: "2026-07-31T15:00:00.000Z",
    providers: ["google_ai"],
    sourceVersions: [8, 10],
    diagnosticSets: DIAGNOSTIC_SETS,
    targetVersion: 13,
    targetSet: "full83",
    informationalOnly: true,
    autoOnly: true,
    workspaceScope: "production",
  },
  /**
   * v12 가 이미 12 로 올려 둔 행 중 **대상 창 안의 행만** 받아 v14a 세트로 다시 계산한다.
   * 대상 창은 v12 보다 좁다(v12 는 KST 8/12~, 이 잡은 KST 8/24~). 그 사이 구간은 12 로 남는다.
   * 소스 버전 12 의 재현 세트(v12b)는 REPRO_SET_BY_VERSION 에 등록돼 있어야 한다.
   *
   * ⚠️ diagnosticSets 가 빈 목록인 이유 — 소스 버전이 12 하나뿐이고, score_version 12 를
   *    쓴 경로(수집 · v12 재산출)는 둘 다 v12b 세트다. 즉 선언 세트가 곧 유일한 후보라
   *    교차 진단이 잡아낼 "다른 룰이 만든 점수" 자체가 존재하지 않는다. 반면 legacy8·full10
   *    을 진단 세트로 넣으면 우연히 같은 합이 나오는 조합(예: 저장 64 = v12b 50+14 =
   *    full10 30+18+16)에서 cross-set-ambiguous 가 나 그 행이 조용히 skip 된다. 재현 자체가
   *    안 되는 행은 여전히 no-candidate 로 걸러지므로 안전망은 유지된다.
   *    (visibility-rescore-anomaly-space.test.ts 가 이 두 성질을 전수로 고정한다.)
   */
  v14: {
    // KST 2026-08-24 00:00 이후만 대상. 그 이전(8/12~8/23)은 기존 세트 결과를 유지한다.
    fromUtc: "2026-08-23T15:00:00.000Z",
    toUtc: null,
    providers: null,
    sourceVersions: [12],
    diagnosticSets: [],
    targetVersion: 14,
    targetSet: "v14a",
    informationalOnly: false,
    autoOnly: true,
    workspaceScope: "production",
  },
  /**
   * 계획 v2 §5 Step 6·D7·D8′. v14 가 이미 14 로 올려 둔 행 중 **2026-09-21(KST) 이후**만
   * 받아 v15a 로 다시 계산한다. 6~8월 초 레거시 구간(다른 세트)은 부록 E 로 분리해 이번
   * 잡 대상이 아니다.
   *
   * ⛔ 2026-09-23 개정 — 대상 창 하한을 v14 와 공유하지 않는다. 애초 설계는 "v14a 가 적용된
   *    구간 전체"(v14 와 완전히 같은 하한, KST 8/24)를 대상으로 삼았지만, 과거 구간에 새
   *    판정(소유 유튜브 인용)을 소급 적용하지 않기로 결정했다. 8/24~9/20 사이 행은
   *    score_version 14(v14a)로 그대로 남고, v15 잡의 대상에서 조용히 빠진다(잡 정의가
   *    시간으로 걸러내므로 별도 예외 처리가 필요 없다).
   *
   * applyOwnedCitationJudgment: true — 이 잡의 targetBase 만 소유 유튜브 인용을
   * hasCitationOnly 에 접은 새 판정으로 계산한다(reproBase 는 항상 옛 판정 그대로).
   *
   * ⚠️ diagnosticSets 가 빈 목록인 이유는 v14 와 같다 — 소스 버전이 14 하나뿐이고,
   *    score_version 14 를 쓴 경로(수집 · v14 재산출)는 둘 다 v14a 세트라 선언 세트가 곧
   *    유일한 후보다. legacy8·full10 을 진단에 넣으면 우연히 합이 같은 조합에서
   *    cross-set-ambiguous 오탐이 난다(v14 주석과 동일 근거).
   */
  v15: {
    // KST 2026-09-21 00:00 이후만 대상 — 그 이전(v14a 적용 구간 전체 포함)은 손대지 않는다.
    fromUtc: "2026-09-20T15:00:00.000Z",
    toUtc: null,
    providers: null,
    sourceVersions: [14],
    diagnosticSets: [],
    targetVersion: 15,
    targetSet: "v15a",
    informationalOnly: false,
    autoOnly: true,
    workspaceScope: "production",
    applyOwnedCitationJudgment: true,
  },
  /**
   * 2026-09-23 제3자 인용 판정 재설계 — 사장님이 언론·블로그·소셜 배점을 확정(v16a: 35/35)
   * 하면서 신설. v15 가 이미 15 로 올려 둔 행(대상 창은 v15 와 완전히 동일 — 이미 버전 15인
   * 행은 정의상 그 창 안에 있다)을 v16a 로 다시 계산한다. v15a·버전 15 는 그대로 둔다.
   *
   * reproFromStoredEvidence: true — reproBase·targetBase 둘 다 저장된 증거 컬럼에서 읽는다
   * (위 RescoreJob 타입 주석 참조). applyOwnedCitationJudgment 는 쓰지 않는다 — 이 잡은
   * deriveNewJudgmentRowInputs(소유 영상 목록을 다시 조회하는 경로) 자체를 타지 않는다.
   *
   * diagnosticSets 가 빈 목록인 이유는 v14·v15 와 같다 — 소스 버전 15 를 만든 경로는 v15
   * 잡 하나뿐이라 선언 세트(v15a)가 곧 유일한 후보다.
   */
  v16: {
    // v15 와 완전히 같은 창 — 이미 버전 15로 올라간 행은 전부 이 창 안에 있다.
    fromUtc: "2026-09-20T15:00:00.000Z",
    toUtc: null,
    providers: null,
    sourceVersions: [15],
    diagnosticSets: [],
    targetVersion: 16,
    targetSet: "v16a",
    informationalOnly: false,
    autoOnly: true,
    workspaceScope: "production",
    reproFromStoredEvidence: true,
  },
  /**
   * 2026-09-24 언론 게재 배점 인상(사장님 지시: 35 → 45. 블로그·소셜 추천은 그대로 35).
   * v16 이 이미 16 으로 올려 둔 행(대상 창은 v15·v16 과 완전히 동일 — 이미 버전 16인 행은
   * 정의상 그 창 안에 있다)을 v17a 로 다시 계산한다. v16a·버전 16 은 그대로 둔다.
   *
   * reproFromStoredEvidence: true — v16 과 같은 이유로 reproBase·targetBase 둘 다 저장된
   * 증거 컬럼에서 읽는다(deriveStoredEvidenceRowInputs 재사용 — v17 소스 행은 이미 v16
   * 잡이 새 판정으로 채점해 뒀으므로 옛 판정(deriveRowInputs)도 citations 재판정
   * (deriveNewJudgmentRowInputs)도 맞지 않는다).
   *
   * diagnosticSets 가 빈 목록인 이유는 v14~v16 과 같다 — 소스 버전 16 을 만든 경로는 v16
   * 잡 하나뿐이라 선언 세트(v16a)가 곧 유일한 후보다.
   */
  v17: {
    // v15·v16 과 완전히 같은 창 — 이미 버전 16으로 올라간 행은 전부 이 창 안에 있다.
    fromUtc: "2026-09-20T15:00:00.000Z",
    toUtc: null,
    providers: null,
    sourceVersions: [16],
    diagnosticSets: [],
    targetVersion: 17,
    targetSet: "v17a",
    informationalOnly: false,
    autoOnly: true,
    workspaceScope: "production",
    reproFromStoredEvidence: true,
  },
  /**
   * 2026-11-19 사장님 결정(A안) — 일반 질의에서 링크·채널 이름·출처 칩·영상 카드뿐인 언급을
   * 「인용」으로 보고, 본문 언급은 고정 단계값(1순위 95 / 긍정 85 / 중립 70 / 부정 30 — 완화안)으로
   * 다시 매긴다(세트 v18a). KST 2026-08-01 부터, 브랜드명 질문은 제외(그 점수는 안 바꾼다).
   *
   * 소스 버전이 넷이고 버전마다 그 점수를 만든 판정이 다르다 — 그래서 잡을 나누지 않고
   * 행 단위로 고른다(storedEvidenceVersions):
   *   10·12·14 — 옛 판정(소유 유튜브·제3자 인용을 보지 않음)으로 수집·재산출된 행.
   *              deriveRowInputs 로 재현하고, 목표도 같은 판정에 본문 언급 수만 더해 계산한다
   *              (2026-09-23 결정 — 과거 구간에 새 인용 판정을 소급하지 않는다).
   *   17       — 새 판정으로 저장된 행(v17 재산출·v17a 수집). 저장 증거 컬럼으로 재현·목표.
   *
   * diagnosticSets 가 빈 목록인 이유 — 각 소스 버전을 만든 세트는 하나뿐이고(10=full10 ·
   * 12=v12b · 14=v14a · 17=v17a), legacy8·full10 을 진단에 넣으면 우연히 합이 같은 조합에서
   * cross-set-ambiguous 오탐이 난다(v14 주석과 같은 근거).
   */
  v18: {
    // KST 2026-08-01 00:00 이후 — v11·v13 창(~KST 7/31) 바로 다음부터 상한 없음.
    fromUtc: "2026-07-31T15:00:00.000Z",
    toUtc: null,
    providers: null,
    sourceVersions: [10, 12, 14, 17],
    diagnosticSets: [],
    targetVersion: 18,
    targetSet: "v18a",
    informationalOnly: true,
    autoOnly: true,
    workspaceScope: "production",
    storedEvidenceVersions: [17],
  },
  /**
   * 2026-12-10 사장님 결정 — 일반 질의 배점 v19a: 중립 소개가 매직바디가 든 묶음 안에서 4번째
   * 이하면 70 → 60, 본문 URL·출처 인용·링크만 35 → 20(언론 40·블로그·소셜 30·1순위 95·긍정 85·
   * 부정 30 은 그대로). 범위는 v18 과 같다(KST 8/1 부터, 브랜드명 질문 제외).
   *
   * 소스 버전은 18 하나지만 그 점수를 만든 판정 경로가 둘이다 — v18 잡이 행의 옛 버전으로 골랐다:
   *   KST 9/21 이전 행(옛 버전 10·12·14) — 옛 판정(소유 유튜브·제3자 인용을 보지 않음)으로 매겼다.
   *   KST 9/21 이후 행(옛 버전 17 · v18a 수집) — 저장 증거 컬럼으로 매겼다.
   * DB 에는 행의 옛 버전이 남아 있지 않으므로 v15 잡 창 시작(= 새 판정이 처음 적용된 시각)으로
   * 같은 경계를 다시 긋는다(storedEvidenceFromUtc). 9/21 이전 행에 저장 증거 경로를 쓰면 비어 있던
   * 블로그·소셜 증거가 인용 목록에서 새로 판정돼 2026-09-23 결정(과거 구간 소급 금지)이 깨진다.
   *
   * 중립 본문 언급 행의 70/60 는 소개 순서(listRank)가 있어야 정해진다 — 저장 행에는 없으므로
   * 라우트가 그 행만 감성 분류기를 다시 불러 순서를 받는다(list-rank-rescore.ts). 1순위·긍정·부정·
   * 본문 언급 없는 행은 부르지 않는다. 분류기 실패 행은 적용하지 않고 버전 18 로 남는다.
   *
   * diagnosticSets 가 빈 목록인 이유 — 버전 18 을 만든 세트는 v18a 하나뿐이다(v18 주석과 같은 근거).
   */
  v19: {
    // KST 2026-08-01 00:00 이후 — v18 창과 같다. 상한 없음.
    fromUtc: "2026-07-31T15:00:00.000Z",
    toUtc: null,
    providers: null,
    sourceVersions: [18],
    diagnosticSets: [],
    targetVersion: 19,
    targetSet: "v19a",
    informationalOnly: true,
    autoOnly: true,
    workspaceScope: "production",
    // v15 잡 창 시작(KST 2026-09-21 00:00)과 같은 값 — visibility-rescore-jobs.test.ts 가 고정한다.
    storedEvidenceFromUtc: "2026-09-20T15:00:00.000Z",
    // 「중립 4번째 이하 60」은 KST 2026-11-02 00:00 이후 행에만(사장님 최종 결정). 그 전 중립 70 은 그대로 두고 버전만 19.
    listRankFromUtc: "2026-11-01T15:00:00.000Z",
  },
};

export const RESCORE_JOB_IDS = Object.keys(RESCORE_JOBS) as RescoreJobId[];

/**
 * 잡 id 판정.
 *
 * `in` 연산자는 프로토타입 체인까지 참으로 보기 때문에 `toString`·`constructor`·`__proto__`
 * 같은 값이 통과한다. 이 검사는 "요청은 선언된 잡만 고른다" 는 불변식을 지키는 유일한
 * 관문이므로 **선언된 키 목록과의 정확한 일치**로만 판정한다.
 */
export function isRescoreJobId(value: unknown): value is RescoreJobId {
  return typeof value === "string" && (RESCORE_JOB_IDS as readonly string[]).includes(value);
}

/**
 * 행의 선언 버전(score_version) → 그 점수를 만든 룰 세트.
 * 여기에 없는 버전은 재산출 대상이 될 수 없다(잡의 sourceVersions 가 이 범위 안이어야 한다).
 *
 * ⛔ D0-b(계획 v2 §3-2) — 14 를 여기 등록하지 않으면 `v15`(sourceVersions: [14])를 정의하는
 * 순간 jobHash 가 "재현 세트가 없는 소스 버전" 예외를 던져 잡 목록을 읽는 모든 경로(meta·
 * preflight·sweep)가 깨진다. 등록해도 예외를 피하면 전 행이 unmapped-version 이 된다.
 * 같은 이유로 15 도 등록한다 — v16(sourceVersions: [15])이 같은 D0-b 함정에 걸린다.
 * 같은 이유로 16 도 등록한다(2026-09-24) — v17(sourceVersions: [16])이 같은 함정에 걸린다.
 * 같은 이유로 17 도 등록한다(2026-11-19) — v18(sourceVersions: [10, 12, 14, 17]).
 * 같은 이유로 18 도 등록한다(2026-12-10) — v19(sourceVersions: [18]).
 */
export const REPRO_SET_BY_VERSION: Readonly<Record<number, ScoreSetId>> = {
  8: "legacy8",
  10: "full10",
  12: "v12b",
  14: "v14a",
  15: "v15a",
  16: "v16a",
  17: "v17a",
  18: "v18a",
};

export function reproSetForVersion(version: number): ScoreSetId | null {
  return REPRO_SET_BY_VERSION[version] ?? null;
}

/**
 * 이 잡 **뒤로** 이어지는 잡 체인 — "뒤 버전 → 그 버전에 이르는 잡 경로들" (Codex 1차 C3 · 2차 N2).
 *
 * 체인은 잡 정의에서 유도한다 — 같은 workspaceScope 의 잡 중 소스 버전에 지금 버전이 든 잡의
 * 목표 버전을 따라간다. 예: v15(14→15) 뒤 경로는 16 ← [v16], 17 ← [v16, v17].
 * v12(10→12) 뒤 경로는 14 ← [v14], 15 ← [v14, v15], 16 ← [v14, v15, v16], 17 ← [v14, v15, v16, v17].
 *
 * preflight 는 창 안의 행이 뒤 버전 v 를 가졌을 때, 그 행이 **v 에 이르는 경로의 모든 잡의 선택
 * 조건**(날짜 창 · 공급자 · 자동 여부 · 일반 검색 여부)을 만족해야만 "이미 앞으로 간 정상 행"으로
 * 인정한다(visibility-rescore-selector.ts matchesJobSelection). 버전만 보면 v12 창의 8월 15일 행에
 * 14～17 이 있어도(실제 잡 경로로는 만들 수 없는 값) 통과해 버린다(2차 N2).
 * ⚠️ 지문(jobHash)과 무관하다 — 잡 정의를 바꾸지 않고 preflight 판정에만 쓴다.
 */
export function downstreamJobPaths(jobId: RescoreJobId): Map<number, RescoreJobId[][]> {
  const job = RESCORE_JOBS[jobId];
  const paths = new Map<number, RescoreJobId[][]>();
  const walk = (version: number, path: RescoreJobId[]) => {
    for (const id of RESCORE_JOB_IDS) {
      const next = RESCORE_JOBS[id];
      if (id === jobId || path.includes(id)) continue; // 자기 자신·순환 방지
      if (next.workspaceScope !== job.workspaceScope) continue;
      if (!next.sourceVersions.includes(version)) continue;
      const nextPath = [...path, id];
      const list = paths.get(next.targetVersion) ?? [];
      list.push(nextPath);
      paths.set(next.targetVersion, list);
      walk(next.targetVersion, nextPath);
    }
  };
  walk(job.targetVersion, []);
  return paths;
}

/**
 * preflight 가 창 안에서 볼 수 있는 score_version 전체 — 소스 + 목표 + 뒤 체인 버전(표시용).
 * 뒤 체인 버전은 이 목록에 있다고 곧바로 인정되지 않는다 — 행마다 downstreamJobPaths 의 경로
 * 조건을 만족해야 한다(route.ts preflight). 목록 밖(미등록·앞 단계) 버전은 늘 범위 밖이다
 * — 예: v16 창에 아직 14 가 남아 있으면 v15 를 먼저 돌려야 한다는 뜻이라 clean=false 가 맞다.
 */
export function preflightAcceptedVersions(jobId: RescoreJobId): number[] {
  const job = RESCORE_JOBS[jobId];
  const accepted = new Set<number>([
    ...job.sourceVersions,
    job.targetVersion,
    ...downstreamJobPaths(jobId).keys(),
  ]);
  return [...accepted].sort((a, b) => a - b);
}

/**
 * 잡 정의 + 목표 세트 상수 + **그 잡이 실제로 쓰는** 재현 매핑의 지문.
 *
 * audit manifest 에 박아 두고, rollback·reconcile 이 "이 파일이 이 잡에서 나온 것인지"를
 * 확인하는 데 쓴다. 정의가 한 글자라도 바뀌면 값이 달라진다.
 *
 * ⚠️ 재현 매핑은 **잡의 sourceVersions 로 좁혀서** 넣는다. 전체 매핑을 넣으면 새 소스 버전을
 *    등록하는 것만으로 무관한 과거 잡의 지문까지 흔들려 그 잡의 manifest 가 rollback 에서
 *    거부된다. 좁힌 값은 그 잡의 계산 입력을 그대로 담으므로 지문의 목적도 유지된다.
 */
export function jobHash(jobId: RescoreJobId): string {
  const job = RESCORE_JOBS[jobId];
  const payload = {
    jobId,
    job,
    targetSet: SCORE_SETS[job.targetSet],
    reproSets: Object.fromEntries(
      [...job.sourceVersions]
        .sort((a, b) => a - b)
        .map((v) => {
          const setId = reproSetForVersion(v);
          if (setId === null) {
            // 잡 정의 오류 — 이 상태로 지문을 만들면 "재현 불가"가 감사 파일에 숨는다.
            throw new Error(`재현 세트가 없는 소스 버전: ${jobId} / ${v}`);
          }
          return [v, SCORE_SETS[setId]];
        }),
    ),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 12);
}

/**
 * 설정 지문 — 계산 입력을 좌우하는 워크스페이스 설정(브랜드 별칭·자사 도메인)의 sha256 앞 12자.
 *
 * brandConfig 에는 컬럼 단위 변경 이력이 없다. 이 값을 audit 에 남겨 두면 다음 재산출에서
 * "그때와 설정이 같았는가" 를 비교할 수 있는 유일한 근거가 된다.
 */
export function configFingerprint(brandTerms: string[], websites: string[]): string {
  const payload = {
    brandTerms: [...brandTerms].sort(),
    websites: [...websites].sort(),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 12);
}

/**
 * 소유 유튜브 영상 목록 지문 — 개수 + 정렬된 목록의 sha256 앞 12자 (계획 v2 §4-4 D6 보강).
 *
 * 영상 번호 원문은 감사 파일에 남기지 않는다("영상 번호 자체는 안 적는다") — 이 지문만으로
 * "그때 소유 목록이 뭐였나"를 다음 재산출과 비교할 근거로 삼는다. 소유 목록은 점수를 직접
 * 좌우하는 입력인데 기록이 없으면 재현 불일치의 원인을 못 찾는다.
 */
export function ownedVideoListFingerprint(videoIds: readonly string[]): {
  count: number;
  hash: string;
} {
  const sorted = [...videoIds].sort();
  const hash = createHash("sha256").update(JSON.stringify(sorted)).digest("hex").slice(0, 12);
  return { count: sorted.length, hash };
}

/**
 * 프롬프트 식별 키 — 프롬프트 원문의 sha256 앞 12자.
 *
 * audit manifest 를 다른 곳(로컬 검증본 등)과 대조할 때 쓰는 조인 키다. 원문 대신 키를
 * 남기면 파일이 짧아지고, 같은 함수로 만든 키끼리는 정확히 맞는다.
 */
export function promptKey(promptText: string): string {
  return createHash("sha256").update(promptText).digest("hex").slice(0, 12);
}

/* ============================================================
 * 검증 창 — report 모드가 집계하는 구간들
 * ============================================================ */

export type VerificationWindowKey =
  | "target"
  | "before-target"
  | "holdout"
  | "other-providers";

export type VerificationWindow = {
  key: VerificationWindowKey;
  /** null = 하한 없음 */
  fromUtc: string | null;
  /** null = 상한 없음 */
  toUtc: string | null;
  /** null = 전체 */
  providers: readonly string[] | null;
  /** 이 provider 들은 제외 (providers 와 동시에 쓰지 않는다) */
  excludeProviders: readonly string[] | null;
};

/** report 가 대상 창 앞으로 얼마나 거슬러 올라가 기준선을 보여줄지. */
const REPORT_LOOKBACK_DAYS = 30;

function shiftIso(iso: string, days: number): string {
  return new Date(new Date(iso).getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * 잡별 검증 창 목록.
 *
 *   target          — 잡이 실제로 바꾸는 구간
 *   before-target   — 대상 창 직전 구간(불변이어야 함)
 *   holdout         — 두 잡 사이에 남겨 두는 구간(불변이어야 함)
 *   other-providers — 잡이 provider 를 좁혔을 때 그 밖 provider(불변이어야 함)
 *
 * 경계 값은 전부 잡 정의에서 파생된다 — 날짜를 두 곳에 적지 않는다.
 */
export function buildVerificationWindows(jobId: RescoreJobId): VerificationWindow[] {
  const job = RESCORE_JOBS[jobId];
  const windows: VerificationWindow[] = [
    {
      key: "target",
      fromUtc: job.fromUtc,
      toUtc: job.toUtc,
      providers: job.providers,
      excludeProviders: null,
    },
    {
      key: "before-target",
      fromUtc: shiftIso(job.fromUtc, -REPORT_LOOKBACK_DAYS),
      toUtc: job.fromUtc,
      providers: job.providers,
      excludeProviders: null,
    },
  ];

  // holdout — 두 잡 사이에 남겨 둔 구간(KST 8/1~8/11). 대상 창이 이 구간을 통째로 덮는 잡(v18)은
  // 그 구간을 바꾸는 것이 목적이라 "불변이어야 하는 구간"으로 보여주지 않는다.
  const holdoutFrom = RESCORE_JOBS.v11.toUtc;
  const holdoutTo = RESCORE_JOBS.v12.fromUtc;
  const coversHoldout =
    job.providers === null &&
    holdoutFrom !== null &&
    new Date(job.fromUtc).getTime() <= new Date(holdoutFrom).getTime() &&
    (job.toUtc === null || new Date(job.toUtc).getTime() >= new Date(holdoutTo).getTime());
  if (!coversHoldout) {
    windows.push({
      key: "holdout",
      fromUtc: holdoutFrom,
      toUtc: holdoutTo,
      providers: null,
      excludeProviders: null,
    });
  }

  if (job.providers !== null) {
    windows.push({
      key: "other-providers",
      fromUtc: job.fromUtc,
      toUtc: job.toUtc,
      providers: null,
      excludeProviders: job.providers,
    });
  }

  return windows;
}
