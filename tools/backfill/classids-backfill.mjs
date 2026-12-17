// GakuBoard classIds バックフィル (ルール v3.22 対応・一回限り想定)
//
// 役割: ルール v3.22 では先生の users read が「担当クラスの生徒のみ」に
// 制限され、判定にトップレベル classId と新フィールド classIds
// (classId + affiliations[].classId の非正規化配列) を使う。既存の
// users 文書には classIds が無いため、ルールデプロイ前にこのスクリプトで
// 全 users の classIds を導出して後付けする。
//
// デプロイ順序 (必須): クライアント (classIds 付与・同期と先生クエリ形の
// 変更) → このバックフィル (BACKFILL_MODE=apply) → ルール v3.22。
// 逆順だと affiliations のみに所属を持つ担当生徒を先生が読めなくなる。
//
// 導出ロジック (推測は一切しない):
// - トップレベル classId (空でない文字列の場合) を先頭に、
//   affiliations 配列の各要素の classId (要素がオブジェクトで、
//   classId が空でない文字列の場合) を順に集める。
// - 重複は除去し、最大10件で打ち切る (ルール側の上限と揃える。
//   11件目以降は classIds に入らないため、そのクラスの先生は
//   トップレベル classId 経由でしか読めない点に注意)。
// - classId も affiliations も無い/不正な文書は classIds = [] とする。
// - 既存 classIds が導出結果と完全一致 (順序含む) する文書は更新しない。
//   差分がある文書だけを update する (新規作成・削除はしない)。
//
// 安全設計 (backfill.mjs と同じ方針):
// - 実際に書き込むのは環境変数 BACKFILL_MODE が正確に 'apply' のときだけ。
//   それ以外 (未設定・'report'・'dry-run'・タイプミス等) はすべて
//   ドライランで、件数だけをログに出して一切書き込まない (fail-safe)。
// - 計画件数が BACKFILL_MAX_DOCS (既定500) を超えたら、書き込む前に中止する。
// - 書き込みは Firestore バッチ (1バッチ最大400件) で update のみ。
// - ログに個人情報を出さない: uid・氏名・メール・classId の値は一切
//   出力せず、件数のみを出す。
// - 認証は Application Default Credentials (GitHub Actions では Workload
//   Identity Federation 経由)。鍵ファイルは使わない。書き込みには
//   サービスアカウントへ Cloud Datastore User ロールが必要 (README 参照)。
//
// 終了コード: 正常終了は 0。計画が上限超過、書き込み失敗、または処理
// 自体が異常終了した場合は非0。

import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const PROJECT_ID = 'gakuboard';

// --- 設定 (環境変数) ---
const MODE = process.env.BACKFILL_MODE ?? 'report';
const APPLY = MODE === 'apply'; // 'apply' 以外は絶対に書き込まない
const MAX_DOCS = parsePositiveInt(process.env.BACKFILL_MAX_DOCS, 500);
const BATCH_LIMIT = 400; // Firestore バッチ上限 500 に対して余裕を持たせる
const MAX_CLASS_IDS = 10; // ルール v3.22 の classIds 上限と揃える

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function log(message) {
  console.log(`[classids-backfill ${new Date().toISOString()}] ${message}`);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

// users 文書データから classIds を導出する。
// classId (トップレベル) → affiliations[].classId の順、文字列のみ、
// 重複除去、最大10件。
function deriveClassIds(data) {
  const seen = new Set();
  const result = [];
  const add = (v) => {
    if (isNonEmptyString(v) && !seen.has(v) && result.length < MAX_CLASS_IDS) {
      seen.add(v);
      result.push(v);
    }
  };
  add(data?.classId);
  if (Array.isArray(data?.affiliations)) {
    for (const entry of data.affiliations) {
      if (entry && typeof entry === 'object') add(entry.classId);
    }
  }
  return result;
}

// 既存 classIds が導出結果と完全一致するか (順序含む)。
// 型不正 (配列でない・文字列以外を含む) は不一致として上書き対象にする。
function classIdsEqual(existing, derived) {
  return (
    Array.isArray(existing) &&
    existing.length === derived.length &&
    existing.every((v, i) => v === derived[i])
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

  const snap = await db.collection('users').get();
  log(`scanning users: ${snap.size} doc(s)`);

  const plannedUpdates = []; // { ref, classIds }
  let alreadyOk = 0;
  let truncated = 0; // 導出元が11件以上あり最大10件で打ち切った文書数
  for (const doc of snap.docs) {
    const data = doc.data();
    const derived = deriveClassIds(data);
    // 打ち切り検出用に上限なしでも数える (件数のみログに出す)
    const distinct = new Set();
    if (isNonEmptyString(data?.classId)) distinct.add(data.classId);
    if (Array.isArray(data?.affiliations)) {
      for (const entry of data.affiliations) {
        if (entry && typeof entry === 'object' && isNonEmptyString(entry.classId)) {
          distinct.add(entry.classId);
        }
      }
    }
    if (distinct.size > MAX_CLASS_IDS) truncated += 1;

    if (classIdsEqual(data?.classIds, derived)) {
      alreadyOk += 1;
    } else {
      plannedUpdates.push({ ref: doc.ref, classIds: derived });
    }
  }

  log(
    `plan: scanned=${snap.size} alreadyOk=${alreadyOk} ` +
      `planned=${plannedUpdates.length} truncatedOver10=${truncated}`,
  );

  // --- 上限チェック (書き込む前に必ず判定する) ---
  if (plannedUpdates.length > MAX_DOCS) {
    console.error(
      `[classids-backfill] abort: planned changes ${plannedUpdates.length} exceed ` +
        `BACKFILL_MAX_DOCS=${MAX_DOCS}. Nothing was written. ` +
        'Raise BACKFILL_MAX_DOCS deliberately if this is expected.',
    );
    return 1;
  }

  // --- 書き込み (apply のときだけ・バッチ分割) ---
  let applied = 0;
  let writeFailed = 0;
  if (APPLY && plannedUpdates.length > 0) {
    for (let i = 0; i < plannedUpdates.length; i += BATCH_LIMIT) {
      const chunk = plannedUpdates.slice(i, i + BATCH_LIMIT);
      const batch = db.batch();
      for (const u of chunk) batch.update(u.ref, { classIds: u.classIds });
      try {
        await batch.commit();
        applied += chunk.length;
        log(`applied batch: ${chunk.length} update(s)`);
      } catch (err) {
        writeFailed += chunk.length;
        console.error(
          `[classids-backfill] batch commit failed (${chunk.length} update(s)): ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  log(
    `summary: scanned=${snap.size} alreadyOk=${alreadyOk} ` +
      `planned=${plannedUpdates.length} applied=${applied} ` +
      `writeFailed=${writeFailed} truncatedOver10=${truncated} ` +
      `mode=${MODE} applyEnabled=${APPLY} maxDocs=${MAX_DOCS}`,
  );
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
      `[classids-backfill] fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
    );
    process.exit(1);
  });
