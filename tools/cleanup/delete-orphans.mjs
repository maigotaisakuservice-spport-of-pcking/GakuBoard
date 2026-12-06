// GakuBoard 孤児データ削除 (一回限り想定)
//
// 役割: 2026-01-29 作成の旧テナントの文書のうち、参照先のクラス文書が既に
// 削除されているため誰からも開けず、バックフィルでも復旧できない「孤児」
// 12件を削除する。削除対象は下の TARGETS に固定されており、それ以外は
// 一切触らない。対象は 2026-12-05 の backfill ドライラン
// (Actions run 47469224013) で skippedUnresolvable と判定された文書と一致する。
//
// 安全設計:
// - 実際に削除するのは環境変数 DELETE_ORPHANS が正確に 'confirm' のときだけ。
//   それ以外（未設定・'dry-run'・タイプミス等）はすべてドライランで、対象の
//   存在確認とフィールド要約だけをログに出して一切削除しない（fail-safe。
//   backfill.mjs / patrol.mjs と同じ方針）。
// - 削除前に各文書を再取得し、孤児条件（classId が削除済みクラス2件のいずれか、
//   または activities は文書 ID が screenshare_<削除済みクラス>）を満たすこと
//   を再確認する。条件を満たさなくなった文書は SKIP して削除しない。
// - 解決できた対象がちょうど12件でなければ、削除モードでは削除前に中止する。
// - submissions は親が不明なサブコレクションのため、collectionGroup で文書 ID
//   検索してフルパスを解決する。0件または2件以上見つかったら中止する。
// - 削除は1件ずつ行い、結果を1件ずつログに残す。失敗した文書があれば終了
//   コード1で終わる（成功した分は戻さない。対象は孤児であり再作成されないため）。
// - 認証は Application Default Credentials（GitHub Actions では Workload Identity
//   Federation 経由でサービスアカウント gakuboard-patrol を借用）。鍵ファイルは使わない。
//   ※ 削除にはサービスアカウントへ Cloud Datastore User ロールが必要
//     （現状の gakuboard-patrol は閲覧のみ。付与は README 参照）。
//
// 終了コード: 正常終了は 0。解決件数の不一致による中止、削除失敗、または
// 処理自体が異常終了した場合は非0。

import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const PROJECT_ID = 'gakuboard';

// --- 設定（環境変数） ---
const MODE = process.env.DELETE_ORPHANS ?? '';
const CONFIRM = MODE === 'confirm'; // 'confirm' 以外は絶対に削除しない

// 削除済みのクラス文書（孤児条件の判定に使う）。これ以外を指す文書は削除しない。
const DELETED_CLASSES = [
  '8c9p5rZKNotQ8xDKBPvf',
  'kU3r4ofCEYCFLRD2TSoL',
];

// 削除対象（固定12件）。ユーザー承認済みの一覧と一致させること。
const TARGETS = [
  { collection: 'channels', id: 'REHMmyE7AGn9BKm9w4qy' },
  { collection: 'channels', id: 'yxL4eRPOXkHYIgdkdBs6' },
  { collection: 'materials', id: '9jHtfJSmeKFZWGn7eWY5' },
  { collection: 'materials', id: 'hH1VY8TOp3BO1VogH3iK' },
  { collection: 'assignments', id: '8qFjdZ3UPg4tIhkyW5Rd' },
  { collection: 'surveys', id: 'tl7oRdmEeicx82Iwma1D' },
  { collection: 'announcements', id: '499oZGIAVG0mxdcPlK1g' },
  { collection: 'announcements', id: 'RyNnt0KcxwWHO1AT7MkX' },
  { collection: 'portal_links', id: 'o2yXxHQfJmDZkK4mDlfL' },
  { collection: 'activities', id: 'screenshare_8c9p5rZKNotQ8xDKBPvf' },
  { collection: 'activities', id: 'screenshare_kU3r4ofCEYCFLRD2TSoL' },
  // サブコレクション（親不明のため実行時に collectionGroup で解決する）
  { collection: 'submissions', id: 'CJ9GXv56PeKdrDoi0Du7', subcollection: true },
];

const EXPECTED_COUNT = 12;

function log(message) {
  console.log(`[delete-orphans ${new Date().toISOString()}] ${message}`);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

// ログ用に文書データを要約する（値が長い場合は切り詰める）。
function summarizeFields(data) {
  const out = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === null || value === undefined) {
      out[key] = String(value);
    } else if (typeof value === 'string') {
      out[key] = value.length > 80 ? `${value.slice(0, 80)}…` : value;
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else if (value instanceof Date) {
      out[key] = value.toISOString();
    } else if (typeof value === 'object' && 'seconds' in value) {
      // Firestore Timestamp
      out[key] = new Date(value.seconds * 1000).toISOString();
    } else {
      out[key] = '[object]';
    }
  }
  return JSON.stringify(out);
}

// 孤児条件の再確認。満たす場合のみ削除してよい。
// 戻り値: { ok: true } / { ok: false, reason }
function verifyOrphan(target, data) {
  const classId = data.classId;
  if (isNonEmptyString(classId)) {
    if (DELETED_CLASSES.includes(classId)) return { ok: true };
    return { ok: false, reason: `classId points to a live class: classes/${classId}` };
  }
  if (target.collection === 'activities') {
    // activities は文書 ID = screenshare_<クラスID>。削除済みクラスに一致すれば孤児。
    const match = /^screenshare_(.+)$/.exec(target.id);
    if (match && DELETED_CLASSES.includes(match[1])) return { ok: true };
    return { ok: false, reason: `activities doc id does not match a deleted class: ${target.id}` };
  }
  // classId が無く、activities でもない文書は孤児条件を確認できない
  return { ok: false, reason: 'no classId to verify orphan condition' };
}

async function main() {
  initializeApp({
    credential: applicationDefault(),
    projectId: PROJECT_ID,
  });
  const db = getFirestore();

  log(`start: project=${PROJECT_ID} mode=${MODE} confirm=${CONFIRM}`);
  if (!CONFIRM) {
    log('dry-run mode: nothing will be deleted in this run');
  }

  const stats = { resolved: 0, verified: 0, deleted: 0, skipped: 0, missing: 0, failed: 0 };
  const toDelete = []; // { ref, label }

  // --- 解決: submissions（サブコレクション）を collectionGroup で探す ---
  const submissionTarget = TARGETS.find((t) => t.subcollection);
  let submissionRef = null;
  {
    const snap = await db.collectionGroup('submissions').get();
    const matches = snap.docs.filter((doc) => doc.id === submissionTarget.id);
    if (matches.length === 0) {
      console.error(
        `[delete-orphans] abort: submissions/${submissionTarget.id} not found ` +
          `(collectionGroup resolved 0 docs). Nothing was deleted.`,
      );
      return 1;
    }
    if (matches.length > 1) {
      console.error(
        `[delete-orphans] abort: submissions/${submissionTarget.id} resolved to ` +
          `${matches.length} docs (expected exactly 1). Nothing was deleted.`,
      );
      return 1;
    }
    submissionRef = matches[0].ref;
    log(`resolved: submissions/${submissionTarget.id} -> ${submissionRef.path}`);
  }

  // --- 各対象の存在確認と孤児条件の再確認 ---
  for (const target of TARGETS) {
    const label = `${target.collection}/${target.id}`;
    const ref = target.subcollection
      ? submissionRef
      : db.collection(target.collection).doc(target.id);
    const snap = await ref.get();
    if (!snap.exists) {
      stats.missing += 1;
      log(`missing: ${label} (already gone)`);
      continue;
    }
    stats.resolved += 1;
    const data = snap.data();

    // submissions は親 assignment の classId で孤児条件を確認する
    let check;
    if (target.subcollection) {
      const parentRef = ref.parent.parent;
      if (!parentRef) {
        check = { ok: false, reason: 'no parent document reference' };
      } else {
        const parentSnap = await parentRef.get();
        if (!parentSnap.exists) {
          // 親 assignment 自体が既に無い = 親子とも孤児。削除してよい。
          check = { ok: true };
          log(`verify: ${label} parent assignment already gone (orphan)`);
        } else {
          const parentClassId = parentSnap.data().classId;
          if (isNonEmptyString(parentClassId) && DELETED_CLASSES.includes(parentClassId)) {
            check = { ok: true };
          } else {
            check = {
              ok: false,
              reason: `parent assignment classId is not a deleted class: ${parentClassId}`,
            };
          }
        }
      }
    } else {
      check = verifyOrphan(target, data);
    }

    if (!check.ok) {
      stats.skipped += 1;
      log(`skip: ${label} reason=${check.reason} fields=${summarizeFields(data)}`);
      continue;
    }
    stats.verified += 1;
    log(
      `${CONFIRM ? 'verified(delete)' : 'verified(dry-run)'}: ${label} ` +
        `fields=${summarizeFields(data)}`,
    );
    toDelete.push({ ref, label });
  }

  // --- 件数チェック（削除モードでは削除前に必ず判定する） ---
  if (stats.resolved !== EXPECTED_COUNT) {
    console.error(
      `[delete-orphans] resolved count is ${stats.resolved}, expected exactly ` +
        `${EXPECTED_COUNT}. ${CONFIRM ? 'Aborting before any deletion.' : 'Check the list above.'}`,
    );
    if (CONFIRM) return 1;
  }
  if (CONFIRM && toDelete.length !== EXPECTED_COUNT) {
    console.error(
      `[delete-orphans] abort: verified targets ${toDelete.length} != expected ` +
        `${EXPECTED_COUNT} (skipped=${stats.skipped} missing=${stats.missing}). ` +
        'Nothing was deleted.',
    );
    return 1;
  }

  // --- 削除（confirm のときだけ・1件ずつ） ---
  if (CONFIRM) {
    for (const { ref, label } of toDelete) {
      try {
        await ref.delete();
        stats.deleted += 1;
        log(`deleted: ${label}`);
      } catch (err) {
        stats.failed += 1;
        console.error(
          `[delete-orphans] delete failed: ${label}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  log(
    `--- summary --- resolved=${stats.resolved} verified=${stats.verified} ` +
      `deleted=${stats.deleted} skipped=${stats.skipped} missing=${stats.missing} ` +
      `failed=${stats.failed} mode=${MODE} confirm=${CONFIRM}`,
  );
  if (!CONFIRM) {
    log('dry-run complete: nothing was deleted. Re-run with DELETE_ORPHANS=confirm to delete.');
  }
  return stats.failed > 0 ? 1 : 0;
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    console.error(
      `[delete-orphans] fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
    );
    process.exit(1);
  });
