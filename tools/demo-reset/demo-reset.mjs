// デモテナント定期リセット（3日ごと）。
// 初回実行時は基準（baseline）として現在のデモ文書IDを記録するだけで削除しない。
// 以後は baseline に無い文書（デモ利用中に作られたもの）だけを削除する。
// アカウント・MFA登録・テナント/学校/クラス/ユーザー等の骨格は対象外。
// 削除は DEMO_RESET_MODE=delete のときだけ。既定は report（報告のみ）。
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const PROJECT_ID = 'gakuboard';
const DEMO_TENANT_ID = process.env.DEMO_TENANT_ID || 'vxtRCknvHeYlMsJbDmsZ';
const MODE = process.env.DEMO_RESET_MODE || 'report';
const FORCE = process.env.DEMO_RESET_FORCE === '1';
const MAX_DELETE = 2000;
const INTERVAL_MS = 72 * 60 * 60 * 1000; // 3日
// tenantId フィールドを持つ内容系コレクションのみ（骨格・監査・設定は除外）。
const COLLECTIONS = [
  'announcements', 'assignments', 'attendance', 'calendarDays', 'channels',
  'class_posts', 'confirmations', 'daily_records', 'materials', 'meetings',
  'portal_links', 'posts', 'quizzes', 'quizAnswers', 'responses',
  'scheduleOverrides', 'schoolEvents', 'scores', 'submissions', 'surveys',
  'activities', 'parentMessages', 'qa', 'active_boards',
];
const STATE_DOC = 'private_config/demoResetState';

function log(m) { console.log(`[demo-reset ${new Date().toISOString()}] ${m}`); }

async function listDemoDocs(db, col) {
  const snap = await db.collection(col)
    .where('tenantId', '==', DEMO_TENANT_ID).limit(MAX_DELETE + 1).get();
  return snap.docs;
}

async function main() {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(DEMO_TENANT_ID)) throw new Error('bad tenant id');
  initializeApp({ credential: applicationDefault(), projectId: PROJECT_ID });
  const db = getFirestore();
  const stateRef = db.doc(STATE_DOC);
  const state = (await stateRef.get()).data() || {};
  const now = Date.now();

  if (!state.baseline) {
    const baseline = {};
    for (const col of COLLECTIONS) {
      baseline[col] = (await listDemoDocs(db, col)).map((d) => d.id);
    }
    log(`baseline記録: ${Object.entries(baseline)
      .map(([c, ids]) => `${c}=${ids.length}`).join(' ')}`);
    if (MODE === 'delete') {
      await stateRef.set({ baseline, baselineAt: FieldValue.serverTimestamp(),
        lastResetAt: now }, { merge: true });
      log('baselineを保存しました（今回は削除なし）');
    } else log('reportモードのため保存しません');
    return;
  }

  if (!FORCE && state.lastResetAt && now - state.lastResetAt < INTERVAL_MS) {
    log(`前回から72時間未満のためskip（last=${new Date(state.lastResetAt).toISOString()}）`);
    return;
  }

  let total = 0;
  const targets = [];
  for (const col of COLLECTIONS) {
    const keep = new Set(state.baseline[col] || []);
    for (const doc of await listDemoDocs(db, col)) {
      // 二重確認: tenantIdがデモと一致する文書だけ。
      if (doc.data().tenantId !== DEMO_TENANT_ID) continue;
      if (!keep.has(doc.id)) targets.push(doc.ref);
    }
  }
  log(`削除対象: ${targets.length}件 mode=${MODE}`);
  if (targets.length > MAX_DELETE) throw new Error('対象が上限超過。中止します');
  if (MODE !== 'delete') { log('reportモードのため削除しません'); return; }
  for (let i = 0; i < targets.length; i += 400) {
    const batch = db.batch();
    for (const ref of targets.slice(i, i + 400)) batch.delete(ref);
    await batch.commit();
    total += Math.min(400, targets.length - i);
  }
  await stateRef.set({ lastResetAt: now, lastDeleted: total }, { merge: true });
  log(`削除完了: ${total}件`);
}

main().catch((e) => { console.error(e); process.exit(1); });
