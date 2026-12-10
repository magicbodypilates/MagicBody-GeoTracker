/**
 * 미리 판정해 둔 소개 순서 파일 해석 — 재산출 잡 v19 가 분류기를 다시 부르지 않고 쓰기 위한 것이다.
 *
 * 파일 형식(JSONL): 줄마다 {"id": "<runs.id UUID>", "provider": "<수집 공급자>", "ok": true, "listRank": <정수 1 이상 | null>}
 *   - 형식이 맞는 줄 → { provider, listRank } (listRank null 은 단독 소개 — 중립 70)
 *   - id 는 맞는데 나머지가 틀린 줄(ok 가 true 가 아님·listRank 형식 오류·provider 누락), 같은 id 가 서로 다른 값으로
 *     두 번 나온 줄 → { invalid: true } — 라우트가 그 행을 실패로 남긴다(분류기도 부르지 않는다).
 *   - JSON 이 깨졌거나 id 가 UUID 가 아닌 줄 → 파일 전체를 거부한다(어느 행의 값인지 알 수 없다).
 *
 * 순수 모듈 — 파일 읽기는 호출자가 한다. 값(순서)은 로그에 내지 않고 건수만 돌려준다.
 */

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 한 파일에서 받는 최대 항목 수 — 요청 본문 크기를 제한한다. */
export const MAX_RANK_ENTRIES = 200_000;

/**
 * @param {string} text 파일 본문
 * @returns {{ entries: Record<string, { provider: string, listRank: number | null } | { invalid: true }>, counts: { valid: number, invalid: number } }}
 * @throws {Error} 깨진 줄·잘못된 id·항목 수 초과
 */
export function parseListRankFile(text) {
  /** @type {Record<string, { provider: string, listRank: number | null } | { invalid: true }>} */
  const entries = Object.create(null);
  const lines = String(text).split(/\r?\n/);
  let n = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      throw new Error(`순서 파일 ${i + 1}번째 줄을 읽지 못했다(JSON 형식 오류)`);
    }
    if (!obj || typeof obj !== "object" || typeof obj.id !== "string" || !UUID_RE.test(obj.id)) {
      throw new Error(`순서 파일 ${i + 1}번째 줄의 id 가 UUID 가 아니다`);
    }
    n += 1;
    if (n > MAX_RANK_ENTRIES) throw new Error(`순서 파일 항목이 ${MAX_RANK_ENTRIES}건을 넘는다`);
    const id = obj.id.toLowerCase();
    const rankOk = obj.listRank === null || (typeof obj.listRank === "number" && Number.isInteger(obj.listRank) && obj.listRank >= 1);
    const providerOk = typeof obj.provider === "string" && obj.provider.length > 0 && obj.provider.length <= 40;
    /** @type {{ provider: string, listRank: number | null } | { invalid: true }} */
    const entry = obj.ok === true && rankOk && providerOk ? { provider: obj.provider, listRank: obj.listRank } : { invalid: true };
    const prev = entries[id];
    if (prev === undefined) entries[id] = entry;
    else if (JSON.stringify(prev) !== JSON.stringify(entry)) entries[id] = { invalid: true };
  }
  let valid = 0;
  let invalid = 0;
  for (const v of Object.values(entries)) {
    if ("invalid" in v) invalid += 1;
    else valid += 1;
  }
  return { entries: { ...entries }, counts: { valid, invalid } };
}
