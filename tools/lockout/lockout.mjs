// GakuBoard 緊急ロックアウト実行基盤 (GitHub Actions)
//
// 役割: 不正利用時の非常停止。GAS の申請ページ / スーパー管理者画面「要確認」から
// workflow_dispatch で起動され、次の4操作を行う。
//   lock    : 申請者照合 → 対象ユーザーの遮断 (locked フラグ + 招待退避 + Auth 無効化)
//   unlock  : 遮断の解除 (フラグ解除 + 招待復元 + Auth 有効化)
//   encrypt : 個人情報フィールドの AES-256-GCM 暗号化 (鍵は GAS へ預ける)
//   restore : GAS から鍵を受け取り復号 (スーパー管理者の承認記録がある場合のみ)
//
// 安全設計:
// - lock は申請者が本当にそのテナント/学校の管理者であることを DB で照合してから
//   遮断する。照合失敗・重複申請は incidents に state='rejected' で記録するだけで
//   何も止めない (偽申請で他校を止められない)。
// - super_admin は絶対に遮断対象にしない。
// - 暗号化の鍵はワークフロー内に残さない。生成直後に GAS の Script Properties へ
//   預け (escrow-store)、預け入れに失敗したら1件も暗号化せずに中止する
//   (鍵の無い暗号化は復元不能になるため)。
// - encrypt / restore は冪等: 案件暗号化済み (enc:lk1* / 旧 enc:v1*) は再暗号化せず、
//   平文は復号で素通りする。テナント鍵暗号文 (enc:v2*) は案件暗号化で外側から包み、
//   復元で包みだけ解いて元の暗号文に戻す (接頭辞衝突で解除不能にしない)。
//   途中失敗時は state='failed' + 進捗を残し、再実行で続きから処理する。
// - ログには鍵・個人情報を出さない (件数と ID のみ)。
//
// 認証: Application Default Credentials (GitHub Actions では Workload Identity
// Federation 経由で専用サービスアカウント gakuboard-lockout を借用)。
// GAS との鍵受け渡しは環境変数 GAS_LOCKOUT_URL / GAS_SHARED_SECRET (Actions secrets)。
//
// 記録: Firestore incidents/{incidentId} とサブコレクション lockedUsers /
// invitesSnapshot。詳細は tools/lockout/README.md 参照。

import { createHash } from 'node:crypto';
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import {
  generateKey,
  keyToBase64,
  keyFromBase64,
  isEncryptedValue,
  isLockoutEncryptedValue,
  encryptValue,
  decryptValue,
} from './crypto.mjs';

const PROJECT_ID = 'gakuboard';
const BATCH_LIMIT = 400; // Firestore バッチ上限500に対する余裕
const AUTH_CHUNK = 20; // Auth 無効化/有効化の並列数
const ACTIVE_STATES = ['applied', 'locked', 'encrypting', 'encrypted', 'restoring', 'failed'];

// --- 入力 (workflow_dispatch の inputs を環境変数経由で受け取る) ---
const OPERATION = (process.env.LOCKOUT_OPERATION ?? '').trim();
const INCIDENT_ID = (process.env.LOCKOUT_INCIDENT_ID ?? '').trim();
const TENANT_ID = (process.env.LOCKOUT_TENANT_ID ?? '').trim();
const SCHOOL_ID = (process.env.LOCKOUT_SCHOOL_ID ?? '').trim();
const SCOPE = (process.env.LOCKOUT_SCOPE ?? '').trim();
const APPLICANT_EMAIL = (process.env.LOCKOUT_APPLICANT_EMAIL ?? '').trim().toLowerCase();
const APPLICANT_UID = (process.env.LOCKOUT_APPLICANT_UID ?? '').trim();
const APPLICANT_ROLE = (process.env.LOCKOUT_APPLICANT_ROLE ?? '').trim();
const REASON = (process.env.LOCKOUT_REASON ?? '').trim();
const GAS_LOCKOUT_URL = (process.env.GAS_LOCKOUT_URL ?? '').trim();
const GAS_SHARED_SECRET = process.env.GAS_SHARED_SECRET ?? '';

function log(message) {
  console.log(`[lockout ${new Date().toISOString()}] ${message}`);
}

// 所属判定: トップレベル tenantId/schoolId と affiliations[] 全要素の両方を見る。
// affiliations のみに書かれたユーザーを遮断・照合から取りこぼさないため。
function affiliationsOf(data) {
  return Array.isArray(data?.affiliations) ? data.affiliations.filter((a) => a && typeof a === 'object') : [];
}
function belongsToTenant(data, tenantId) {
  return data?.tenantId === tenantId ||
    affiliationsOf(data).some((a) => a.tenantId === tenantId);
}
function belongsToSchool(data, tenantId, schoolId) {
  if (data?.schoolId === schoolId && belongsToTenant(data, tenantId)) return true;
  return affiliationsOf(data).some(
    (a) => a.schoolId === schoolId && a.tenantId === tenantId,
  );
}

function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

// 招待退避 (invitesSnapshot) の文書IDを作る。
// 元の招待文書IDはメールアドレスそのものなので、そのまま退避先のIDにすると
// 案件記録 (incidents) の文書IDとして個人情報が残ってしまう。
// そのため退避文書のIDは元のIDの SHA-256 ハッシュ (hex) にし、
// 元のIDは退避文書の中身の originalInviteDocId フィールドに保持して、
// 解除時の復元で使う (unlock 側参照)。
function snapshotDocId(originalInviteDocId) {
  return createHash('sha256').update(originalInviteDocId, 'utf8').digest('hex');
}

async function commitBatches(db, writeFns) {
  // writeFns: (batch) => void の配列。BATCH_LIMIT 件ごとに分割コミットする。
  for (const group of chunk(writeFns, BATCH_LIMIT)) {
    const batch = db.batch();
    for (const fn of group) fn(batch);
    await batch.commit();
  }
}

// --- incidents の記録 ---

function historyEntry(action, note) {
  return {
    at: new Date().toISOString(),
    by: 'github-actions',
    action,
    note: note ?? '',
  };
}

async function appendHistory(db, incidentId, action, note, extraFields = {}) {
  await db.doc(`incidents/${incidentId}`).update({
    ...extraFields,
    history: FieldValue.arrayUnion(historyEntry(action, note)),
    updatedAt: FieldValue.serverTimestamp(),
  });
  // 監査ログにも残す (2026-12-25)。案件を削除しても経緯が auditLogs に残る。
  try {
    const snap = await db.doc(`incidents/${incidentId}`).get();
    const d = snap.exists ? snap.data() : {};
    await db.collection('auditLogs').add({
      actorUid: 'github-actions',
      actorName: '緊急ロックアウト',
      actorRole: 'system',
      action: 'lockout_' + action,
      targetType: 'incident',
      targetId: incidentId,
      targetName: d.tenantId || '',
      detail: String(note || '').slice(0, 500),
      schoolId: d.schoolId || null,
      tenantId: d.tenantId || null,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (e) {
    console.warn('監査ログ記録に失敗 (処理は継続):', e.message);
  }
}

async function loadIncident(db, incidentId) {
  const snap = await db.doc(`incidents/${incidentId}`).get();
  if (!snap.exists) throw new Error(`incident not found: ${incidentId}`);
  return { id: snap.id, ...snap.data() };
}

// --- GAS との鍵受け渡し (escrow) ---

async function gasEscrow(payload) {
  if (!GAS_LOCKOUT_URL || !GAS_SHARED_SECRET) {
    throw new Error('GAS_LOCKOUT_URL / GAS_SHARED_SECRET が未設定です (Actions secrets を確認)');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch(GAS_LOCKOUT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, secret: GAS_SHARED_SECRET }),
      signal: controller.signal,
      redirect: 'follow',
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`GAS escrow: non-JSON response (HTTP ${res.status})`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function escrowStore(incidentId, key) {
  const data = await gasEscrow({
    action: 'escrow-store',
    incidentId,
    keyBase64: keyToBase64(key),
  });
  if (!data || data.ok !== true) {
    throw new Error(`GAS escrow-store failed: ${data?.reason ?? 'unknown'}`);
  }
}

async function escrowDelete(incidentId) {
  // 一時的な混雑 (busy) や照会失敗 (unavailable) のときだけ、2秒間隔で最大3回まで再試行する。
  // それ以外の失敗 (案件状態不一致など) は再試行しても結果が変わらないため即座に失敗させる。
  for (let attempt = 1; attempt <= 3; attempt++) {
    const data = await gasEscrow({ action: 'escrow-delete', incidentId });
    if (data && data.ok === true) return;
    const reason = data?.reason ?? 'unknown';
    if ((reason === 'unavailable' || reason === 'busy') && attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      continue;
    }
    throw new Error(`GAS escrow-delete failed: ${reason}`);
  }
}

async function escrowFetch(incidentId) {
  const data = await gasEscrow({ action: 'escrow-fetch', incidentId });
  if (!data || data.ok !== true || !data.keyBase64) {
    const err = new Error(`GAS escrow-fetch refused: ${data?.reason ?? 'unknown'}`);
    err.reason = data?.reason ?? 'unknown';
    throw err;
  }
  return keyFromBase64(data.keyBase64);
}

// --- lock ---

async function verifyApplicant(db) {
  // 戻り値: { ok: true } または { ok: false, note }
  if (APPLICANT_ROLE === 'super_admin') return { ok: true }; // 照合免除 (GAS 側で本人確認済み前提)
  if (APPLICANT_ROLE !== 'tenant_admin' && APPLICANT_ROLE !== 'school_admin') {
    return { ok: false, note: `申請者役割が不正です: ${APPLICANT_ROLE || '(空)'}` };
  }
  if (APPLICANT_ROLE === 'school_admin' && SCOPE !== 'school') {
    return { ok: false, note: '学校管理者は自校 (scope=school) のみ申請できます' };
  }
  // users.email はテナント鍵で暗号化されているため、メール等値クエリでは
  // 照合できない。GAS が ID トークンで認証した uid で users/{uid} を引く。
  if (!APPLICANT_UID) {
    return { ok: false, note: '申請者UIDがありません (IDトークン認証経由の申請のみ受け付けます)' };
  }
  const snap = await db.doc(`users/${APPLICANT_UID}`).get();
  if (!snap.exists) return { ok: false, note: '申請者のプロフィールが見つかりません' };
  const profile = snap.data();
  // 遮断中・利用停止中の管理者は申請者として認めない (運営者の直接遮断で対応)。
  if (profile.locked === true || profile.suspended === true) {
    return { ok: false, note: '遮断中・利用停止中の管理者は申請できません' };
  }
  if (profile.role !== APPLICANT_ROLE) {
    return { ok: false, note: '申請者の役割がプロフィールと一致しません' };
  }
  if (APPLICANT_ROLE === 'tenant_admin') {
    if (!belongsToTenant(profile, TENANT_ID)) {
      return { ok: false, note: 'テナント管理者として照合できませんでした' };
    }
    if (SCOPE === 'school') {
      const schoolSnap = await db.doc(`schools/${SCHOOL_ID}`).get();
      if (!schoolSnap.exists || schoolSnap.data().tenantId !== TENANT_ID) {
        return { ok: false, note: '指定の学校が自テナントに属していません' };
      }
    }
    return { ok: true };
  }
  // school_admin
  if (!belongsToSchool(profile, TENANT_ID, SCHOOL_ID)) {
    return { ok: false, note: '学校管理者として照合できませんでした' };
  }
  return { ok: true };
}

async function findActiveIncident(db) {
  const snap = await db
    .collection('incidents')
    .where('tenantId', '==', TENANT_ID)
    .where('state', 'in', ACTIVE_STATES)
    .get();
  for (const doc of snap.docs) {
    const inc = doc.data();
    if (SCOPE === 'tenant') return doc.id; // テナント全体の申請は進行中案件があれば重複
    if (inc.scope === 'tenant' || inc.schoolId === SCHOOL_ID) return doc.id;
  }
  return null;
}

async function createIncident(db, state, note) {
  const ref = db.collection('incidents').doc();
  await ref.set({
    tenantId: TENANT_ID,
    schoolId: SCOPE === 'school' ? SCHOOL_ID : null,
    scope: SCOPE,
    applicantEmail: APPLICANT_EMAIL,
    applicantUid: APPLICANT_UID || null,
    applicantRole: APPLICANT_ROLE,
    reason: REASON,
    state,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    lockedUserCount: 0,
    progress: null,
    history: [historyEntry(state === 'rejected' ? 'rejected' : 'applied', note)],
  });
  return ref.id;
}

async function opLock(db, auth) {
  if (!TENANT_ID) throw new Error('tenant_id が必要です');
  if (SCOPE !== 'tenant' && SCOPE !== 'school') throw new Error(`scope が不正です: ${SCOPE}`);
  if (SCOPE === 'school' && !SCHOOL_ID) throw new Error('scope=school では school_id が必要です');

  const verdict = await verifyApplicant(db);
  if (!verdict.ok) {
    const id = await createIncident(db, 'rejected', verdict.note);
    log(`lock rejected (verification): incident=${id} note=${verdict.note}`);
    return 0; // 偽申請では何も止めない。正常終了。
  }
  const duplicateId = await findActiveIncident(db);
  if (duplicateId) {
    const id = await createIncident(db, 'rejected', `進行中の案件と重複: ${duplicateId}`);
    log(`lock rejected (duplicate of ${duplicateId}): incident=${id}`);
    return 0;
  }

  const incidentId = await createIncident(db, 'applied', '申請を受理し遮断を開始');
  log(`lock start: incident=${incidentId} scope=${SCOPE} tenant=${TENANT_ID}` +
    (SCOPE === 'school' ? ` school=${SCHOOL_ID}` : ''));

  try {
    // 対象ユーザー抽出 (super_admin は絶対に対象にしない)
    // affiliations[] の内側フィールドは Firestore クエリで絞れないため、
    // users 全件を取得してトップレベル / affiliations 全要素で判定する。
    // 緊急操作であり、affiliations のみのユーザーを遮断から漏らす方が
    // 全件読み取りのコストより重い (規模が大きくなったら索引方式を検討)。
    const usersSnap = await db.collection('users').get();
    const targets = [];
    let skippedSuperAdmin = 0;
    let skippedAlreadyLocked = 0;
    for (const doc of usersSnap.docs) {
      const data = doc.data();
      if (!belongsToTenant(data, TENANT_ID)) continue;
      if (SCOPE === 'school' && !belongsToSchool(data, TENANT_ID, SCHOOL_ID)) continue;
      if (data.role === 'super_admin') {
        skippedSuperAdmin += 1;
        continue;
      }
      if (data.locked === true && data.lockIncidentId && data.lockIncidentId !== incidentId) {
        skippedAlreadyLocked += 1; // 別案件で遮断中。上書きしない
        continue;
      }
      targets.push({ uid: doc.id, wasSuspended: data.suspended === true });
    }

    // Auth の現状 (元々無効だったアカウントを解除時に戻さないため)
    const authDisabled = new Map();
    for (const group of chunk(targets, 100)) {
      const result = await auth.getUsers(group.map((t) => ({ uid: t.uid })));
      for (const user of result.users) authDisabled.set(user.uid, user.disabled === true);
    }

    // lockedUsers 記録 + locked フラグ一括設定
    const writes = [];
    for (const t of targets) {
      writes.push((batch) =>
        batch.set(db.doc(`incidents/${incidentId}/lockedUsers/${t.uid}`), {
          wasSuspended: t.wasSuspended,
          authWasDisabled: authDisabled.get(t.uid) ?? false,
        }),
      );
      writes.push((batch) =>
        batch.update(db.doc(`users/${t.uid}`), {
          locked: true,
          lockIncidentId: incidentId,
        }),
      );
    }
    await commitBatches(db, writes);

    // 招待 (whitelist) の退避と削除: 新規アカウント作成の入口を止める
    const invitesQuery =
      SCOPE === 'tenant'
        ? db.collection('whitelist').where('tenantId', '==', TENANT_ID)
        : db.collection('whitelist').where('schoolId', '==', SCHOOL_ID);
    const invitesSnapAll = await invitesQuery.get();
    // 学校範囲では他テナントの招待を巻き込まないよう tenantId も確認する
    // (tenantId 未記録の旧招待は学校ID一致で対象に含める)。
    const inviteDocs = invitesSnapAll.docs.filter((doc) => {
      const t = doc.data().tenantId;
      return !t || t === TENANT_ID;
    });
    const invitesSnap = { docs: inviteDocs, size: inviteDocs.length };
    const inviteWrites = [];
    for (const doc of invitesSnap.docs) {
      // 退避文書のIDはメールアドレスを残さないようハッシュ化し (snapshotDocId 参照)、
      // 元の招待文書IDは中身の originalInviteDocId に保持する。
      // 解除時にこのフィールドから元のIDを取り出して whitelist へ書き戻す。
      inviteWrites.push((batch) =>
        batch.set(db.doc(`incidents/${incidentId}/invitesSnapshot/${snapshotDocId(doc.id)}`), {
          ...doc.data(),
          originalInviteDocId: doc.id,
        }),
      );
    }
    await commitBatches(db, inviteWrites); // 退避を先に確定させる
    await commitBatches(
      db,
      invitesSnap.docs.map((doc) => (batch) => batch.delete(doc.ref)),
    );

    // Auth 無効化 + リフレッシュトークン失効 (失敗は記録して続行)
    let authFailed = 0;
    for (const group of chunk(targets, AUTH_CHUNK)) {
      await Promise.all(
        group.map(async (t) => {
          try {
            await auth.updateUser(t.uid, { disabled: true });
            await auth.revokeRefreshTokens(t.uid);
          } catch (err) {
            authFailed += 1;
            console.error(
              `[lockout] auth disable failed: uid=${t.uid} error=${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }),
      );
    }

    await appendHistory(
      db,
      incidentId,
      'locked',
      `対象${targets.length}名を遮断 (招待退避${invitesSnap.size}件, Auth無効化失敗${authFailed}件, ` +
        `除外: super_admin ${skippedSuperAdmin}名/他案件で遮断中 ${skippedAlreadyLocked}名)`,
      { state: 'locked', lockedUserCount: targets.length },
    );
    log(
      `lock done: incident=${incidentId} lockedUsers=${targets.length} ` +
        `invitesSnapshotted=${invitesSnap.size} authFailed=${authFailed}`,
    );
    return authFailed > 0 ? 1 : 0;
  } catch (err) {
    await appendHistory(db, incidentId, 'failed', `遮断処理で失敗: ${err.message}`, {
      state: 'failed',
    }).catch(() => {});
    throw err;
  }
}

// --- unlock ---

async function opUnlock(db, auth) {
  const incident = await loadIncident(db, INCIDENT_ID);
  const encryptedTotal = incident.progress?.encryptedTotal ?? 0;
  // 進捗保存前に落ちた場合に備え、履歴上「暗号化開始後に復号完了していない」案件も
  // 解除を止める (暗号文のまま通常利用に戻さないため)。
  const history = incident.history ?? [];
  const lastEncryptStart = history.map((h) => h.action).lastIndexOf('encrypt-start');
  const lastRestored = history.map((h) => h.action).lastIndexOf('restored');
  const encryptionOutstanding = lastEncryptStart > lastRestored;
  const unlockable =
    !encryptionOutstanding &&
    (incident.state === 'locked' ||
      incident.state === 'applied' ||
      (incident.state === 'failed' && encryptedTotal === 0));
  if (!unlockable) {
    const note =
      encryptionOutstanding || incident.state === 'encrypted' || encryptedTotal > 0
        ? '暗号化済みデータがあるため先に restore (復号) が必要です'
        : `state=${incident.state} のため解除できません`;
    await appendHistory(db, INCIDENT_ID, 'unlock-refused', note);
    log(`unlock refused: incident=${INCIDENT_ID} state=${incident.state}`);
    return 1;
  }

  const lockedSnap = await db.collection(`incidents/${INCIDENT_ID}/lockedUsers`).get();
  const lockedUsers = lockedSnap.docs.map((d) => ({ uid: d.id, ...d.data() }));

  // フラグ解除 (この案件で立てた分だけ。別案件の遮断は触らない)
  let cleared = 0;
  for (const group of chunk(lockedUsers, 100)) {
    const snaps = await db.getAll(...group.map((u) => db.doc(`users/${u.uid}`)));
    const writes = [];
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const data = snap.data();
      if (data.locked === true && data.lockIncidentId === INCIDENT_ID) {
        writes.push((batch) =>
          batch.update(snap.ref, { locked: false, lockIncidentId: FieldValue.delete() }),
        );
        cleared += 1;
      }
    }
    await commitBatches(db, writes);
  }

  // Auth 有効化 (ロックで無効化した分のみ。元々無効だったものは戻さない)
  const toEnable = lockedUsers.filter((u) => u.authWasDisabled !== true);
  let authFailed = 0;
  for (const group of chunk(toEnable, AUTH_CHUNK)) {
    await Promise.all(
      group.map(async (u) => {
        try {
          await auth.updateUser(u.uid, { disabled: false });
        } catch (err) {
          authFailed += 1;
          console.error(
            `[lockout] auth enable failed: uid=${u.uid} error=${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }),
    );
  }

  // 招待の復元 (既に同IDが存在する場合は上書きしない)。
  // 退避文書のIDはハッシュ化されているため、元の招待文書IDは中身の
  // originalInviteDocId フィールドから取り出して whitelist へ書き戻す。
  // そのフィールド自体は退避用の付加情報なので、書き戻すデータからは除去し、
  // 元の招待文書のフィールドだけを復元する。
  // originalInviteDocId が無い旧形式の退避文書は、文書IDが元のIDそのもの
  // だった頃のものとして、文書IDをそのまま元のIDとして扱う (フォールバック)。
  const invitesSnap = await db.collection(`incidents/${INCIDENT_ID}/invitesSnapshot`).get();
  let restoredInvites = 0;
  let skippedInvites = 0;
  for (const group of chunk(invitesSnap.docs, 100)) {
    const originalIds = group.map((d) => d.data().originalInviteDocId || d.id);
    const existing = await db.getAll(...originalIds.map((id) => db.doc(`whitelist/${id}`)));
    const writes = [];
    group.forEach((doc, i) => {
      if (existing[i].exists) {
        skippedInvites += 1;
      } else {
        const { originalInviteDocId, ...data } = doc.data();
        writes.push((batch) => batch.set(db.doc(`whitelist/${originalIds[i]}`), data));
        restoredInvites += 1;
      }
    });
    await commitBatches(db, writes);
  }
  // 退避コピー (メールアドレスを含む) は復元後に残さない
  await commitBatches(
    db,
    invitesSnap.docs.map((doc) => (batch) => batch.delete(doc.ref)),
  );

  await appendHistory(
    db,
    INCIDENT_ID,
    'unlocked',
    `フラグ解除${cleared}名, Auth有効化対象${toEnable.length}名 (失敗${authFailed}件), ` +
      `招待復元${restoredInvites}件 (既存のため見送り${skippedInvites}件)`,
    { state: 'unlocked' },
  );
  log(
    `unlock done: incident=${INCIDENT_ID} cleared=${cleared} ` +
      `invitesRestored=${restoredInvites} authFailed=${authFailed}`,
  );
  // 案件終了後は復号鍵を GAS に残さない (復元・解除完了後の鍵削除)。
  // 削除失敗で解除自体を失敗扱いにはしないが、履歴に残して手動削除を促す。
  try {
    await escrowDelete(INCIDENT_ID);
    await appendHistory(db, INCIDENT_ID, 'escrow-key-deleted', '復号鍵を GAS から削除');
    log(`escrow key deleted: incident=${INCIDENT_ID}`);
  } catch (err) {
    await appendHistory(
      db, INCIDENT_ID, 'escrow-key-delete-failed',
      `復号鍵の削除に失敗。GAS の Script Properties から手動削除が必要: ${err.message}`,
    ).catch(() => {});
    console.error(`[lockout] escrow key delete failed: ${err.message}`);
  }
  return authFailed > 0 ? 1 : 0;
}

// --- encrypt / restore ---
//
// 暗号化対象は「個人情報・内容」を含むフィールドのみ。所属・役割・ID・時刻などの
// 構造フィールド (tenantId / schoolId / classId / role / uid 系 / createdAt 等) は
// 暗号化しない (復元時の列挙と、解除後の通常動作に必要なため)。
// auditLogs は証拠保全のため対象外。private_config/ai (AI キー設定) はテナントの
// 個人情報ではないため対象外。
// フィールド一覧は実コードの書き込み箇所から確認したもの。存在しないフィールドは
// 単にスキップされるため、旧形式の文書が混ざっていても壊れない。

const ENCRYPT_TARGETS = [
  {
    collection: 'users',
    via: 'lockedUsers', // この案件で遮断したユーザーだけを対象にする
    fields: ['name', 'email', 'furigana', 'displayName', 'affiliations', 'attendanceNumber'],
    subcollections: [
      { name: 'dmIndex', fields: ['partnerName'] },
      { name: 'channelIndex', fields: ['channelName'] },
    ],
  },
  { collection: 'daily_records', fields: ['studentName', 'mood', 'temperature', 'comment', 'handlingNote'] },
  { collection: 'attendance', fields: ['studentName', 'date', 'type', 'reason', 'suspendUntil'] },
  { collection: 'announcements', fields: ['title', 'body', 'attachments'] },
  {
    collection: 'assignments',
    fields: ['title', 'description'],
    subcollections: [{ name: 'submissions', fields: ['studentName', 'url', 'feedback', 'comment', 'body'] }],
  },
  { collection: 'materials', fields: ['title', 'url', 'description'] },
  { collection: 'portal_links', fields: ['title', 'url', 'iconUrl'] },
  {
    collection: 'surveys',
    fields: ['title', 'description', 'options', 'question'],
    subcollections: [{ name: 'responses', fields: ['choice', 'studentName', 'comment'] }],
  },
  {
    collection: 'quizzes',
    fields: ['title', 'questions'],
    subcollections: [
      { name: 'key', fields: ['answers'] },
      { name: 'scores', fields: ['score'] },
    ],
  },
  { collection: 'quizAnswers', fields: ['studentName', 'answers'] },
  {
    collection: 'channels',
    fields: ['name', 'topic', 'memberNames', 'memberRoles'],
    subcollections: [
      {
        name: 'messages',
        fields: ['senderName', 'text', 'audioData', 'replyTo', 'mentionNames', 'pollOptions', 'reactions', 'pollVotes', 'attachments'],
      },
    ],
  },
  { collection: 'parentMessages', fields: ['text', 'fromName', 'toName', 'studentName'] },
  { collection: 'schoolEvents', fields: ['title', 'description', 'location'] },
  { collection: 'supportTickets', fields: ['email', 'subject', 'body'] },
  {
    collection: 'classes',
    fields: ['name', 'webhookUrl'],
    subcollections: [
      { name: 'active_boards', fields: ['name', 'hostPeerId', 'allowedStudents'] },
      { name: 'scheduleOverrides', fields: ['periods', 'note'] },
    ],
  },
  { collection: 'schools', via: 'schools', fields: ['name'] },
  { collection: 'tenants', via: 'tenantDoc', tenantScopeOnly: true, fields: ['name'] },
  // 旧形式 (現在は書き込み箇所なし)。tenantId / schoolId が付いている分だけ対象になる。
  { collection: 'mexcbt_results', fields: ['studentName', 'title'] },
  { collection: 'mexcbt_assignments', fields: ['title', 'description'] },
];

async function tenantSchoolIds(db, tenantId) {
  const snap = await db.collection('schools').where('tenantId', '==', tenantId).get();
  return snap.docs.map((d) => d.id);
}

// 範囲内の文書を列挙する。tenantId 付き文書と、旧形式で schoolId のみ付いた文書の
// 両方を拾い、パスで重複排除する。どちらも付いていない文書は対象にできない
// (README の注意参照)。
async function listScopedDocs(db, collectionName, incident, schoolIds) {
  const queries = [];
  if (incident.scope === 'tenant') {
    queries.push(db.collection(collectionName).where('tenantId', '==', incident.tenantId));
    for (const schoolId of schoolIds) {
      queries.push(db.collection(collectionName).where('schoolId', '==', schoolId));
    }
  } else {
    queries.push(db.collection(collectionName).where('schoolId', '==', incident.schoolId));
  }
  const byPath = new Map();
  for (const query of queries) {
    const snap = await query.get();
    for (const doc of snap.docs) byPath.set(doc.ref.path, doc);
  }
  return [...byPath.values()];
}

async function listTargetDocs(db, target, incident, schoolIds) {
  if (target.via === 'lockedUsers') {
    const snap = await db.collection(`incidents/${incident.id}/lockedUsers`).get();
    const docs = [];
    for (const group of chunk(snap.docs, 100)) {
      const snaps = await db.getAll(...group.map((d) => db.doc(`users/${d.id}`)));
      for (const s of snaps) if (s.exists) docs.push(s);
    }
    return docs;
  }
  if (target.via === 'schools') {
    const ids = incident.scope === 'tenant' ? schoolIds : [incident.schoolId];
    const docs = [];
    for (const group of chunk(ids, 100)) {
      const snaps = await db.getAll(...group.map((id) => db.doc(`schools/${id}`)));
      for (const s of snaps) if (s.exists) docs.push(s);
    }
    return docs;
  }
  if (target.via === 'tenantDoc') {
    const snap = await db.doc(`tenants/${incident.tenantId}`).get();
    return snap.exists ? [snap] : [];
  }
  return listScopedDocs(db, target.collection, incident, schoolIds);
}

// AAD: 案件ID・文書パス・フィールド名に暗号文を束縛する。
function aadFor(incidentId, docPath, field) {
  return `${incidentId}|${docPath}|${field}`;
}

// 1文書分の変換。変更があれば更新内容オブジェクト、無ければ null。
// 復号失敗 (鍵違い・改ざん・AAD 不一致) は例外として呼び出し側へ伝える。
function transformDoc(data, fields, key, mode, incidentId, docPath) {
  const updates = {};
  for (const field of fields) {
    if (!(field in data)) continue;
    const value = data[field];
    if (value === null || value === undefined) continue;
    const aad = aadFor(incidentId, docPath, field);
    if (mode === 'encrypt') {
      // 案件暗号文 (enc:lk1* / 旧 enc:v1*) は再暗号化しない。
      // テナント鍵暗号文 (enc:v2*) は案件暗号文ではないため外側から包む。
      // 旧案件暗号文 enc:v2* (案件AADで復号できるもの) も包んでよい:
      // 復元時に包み→旧暗号文→平文と順に解く。
      if (isLockoutEncryptedValue(value)) continue;
      // 空文字は暗号化しても情報量が無いのでそのまま (音声メッセージの text:'' 等)
      if (value === '') continue;
      updates[field] = encryptValue(key, value, aad);
    } else {
      if (!isEncryptedValue(value)) continue;
      // 案件暗号文だけを解く。包み (lk1) の中身が旧案件暗号文 (v1/v2) なら
      // 続けて解き、テナント鍵暗号文 (案件AADで復号できない v2) に当たったら
      // そこで止めて元の暗号文のまま残す。
      let current = value;
      let unwrapped = false;
      for (let depth = 0; depth < 4; depth++) {
        if (!isEncryptedValue(current)) break;
        if (isLockoutEncryptedValue(current)) {
          current = decryptValue(key, current, aad); // 鍵違いは例外 (失敗として記録)
          unwrapped = true;
          continue;
        }
        // enc:v2* : 旧案件暗号文かテナント鍵暗号文かは復号可否でしか分からない。
        try {
          current = decryptValue(key, current, aad);
          unwrapped = true;
        } catch {
          break; // テナント鍵暗号文。触らない。
        }
      }
      if (unwrapped && current !== value) updates[field] = current;
    }
  }
  return Object.keys(updates).length > 0 ? updates : null;
}

async function transformCollection(db, docs, fields, key, mode, progress, progressKey, incidentId) {
  const writes = [];
  let changed = 0;
  for (const doc of docs) {
    let updates;
    try {
      updates = transformDoc(doc.data(), fields, key, mode, incidentId, doc.ref.path);
    } catch (err) {
      // 毒文書 (壊れた暗号文・鍵違い等) 1件で全体を止めない。
      // その文書は未変換のまま残し、失敗として記録して続行する。
      // 最後に失敗が残っていれば runTransform が例外にし state='failed' になる。
      progress.failures = progress.failures ?? [];
      if (progress.failures.length < 50) {
        progress.failures.push({ path: doc.ref.path, error: String(err?.message ?? err) });
      }
      progress.failureCount = (progress.failureCount ?? 0) + 1;
      console.error(`[lockout] ${mode} failed for ${doc.ref.path}: ${err?.message ?? err}`);
      continue;
    }
    if (updates) {
      writes.push((batch) => batch.update(doc.ref, updates));
      changed += 1;
    }
  }
  await commitBatches(db, writes);
  progress.collections[progressKey] = {
    scanned: (progress.collections[progressKey]?.scanned ?? 0) + docs.length,
    changed: (progress.collections[progressKey]?.changed ?? 0) + changed,
  };
  if (mode === 'encrypt') progress.encryptedTotal += changed;
  else progress.encryptedTotal = Math.max(0, progress.encryptedTotal - changed);
  return changed;
}

async function runTransform(db, incident, key, mode) {
  const schoolIds =
    incident.scope === 'tenant' ? await tenantSchoolIds(db, incident.tenantId) : [incident.schoolId];
  const progress = {
    phase: mode,
    collections: {},
    failures: [],
    failureCount: 0,
    // 暗号化済み文書の累計。restore の途中失敗でも unlock ガードが効くよう引き継ぐ。
    encryptedTotal: incident.progress?.encryptedTotal ?? 0,
    updatedAt: new Date().toISOString(),
  };
  const saveProgress = async () => {
    progress.updatedAt = new Date().toISOString();
    await db.doc(`incidents/${incident.id}`).update({
      progress,
      updatedAt: FieldValue.serverTimestamp(),
    });
  };

  for (const target of ENCRYPT_TARGETS) {
    if (target.tenantScopeOnly && incident.scope !== 'tenant') continue;
    const docs = await listTargetDocs(db, target, incident, schoolIds);
    const changed = await transformCollection(
      db, docs, target.fields, key, mode, progress, target.collection, incident.id,
    );
    log(`${mode} ${target.collection}: scanned=${docs.length} changed=${changed}`);
    for (const sub of target.subcollections ?? []) {
      let scanned = 0;
      let subChanged = 0;
      for (const doc of docs) {
        const subSnap = await doc.ref.collection(sub.name).get();
        scanned += subSnap.size;
        subChanged += await transformCollection(
          db, subSnap.docs, sub.fields, key, mode, progress, `${target.collection}/${sub.name}`, incident.id,
        );
      }
      log(`${mode} ${target.collection}/${sub.name}: scanned=${scanned} changed=${subChanged}`);
    }
    await saveProgress(); // コレクション単位で進捗を確定 (途中失敗時の再開用)
  }

  // 招待退避コピー (メール等を含む) と案件記録の申請者情報も暗号化対象にする。
  // originalInviteDocId は解除時の復元キーなので暗号化しない。
  const inviteSnap = await db.collection(`incidents/${incident.id}/invitesSnapshot`).get();
  const inviteChanged = await transformCollection(
    db, inviteSnap.docs, ['email', 'name', 'furigana'], key, mode, progress, 'incidents/invitesSnapshot', incident.id,
  );
  log(`${mode} incidents/invitesSnapshot: scanned=${inviteSnap.size} changed=${inviteChanged}`);
  const incidentSnap = await db.doc(`incidents/${incident.id}`).get();
  if (incidentSnap.exists) {
    const incChanged = await transformCollection(
      db, [incidentSnap], ['applicantEmail', 'reason'], key, mode, progress, 'incidents', incident.id,
    );
    log(`${mode} incidents: scanned=1 changed=${incChanged}`);
  }
  await saveProgress();

  // 会議: meetings/{channelId} と participants。チャネル経由で範囲を決める。
  const channels = await listScopedDocs(db, 'channels', incident, schoolIds);
  const meetingDocs = [];
  for (const group of chunk(channels, 100)) {
    const snaps = await db.getAll(...group.map((c) => db.doc(`meetings/${c.id}`)));
    for (const s of snaps) if (s.exists) meetingDocs.push(s);
  }
  const meetingChanged = await transformCollection(
    db, meetingDocs, ['endedByName', 'title', 'name', 'hostName'], key, mode, progress, 'meetings', incident.id,
  );
  log(`${mode} meetings: scanned=${meetingDocs.length} changed=${meetingChanged}`);
  let pScanned = 0;
  let pChanged = 0;
  for (const doc of meetingDocs) {
    const subSnap = await doc.ref.collection('participants').get();
    pScanned += subSnap.size;
    pChanged += await transformCollection(
      db, subSnap.docs, ['name', 'displayName'], key, mode, progress, 'meetings/participants', incident.id,
    );
  }
  log(`${mode} meetings/participants: scanned=${pScanned} changed=${pChanged}`);
  await saveProgress();
  if (progress.failureCount > 0) {
    // 変換できなかった文書が残っている。完了扱いにせず failed にして、
    // 原因 (鍵違い・壊れた暗号文) を直してから再実行できるようにする。
    // 変換済み分は冪等にスキップされるため再実行で二重変換にはならない。
    const err = new Error(
      `${mode} incomplete: ${progress.failureCount} document(s) failed ` +
      `(first: ${progress.failures[0]?.path ?? 'unknown'})`,
    );
    err.progress = progress;
    throw err;
  }
  return progress;
}

// 既に暗号化済みの値がこの鍵で復号できるか確認する。
// 暗号化の再実行で別鍵を使うと平文だけ別鍵で暗号化され復元不能になるため、
// 変換を始める前に必ず照合する。暗号化済み値が1つも無ければ true。
async function verifyKeyMatchesExisting(db, incident, key) {
  const schoolIds =
    incident.scope === 'tenant' ? await tenantSchoolIds(db, incident.tenantId) : [incident.schoolId];
  const probe = (data, fields, docPath) => {
    for (const field of fields) {
      const value = data?.[field];
      // 照合対象は案件暗号文と断定できるもの (enc:lk1* / 旧 enc:v1*) のみ。
      // enc:v2* はテナント鍵暗号文の可能性があり、復号失敗を「鍵不一致」と
      // 誤判定すると解除不能になるため照合材料にしない。
      if (!isLockoutEncryptedValue(value)) continue;
      try {
        decryptValue(key, value, aadFor(incident.id, docPath, field));
        return true; // 1件でも復号できれば鍵は合っている
      } catch {
        return false;
      }
    }
    return null; // この文書には案件暗号化済み値なし
  };
  for (const target of ENCRYPT_TARGETS) {
    if (target.tenantScopeOnly && incident.scope !== 'tenant') continue;
    const docs = await listTargetDocs(db, target, incident, schoolIds);
    for (const doc of docs) {
      const result = probe(doc.data(), target.fields, doc.ref.path);
      if (result !== null) return result;
    }
  }
  const incidentSnap = await db.doc(`incidents/${incident.id}`).get();
  if (incidentSnap.exists) {
    const result = probe(
      incidentSnap.data(), ['applicantEmail', 'reason'], incidentSnap.ref.path,
    );
    if (result !== null) return result;
  }
  return true;
}

async function opEncrypt(db) {
  const incident = await loadIncident(db, INCIDENT_ID);
  const resumable = incident.state === 'failed' || incident.state === 'encrypting';
  if (incident.state !== 'locked' && !resumable) {
    await appendHistory(db, INCIDENT_ID, 'encrypt-refused', `state=${incident.state} のため暗号化できません`);
    log(`encrypt refused: incident=${INCIDENT_ID} state=${incident.state}`);
    return 1;
  }

  // 鍵の取得: 初回は生成して GAS へ預ける。再実行時は預けた鍵を受け取る
  // (別の鍵で続きを暗号化すると復号できなくなるため)。
  const hadPriorAttempt = (incident.history ?? []).some(
    (h) => h.action === 'encrypt-start' || h.action === 'encrypted',
  );
  let key;
  if (hadPriorAttempt || resumable) {
    try {
      key = await escrowFetch(INCIDENT_ID);
    } catch (err) {
      await appendHistory(
        db,
        INCIDENT_ID,
        'encrypt-key-refused',
        '再実行用の鍵を GAS から受け取れませんでした。スーパー管理者の承認後に再実行してください',
      );
      log(`encrypt aborted (key fetch refused): incident=${INCIDENT_ID}`);
      return 1;
    }
  } else {
    key = generateKey();
    // 預け入れに失敗したら1件も暗号化せずに中止する (鍵の無い暗号化は復元不能)。
    await escrowStore(INCIDENT_ID, key);
  }

  if (hadPriorAttempt || resumable) {
    // 別鍵で続きを暗号化すると復元不能になるため、既存暗号文と照合する。
    if (!(await verifyKeyMatchesExisting(db, incident, key))) {
      await appendHistory(
        db, INCIDENT_ID, 'encrypt-key-mismatch',
        '受け取った鍵で既存の暗号文を復号できません。何も変更していません',
      );
      log(`encrypt aborted (key mismatch): incident=${INCIDENT_ID}`);
      return 1;
    }
  }

  await appendHistory(db, INCIDENT_ID, 'encrypt-start', resumable ? '暗号化を再開' : '暗号化を開始', {
    state: 'encrypting',
  });
  try {
    const progress = await runTransform(db, incident, key, 'encrypt');
    await appendHistory(
      db,
      INCIDENT_ID,
      'encrypted',
      `暗号化完了 (累計${progress.encryptedTotal}文書)`,
      { state: 'encrypted', progress },
    );
    log(`encrypt done: incident=${INCIDENT_ID} encryptedTotal=${progress.encryptedTotal}`);
    return 0;
  } catch (err) {
    await appendHistory(db, INCIDENT_ID, 'failed', `暗号化の途中で失敗: ${err.message}`, {
      state: 'failed',
      ...(err.progress ? { progress: err.progress } : {}),
    }).catch(() => {});
    throw err;
  }
}

async function opRestore(db) {
  const incident = await loadIncident(db, INCIDENT_ID);
  const allowed =
    incident.state === 'encrypted' || incident.state === 'failed' || incident.state === 'restoring';
  if (!allowed) {
    await appendHistory(db, INCIDENT_ID, 'restore-refused', `state=${incident.state} のため復号できません`);
    log(`restore refused: incident=${INCIDENT_ID} state=${incident.state}`);
    return 1;
  }

  // 鍵はスーパー管理者の承認記録がある場合のみ GAS から渡される。
  // 受け取れなければ何も変更せずに終了する。
  let key;
  try {
    key = await escrowFetch(INCIDENT_ID);
  } catch (err) {
    await appendHistory(
      db,
      INCIDENT_ID,
      'restore-key-refused',
      '鍵を GAS から受け取れませんでした (承認が無いか期限切れ)。何も変更していません',
    );
    log(`restore aborted (key fetch refused): incident=${INCIDENT_ID}`);
    return 1;
  }

  if (!(await verifyKeyMatchesExisting(db, incident, key))) {
    await appendHistory(
      db, INCIDENT_ID, 'restore-key-mismatch',
      '受け取った鍵で暗号文を復号できません。何も変更していません',
    );
    log(`restore aborted (key mismatch): incident=${INCIDENT_ID}`);
    return 1;
  }

  await appendHistory(db, INCIDENT_ID, 'restore-start', '復号を開始', { state: 'restoring' });
  try {
    const progress = await runTransform(db, incident, key, 'restore');
    await appendHistory(db, INCIDENT_ID, 'restored', '復号完了。解除は unlock 操作で行う', {
      state: 'locked',
      progress,
    });
    log(`restore done: incident=${INCIDENT_ID}`);
    return 0;
  } catch (err) {
    await appendHistory(db, INCIDENT_ID, 'failed', `復号の途中で失敗: ${err.message}`, {
      state: 'failed',
      ...(err.progress ? { progress: err.progress } : {}),
    }).catch(() => {});
    throw err;
  }
}

// --- main ---

async function main() {
  initializeApp({
    credential: applicationDefault(),
    projectId: PROJECT_ID,
  });
  const auth = getAuth();
  const db = getFirestore();
  log(`start: operation=${OPERATION} incident=${INCIDENT_ID || '(new)'}`);

  switch (OPERATION) {
    case 'lock':
      return opLock(db, auth);
    case 'unlock':
      if (!INCIDENT_ID) throw new Error('incident_id が必要です');
      return opUnlock(db, auth);
    case 'encrypt':
      if (!INCIDENT_ID) throw new Error('incident_id が必要です');
      return opEncrypt(db);
    case 'restore':
      if (!INCIDENT_ID) throw new Error('incident_id が必要です');
      return opRestore(db);
    default:
      throw new Error(`operation が不正です: ${OPERATION || '(空)'}`);
  }
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    console.error(
      `[lockout] fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
    );
    process.exit(1);
  });
