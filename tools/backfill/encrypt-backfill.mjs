// GakuBoard 個人情報フィールド暗号化バックフィル (ルール v3.23 対応)
//
// 役割: 既存文書の個人情報フィールドをテナント鍵で AES-256-GCM 暗号化し、
// 'enc:v2:' (文字列値) / 'enc:v2j:' (数値・配列・マップ等の JSON 化した値)
// 形式へ移行する。平文・暗号文両対応のルール v3.23 と暗号文を復号できる
// クライアントが先に公開されていることが前提 (逆順だと平文前提の旧
// クライアントが暗号文を表示してしまう)。
//
// 対象コレクションとフィールド:
// - users: name / kana / email / attendanceNumber
// - publicProfiles: name
// - daily_records: studentName / mood / temperature / comment / handlingNote
// - attendance (トップレベル + classes/{id}/attendance): studentName / reason
// - channels/{id}/messages: text / senderName / replyTo / mentionNames
// - assignments/{id}/submissions: studentName / comment / feedback
// - quizzes/{id}/scores: comment / studentName (存在する場合のみ)
// - quizAnswers: answers / studentName
// - supportTickets: subject / body / email
//
// 暗号化方式 (tools/lockout/crypto.mjs の encryptValue を再利用):
// - AAD は「文書パス + 改行 + フィールド名」(js/field-crypto.js と同一)。
//   クライアント側の復号も同じ AAD を使うこと。暗号文を別文書・別
//   フィールドへ移植しても復号できない。
// - 既に暗号化済みの値 (enc:v1/v1j/v2/v2j) はスキップする (再実行可能・
//   二重暗号化しない)。null / 欠落 / 空文字列もそのまま残す。
// - Timestamp 等 JSON 化で型が壊れる値を含むフィールドは暗号化せず
//   スキップとして数える (推測で変換しない)。
//
// テナント鍵:
// - 環境変数 TENANT_KEYS_JSON に JSON オブジェクト
//   {"<tenantId>": "<base64 の32バイト鍵>", ...} を渡す。鍵はログに
//   一切出さない。鍵ファイルは使わない。
// - 文書のテナントは文書の tenantId、無ければ schoolId / classId 経由、
//   publicProfiles は users 文書、DM チャンネルの messages はメンバー
//   の users 文書から解決する。解決できない文書 (tenantId を持たない
//   super_admin の users 等) は暗号化せずスキップとして数える。
// - apply 時に、暗号化が必要な文書のテナント鍵が1つでも欠けていたら
//   何も書き込まずに中止する (一部テナントだけ暗号化される状態を防ぐ)。
//   dry-run は鍵なしでも件数確認だけできる。
//
// 安全設計 (classids-backfill.mjs と同じ方針):
// - 実際に書き込むのは BACKFILL_MODE が正確に 'apply' のときだけ。
//   それ以外はすべてドライランで件数のみログに出す (fail-safe)。
// - 計画件数 (更新文書数) が BACKFILL_MAX_DOCS (既定5000) を超えたら
//   書き込む前に中止する。
// - 書き込みは Firestore バッチ (1バッチ最大400件) で対象フィールドの
//   update のみ。新規作成・削除はしない。
// - ログに個人情報を出さない: 文書ID・氏名・メール・テナントID・鍵は
//   一切出力せず、コレクション名と件数のみを出す。
// - 認証は Application Default Credentials (GitHub Actions では Workload
//   Identity Federation 経由)。書き込みにはサービスアカウントへ
//   Cloud Datastore User ロールが必要。
//
// 終了コード: 正常終了は 0。計画が上限超過、apply 時の鍵不足、
// 書き込み失敗、異常終了は非0。

import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { encryptValue, isEncryptedValue, keyFromBase64 } from '../lockout/crypto.mjs';

const PROJECT_ID = 'gakuboard';

// --- 設定 (環境変数) ---
const MODE = process.env.BACKFILL_MODE ?? 'report';
const APPLY = MODE === 'apply'; // 'apply' 以外は絶対に書き込まない
const MAX_DOCS = parsePositiveInt(process.env.BACKFILL_MAX_DOCS, 5000);
const BATCH_LIMIT = 400; // Firestore バッチ上限 500 に対して余裕を持たせる

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function log(message) {
  console.log(`[encrypt-backfill ${new Date().toISOString()}] ${message}`);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

// TENANT_KEYS_JSON を { tenantId: Buffer(32) } に変換する。
// 未設定は空 (dry-run の件数確認用)。形式不正は例外で中止する
// (鍵の値はエラーメッセージにも含めない)。
function loadTenantKeys() {
  const raw = process.env.TENANT_KEYS_JSON;
  const keys = new Map();
  if (!isNonEmptyString(raw)) return keys;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('TENANT_KEYS_JSON is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('TENANT_KEYS_JSON must be a JSON object {tenantId: base64key}');
  }
  for (const [tenantId, base64] of Object.entries(parsed)) {
    keys.set(tenantId, keyFromBase64(base64)); // 長さ不正はここで例外
  }
  return keys;
}

// JSON 化しても型が壊れない値か (文字列・有限数値・真偽値・null・
// 配列・プレーンオブジェクトのみ。Timestamp / Date / GeoPoint 等は不可)。
function isJsonSafe(value) {
  if (value === null) return true;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return true;
  if (t === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonSafe);
  if (t === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.values(value).every(isJsonSafe);
  }
  return false;
}

// --- 集計 ---
const stats = new Map(); // label -> counters
function statFor(label) {
  if (!stats.has(label)) {
    stats.set(label, {
      scanned: 0,
      plannedDocs: 0,
      plannedFields: 0,
      alreadyEncrypted: 0,
      emptyOrAbsent: 0,
      unsafeSkipped: 0,
      noTenantDocs: 0,
    });
  }
  return stats.get(label);
}

// 計画: { ref, path, tenantId, values: {field: 平文値} }
// 暗号化は書き込み直前に行う (dry-run では鍵が無くても数えられるように)。
const planned = [];
const tenantsNeedingKey = new Set();

function planDoc(label, doc, tenantId, fields) {
  const st = statFor(label);
  st.scanned += 1;
  const data = doc.data() ?? {};
  const values = {};
  for (const field of fields) {
    if (!(field in data) || data[field] === null || data[field] === '') {
      st.emptyOrAbsent += 1;
      continue;
    }
    if (isEncryptedValue(data[field])) {
      st.alreadyEncrypted += 1;
      continue;
    }
    if (!isJsonSafe(data[field])) {
      st.unsafeSkipped += 1;
      continue;
    }
    values[field] = data[field];
  }
  if (Object.keys(values).length === 0) return;
  if (!isNonEmptyString(tenantId)) {
    st.noTenantDocs += 1;
    return;
  }
  st.plannedDocs += 1;
  st.plannedFields += Object.keys(values).length;
  tenantsNeedingKey.add(tenantId);
  planned.push({ ref: doc.ref, path: doc.ref.path, tenantId, values });
}

async function main() {
  const tenantKeys = loadTenantKeys();
  initializeApp({
    credential: applicationDefault(),
    projectId: PROJECT_ID,
  });
  const db = getFirestore();

  log(
    `start: project=${PROJECT_ID} mode=${MODE} applyEnabled=${APPLY} ` +
      `maxDocs=${MAX_DOCS} tenantKeysProvided=${tenantKeys.size}`,
  );
  if (!APPLY) {
    log('dry-run mode: nothing will be written in this run');
  }

  // --- テナント解決用マップ ---
  // schools: schoolId -> tenantId / classes: classId -> tenantId
  // users: uid -> tenantId / quizzes: quizId -> tenantId
  const schoolTenant = new Map();
  const schoolsSnap = await db.collection('schools').get();
  for (const doc of schoolsSnap.docs) {
    if (isNonEmptyString(doc.data()?.tenantId)) schoolTenant.set(doc.id, doc.data().tenantId);
  }
  const classTenant = new Map();
  const classesSnap = await db.collection('classes').get();
  for (const doc of classesSnap.docs) {
    const d = doc.data() ?? {};
    const tenantId = isNonEmptyString(d.tenantId)
      ? d.tenantId
      : isNonEmptyString(d.schoolId)
        ? schoolTenant.get(d.schoolId)
        : null;
    if (isNonEmptyString(tenantId)) classTenant.set(doc.id, tenantId);
  }
  // 文書データからテナントを解決する (tenantId -> schoolId -> classId)。
  const resolveTenant = (data) => {
    if (!data || typeof data !== 'object') return null;
    if (isNonEmptyString(data.tenantId)) return data.tenantId;
    if (isNonEmptyString(data.schoolId) && schoolTenant.has(data.schoolId)) {
      return schoolTenant.get(data.schoolId);
    }
    if (isNonEmptyString(data.classId) && classTenant.has(data.classId)) {
      return classTenant.get(data.classId);
    }
    return null;
  };

  // --- users ---
  const userTenant = new Map();
  const usersSnap = await db.collection('users').get();
  for (const doc of usersSnap.docs) {
    const tenantId = resolveTenant(doc.data());
    if (isNonEmptyString(tenantId)) userTenant.set(doc.id, tenantId);
    planDoc('users', doc, tenantId, ['name', 'kana', 'email', 'attendanceNumber']);
  }

  // --- publicProfiles (tenantId を持たないため users / school 経由) ---
  const profilesSnap = await db.collection('publicProfiles').get();
  for (const doc of profilesSnap.docs) {
    const tenantId = userTenant.get(doc.id) ?? resolveTenant(doc.data());
    planDoc('publicProfiles', doc, tenantId, ['name']);
  }

  // --- daily_records ---
  const dailySnap = await db.collection('daily_records').get();
  for (const doc of dailySnap.docs) {
    planDoc('daily_records', doc, resolveTenant(doc.data()), [
      'studentName',
      'mood',
      'temperature',
      'comment',
      'handlingNote',
    ]);
  }

  // --- attendance (トップレベル) ---
  const attendanceSnap = await db.collection('attendance').get();
  for (const doc of attendanceSnap.docs) {
    planDoc('attendance', doc, resolveTenant(doc.data()), ['studentName', 'reason']);
  }

  // --- classes/{id}/attendance ---
  for (const classDoc of classesSnap.docs) {
    const subSnap = await classDoc.ref.collection('attendance').get();
    for (const doc of subSnap.docs) {
      const tenantId = resolveTenant(doc.data()) ?? classTenant.get(classDoc.id) ?? null;
      planDoc('classes/attendance', doc, tenantId, ['studentName', 'reason']);
    }
  }

  // --- channels/{id}/messages ---
  const channelsSnap = await db.collection('channels').get();
  for (const channelDoc of channelsSnap.docs) {
    const channelData = channelDoc.data() ?? {};
    let tenantId = resolveTenant(channelData);
    if (!isNonEmptyString(tenantId) && Array.isArray(channelData.memberUids)) {
      // DM 等 tenantId の無いチャンネルはメンバーの所属テナントで解決する。
      // メンバー間でテナントが食い違う場合は解決不能としてスキップする。
      const memberTenants = new Set(
        channelData.memberUids
          .map((uid) => userTenant.get(uid))
          .filter((t) => isNonEmptyString(t)),
      );
      if (memberTenants.size === 1) tenantId = [...memberTenants][0];
    }
    const subSnap = await channelDoc.ref.collection('messages').get();
    for (const doc of subSnap.docs) {
      planDoc('channels/messages', doc, tenantId, [
        'text',
        'senderName',
        'replyTo',
        'mentionNames',
      ]);
    }
  }

  // --- assignments/{id}/submissions ---
  const assignmentsSnap = await db.collection('assignments').get();
  for (const assignmentDoc of assignmentsSnap.docs) {
    const tenantId = resolveTenant(assignmentDoc.data());
    const subSnap = await assignmentDoc.ref.collection('submissions').get();
    for (const doc of subSnap.docs) {
      planDoc('assignments/submissions', doc, tenantId, [
        'studentName',
        'comment',
        'feedback',
      ]);
    }
  }

  // --- quizzes/{id}/scores (+ quizAnswers 用に quizId -> tenantId を保持) ---
  const quizTenant = new Map();
  const quizzesSnap = await db.collection('quizzes').get();
  for (const quizDoc of quizzesSnap.docs) {
    const tenantId = resolveTenant(quizDoc.data());
    if (isNonEmptyString(tenantId)) quizTenant.set(quizDoc.id, tenantId);
    const subSnap = await quizDoc.ref.collection('scores').get();
    for (const doc of subSnap.docs) {
      planDoc('quizzes/scores', doc, tenantId, ['comment', 'studentName']);
    }
  }

  // --- quizAnswers ---
  const quizAnswersSnap = await db.collection('quizAnswers').get();
  for (const doc of quizAnswersSnap.docs) {
    const data = doc.data() ?? {};
    const tenantId =
      resolveTenant(data) ??
      (isNonEmptyString(data.quizId) ? quizTenant.get(data.quizId) : null) ??
      null;
    planDoc('quizAnswers', doc, tenantId, ['answers', 'studentName']);
  }

  // --- supportTickets ---
  const ticketsSnap = await db.collection('supportTickets').get();
  for (const doc of ticketsSnap.docs) {
    planDoc('supportTickets', doc, resolveTenant(doc.data()), ['subject', 'body', 'email']);
  }

  // --- 計画サマリ (件数のみ) ---
  let totalPlannedFields = 0;
  for (const [label, st] of stats) {
    totalPlannedFields += st.plannedFields;
    log(
      `plan ${label}: scanned=${st.scanned} plannedDocs=${st.plannedDocs} ` +
        `plannedFields=${st.plannedFields} alreadyEncrypted=${st.alreadyEncrypted} ` +
        `emptyOrAbsent=${st.emptyOrAbsent} unsafeSkipped=${st.unsafeSkipped} ` +
        `noTenantDocs=${st.noTenantDocs}`,
    );
  }
  const missingKeyTenants = [...tenantsNeedingKey].filter((t) => !tenantKeys.has(t)).length;
  log(
    `plan total: plannedDocs=${planned.length} plannedFields=${totalPlannedFields} ` +
      `tenantsNeedingKey=${tenantsNeedingKey.size} tenantsMissingKey=${missingKeyTenants}`,
  );

  // --- 上限・鍵チェック (書き込む前に必ず判定する) ---
  if (planned.length > MAX_DOCS) {
    console.error(
      `[encrypt-backfill] abort: planned changes ${planned.length} exceed ` +
        `BACKFILL_MAX_DOCS=${MAX_DOCS}. Nothing was written. ` +
        'Raise BACKFILL_MAX_DOCS deliberately if this is expected.',
    );
    return 1;
  }
  if (APPLY && missingKeyTenants > 0) {
    console.error(
      `[encrypt-backfill] abort: tenant keys missing for ${missingKeyTenants} tenant(s) ` +
        'that need encryption. Nothing was written. ' +
        'Provide all of them via TENANT_KEYS_JSON.',
    );
    return 1;
  }

  // --- 書き込み (apply のときだけ・バッチ分割) ---
  // AAD は「文書パス + 改行 + フィールド名」(クライアントと同一)。
  let applied = 0;
  let writeFailed = 0;
  if (APPLY && planned.length > 0) {
    for (let i = 0; i < planned.length; i += BATCH_LIMIT) {
      const chunk = planned.slice(i, i + BATCH_LIMIT);
      const batch = db.batch();
      for (const u of chunk) {
        const key = tenantKeys.get(u.tenantId);
        const update = {};
        for (const [field, value] of Object.entries(u.values)) {
          update[field] = encryptValue(key, value, `${u.path}\n${field}`);
        }
        batch.update(u.ref, update);
      }
      try {
        await batch.commit();
        applied += chunk.length;
        log(`applied batch: ${chunk.length} update(s)`);
      } catch (err) {
        writeFailed += chunk.length;
        console.error(
          `[encrypt-backfill] batch commit failed (${chunk.length} update(s)): ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  log(
    `summary: plannedDocs=${planned.length} plannedFields=${totalPlannedFields} ` +
      `applied=${applied} writeFailed=${writeFailed} ` +
      `tenantsMissingKey=${missingKeyTenants} ` +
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
      `[encrypt-backfill] fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
    );
    process.exit(1);
  });
