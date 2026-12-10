import { describe, expect, it } from "vitest";
import { parseListRankFile } from "../../scripts/list-rank-file.mjs";

const U1 = "097ace20-3ed4-4a8a-a83b-20c427b201be";
const U2 = "b3f39d0a-f8e2-4f22-a2ee-796255151cb9";
const U3 = "0c51429a-63f5-4922-be70-77980ea63770";
const U4 = "11111111-2222-3333-4444-555555555555";
const line = (o: unknown) => JSON.stringify(o);

describe("미리 판정한 소개 순서 파일 해석", () => {
  it("정상 줄은 값으로, id 는 맞는데 형식이 틀린 줄·서로 다른 값의 중복은 실패 표시로", () => {
    const text = [
      line({ id: U1, provider: "perplexity", ok: true, listRank: 3 }),
      line({ id: U2, provider: "google_ai", ok: true, listRank: null }),
      "",
      line({ id: U3, provider: "chatgpt", ok: false, listRank: 2 }),
      line({ id: U4, provider: "chatgpt", ok: true, listRank: 2 }),
      line({ id: U4, provider: "chatgpt", ok: true, listRank: 5 }),
    ].join("\r\n");
    const { entries, counts } = parseListRankFile(text);
    expect(entries[U1]).toEqual({ provider: "perplexity", listRank: 3 });
    expect(entries[U2]).toEqual({ provider: "google_ai", listRank: null });
    expect(entries[U3]).toEqual({ invalid: true });
    expect(entries[U4]).toEqual({ invalid: true });
    expect(counts).toEqual({ valid: 2, invalid: 2 });
  });

  it("listRank 0·음수·소수·문자열·누락, provider 누락은 실패 표시", () => {
    for (const bad of [{ listRank: 0 }, { listRank: -1 }, { listRank: 2.5 }, { listRank: "4" }, {}, { provider: undefined, listRank: 2 }]) {
      const { entries } = parseListRankFile(line({ id: U1, provider: "chatgpt", ok: true, ...bad }));
      expect(entries[U1]).toEqual({ invalid: true });
    }
  });

  it("깨진 줄·UUID 가 아닌 id 는 파일 전체를 거부한다", () => {
    expect(() => parseListRankFile(line({ id: U1, provider: "x", ok: true, listRank: 1 }) + "\n{깨짐")).toThrow(/2번째 줄/);
    expect(() => parseListRankFile(line({ id: "abc", provider: "x", ok: true, listRank: 1 }))).toThrow(/UUID/);
  });
});
