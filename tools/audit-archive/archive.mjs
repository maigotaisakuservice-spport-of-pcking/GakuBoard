// 保存の成功を確認してから元の記録を消す。失敗時は消さない。
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const UNKNOWN_TENANT_KEY = '__unknown__';


export function sanitizeDriveName(raw, fallback) {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+$/, '')
    .slice(0, 100)
    .trim();
  return cleaned || fallback;
}

function validId(v) {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

export function isSafeDocId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id);
}

export function groupAuditLogs(rows, schoolTenant = new Map()) {
  const tenants = new Map();
  let unscopedCount = 0;
  const tenantGroup = (tenantId) => {
    const key = tenantId ?? UNKNOWN_TENANT_KEY;
    if (!tenants.has(key)) {
      tenants.set(key, { tenantId: tenantId ?? null, rows: [], schools: new Map() });
    }
    return tenants.get(key);
  };
  for (const row of rows) {
    let tenantId = validId(row.tenantId);
    const schoolId = validId(row.schoolId);
    if (!tenantId && schoolId) tenantId = validId(schoolTenant.get(schoolId));
    if (!tenantId && !schoolId) { unscopedCount += 1; continue; }
    const group = tenantGroup(tenantId);
    group.rows.push(row);
    if (schoolId) {
      if (!group.schools.has(schoolId)) group.schools.set(schoolId, { schoolId, rows: [] });
      group.schools.get(schoolId).rows.push(row);
    }
  }
  return { all: rows, unscopedCount, tenants };
}

export function folderNameFor(name, id) {
  const safeId = sanitizeDriveName(id, 'unknown').slice(0, 100);
  const usable = typeof name === 'string' && name.trim() !== '' && !name.startsWith('enc:')
    ? sanitizeDriveName(name, '')
    : '';
  return usable ? `${usable}__${safeId}` : safeId;
}


export const AUDIT_ACTION_LABELS = {
  user_delete: 'ユーザー完全削除',
  transfer_code_issue: '転校移行コードの発行',
  transfer_import: '転校移行の受け入れ',
  transfer_source_delete: '転校移行に伴う移行元削除',
  user_suspend: '利用停止',
  user_activate: '利用停止の解除',
  user_class_change: 'ユーザーのクラス変更',
  csv_user_delete: 'CSV一括削除',
  csv_user_suspend: 'CSV一括利用停止',
  csv_user_activate: 'CSV一括有効化',
  invite_create: '招待の作成',
  invite_delete: '招待の削除（取り消し）',
  tenant_create: 'テナント作成',
  tenant_delete: 'テナント削除',
  tenant_rename: 'テナント名の変更',
  school_create: '学校作成',
  school_rename: '学校名の変更',
  school_delete: '学校削除',
  class_create: 'クラス作成',
  class_rename: 'クラス名の変更',
  class_settings_change: 'クラス設定の変更',
  class_delete: 'クラス削除',
  ai_settings_change: 'AI設定の変更',
  password_reset: 'パスワードリセット送信',
  password_set_by_admin: '管理者によるパスワード設定',
  year_rollover: '年度更新の実行',
  affiliation_confirm: '生徒本人の所属確認',
  graduated_user_auto_delete: '卒業ユーザーの自動削除',
  emergency_announcement_send: '緊急連絡の送信',
  student_dm_setting_change: '生徒同士のDM設定の変更',
  attendance_calendar_change: '出欠カレンダーの変更',
  cbt_settings_change: 'GakuCabinet設定の変更',
  cbt_exam_publish: 'GakuCabinet試験の公開',
  cbt_exam_close: 'GakuCabinet試験の締切',
  cbt_results_publish: 'GakuCabinet結果の公開',
  cbt_exam_delete: 'GakuCabinet試験の削除',
  cbt_attempt_void: 'GakuCabinet受験の無効化',
  cbt_regrade: 'GakuCabinet再採点',
  announcement_send: 'お知らせの送信',
  emergency_announcement_delete: '緊急連絡の削除',
  survey_create: 'アンケートの作成',
  user_create: 'ユーザーの作成',
  teacher_class_add: '先生の担当クラス追加',
  portal_link_create: 'ポータルリンクの作成',
  portal_link_delete: 'ポータルリンクの削除',
  alert_handling_change: '要対応記録の対応状況変更',
  alert_handler_assign: '要対応記録の担当設定',
  alert_note_update: '要対応記録のメモ更新',
  club_create: '部活動・グループの作成',
  club_member_add: '部活動・グループのメンバー追加',
  club_member_remove: '部活動・グループのメンバー除名',
  gakutalk_setting_change: 'GAKU-Talk設定の変更',
  daily_record_setting_change: '健康観察設定の変更',
  data_export: 'データのエクスポート',
  support_ticket_create: 'サポートチケットの作成',
  support_ticket_status_change: 'サポートチケットの状態変更',
  support_ticket_delete: 'サポートチケットの削除',
  incident_delete: '緊急ロックアウト案件の削除',
  lockout_judge: '緊急ロックアウトの判断',
  lockout_direct: '緊急ロックアウトの直接実行',
  cbt_exam_duplicate: 'GakuCabinet試験の複製',
  cbt_exam_migrate: 'GakuCabinet旧形式試験の移行',
  quiz_duplicate: '小テストの複製',
  quiz_duplicate_to_cbt: '小テストのGakuCabinetへの複製',
  tenant_key_issue: '暗号化鍵の発行',
  timetable_override_save: '時間割の変更（その日だけ）',
  timetable_override_range_save: '時間割の変更（期間指定）',
  timetable_override_revert: '時間割変更の取り消し',
  class_data_carry: '年度更新での時間割引き継ぎ',
  class_data_reset: '年度更新での内部データ初期化',
};

export const AUDIT_ROLE_LABELS = {
  super_admin: 'スーパー管理者',
  tenant_admin: 'テナント管理者',
  school_admin: '学校管理者',
  teacher: '先生',
  student: '生徒',
  system: 'システム',
};

export function isEncryptedValue(v) {
  return typeof v === 'string'
    && (v.startsWith('enc:v2:') || v.startsWith('enc:v2j:')
      || v.startsWith('enc:v1:') || v.startsWith('enc:v1j:'));
}

function displayValue(v, fallback = '') {
  if (isEncryptedValue(v)) return '（暗号化されています）';
  if (v == null || v === '') return fallback;
  return String(v).replace(/[\r\n]+/g, ' ');
}

export function formatJstDateTime(v) {
  let ms = null;
  if (v instanceof Date) ms = v.getTime();
  else if (typeof v === 'number') ms = v;
  else if (typeof v === 'string') ms = Date.parse(v);
  else if (v && typeof v.toDate === 'function') ms = v.toDate().getTime();
  else if (v && typeof v === 'object') {
    const sec = v._seconds ?? v.seconds;
    if (typeof sec === 'number') ms = sec * 1000 + Math.floor((v._nanoseconds ?? v.nanoseconds ?? 0) / 1e6);
  }
  if (ms == null || Number.isNaN(ms)) return '日時不明';
  const jst = new Date(ms + 9 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${jst.getUTCFullYear()}年${jst.getUTCMonth() + 1}月${jst.getUTCDate()}日 `
    + `${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}:${pad(jst.getUTCSeconds())}`;
}

export function auditLogToText(row) {
  const when = formatJstDateTime(row.createdAt);
  const actorName = displayValue(row.actorName, '（実行者不明）');
  const roleLabel = AUDIT_ROLE_LABELS[row.actorRole] || displayValue(row.actorRole);
  const actor = roleLabel ? `${actorName}（${roleLabel}）` : actorName;
  const actionLabel = AUDIT_ACTION_LABELS[row.action] || displayValue(row.action, '（操作不明）');
  let line = `${when}　${actor}が「${actionLabel}」を行いました。`;
  const target = displayValue(row.targetName) || displayValue(row.targetId);
  if (target) line += `対象: ${target}。`;
  const detail = displayValue(row.detail ?? row.details ?? row.description);
  if (detail) line += `詳細: ${detail}`;
  return line;
}

export function buildTextArchive(logs, { stamp, exportedAt, scopeLabel }) {
  const lines = [
    `GakuBoard 監査ログ（自然言語版）${stamp}`,
    `範囲: ${scopeLabel}`,
    `件数: ${logs.length}件`,
    `保存日時: ${formatJstDateTime(exportedAt)}（日本時間）`,
    '※ 実行者名・対象名・詳細の一部はテナント鍵で暗号化されているため、'
      + 'このファイルでは「（暗号化されています）」と表示されます。'
      + '生データは同名の .json ファイルを参照してください。',
    '',
  ];
  for (const row of logs) lines.push(auditLogToText(row));
  return lines.join('\n') + '\n';
}

export function buildArchivePlan(rows, { stamp, exportedAt, schoolTenant, tenantNames, schoolNames }) {
  const grouped = groupAuditLogs(rows, schoolTenant);
  const plan = [];
  const addFiles = (kind, tenantId, schoolId, tenantFolderName, schoolFolderName, logs, scopeLabel) => {
    const scope = { type: kind, tenantId: tenantId ?? null, schoolId: schoolId ?? null };
    const jsonBody = JSON.stringify({ exportedAt, scope, count: logs.length, logs }, null, 2);
    const jsonHash = createHash('sha256')
      .update(JSON.stringify({ scope, count: logs.length, logs }))
      .digest('hex');
    const textBody = buildTextArchive(logs, { stamp, exportedAt, scopeLabel });
    const textHash = createHash('sha256')
      .update(JSON.stringify({ scope, format: 'text', count: logs.length, logs }))
      .digest('hex');
    const base = {
      kind, tenantId: tenantId ?? null, schoolId: schoolId ?? null,
      tenantFolderName, schoolFolderName, count: logs.length,
    };
    plan.push({
      ...base, format: 'json', fileName: `auditLogs-${stamp}.json`,
      body: jsonBody, hash: jsonHash,
    });
    plan.push({
      ...base, format: 'text', fileName: `auditLogs-${stamp}.txt`,
      body: textBody, hash: textHash,
    });
  };

  addFiles('all', null, null, null, null, grouped.all, '全体（全テナント）');

  let tenantRowTotal = 0;
  for (const group of grouped.tenants.values()) tenantRowTotal += group.rows.length;
  if (tenantRowTotal + grouped.unscopedCount !== rows.length) {
    throw new Error(`振り分け件数が一致しません (全体 ${rows.length} / テナント計 ${tenantRowTotal} / 所属なし ${grouped.unscopedCount})。削除はしていません。`);
  }

  const tenantGroups = [...grouped.tenants.values()]
    .sort((a, b) => String(a.tenantId ?? '').localeCompare(String(b.tenantId ?? '')));
  for (const group of tenantGroups) {
    const tenantFolderName = group.tenantId
      ? folderNameFor(tenantNames.get(group.tenantId), group.tenantId)
      : '所属不明（テナント不明）';
    addFiles('tenant', group.tenantId, null, tenantFolderName, null, group.rows,
      `テナント「${tenantFolderName}」`);
    const schoolGroups = [...group.schools.values()]
      .sort((a, b) => a.schoolId.localeCompare(b.schoolId));
    for (const school of schoolGroups) {
      const schoolFolderName = folderNameFor(schoolNames.get(school.schoolId), school.schoolId);
      addFiles('school', group.tenantId, school.schoolId, tenantFolderName, schoolFolderName,
        school.rows, `テナント「${tenantFolderName}」/ 学校「${schoolFolderName}」`);
    }
  }
  return { plan, grouped };
}


export class ArchiveSaveError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export async function saveViaGas(config, file, stamp, fetchImpl = fetch) {
  const expectedSize = Buffer.byteLength(file.body, 'utf8');
  const payload = JSON.stringify({
    action: 'saveArchiveFile',
    secret: config.secret,
    file: {
      kind: file.kind,
      format: file.format,
      tenantId: file.tenantId,
      schoolId: file.schoolId,
      tenantFolderName: file.tenantFolderName,
      schoolFolderName: file.schoolFolderName,
      fileName: file.fileName,
      stamp,
      count: file.count,
      hash: file.hash,
      bodySha256: createHash('sha256').update(file.body, 'utf8').digest('hex'),
      body: file.body,
    },
  });

  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await new Promise((r) => setTimeout(r, 2000 * attempt));
    let res;
    try {
      res = await fetchImpl(config.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        redirect: 'follow',
      });
    } catch (e) {
      lastError = new ArchiveSaveError(`GAS への送信失敗 (${file.kind} ${file.fileName}): ${e.message}`);
      continue;
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { }
    if (res.ok && data?.ok === true) {
      if (Number(data.size) !== expectedSize || data.hash !== file.hash) {
        throw new ArchiveSaveError(
          `保存確認失敗 (${file.kind} ${file.fileName}): 応答 size=${data.size} hash=${data.hash}`
          + ` / 期待 size=${expectedSize} hash=${file.hash}`,
          res.status,
        );
      }
      console.log(data.status === 'existing'
        ? `保存済みのためスキップ: ${file.fileName} (${file.kind}, ${file.count}件)`
        : `Drive 保存完了: ${file.fileName} (${file.kind}, ${file.count}件, ${data.size} bytes)`);
      return { status: data.status, id: data.id };
    }
    const reason = data?.reason ?? `HTTP ${res.status}`;
    lastError = new ArchiveSaveError(
      `GAS 保存失敗 (${file.kind} ${file.fileName}): ${reason}`, res.status);
    if (reason === 'unauthorized' || (res.status >= 400 && res.status < 500)) break;
  }
  throw lastError;
}


async function loadNames(db, rows) {
  const tenantIds = new Set();
  const schoolIds = new Set();
  for (const row of rows) {
    const t = validId(row.tenantId);
    const s = validId(row.schoolId);
    if (t && isSafeDocId(t)) tenantIds.add(t);
    if (s && isSafeDocId(s)) schoolIds.add(s);
  }
  const fetchDocs = async (collection, ids) => {
    const result = new Map();
    const idList = [...ids];
    for (let i = 0; i < idList.length; i += 100) {
      const refs = idList.slice(i, i + 100).map((id) => db.collection(collection).doc(id));
      const snaps = await db.getAll(...refs);
      for (const snap of snaps) {
        if (snap.exists) result.set(snap.id, snap.data() ?? {});
      }
    }
    return result;
  };
  const [tenantDocs, schoolDocs] = await Promise.all([
    fetchDocs('tenants', tenantIds),
    fetchDocs('schools', schoolIds),
  ]);
  const tenantNames = new Map([...tenantDocs].map(([id, d]) => [id, d.name]));
  const schoolNames = new Map([...schoolDocs].map(([id, d]) => [id, d.name]));
  const schoolTenant = new Map([...schoolDocs].map(([id, d]) => [id, validId(d.tenantId)]));
  return { tenantNames, schoolNames, schoolTenant };
}

async function main() {
  const { initializeApp, applicationDefault } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');

  initializeApp({ credential: applicationDefault(), projectId: 'gakuboard' });
  const db = getFirestore();

  const snap = await db.collection('auditLogs').orderBy('createdAt').get()
    .catch(async () => db.collection('auditLogs').get());
  const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  console.log('auditLogs 件数:', rows.length);
  if (!rows.length) { console.log('対象なし。終了します。'); return; }

  const now = new Date();
  const stamp = now.toISOString().slice(0, 7);
  const { tenantNames, schoolNames, schoolTenant } = await loadNames(db, rows);
  const { plan, grouped } = buildArchivePlan(rows, {
    stamp,
    exportedAt: now.toISOString(),
    schoolTenant,
    tenantNames,
    schoolNames,
  });
  const schoolGroupCount = [...grouped.tenants.values()]
    .reduce((sum, g) => sum + g.schools.size, 0);
  console.log(
    `振り分け: 全体 ${rows.length}件 / テナント ${grouped.tenants.size}件 / 学校 ${schoolGroupCount}件`
    + ` / 所属なし (全体のみ) ${grouped.unscopedCount}件 / 保存ファイル ${plan.length}件 (生JSON+自然言語txt)`,
  );

  const gasConfig = {
    url: process.env.AUDIT_ARCHIVE_GAS_URL,
    secret: process.env.AUDIT_ARCHIVE_SECRET,
  };
  if (!gasConfig.url || !gasConfig.secret) {
    throw new Error(
      'AUDIT_ARCHIVE_GAS_URL / AUDIT_ARCHIVE_SECRET が未設定のため中止しました。'
      + 'Firestore 側は削除していません。GitHub Secrets と GAS の'
      + 'スクリプトプロパティを確認してください。');
  }

  const errors = [];
  let saved = 0;
  for (const file of plan) {
    try {
      await saveViaGas(gasConfig, file, stamp);
      saved += 1;
    } catch (e) {
      errors.push(`${file.kind} tenant=${file.tenantId ?? '-'} school=${file.schoolId ?? '-'}: ${e.message}`);
      console.error('保存失敗:', errors[errors.length - 1]);
      if (e.message.includes('unauthorized')) {
        errors.push('認証エラーのため残りの保存を打ち切りました。'
          + 'AUDIT_ARCHIVE_SECRET が GAS 側と一致しているか確認してください。');
        break;
      }
    }
  }
  console.log(`Drive 保存結果: 成功 ${saved} / 全 ${plan.length} ファイル`);
  if (errors.length) {
    throw new Error(
      `監査ログの保存に失敗したファイルがあるため、Firestore 側は削除していません。次回実行で再試行してください。\n`
      + errors.map((e) => '  - ' + e).join('\n'),
    );
  }

  let deleted = 0;
  for (let i = 0; i < snap.docs.length; i += 500) {
    const batch = db.batch();
    snap.docs.slice(i, i + 500).forEach((d) => batch.delete(d.ref));
    await batch.commit();
    deleted += Math.min(500, snap.docs.length - i);
  }
  console.log('Firestore auditLogs 削除完了:', deleted, '件');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e.message ?? e);
    process.exit(1);
  });
}
