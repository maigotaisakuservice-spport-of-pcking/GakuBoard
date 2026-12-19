// GakuBoard 個人情報フィールド暗号化バックフィル (ルール v3.23 対応)
//
// 役割: 既存文書の個人情報フィールドをテナント鍵で AES-256-GCM 暗号化し、
// 'enc:v2:' (文字列値) / 'enc:v2j:' (数値・配列・マップ等の JSON 化した値)
// 形式へ移行する。平文・暗号文両対応のルール v3.23 と暗号文を復号できる
// クライアントが先に公開されていることが前提 (逆順だと平文前提の旧
// クライアントが暗号文を表示してしまう)。
//
// 対象コレクションとフィールド:
// - js/field-crypto.js の ENCRYPTED_FIELDS を実行時に読み取って同期する
//   (クライアントとバックフィルで対象がずれないようにするため、手書きの
//   一覧は持たない)。コレクションは collectionGroup で横断走査するので
//   サブコレクション (channels/*/messages、users/*/dmIndex、
//   quizzes/*/scores・key、classes/*/attendance 等) も含む。
// - テナント解決: 文書の tenantId / schoolId / classId、親文書パス
//   (tenants・schools・classes・users・channels・quizzes・assignments・
//   meetings・surveys・announcements 配下)、DM チャンネルのメンバー所属、
//   uid 系フィールド (studentId / senderUid / actorUid 等) の順に引く。
//   解決できない文書 (tenantId を持たない super_admin の users・監査ログ等)
//   は暗号化せずスキップとして数える。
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

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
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

// js/field-crypto.js の ENCRYPTED_FIELDS を読み取る (対象の単一情報源)。
// 形式は  collectionName: ['field', ...],  の行の繰り返し。
function loadEncryptedFields() {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, '../../js/field-crypto.js'), 'utf8');
  const block = source.match(/var ENCRYPTED_FIELDS = \{([\s\S]*?)\n    \};/);
  if (!block) throw new Error('ENCRYPTED_FIELDS not found in js/field-crypto.js');
  const fields = {};
  for (const m of block[1].matchAll(/^\s*(\w+): \[([^\]]*)\]/gm)) {
    fields[m[1]] = [...m[2].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  }
  if (Object.keys(fields).length === 0) {
    throw new Error('ENCRYPTED_FIELDS is empty in js/field-crypto.js');
  }
  return fields;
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

  // --- 全対象コレクションを collectionGroup で走査 ---
  const encryptedFields = loadEncryptedFields();
  const docsByCollection = new Map();
  for (const collectionName of Object.keys(encryptedFields)) {
    const snap = await db.collectionGroup(collectionName).get();
    docsByCollection.set(collectionName, snap.docs);
  }
  // 親文書のテナント解決に使うコレクション (対象外でも読む)
  for (const collectionName of ['tenants', 'schools', 'classes']) {
    if (!docsByCollection.has(collectionName)) {
      const snap = await db.collectionGroup(collectionName).get();
      docsByCollection.set(collectionName, snap.docs);
    }
  }

  // --- テナント解決用マップ (id -> tenantId)。解決できるまで反復する ---
  const parentMaps = {
    tenants: new Map(), schools: new Map(), classes: new Map(),
    users: new Map(), channels: new Map(), quizzes: new Map(),
    assignments: new Map(), meetings: new Map(), surveys: new Map(),
    announcements: new Map(), emergencyAnnouncements: new Map(),
  };
  const resolveTenant = (data, path) => {
    if (data && isNonEmptyString(data.tenantId)) return data.tenantId;
    const parts = String(path || '').split('/');
    // 文書自身が tenants/{id} ならその id がテナント
    if (parts.length === 2 && parts[0] === 'tenants') return parts[1];
    // 親パス (コレクション名 -> 文書ID の組) から引く
    for (let i = 0; i + 1 < parts.length - 1; i += 2) {
      const map = parentMaps[parts[i]];
      if (map && map.has(parts[i + 1])) return map.get(parts[i + 1]);
      if (parts[i] === 'tenants') return parts[i + 1];
    }
    if (data && typeof data === 'object') {
      const refs = [
        ['schools', data.schoolId], ['classes', data.classId],
        ['quizzes', data.quizId], ['assignments', data.assignmentId],
        ['channels', data.channelId], ['meetings', data.meetingId],
        ['surveys', data.surveyId], ['announcements', data.announcementId],
      ];
      for (const [coll, id] of refs) {
        if (isNonEmptyString(id) && parentMaps[coll].has(id)) {
          return parentMaps[coll].get(id);
        }
      }
      // DM チャンネル等: メンバー全員の所属が一致する場合のみ
      if (Array.isArray(data.memberUids) && data.memberUids.length > 0) {
        const memberTenants = new Set(
          data.memberUids.map((uid) => parentMaps.users.get(uid))
            .filter((t) => isNonEmptyString(t)));
        if (memberTenants.size === 1) return [...memberTenants][0];
      }
      for (const uidField of ['uid', 'studentId', 'senderUid', 'actorUid',
          'createdBy', 'authorId', 'ownerUid', 'hostUid', 'userId']) {
        const uid = data[uidField];
        if (isNonEmptyString(uid) && parentMaps.users.has(uid)) {
          return parentMaps.users.get(uid);
        }
      }
    }
    return null;
  };
  for (let round = 0; round < 5; round++) {
    let changed = false;
    for (const [collectionName, map] of Object.entries(parentMaps)) {
      for (const doc of docsByCollection.get(collectionName) || []) {
        if (map.has(doc.id)) continue;
        const tenantId = resolveTenant(doc.data() ?? {}, doc.ref.path);
        if (isNonEmptyString(tenantId)) { map.set(doc.id, tenantId); changed = true; }
      }
    }
    if (!changed) break;
  }

  for (const [collectionName, fields] of Object.entries(encryptedFields)) {
    for (const doc of docsByCollection.get(collectionName) || []) {
      planDoc(collectionName, doc,
        resolveTenant(doc.data() ?? {}, doc.ref.path), fields);
    }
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
