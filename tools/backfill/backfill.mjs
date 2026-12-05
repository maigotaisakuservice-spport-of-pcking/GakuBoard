// GakuBoard バックフィル (ルール v3 対応・一回限り想定)
//
// 役割: ルール v3 はクラス系コンテンツ文書に schoolId（および規則が参照する場合は
// tenantId）が入っていて本人の所属と一致することを要求する。しかし 2025-12-05 の
// アプリ修正より前に作られた文書には schoolId が無く、fail-closed で誰からも
// 読めなくなっている（例: 2026-01-29 作成の channels 文書2件 → 配下メッセージが
// 全員に拒否される）。このスクリプトは、不足している schoolId / tenantId を
// クラス文書から導出して後付けする。
//
// 導出ロジック（推測は一切しない。確実に辿れる場合だけ埋める）:
// - 文書に classId があれば classes/{classId} を引き、その schoolId / tenantId を使う。
// - クラス文書に tenantId が無ければ schools/{schoolId} から tenantId を引く。
// - submissions / responses は assignments / surveys のサブコレクションで、文書自体に
//   classId が無いため、親文書の classId / schoolId を使う（親がこの実行で後付け
//   対象になっている場合は、その計画値も含めて判定する）。
// - activities は文書 ID 自体が classId の場合があるため、classes/{文書ID} が
//   実在する場合に限り文書 ID を classId として使う。
// - portal_links のうち classId が無く tenantId だけがある文書は「テナント共通」
//   として意図的に schoolId を持たない設計なので、対象外として数える（未解決ではない）。
// - クラス文書が無い・クラス文書に schoolId が無い等で辿れない文書は SKIP して
//   理由とともにログに残す。絶対に推測で埋めない。
//
// 安全設計:
// - 実際に書き込むのは環境変数 BACKFILL_MODE が正確に 'apply' のときだけ。
//   それ以外（未設定・'report'・'dry-run'・タイプミス等）はすべてドライランで、
//   計画だけをログに出して一切書き込まない（fail-safe。patrol.mjs と同じ方針）。
// - 計画件数が BACKFILL_MAX_DOCS（既定500）を超えたら、書き込む前に中止する。
// - 書き込みは Firestore バッチ（1バッチ最大400件）で update のみ。新規作成・削除はしない。
// - 認証は Application Default Credentials（GitHub Actions では Workload Identity
//   Federation 経由でサービスアカウント gakuboard-patrol を借用）。鍵ファイルは使わない。
//   ※ 書き込みにはサービスアカウントへ Cloud Datastore User ロールが必要
//     （現状の gakuboard-patrol は閲覧のみ。付与は README 参照）。
//
// 終了コード: 未解決スキップがあっても正常終了は 0。計画が上限超過、書き込み失敗、
// または処理自体が異常終了した場合は非0。

import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const PROJECT_ID = 'gakuboard';

// --- 設定（環境変数） ---
const MODE = process.env.BACKFILL_MODE ?? 'report';
const APPLY = MODE === 'apply'; // 'apply' 以外は絶対に書き込まない
const MAX_DOCS = parsePositiveInt(process.env.BACKFILL_MAX_DOCS, 500);
const BATCH_LIMIT = 400; // Firestore バッチ上限 500 に対して余裕を持たせる

// トップレベルコレクション（この順で処理する。assignments / surveys の計画を
// サブコレクション判定で参照するため、サブコレクションは最後に処理する）
const TOP_LEVEL_COLLECTIONS = [
  'channels',
  'materials',
  'assignments',
  'surveys',
  'announcements',
  'portal_links',
  'activities',
];

// サブコレクション: collectionGroup で走査し、親文書から classId / schoolId を辿る
const SUBCOLLECTIONS = ['submissions', 'responses'];

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function log(message) {
  console.log(`[backfill ${new Date().toISOString()}] ${message}`);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

// コレクション別の集計。異常終了時にも途中経過を出せるようモジュールスコープに置く。
const stats = new Map(); // name -> { scanned, ok, planned, applied, skippedUnresolvable, skippedByDesign }
function statFor(name) {
  if (!stats.has(name)) {
    stats.set(name, {
      scanned: 0,
      ok: 0,
      planned: 0,
      applied: 0,
      skippedUnresolvable: 0,
      skippedByDesign: 0,
    });
  }
  return stats.get(name);
}

function printSummary() {
  log('--- summary ---');
  let totalPlanned = 0;
  let totalApplied = 0;
  for (const [name, s] of stats) {
    totalPlanned += s.planned;
    totalApplied += s.applied;
    log(
      `${name}: scanned=${s.scanned} alreadyOk=${s.ok} planned=${s.planned} ` +
        `applied=${s.applied} skippedUnresolvable=${s.skippedUnresolvable} ` +
        `skippedByDesign=${s.skippedByDesign}`,
    );
  }
  log(
    `total: planned=${totalPlanned} applied=${totalApplied} ` +
      `mode=${MODE} applyEnabled=${APPLY} maxDocs=${MAX_DOCS}`,
  );
}

async function main() {
  initializeApp({
    credential: applicationDefault(),
    projectId: PROJECT_ID,
  });
  const db = getFirestore();

  log(`start: project=${PROJECT_ID} mode=${MODE} applyEnabled=${APPLY} maxDocs=${MAX_DOCS}`);
  if (!APPLY) {
    log('dry-run mode: nothing will be written in this run');
  }

  // --- 導出用キャッシュ ---
  const classCache = new Map(); // classId -> { schoolId, tenantId } | null (文書なし)
  const schoolTenantCache = new Map(); // schoolId -> tenantId | null

  async function tenantIdOfSchool(schoolId) {
    if (!isNonEmptyString(schoolId)) return null;
    if (schoolTenantCache.has(schoolId)) return schoolTenantCache.get(schoolId);
    let tenantId = null;
    const snap = await db.doc(`schools/${schoolId}`).get();
    if (snap.exists && isNonEmptyString(snap.data().tenantId)) {
      tenantId = snap.data().tenantId;
    }
    schoolTenantCache.set(schoolId, tenantId);
    return tenantId;
  }

  // classes/{classId} から { schoolId, tenantId } を引く。文書が無ければ null。
  // tenantId はクラス文書 → 学校文書の順に辿る。辿れない項目は null のまま返す。
  async function resolveClass(classId) {
    if (!isNonEmptyString(classId)) return null;
    if (classCache.has(classId)) return classCache.get(classId);
    let resolved = null;
    const snap = await db.doc(`classes/${classId}`).get();
    if (snap.exists) {
      const data = snap.data();
      const schoolId = isNonEmptyString(data.schoolId) ? data.schoolId : null;
      let tenantId = isNonEmptyString(data.tenantId) ? data.tenantId : null;
      if (!tenantId && schoolId) tenantId = await tenantIdOfSchool(schoolId);
      resolved = { schoolId, tenantId };
    }
    classCache.set(classId, resolved);
    return resolved;
  }

  // この実行で計画した更新（パスコレクション → 設定予定フィールド）。
  // サブコレクションの判定で「親が後付けされた後の状態」を使うために保持する。
  const plannedByPath = new Map();
  const plannedUpdates = []; // { ref, fields, label }

  // 1件分の計画を作る。
  //   data: 文書データ, classIdHint: サブコレクションの場合の親由来 classId,
  //   parentSchoolId/parentTenantId: 親文書（計画込み）から得た所属
  // 戻り値: { fields } 計画あり / { ok: true } 変更不要 /
  //         { skip: 'unresolvable'|'byDesign', reason }
  async function planFor(collectionName, docId, data, hints = {}) {
    const hasSchool = isNonEmptyString(data.schoolId);
    const hasTenant = isNonEmptyString(data.tenantId);
    if (hasSchool && hasTenant) return { ok: true };

    // テナント共通 portal_links（classId なし・tenantId あり）は設計上 schoolId を持たない
    if (
      collectionName === 'portal_links' &&
      !hasSchool &&
      hasTenant &&
      !isNonEmptyString(data.classId) &&
      !hints.classId
    ) {
      return { skip: 'byDesign', reason: 'tenant-wide portal_link (no schoolId by design)' };
    }

    const fields = {};

    // schoolId の導出元: 親文書（サブコレクション）→ classId の順
    let schoolId = hasSchool ? data.schoolId : null;
    if (!schoolId && isNonEmptyString(hints.parentSchoolId)) {
      schoolId = hints.parentSchoolId;
      fields.schoolId = schoolId;
    }

    let classId = isNonEmptyString(data.classId) ? data.classId : hints.classId ?? null;
    if (!classId && collectionName === 'activities') {
      // activities は文書 ID = classId の場合がある。実在確認できた場合だけ採用する
      const byDocId = await resolveClass(docId);
      if (byDocId) classId = docId;
    }

    let classInfo = null;
    if (classId) classInfo = await resolveClass(classId);

    if (!schoolId && classInfo?.schoolId) {
      schoolId = classInfo.schoolId;
      fields.schoolId = schoolId;
    }

    if (!schoolId) {
      const reason = !classId
        ? 'no classId to derive from'
        : classInfo === null
          ? `class doc not found: classes/${classId}`
          : `class doc has no schoolId: classes/${classId}`;
      return { skip: 'unresolvable', reason };
    }

    // tenantId の導出元: 親 → クラス → 学校 の順
    if (!hasTenant) {
      const tenantId =
        (isNonEmptyString(hints.parentTenantId) ? hints.parentTenantId : null) ??
        classInfo?.tenantId ??
        (await tenantIdOfSchool(schoolId));
      if (tenantId) fields.tenantId = tenantId;
      // tenantId が辿れなくても schoolId が埋まるなら計画として成立させる
      // （tenantId は後からでも足せる。未設定のまま残ることはサマリで分かる）
    }

    if (Object.keys(fields).length === 0) return { ok: true };
    return { fields };
  }

  function registerPlan(collectionName, ref, fields) {
    plannedUpdates.push({ ref, fields, label: `${collectionName}/${ref.id}` });
    plannedByPath.set(ref.path, fields);
    const s = statFor(collectionName);
    s.planned += 1;
    log(
      `${APPLY ? 'plan(apply)' : 'plan(dry-run)'}: ${collectionName}/${ref.id} ` +
        `set ${JSON.stringify(fields)}`,
    );
  }

  async function processDoc(collectionName, snap, hints) {
    const s = statFor(collectionName);
    s.scanned += 1;
    const data = snap.data();
    const plan = await planFor(collectionName, snap.id, data, hints);
    if (plan.ok) {
      s.ok += 1;
    } else if (plan.skip === 'byDesign') {
      s.skippedByDesign += 1;
      log(`skip(by-design): ${collectionName}/${snap.id} reason=${plan.reason}`);
    } else if (plan.skip) {
      s.skippedUnresolvable += 1;
      log(`skip(unresolvable): ${collectionName}/${snap.id} reason=${plan.reason}`);
    } else {
      registerPlan(collectionName, snap.ref, plan.fields);
    }
  }

  // --- 走査: トップレベル ---
  for (const name of TOP_LEVEL_COLLECTIONS) {
    const snap = await db.collection(name).get();
    log(`scanning ${name}: ${snap.size} doc(s)`);
    for (const doc of snap.docs) {
      await processDoc(name, doc);
    }
  }

  // --- 走査: サブコレクション（親文書の実データ + この実行の計画を合成して判定） ---
  for (const name of SUBCOLLECTIONS) {
    const snap = await db.collectionGroup(name).get();
    log(`scanning ${name} (collectionGroup): ${snap.size} doc(s)`);
    for (const doc of snap.docs) {
      const parentRef = doc.ref.parent.parent;
      const hints = {};
      if (parentRef) {
        const parentSnap = await parentRef.get();
        if (parentSnap.exists) {
          const parentData = {
            ...parentSnap.data(),
            ...(plannedByPath.get(parentRef.path) ?? {}),
          };
          if (isNonEmptyString(parentData.classId)) hints.classId = parentData.classId;
          if (isNonEmptyString(parentData.schoolId)) hints.parentSchoolId = parentData.schoolId;
          if (isNonEmptyString(parentData.tenantId)) hints.parentTenantId = parentData.tenantId;
        }
      }
      await processDoc(name, doc, hints);
    }
  }

  // --- 上限チェック（書き込む前に必ず判定する） ---
  if (plannedUpdates.length > MAX_DOCS) {
    console.error(
      `[backfill] abort: planned changes ${plannedUpdates.length} exceed ` +
        `BACKFILL_MAX_DOCS=${MAX_DOCS}. Nothing was written. ` +
        'Raise BACKFILL_MAX_DOCS deliberately if this is expected.',
    );
    printSummary();
    return 1;
  }

  // --- 書き込み（apply のときだけ・バッチ分割） ---
  let writeFailed = 0;
  if (APPLY && plannedUpdates.length > 0) {
    for (let i = 0; i < plannedUpdates.length; i += BATCH_LIMIT) {
      const chunk = plannedUpdates.slice(i, i + BATCH_LIMIT);
      const batch = db.batch();
      for (const u of chunk) batch.update(u.ref, u.fields);
      try {
        await batch.commit();
        for (const u of chunk) {
          const collName = u.label.slice(0, u.label.lastIndexOf('/'));
          statFor(collName).applied += 1;
        }
        log(`applied batch: ${chunk.length} update(s)`);
      } catch (err) {
        writeFailed += chunk.length;
        console.error(
          `[backfill] batch commit failed (${chunk.length} update(s)): ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  printSummary();
  if (!APPLY) {
    log('dry-run complete: nothing was written. Re-run with BACKFILL_MODE=apply to write.');
  }
  return writeFailed > 0 ? 1 : 0;
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    console.error(
      `[backfill] fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
    );
    printSummary();
    process.exit(1);
  });
