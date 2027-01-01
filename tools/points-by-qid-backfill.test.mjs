import test from "node:test";
import assert from "node:assert/strict";
import { classifyExam, derivePoints, runBackfill, encodeValue }
  from "./points-by-qid-backfill.mjs";

const Q = [{ qid: "q1", points: 6 }, { qid: "q2", points: 4 }];
const exam = (over = {}) => ({ status: "closed", questionCount: 2, totalPoints: 10, ...over });

test("derivePoints: 正常/重複/範囲外/空", () => {
  assert.deepEqual(derivePoints(Q).pointsByQid, { q1: 6, q2: 4 });
  assert.equal(derivePoints(Q).totalPoints, 10);
  assert.ok(derivePoints([{ qid: "q1", points: 1 }, { qid: "q1", points: 1 }])
    .reasons.some((r) => r.startsWith("duplicate_qid")));
  assert.ok(derivePoints([{ qid: "q1", points: 0 }]).reasons
    .some((r) => r.startsWith("points_out_of_range")));
  assert.deepEqual(derivePoints(null).reasons, ["no_questions"]);
});

test("classifyExam: ok / backfill / conflict / unfixable", () => {
  assert.equal(classifyExam(exam({ pointsByQid: { q1: 6, q2: 4 } }), Q).action, "ok");
  const bf = classifyExam(exam(), Q);
  assert.equal(bf.action, "backfill");
  assert.deepEqual(bf.patch.pointsByQid, { q1: 6, q2: 4 });
  // inline questions（旧形式）からも補完できる
  assert.equal(classifyExam(exam({ questions: Q }), null).action, "backfill");
  // メタ欠落は同時補完
  const meta = classifyExam({ status: "closed" }, Q);
  assert.equal(meta.action, "backfill");
  assert.equal(meta.patch.questionCount, 2);
  assert.equal(meta.patch.totalPoints, 10);
  // 食い違いは conflict（自動上書きしない）
  assert.equal(classifyExam(exam({ pointsByQid: { q1: 9, q2: 1 } }), Q).action, "conflict");
  assert.equal(classifyExam(exam({ pointsByQid: { q1: 0, q2: 10 } }), Q).action, "conflict");
  // 合計・問題数が問題データと食い違う場合は unfixable
  assert.equal(classifyExam(exam({ totalPoints: 12 }), Q).action, "unfixable");
  assert.equal(classifyExam(exam({ questionCount: 3 }), Q).action, "unfixable");
  // 問題データ無し＋保存分なしは unfixable、保存分が整合していれば ok
  assert.equal(classifyExam(exam(), null).action, "unfixable");
  assert.equal(classifyExam(exam({ pointsByQid: { q1: 6, q2: 4 } }), null).action, "ok");
});

// ---- 偽 Firestore REST ----
function fakeFirestore() {
  const docs = new Map(); // path -> {fields(plain), updateTime}
  const put = (path, fields) => docs.set(path,
    { fields, updateTime: "2027-01-01T00:00:00.000000Z" });
  put("cbtExams/exam-ok", exam({ pointsByQid: { q1: 6, q2: 4 } }));
  put("cbtExams/exam-ok/content/questions", { questions: Q });
  put("cbtExams/exam-missing", exam());
  put("cbtExams/exam-missing/content/questions", { questions: Q });
  put("cbtExams/exam-conflict", exam({ pointsByQid: { q1: 9, q2: 1 } }));
  put("cbtExams/exam-conflict/content/questions", { questions: Q });
  put("cbtExams/exam-broken", exam({ totalPoints: 12 }));
  put("cbtExams/exam-broken/content/questions", { questions: Q });
  const patches = [];
  const enc = (o) => Object.fromEntries(
    Object.entries(o).map(([k, v]) => [k, encodeValue(v)]));
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const path = u.pathname.split("/documents/")[1];
    if (init.method === "PATCH") {
      patches.push({ path, url: String(url), body: JSON.parse(init.body) });
      const doc = docs.get(path);
      const mask = u.searchParams.getAll("updateMask.fieldPaths");
      for (const k of mask) doc.fields[k] =
        JSON.parse(JSON.stringify(JSON.parse(init.body).fields[k]));
      // 保存形式のまま保持されるため、検証用に素の値へ戻す
      return Response.json({ name: path });
    }
    if (path === "cbtExams") {
      return Response.json({ documents: [...docs.entries()]
        .filter(([p]) => /^cbtExams\/[^/]+$/.test(p))
        .map(([p, d]) => ({ name: `projects/demo/databases/(default)/documents/${p}`,
          fields: enc(d.fields), updateTime: d.updateTime })) });
    }
    const doc = docs.get(path);
    if (!doc) return Response.json({}, { status: 404 });
    return Response.json({ name: path, fields: enc(doc.fields), updateTime: doc.updateTime });
  };
  return { fetchImpl, patches, docs };
}
const BASE = "http://127.0.0.1:8080/v1/projects/demo-test/databases/(default)/documents";

test("runBackfill dry-run: 書込なし・分類と strictReady=false", async () => {
  const { fetchImpl, patches } = fakeFirestore();
  const r = await runBackfill({ baseUrl: BASE, fetchImpl });
  assert.equal(r.dryRun, true);
  assert.equal(patches.length, 0);
  assert.deepEqual([r.summary.ok, r.summary.backfill, r.summary.conflict,
    r.summary.unfixable], [1, 1, 1, 1]);
  assert.equal(r.summary.strictReady, false);
});

test("runBackfill apply: backfill のみ書込（precondition付き）、conflict は force 必須", async () => {
  const { fetchImpl, patches } = fakeFirestore();
  const r = await runBackfill({ baseUrl: BASE, fetchImpl, apply: true });
  assert.equal(r.summary.written, 1);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].path, "cbtExams/exam-missing");
  assert.ok(patches[0].url.includes("updateMask.fieldPaths=pointsByQid"));
  assert.ok(patches[0].url.includes("currentDocument.updateTime="));
  assert.deepEqual(patches[0].body.fields.pointsByQid,
    { mapValue: { fields: { q1: { integerValue: "6" }, q2: { integerValue: "4" } } } });

  const f2 = fakeFirestore();
  const r2 = await runBackfill({ baseUrl: BASE, fetchImpl: f2.fetchImpl,
    apply: true, force: true });
  assert.equal(r2.summary.written, 2); // backfill + conflict
  assert.equal(r2.summary.strictReady, false); // unfixable が残る
});

test("runBackfill: 本番 apply は confirm-project とトークン必須", async () => {
  const { fetchImpl } = fakeFirestore();
  await assert.rejects(runBackfill({ fetchImpl, apply: true, token: "t" }),
    /confirm-project/);
  await assert.rejects(runBackfill({ fetchImpl }), /FIRESTORE_ACCESS_TOKEN/);
});
