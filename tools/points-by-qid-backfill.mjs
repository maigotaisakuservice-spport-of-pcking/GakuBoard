// cbtExams.pointsByQid 移行・補完スクリプト（dry-run 既定）。
//
// 目的: 配点内訳 pointsByQid が無い旧試験を content/questions（無ければ旧形式の
// inline questions）から補完し、Worker の POINTS_FALLBACK_STRICT="true"
// （クライアント申告フォールバック拒否）を安全に有効化できる状態にする。
//
// 使い方:
//   # dry-run（既定・書込なし）。本番は読み取り用トークンを環境変数で渡す
//   FIRESTORE_ACCESS_TOKEN=... node tools/points-by-qid-backfill.mjs
//   # emulator
//   node tools/points-by-qid-backfill.mjs \
//     --base-url http://127.0.0.1:8080/v1/projects/demo-test/databases/\(default\)/documents
//   # 実際に補完する（本番は --confirm-project が必須）
//   FIRESTORE_ACCESS_TOKEN=... node tools/points-by-qid-backfill.mjs \
//     --apply --confirm-project gakuboard
//   # 既存 pointsByQid が問題データと食い違う試験も上書きする（要・個別確認）
//   ... --apply --force --confirm-project gakuboard
//
// 分類:
//   ok         保存分が問題データ・questionCount・totalPoints と一致
//   backfill   pointsByQid 欠落（questionCount/totalPoints 欠落も同時に補完）
//   conflict   保存分があるが問題データと不一致/不正（--force 無しでは書かない）
//   unfixable  問題データが無い/不正、または totalPoints/questionCount が
//              問題データと食い違う（自動では直さず人が判断する）
// 終了コード: 0=strict 有効化可能（非draftに backfill/conflict/unfixable 無し）
//             2=未補完・要確認あり / 1=実行エラー
// 書込は updateTime precondition 付き PATCH で、pointsByQid 等の対象フィールド
// だけを更新する（updatedAt は触らない）。レポートに試験タイトル等は含めない。

const MAX_QUESTIONS = 100;
const round2 = (v) => Math.round(v * 100) / 100;
const isValidId = (v) => typeof v === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(v)
  && !v.includes("..") && v[0] !== "." && v[v.length - 1] !== ".";
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

// questions 配列から配点内訳を導出する。不正があれば reasons に積む。
export function derivePoints(questions) {
  const reasons = [];
  if (!Array.isArray(questions) || !questions.length) {
    return { pointsByQid: null, totalPoints: null, reasons: ["no_questions"] };
  }
  if (questions.length > MAX_QUESTIONS) reasons.push("too_many_questions");
  const pointsByQid = {};
  let total = 0;
  for (const q of questions) {
    const qid = q && q.qid;
    if (!isValidId(qid)) { reasons.push("invalid_qid"); continue; }
    if (qid in pointsByQid) { reasons.push(`duplicate_qid:${qid}`); continue; }
    if (!isNum(q.points) || q.points < 1 || q.points > 100) {
      reasons.push(`points_out_of_range:${qid}`); continue;
    }
    pointsByQid[qid] = q.points;
    total += q.points;
  }
  if (reasons.length) return { pointsByQid: null, totalPoints: null, reasons };
  return { pointsByQid, totalPoints: round2(total), reasons };
}

function pointsEqual(a, b) {
  const ka = Object.keys(a || {}).sort(), kb = Object.keys(b || {}).sort();
  return JSON.stringify(ka) === JSON.stringify(kb)
    && ka.every((k) => isNum(a[k]) && Math.abs(round2(a[k]) - round2(b[k])) <= 0.005);
}
function existingPointsValid(p) {
  return !!p && typeof p === "object" && !Array.isArray(p)
    && Object.keys(p).length > 0 && Object.keys(p).length <= MAX_QUESTIONS
    && Object.entries(p).every(([qid, v]) => isValidId(qid) && isNum(v) && v >= 1 && v <= 100);
}

// exam: デコード済み試験ドキュメント / questions: content 由来（無ければ null）
export function classifyExam(exam, questions) {
  const src = Array.isArray(questions) && questions.length ? questions
    : (Array.isArray(exam.questions) && exam.questions.length ? exam.questions : null);
  const derived = derivePoints(src);
  const existing = exam.pointsByQid === undefined ? null : exam.pointsByQid;
  const reasons = [...derived.reasons];

  if (!derived.pointsByQid) {
    // 問題データから導出できなくても、保存分自体がメタと整合していれば strict 可。
    if (existingPointsValid(existing)
      && (exam.questionCount === undefined
        || exam.questionCount === Object.keys(existing).length)
      && isNum(exam.totalPoints)
      && Math.abs(round2(Object.values(existing).reduce((a, b) => a + b, 0))
        - round2(exam.totalPoints)) <= 0.01) {
      return { action: "ok", reasons: ["points_ok_without_questions"] };
    }
    return { action: "unfixable", reasons };
  }

  const patch = {};
  if (exam.questionCount === undefined || exam.questionCount === null) {
    patch.questionCount = Object.keys(derived.pointsByQid).length;
  } else if (exam.questionCount !== Object.keys(derived.pointsByQid).length) {
    reasons.push("question_count_mismatch");
  }
  if (exam.totalPoints === undefined || exam.totalPoints === null) {
    patch.totalPoints = derived.totalPoints;
  } else if (!isNum(exam.totalPoints)
    || Math.abs(round2(exam.totalPoints) - derived.totalPoints) > 0.01) {
    reasons.push("total_points_mismatch");
  }
  if (reasons.length) return { action: "unfixable", reasons };

  if (existing === null) {
    return { action: "backfill", reasons: ["points_missing"],
      patch: { pointsByQid: derived.pointsByQid, ...patch } };
  }
  if (!existingPointsValid(existing)) {
    return { action: "conflict", reasons: ["points_invalid"],
      patch: { pointsByQid: derived.pointsByQid, ...patch } };
  }
  if (!pointsEqual(existing, derived.pointsByQid)) {
    return { action: "conflict", reasons: ["points_differ_from_questions"],
      patch: { pointsByQid: derived.pointsByQid, ...patch } };
  }
  if (Object.keys(patch).length) {
    return { action: "backfill", reasons: ["meta_missing"], patch };
  }
  return { action: "ok", reasons: [] };
}

// ---- Firestore REST 値の変換 ----
export function decodeValue(v) {
  if (!v || typeof v !== "object") return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return v.timestampValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(decodeValue);
  if ("mapValue" in v) return decodeFields(v.mapValue.fields || {});
  return null;
}
export function decodeFields(fields) {
  return Object.fromEntries(Object.entries(fields || {}).map(([k, v]) => [k, decodeValue(v)]));
}
export function encodeValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  return { mapValue: { fields: Object.fromEntries(
    Object.entries(v).map(([k, x]) => [k, encodeValue(x)])) } };
}

const isLocalBase = (baseUrl) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(baseUrl);

export async function runBackfill(opts = {}) {
  const baseUrl = (opts.baseUrl
    || "https://firestore.googleapis.com/v1/projects/gakuboard/databases/(default)/documents"
  ).replace(/\/$/, "");
  const apply = opts.apply === true;
  const force = opts.force === true;
  const fetchImpl = opts.fetchImpl || fetch;
  const token = opts.token || null;
  const limit = opts.limit || Infinity;
  if (!isLocalBase(baseUrl) && !token) {
    throw new Error("本番ベースURLには FIRESTORE_ACCESS_TOKEN が必要です");
  }
  if (apply && !isLocalBase(baseUrl)) {
    const m = baseUrl.match(/\/projects\/([^/]+)\//);
    if (!m || opts.confirmProject !== m[1]) {
      throw new Error(`--apply には --confirm-project ${m ? m[1] : "<project>"} が必要です`);
    }
  }
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  else if (isLocalBase(baseUrl)) headers.Authorization = "Bearer owner"; // emulator 用

  const exams = [];
  let pageToken = null;
  do {
    const url = `${baseUrl}/cbtExams?pageSize=300`
      + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
    const res = await fetchImpl(url, { headers });
    if (res.status !== 200) throw new Error(`cbtExams list failed: HTTP ${res.status}`);
    const data = await res.json();
    for (const doc of data.documents || []) {
      exams.push({ id: doc.name.split("/").pop(), updateTime: doc.updateTime,
        fields: decodeFields(doc.fields) });
      if (exams.length >= limit) break;
    }
    pageToken = exams.length >= limit ? null : (data.nextPageToken || null);
  } while (pageToken);

  const results = [];
  let cursor = 0;
  async function worker() {
    while (cursor < exams.length) {
      const exam = exams[cursor++];
      let questions = null;
      const cres = await fetchImpl(
        `${baseUrl}/cbtExams/${encodeURIComponent(exam.id)}/content/questions`, { headers });
      if (cres.status === 200) {
        const cdoc = await cres.json().catch(() => null);
        const q = cdoc && decodeFields(cdoc.fields).questions;
        if (Array.isArray(q)) questions = q;
      } else if (cres.status !== 404) {
        results.push({ id: exam.id, status: exam.fields.status || null,
          action: "unfixable", reasons: [`content_fetch_http_${cres.status}`], written: false });
        continue;
      }
      const c = classifyExam(exam.fields, questions);
      const entry = { id: exam.id, status: exam.fields.status || null,
        action: c.action, reasons: c.reasons, written: false };
      const writable = c.patch && (c.action === "backfill"
        || (c.action === "conflict" && force));
      if (apply && writable) {
        const mask = Object.keys(c.patch)
          .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join("&");
        const pre = exam.updateTime
          ? `&currentDocument.updateTime=${encodeURIComponent(exam.updateTime)}` : "";
        const pres = await fetchImpl(
          `${baseUrl}/cbtExams/${encodeURIComponent(exam.id)}?${mask}${pre}`,
          { method: "PATCH", headers,
            body: JSON.stringify({ fields: Object.fromEntries(
              Object.entries(c.patch).map(([k, v]) => [k, encodeValue(v)])) }) });
        if (pres.status === 200) entry.written = true;
        else entry.reasons = [...entry.reasons, `patch_http_${pres.status}`];
      }
      results.push(entry);
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, exams.length || 1) }, worker));
  results.sort((a, b) => a.id.localeCompare(b.id));

  const summary = { total: results.length, ok: 0, backfill: 0, conflict: 0,
    unfixable: 0, written: 0, byStatus: {} };
  for (const r of results) {
    summary[r.action]++;
    if (r.written) summary.written++;
    const st = r.status || "(none)";
    summary.byStatus[st] = summary.byStatus[st] || { total: 0, notOk: 0 };
    summary.byStatus[st].total++;
    if (r.action !== "ok" && !r.written) summary.byStatus[st].notOk++;
  }
  // draft は採点対象外（公開時に pointsByQid が書き直される）ため strict 判定から除く。
  const blockers = results.filter((r) => r.status !== "draft"
    && r.action !== "ok" && !r.written);
  summary.strictReady = blockers.length === 0;
  summary.strictBlockers = blockers.length;
  return { dryRun: !apply, force, baseUrl, summary, results };
}

function parseArgs(argv) {
  const opts = { apply: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--base-url") opts.baseUrl = argv[++i];
    else if (a === "--confirm-project") opts.confirmProject = argv[++i];
    else if (a === "--limit") opts.limit = Number(argv[++i]);
    else if (a === "--out") opts.out = argv[++i];
    else throw new Error(`不明な引数: ${a}`);
  }
  return opts;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseArgs(process.argv.slice(2));
  opts.token = process.env.FIRESTORE_ACCESS_TOKEN || null;
  runBackfill(opts).then(async (report) => {
    const text = JSON.stringify(report, null, 2);
    if (opts.out) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(opts.out, text + "\n");
      console.log(JSON.stringify({ dryRun: report.dryRun, summary: report.summary,
        out: opts.out }, null, 2));
    } else console.log(text);
    process.exit(report.summary.strictReady ? 0 : 2);
  }).catch((e) => { console.error(String(e && e.message || e)); process.exit(1); });
}
