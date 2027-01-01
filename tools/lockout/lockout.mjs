// 対象と承認を確認できない場合は処理しない。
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
const BATCH_LIMIT = 400;
const AUTH_CHUNK = 20;
const ACTIVE_STATES = ['applied', 'locked', 'encrypting', 'encrypted', 'restoring', 'failed'];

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

function snapshotDocId(originalInviteDocId) {
  return createHash('sha256').update(originalInviteDocId, 'utf8').digest('hex');
}

async function commitBatches(db, writeFns) {
  for (const group of chunk(writeFns, BATCH_LIMIT)) {
    const batch = db.batch();
    for (const fn of group) fn(batch);
    await batch.commit();
  }
}


function historyEntry(action, note) {
  return {
    at: new Date().toISOString(),
    by: 'github-actions',
    action,
    note: note ?? '',
  };
}

// 監査ログ用detail: 失敗時のエラー自由文（末尾の ": ..."）は平文で残さない。
// incidents.history には従来どおり note 全文が入る。
function auditDetail(action, note) {
  let s = String(note || '');
  if (action.includes('failed')) { const i = s.indexOf(': '); if (i >= 0) s = s.slice(0, i); }
  return s.slice(0, 500);
}

async function appendHistory(db, incidentId, action, note, extraFields = {}) {
  await db.doc(`incidents/${incidentId}`).update({
    ...extraFields,
    history: FieldValue.arrayUnion(historyEntry(action, note)),
    updatedAt: FieldValue.serverTimestamp(),
  });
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
      targetName: '',
      detail: auditDetail(action, note),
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


async function verifyApplicant(db) {
  if (APPLICANT_ROLE === 'super_admin') {
    if (!APPLICANT_UID) {
      return { ok: false, note: '申請者UIDがありません (IDトークン認証経由の申請のみ受け付けます)' };
    }
    const snap = await db.doc(`users/${APPLICANT_UID}`).get();
    if (!snap.exists) return { ok: false, note: '申請者のプロフィールが見つかりません' };
    const profile = snap.data();
    if (profile.locked === true || profile.suspended === true) {
      return { ok: false, note: '遮断中・利用停止中の管理者は申請できません' };
    }
    if (profile.role !== 'super_admin') {
      return { ok: false, note: '申請者の役割がプロフィールと一致しません' };
    }
    return { ok: true };
  }
  if (APPLICANT_ROLE !== 'tenant_admin' && APPLICANT_ROLE !== 'school_admin') {
    return { ok: false, note: `申請者役割が不正です: ${APPLICANT_ROLE || '(空)'}` };
  }
  if (APPLICANT_ROLE === 'school_admin' && SCOPE !== 'school') {
    return { ok: false, note: '学校管理者は自校 (scope=school) のみ申請できます' };
  }
  if (!APPLICANT_UID) {
    return { ok: false, note: '申請者UIDがありません (IDトークン認証経由の申請のみ受け付けます)' };
  }
  const snap = await db.doc(`users/${APPLICANT_UID}`).get();
  if (!snap.exists) return { ok: false, note: '申請者のプロフィールが見つかりません' };
  const profile = snap.data();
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
    if (SCOPE === 'tenant') return doc.id;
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
    return 0;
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
        skippedAlreadyLocked += 1;
        continue;
      }
      targets.push({ uid: doc.id, wasSuspended: data.suspended === true });
    }

    const authDisabled = new Map();
    for (const group of chunk(targets, 100)) {
      const result = await auth.getUsers(group.map((t) => ({ uid: t.uid })));
      for (const user of result.users) authDisabled.set(user.uid, user.disabled === true);
    }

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

    const invitesQuery =
      SCOPE === 'tenant'
        ? db.collection('whitelist').where('tenantId', '==', TENANT_ID)
        : db.collection('whitelist').where('schoolId', '==', SCHOOL_ID);
    const invitesSnapAll = await invitesQuery.get();
    const inviteDocs = invitesSnapAll.docs.filter((doc) => {
      const t = doc.data().tenantId;
      return !t || t === TENANT_ID;
    });
    const invitesSnap = { docs: inviteDocs, size: inviteDocs.length };
    const inviteWrites = [];
    for (const doc of invitesSnap.docs) {
      // 招待のメールアドレスは文書IDが正。項目の複写は退避にも残さない。
      const { email: _inviteEmail, ...inviteData } = doc.data();
      inviteWrites.push((batch) =>
        batch.set(db.doc(`incidents/${incidentId}/invitesSnapshot/${snapshotDocId(doc.id)}`), {
          ...inviteData,
          originalInviteDocId: doc.id,
        }),
      );
    }
    await commitBatches(db, inviteWrites);
    await commitBatches(
      db,
      invitesSnap.docs.map((doc) => (batch) => batch.delete(doc.ref)),
    );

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


async function opUnlock(db, auth) {
  const incident = await loadIncident(db, INCIDENT_ID);
  const encryptedTotal = incident.progress?.encryptedTotal ?? 0;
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
        // 旧退避に email 項目が残っていても、招待へは書き戻さない（文書IDが正）。
        const { originalInviteDocId, email: _inviteEmail, ...data } = doc.data();
        writes.push((batch) => batch.set(db.doc(`whitelist/${originalIds[i]}`), data));
        restoredInvites += 1;
      }
    });
    await commitBatches(db, writes);
  }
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


const ENCRYPT_TARGETS = [
  {
    collection: 'users',
    via: 'lockedUsers',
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
  { collection: 'mexcbt_results', fields: ['studentName', 'title'] },
  { collection: 'mexcbt_assignments', fields: ['title', 'description'] },
];

async function tenantSchoolIds(db, tenantId) {
  const snap = await db.collection('schools').where('tenantId', '==', tenantId).get();
  return snap.docs.map((d) => d.id);
}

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

function aadFor(incidentId, docPath, field) {
  return `${incidentId}|${docPath}|${field}`;
}

function transformDoc(data, fields, key, mode, incidentId, docPath) {
  const updates = {};
  for (const field of fields) {
    if (!(field in data)) continue;
    const value = data[field];
    if (value === null || value === undefined) continue;
    const aad = aadFor(incidentId, docPath, field);
    if (mode === 'encrypt') {
      if (isLockoutEncryptedValue(value)) continue;
      if (value === '') continue;
      updates[field] = encryptValue(key, value, aad);
    } else {
      if (!isEncryptedValue(value)) continue;
      let current = value;
      let unwrapped = false;
      for (let depth = 0; depth < 4; depth++) {
        if (!isEncryptedValue(current)) break;
        if (isLockoutEncryptedValue(current)) {
          current = decryptValue(key, current, aad);
          unwrapped = true;
          continue;
        }
        try {
          current = decryptValue(key, current, aad);
          unwrapped = true;
        } catch {
          break;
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
    await saveProgress();
  }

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
    const err = new Error(
      `${mode} incomplete: ${progress.failureCount} document(s) failed ` +
      `(first: ${progress.failures[0]?.path ?? 'unknown'})`,
    );
    err.progress = progress;
    throw err;
  }
  return progress;
}

async function verifyKeyMatchesExisting(db, incident, key) {
  const schoolIds =
    incident.scope === 'tenant' ? await tenantSchoolIds(db, incident.tenantId) : [incident.schoolId];
  const probe = (data, fields, docPath) => {
    for (const field of fields) {
      const value = data?.[field];
      if (!isLockoutEncryptedValue(value)) continue;
      try {
        decryptValue(key, value, aadFor(incident.id, docPath, field));
        return true;
      } catch {
        return false;
      }
    }
    return null;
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
    await escrowStore(INCIDENT_ID, key);
  }

  if (hadPriorAttempt || resumable) {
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
