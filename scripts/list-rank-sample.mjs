#!/usr/bin/env node
/**
 * 소개 순서(listRank) 판정 비용 측정 도구 — 운영 표본 몇 건으로 새 분류기 지시문의 실제 비용을 잰다.
 *
 * 사용 (저장소 루트에서):
 *   node scripts/list-rank-sample.mjs [--terms "매직바디,국제재활필라테스협회,MagicBody"] [--model <모델>] < 표본.jsonl > 결과.jsonl
 *
 * 입력(표준입력): 줄마다 JSON 하나 — {"id","provider","prompt_text","answer"}
 * 출력(표준출력): 줄마다 `RESULT {...}`(판정·비용), 마지막에 `SUMMARY {...}`(합계·건당 평균·분포)
 * 진행 상황·오류는 표준오류로만 낸다.
 *
 * - 지시문은 서버와 같은 파일(lib/server/llm-sentiment-prompt.mjs)을 쓴다. 요청 형태(시스템 지시문 캐시
 *   표시·temperature 0·출력 상한)도 서버의 OpenRouter 경로와 같고, 비용을 받기 위해 usage 포함만 더한다.
 * - 열쇠는 저장소 .env.local 의 OPENROUTER_KEY 를 이 스크립트 안에서 읽는다. 열쇠 값과 요청 헤더는
 *   화면·파일 어디에도 출력하지 않는다. 공급자 오류 메시지 본문도 출력하지 않고(열쇠·헤더를 되돌려 보낼 수
 *   있다) 상태 코드와 짧은 오류 코드만 남긴다. 모든 출력 줄은 마지막에 열쇠 값·Bearer·sk- 형태를 한 번 더
 *   가린다. DB 에는 접근하지 않는다.
 * - 서버 재산출과 같게, 분류기에 보낼 본문 상한 안에 브랜드가 없으면 부르지 않는다(brand-not-visible).
 * - 한 건씩 차례로 부른다(표본 수십 건 규모). 서버는 8초에 끊으므로 그보다 오래 걸린 건수도 함께 센다.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CLASSIFIER_MAX_TOKENS,
  buildSentimentPrompts,
  parseClassificationContent,
  redactSecrets,
  safeProviderErrorCode,
} from "../lib/server/llm-sentiment-prompt.mjs";

export const DEFAULT_MODEL = "anthropic/claude-haiku-4.5";
export const DEFAULT_TERMS = ["매직바디", "국제재활필라테스협회", "MagicBody"];
export const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
/** 측정용 타임아웃 — 서버(8초)보다 길게 둬 비용을 끝까지 받는다. 8초 초과 건수는 따로 센다. */
const REQUEST_TIMEOUT_MS = 30_000;
const SERVER_TIMEOUT_MS = 8_000;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ENV_FILE = resolve(SCRIPT_DIR, "../.env.local");

/**
 * .env 형식 본문 → 키·값. 주석·빈 줄·`export ` 접두어·따옴표를 처리한다. 값은 반환만 하고 출력하지 않는다.
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseEnvFile(text) {
  const map = new Map();
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    let value = body.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(" #");
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    map.set(key, value);
  }
  return map;
}

/**
 * @param {string[]} argv
 * @returns {{ terms: string[], model: string | null, help: boolean }}
 */
export function parseSampleArgs(argv) {
  const args = { terms: [...DEFAULT_TERMS], model: null, help: false };
  const rest = [...argv];
  while (rest.length > 0) {
    const token = rest.shift();
    if (token === "--help" || token === "-h") args.help = true;
    else if (token === "--terms") {
      const raw = rest.shift() ?? "";
      const terms = raw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      if (terms.length === 0) throw new Error("--terms 에 브랜드 이름을 하나 이상 준다(첫 값이 본명)");
      args.terms = terms;
    } else if (token === "--model") {
      const m = (rest.shift() ?? "").trim();
      if (!m) throw new Error("--model 값이 비었다");
      args.model = m;
    } else throw new Error(`알 수 없는 인자: ${token}`);
  }
  return args;
}

/**
 * 표준입력 본문 → 표본 행. 읽지 못한 줄은 줄 번호와 함께 errors 로 모은다(내용은 싣지 않는다).
 * @param {string} text
 * @returns {{ rows: { id: string, provider: string, promptText: string, answer: string }[], errors: { line: number, reason: string }[] }}
 */
export function parseInputLines(text) {
  const rows = [];
  const errors = [];
  String(text)
    .split(/\r?\n/)
    .forEach((raw, idx) => {
      const line = raw.trim();
      if (!line) return;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        errors.push({ line: idx + 1, reason: "json-parse" });
        return;
      }
      if (!obj || typeof obj !== "object" || typeof obj.answer !== "string") {
        errors.push({ line: idx + 1, reason: "missing-answer" });
        return;
      }
      rows.push({
        id: obj.id === undefined || obj.id === null ? `line-${idx + 1}` : String(obj.id),
        provider: typeof obj.provider === "string" ? obj.provider : "",
        promptText: typeof obj.prompt_text === "string" ? obj.prompt_text : "",
        answer: obj.answer,
      });
    });
  return { rows, errors };
}

/**
 * 서버(llm-sentiment.ts classifyWithOpenRouter)와 같은 요청 본문 + 비용 응답 요청(usage.include).
 * @param {{ systemPrompt: string, userPrompt: string, model: string }} p
 */
export function buildRequestBody(p) {
  return {
    model: p.model,
    temperature: 0,
    max_tokens: CLASSIFIER_MAX_TOKENS,
    usage: { include: true },
    messages: [
      {
        role: "system",
        content: [{ type: "text", text: p.systemPrompt, cache_control: { type: "ephemeral" } }],
      },
      { role: "user", content: p.userPrompt },
    ],
  };
}

/**
 * 한 건 판정. 실패해도 던지지 않고 ok:false 로 돌려준다(오류는 상태 코드·짧은 사유만).
 * @param {{ row: { id: string, provider: string, answer: string }, terms: string[], apiKey: string, model: string, fetchImpl: typeof fetch, now?: () => number }} p
 */
export async function classifyOne(p) {
  const now = p.now ?? (() => Date.now());
  const base = { id: p.row.id, provider: p.row.provider };
  const prompts = buildSentimentPrompts({
    answerText: p.row.answer,
    brandName: p.terms[0] ?? "",
    brandAliases: p.terms.slice(1),
  });
  if (!prompts) {
    // 서버도 이 경우 분류기를 부르지 않는다(응답 20자 미만 · 브랜드 이름 없음).
    return { ...base, ok: false, error: "not-classified", cost: 0, elapsedMs: 0 };
  }
  if (!prompts.brandVisible) {
    // 서버 재산출도 부르지 않는다(보낼 본문 상한 안에 브랜드가 없어 순서를 판정할 수 없다).
    return { ...base, ok: false, error: "brand-not-visible", cost: 0, elapsedMs: 0 };
  }
  const started = now();
  let res;
  try {
    res = await p.fetchImpl(OPENROUTER_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${p.apiKey}`,
        "X-Title": "GeoTracker list-rank sample",
      },
      body: JSON.stringify(buildRequestBody({ ...prompts, model: p.model })),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err && typeof err === "object" && "name" in err && err.name === "TimeoutError" ? "timeout" : "network";
    return { ...base, ok: false, error: reason, cost: null, elapsedMs: now() - started };
  }
  const elapsedMs = now() - started;
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    // 공급자 오류 메시지 본문은 싣지 않는다 — 상태 코드와 짧은 오류 코드만(열쇠·헤더 되돌림 방지).
    const code = safeProviderErrorCode(data, [p.apiKey]);
    return { ...base, ok: false, error: `http-${res.status}`, ...(code ? { code } : {}), cost: null, elapsedMs };
  }
  const usage = (data && data.usage) || {};
  const cost = typeof usage.cost === "number" ? usage.cost : null;
  const tokens = {
    promptTokens: usage.prompt_tokens ?? null,
    completionTokens: usage.completion_tokens ?? null,
    cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? null,
  };
  const content = data?.choices?.[0]?.message?.content;
  const parsed = typeof content === "string" ? parseClassificationContent(content) : null;
  if (parsed && !parsed.listRankValid) {
    // 순서 필드가 없거나 형식이 잘못됐다 — 서버 재산출에선 실패로 미뤄진다(비용은 이미 났다).
    return { ...base, ok: false, error: "list-rank-invalid", cost, ...tokens, elapsedMs };
  }
  if (!parsed) {
    // 비용은 이미 났다 — 해석 실패도 비용에 넣는다(서버에선 이 행이 "분류기 실패"로 미뤄진다).
    return { ...base, ok: false, error: "parse", cost, ...tokens, elapsedMs };
  }
  return {
    ...base,
    ok: true,
    listRank: parsed.listRank,
    sentiment: parsed.sentiment,
    isTopRanked: parsed.isTopRanked,
    isStronglyRecommended: parsed.isStronglyRecommended,
    cost,
    ...tokens,
    elapsedMs,
  };
}

/**
 * 표본 전체를 차례로 판정하고 줄마다 write 로 결과를 낸 뒤 합계를 돌려준다.
 * @param {{ rows: { id: string, provider: string, answer: string }[], terms: string[], apiKey: string, model: string, fetchImpl: typeof fetch, write: (line: string) => void, now?: () => number }} p
 */
export async function runSample(p) {
  // 모든 출력 줄의 마지막 가림 — 어떤 경로로든 열쇠 값·Bearer·sk- 형태가 섞여도 지운다.
  const write = (line) => p.write(redactSecrets(line, [p.apiKey]));
  const summary = {
    model: p.model,
    terms: p.terms,
    rows: p.rows.length,
    ok: 0,
    failed: 0,
    calls: 0,
    costKnown: 0,
    totalCost: 0,
    avgCostPerCall: null,
    listRankDistribution: {},
    sentimentDistribution: {},
    topRanked: 0,
    maxElapsedMs: 0,
    overServerTimeout: 0,
    errors: {},
  };
  for (const row of p.rows) {
    const r = await classifyOne({ row, terms: p.terms, apiKey: p.apiKey, model: p.model, fetchImpl: p.fetchImpl, now: p.now });
    write(`RESULT ${JSON.stringify(r)}`);
    if (r.error !== "not-classified" && r.error !== "brand-not-visible") summary.calls += 1;
    if (typeof r.cost === "number") {
      summary.costKnown += 1;
      summary.totalCost += r.cost;
    }
    summary.maxElapsedMs = Math.max(summary.maxElapsedMs, r.elapsedMs ?? 0);
    if ((r.elapsedMs ?? 0) > SERVER_TIMEOUT_MS) summary.overServerTimeout += 1;
    if (r.ok) {
      summary.ok += 1;
      const key = r.listRank === null ? "null" : r.listRank >= 4 ? "4+" : String(r.listRank);
      summary.listRankDistribution[key] = (summary.listRankDistribution[key] ?? 0) + 1;
      summary.sentimentDistribution[r.sentiment] = (summary.sentimentDistribution[r.sentiment] ?? 0) + 1;
      if (r.isTopRanked) summary.topRanked += 1;
    } else {
      summary.failed += 1;
      summary.errors[r.error] = (summary.errors[r.error] ?? 0) + 1;
    }
  }
  summary.totalCost = Number(summary.totalCost.toFixed(8));
  summary.avgCostPerCall = summary.costKnown > 0 ? Number((summary.totalCost / summary.costKnown).toFixed(8)) : null;
  write(`SUMMARY ${JSON.stringify(summary)}`);
  return summary;
}

function usage() {
  process.stderr.write(`사용법:
  node scripts/list-rank-sample.mjs [--terms "본명,별칭1,별칭2"] [--model <모델>] < 표본.jsonl > 결과.jsonl

  입력 줄 형식: {"id","provider","prompt_text","answer"}
  --terms   브랜드 이름(첫 값이 본명). 기본 ${DEFAULT_TERMS.join(",")}
  --model   기본: .env.local 의 OPENROUTER_MODEL, 없으면 ${DEFAULT_MODEL}
  열쇠: 저장소 .env.local 의 OPENROUTER_KEY (출력하지 않는다)
`);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let args;
  try {
    args = parseSampleArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : "인자 오류"}\n`);
    usage();
    return 2;
  }
  if (args.help) {
    usage();
    return 0;
  }

  let env;
  try {
    env = parseEnvFile(readFileSync(DEFAULT_ENV_FILE, "utf8"));
  } catch {
    process.stderr.write("저장소 .env.local 을 읽지 못했다\n");
    return 1;
  }
  const apiKey = env.get("OPENROUTER_KEY") ?? "";
  if (!apiKey) {
    process.stderr.write(".env.local 에 OPENROUTER_KEY 가 없다\n");
    return 1;
  }
  const model = args.model ?? (env.get("OPENROUTER_MODEL") || DEFAULT_MODEL);

  const { rows, errors } = parseInputLines(await readStdin());
  for (const e of errors) process.stderr.write(`입력 ${e.line}번째 줄 건너뜀: ${e.reason}\n`);
  if (rows.length === 0) {
    process.stderr.write("판정할 표본이 없다\n");
    return 1;
  }
  process.stderr.write(`[list-rank-sample] 표본 ${rows.length}건 · 모델 ${model} · 브랜드 ${args.terms.join(" / ")}\n`);

  const summary = await runSample({
    rows,
    terms: args.terms,
    apiKey,
    model,
    fetchImpl: fetch,
    write: (line) => process.stdout.write(`${line}\n`),
  });
  process.stderr.write(
    `[list-rank-sample] 완료 성공 ${summary.ok} · 실패 ${summary.failed} · 합계 $${summary.totalCost} · ` +
      `건당 평균 ${summary.avgCostPerCall === null ? "알 수 없음" : `$${summary.avgCostPerCall}`}\n`,
  );
  return summary.failed > 0 ? 1 : 0;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    () => {
      process.stderr.write("[list-rank-sample] 예기치 않은 오류로 중단\n");
      process.exit(1);
    },
  );
}
