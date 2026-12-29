// 削除は明示的に有効化された場合のみ。既定は報告のみ。
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const PROJECT_ID = 'gakuboard';

const MODE = process.env.PATROL_MODE ?? 'report';
const MAX_DELETE = parsePositiveInt(process.env.PATROL_MAX_DELETE, 25);

const GRACE_MS = 24 * 60 * 60 * 1000;
const GRACE_UNVERIFIED_MS = 72 * 60 * 60 * 1000;
const EXCLUDE_UIDS = new Set(
  (process.env.PATROL_EXCLUDE_UIDS ?? '').split(',').map((v) => v.trim()).filter(Boolean),
);
const EXCLUDE_EMAILS = new Set(
  (process.env.PATROL_EXCLUDE_EMAILS ?? '')
    .split(',').map((v) => v.trim().toLowerCase()).filter(Boolean),
);
const DELETE_ENABLED = MODE === 'delete' &&
  (EXCLUDE_UIDS.size > 0 || EXCLUDE_EMAILS.size > 0);
function isExcluded(user) {
  return EXCLUDE_UIDS.has(user.uid) ||
    (user.email && EXCLUDE_EMAILS.has(user.email.toLowerCase()));
}
const LIST_PAGE_SIZE = 1000;
const FIRESTORE_CHUNK = 100;

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function log(message) {
  console.log(`[patrol ${new Date().toISOString()}] ${message}`);
}

function maskEmail(email) {
  if (!email) return '(no email)';
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***@${email.slice(at + 1)}`;
}

const progress = {
  totalUsers: 0,
  withProfile: 0,
  tooYoung: 0,
  candidates: 0,
  excluded: 0,
  skippedRecheck: 0,
  deleted: 0,
  deleteFailed: 0,
  graduatedCandidates: 0,
  graduatedDeleted: 0,
  graduatedFailed: 0,
  graduatedSkipped: 0,
};

function printSummary() {
  log(
    `summary: totalUsers=${progress.totalUsers} withProfile=${progress.withProfile} ` +
      `skippedTooYoung=${progress.tooYoung} excluded=${progress.excluded} ` +
      `skippedRecheck=${progress.skippedRecheck} candidates=${progress.candidates} ` +
      `deleted=${progress.deleted} deleteFailed=${progress.deleteFailed} ` +
      `graduatedCandidates=${progress.graduatedCandidates} ` +
      `graduatedDeleted=${progress.graduatedDeleted} ` +
      `graduatedFailed=${progress.graduatedFailed} ` +
      `graduatedSkipped=${progress.graduatedSkipped} mode=${MODE}`,
  );
}

async function listAllUsers(auth) {
  const users = [];
  let pageToken;
  do {
    const result = await auth.listUsers(LIST_PAGE_SIZE, pageToken);
    users.push(...result.users);
    pageToken = result.pageToken;
  } while (pageToken);
  return users;
}


const GRADUATED_SCAN_PAGE_SIZE = 500;
const GRADUATED_UNLIMITED_CAP = 1000000;
const GRADUATED_PAUSE_EVERY = 25;
const GRADUATED_PAUSE_MS = 200;
const DELETE_BATCH_SIZE = 400;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jstParts(now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return {
    year: jst.getUTCFullYear(),
    month: jst.getUTCMonth() + 1,
    day: jst.getUTCDate(),
  };
}

function graduatedUnlimitedWindowOpen(parts) {
  return (parts.month === 3 && parts.day >= 20) ||
    (parts.month === 4 && parts.day <= 17);
}

function graduatedDeletionWindowOpen(parts) {
  return graduatedUnlimitedWindowOpen(parts) ||
    parts.month > 4 || (parts.month === 4 && parts.day >= 18);
}

function graduatedDeleteCap(parts) {
  return graduatedUnlimitedWindowOpen(parts)
    ? Math.max(GRADUATED_UNLIMITED_CAP, MAX_DELETE)
    : MAX_DELETE;
}

function isGraduatedDeletionEligible(data, parts) {
  if (!data || data.role !== 'student') return false;
  if (data.graduated !== true) return false;
  if (data.locked === true) return false;
  const year = data.graduationYear;
  if (!Number.isInteger(year) || year < 2000 || year > parts.year) return false;
  if (data.graduatedAt != null) {
    const at = typeof data.graduatedAt.toDate === 'function'
      ? data.graduatedAt.toDate()
      : new Date(data.graduatedAt);
    if (!Number.isFinite(at.getTime())) return false;
    const apr11JstMs = Date.UTC(parts.year, 3, 11) - 9 * 60 * 60 * 1000;
    if (at.getTime() >= apr11JstMs) return false;
  }
  return true;
}

async function deleteRefs(db, refs) {
  let count = 0;
  for (let i = 0; i < refs.length; i += DELETE_BATCH_SIZE) {
    const chunk = refs.slice(i, i + DELETE_BATCH_SIZE);
    const batch = db.batch();
    chunk.forEach((ref) => batch.delete(ref));
    await batch.commit();
    count += chunk.length;
  }
  return count;
}

async function deleteQueryAll(db, query) {
  let count = 0;
  for (let page = 0; page < 1000; page += 1) {
    const snap = await query.limit(DELETE_BATCH_SIZE).get();
    if (snap.empty) return count;
    count += await deleteRefs(db, snap.docs.map((d) => d.ref));
    if (snap.size < DELETE_BATCH_SIZE) return count;
  }
  throw new Error('deleteQueryAll: page limit exceeded');
}

const parentRefsCache = new Map();
async function scopedParentRefs(db, collectionName, schoolId, tenantId) {
  const key = `${collectionName}|${schoolId || ''}|${tenantId || ''}`;
  if (parentRefsCache.has(key)) return parentRefsCache.get(key);
  const byPath = new Map();
  const scopes = [];
  if (schoolId) scopes.push(['schoolId', schoolId]);
  if (tenantId) scopes.push(['tenantId', tenantId]);
  for (const [field, value] of scopes) {
    const snap = await db.collection(collectionName).where(field, '==', value).get();
    snap.forEach((d) => byPath.set(d.ref.path, d.ref));
  }
  const refs = [...byPath.values()];
  parentRefsCache.set(key, refs);
  return refs;
}

async function deleteAllGraduatedUserData(db, uid, profile) {
  const schoolId = profile.schoolId || null;
  const tenantId = profile.tenantId || null;
  const deleted = [];
  const failed = [];
  const step = async (label, fn) => {
    try {
      const n = await fn();
      if (n > 0) deleted.push({ label, count: n });
      return n;
    } catch (err) {
      failed.push({ label, error: err });
      console.error(
        `[patrol] graduated delete step failed: uid=${uid} label=${label} ` +
          `error=${err instanceof Error ? err.message : String(err)}`,
      );
      return 0;
    }
  };
  const byField = (collectionName, field) =>
    deleteQueryAll(db, db.collection(collectionName).where(field, '==', uid));

  await step('毎日の記録', () => byField('daily_records', 'studentId'));
  await step('出欠記録', () => byField('attendance', 'studentId'));
  await step('旧テスト結果', () => byField('mexcbt_results', 'studentId'));
  await step('旧テスト割当', () =>
    deleteQueryAll(db, db.collection('mexcbt_assignments')
      .where('targetId', '==', uid).where('targetType', '==', 'student')));

  let quizIds = [];
  await step('小テストの回答', async () => {
    const snap = await db.collection('quizAnswers').where('studentId', '==', uid).get();
    quizIds = [...new Set(snap.docs.map((d) => d.data().quizId).filter(Boolean))];
    return deleteRefs(db, snap.docs.map((d) => d.ref));
  });
  await step('小テストの点数', async () => {
    let n = 0;
    for (const qid of quizIds) {
      const ref = db.collection('quizzes').doc(qid).collection('scores').doc(uid);
      if ((await ref.get()).exists) { await ref.delete(); n += 1; }
    }
    return n;
  });

  let examIds = [];
  await step('GakuCabinet受験記録', async () => {
    const snap = await db.collection('cbtAttempts').where('studentUid', '==', uid).get();
    examIds = [...new Set(snap.docs.map((d) => d.data().examId).filter(Boolean))];
    return deleteRefs(db, snap.docs.map((d) => d.ref));
  });
  await step('GakuCabinet点数', async () => {
    let n = 0;
    for (const examId of examIds) {
      const ref = db.collection('cbtExams').doc(examId).collection('scores').doc(uid);
      if ((await ref.get()).exists) { await ref.delete(); n += 1; }
    }
    return n;
  });

  await step('提出物', async () => {
    const parents = await scopedParentRefs(db, 'assignments', schoolId, tenantId);
    let n = 0;
    for (const ref of parents) {
      n += await deleteQueryAll(db, ref.collection('submissions').where('studentId', '==', uid));
    }
    return n;
  });

  await step('保護者連絡', async () => {
    const refs = new Map();
    for (const field of ['fromUid', 'toUid', 'studentId']) {
      const snap = await db.collection('parentMessages').where(field, '==', uid).get();
      snap.forEach((d) => refs.set(d.ref.path, d.ref));
    }
    return deleteRefs(db, [...refs.values()]);
  });

  await step('緊急連絡の確認記録', async () => {
    const parents = await scopedParentRefs(db, 'announcements', schoolId, tenantId);
    let n = 0;
    for (const ref of parents) {
      const cref = ref.collection('confirmations').doc(uid);
      if ((await cref.get()).exists) { await cref.delete(); n += 1; }
    }
    return n;
  });

  let dmIndexEntries = null;
  await step('GAKU-Talkの発言・既読・メンバー所属', async () => {
    const channelRefs = new Map();
    const parents = await scopedParentRefs(db, 'channels', schoolId, tenantId);
    parents.forEach((ref) => channelRefs.set(ref.path, ref));
    const dmSnap = await db.collection('users').doc(uid).collection('dmIndex').get();
    dmIndexEntries = dmSnap.docs.map((d) => ({
      ref: d.ref, channelId: d.id, partnerUid: (d.data() || {}).partnerUid || '',
    }));
    dmIndexEntries.forEach((e) => {
      const ref = db.collection('channels').doc(e.channelId);
      channelRefs.set(ref.path, ref);
    });
    const chSnap = await db.collection('users').doc(uid).collection('channelIndex').get();
    chSnap.forEach((d) => {
      const ref = db.collection('channels').doc(d.id);
      channelRefs.set(ref.path, ref);
    });
    let n = 0;
    for (const ref of channelRefs.values()) {
      n += await deleteQueryAll(db, ref.collection('messages').where('senderId', '==', uid));
      const readRef = ref.collection('reads').doc(uid);
      if ((await readRef.get()).exists) { await readRef.delete(); n += 1; }
      const snap = await ref.get();
      if (snap.exists) {
        const data = snap.data() || {};
        const memberUids = Array.isArray(data.memberUids) ? data.memberUids : [];
        const memberNames = (data.memberNames && typeof data.memberNames === 'object')
          ? data.memberNames : null;
        if (memberUids.includes(uid) || (memberNames && uid in memberNames)) {
          const update = { memberUids: memberUids.filter((m) => m !== uid) };
          if (memberNames) {
            const names = { ...memberNames };
            delete names[uid];
            update.memberNames = names;
          }
          await ref.update(update);
          n += 1;
        }
      }
    }
    return n;
  });

  await step('アンケートの回答', async () => {
    const parents = await scopedParentRefs(db, 'surveys', schoolId, tenantId);
    let n = 0;
    for (const ref of parents) {
      n += await deleteQueryAll(db, ref.collection('responses').where('studentId', '==', uid));
    }
    return n;
  });

  await step('会議の参加記録', async () => {
    const parents = await scopedParentRefs(db, 'meetings', schoolId, tenantId);
    let n = 0;
    for (const ref of parents) {
      n += await deleteQueryAll(db, ref.collection('participants').where('userId', '==', uid));
    }
    return n;
  });

  await step('DM索引', async () => {
    let entries = dmIndexEntries;
    if (!entries) {
      const snap = await db.collection('users').doc(uid).collection('dmIndex').get();
      entries = snap.docs.map((d) => ({
        ref: d.ref, channelId: d.id, partnerUid: (d.data() || {}).partnerUid || '',
      }));
    }
    let n = await deleteRefs(db, entries.map((e) => e.ref));
    for (const entry of entries) {
      if (!entry.partnerUid) continue;
      const pref = db.collection('users').doc(entry.partnerUid)
        .collection('dmIndex').doc(entry.channelId);
      if ((await pref.get()).exists) { await pref.delete(); n += 1; }
    }
    return n;
  });

  await step('プロフィール配下・公開プロフィール', async () => {
    let n = 0;
    const userRef = db.collection('users').doc(uid);
    for (const sub of await userRef.listCollections()) {
      n += await deleteQueryAll(db, sub);
    }
    for (const ref of [
      db.collection('publicProfiles').doc(uid),
      db.collection('auditCounters').doc(uid),
    ]) {
      if ((await ref.get()).exists) { await ref.delete(); n += 1; }
    }
    return n;
  });

  return { deleted, failed };
}

async function patrolGraduatedUsers(auth, db, budget) {
  const parts = jstParts();
  if (!graduatedDeletionWindowOpen(parts)) {
    log(`graduated: window closed (JST ${parts.year}-${parts.month}-${parts.day}); ` +
      'graduated users are deleted between Mar 20 and Dec 31');
    return 0;
  }
  log(`graduated: delete cap=${budget} ` +
    (graduatedUnlimitedWindowOpen(parts)
      ? '(Mar 20-Apr 17: effectively unlimited)'
      : '(normal cap)'));
  const candidates = [];
  let lastDoc = null;
  let scanned = 0;
  for (;;) {
    let query = db.collection('users')
      .where('graduated', '==', true)
      .limit(GRADUATED_SCAN_PAGE_SIZE);
    if (lastDoc) query = query.startAfter(lastDoc);
    const snap = await query.get();
    if (snap.empty) break;
    scanned += snap.size;
    lastDoc = snap.docs[snap.docs.length - 1];
    snap.forEach((doc) => {
      const data = doc.data() || {};
      if (!EXCLUDE_UIDS.has(doc.id) && isGraduatedDeletionEligible(data, parts)) {
        candidates.push({ uid: doc.id, data });
      } else {
        progress.graduatedSkipped += 1;
      }
    });
    if (snap.size < GRADUATED_SCAN_PAGE_SIZE) break;
    if (candidates.length >= budget) {
      log(`graduated: candidate cap ${budget} reached while scanning ` +
        `(scanned=${scanned}); remaining graduated users will be handled by the next run`);
      break;
    }
  }
  candidates.sort((a, b) =>
    (a.data.graduationYear - b.data.graduationYear) || a.uid.localeCompare(b.uid));
  progress.graduatedCandidates = candidates.length;
  for (const { uid, data } of candidates.slice(0, 100)) {
    log(`graduated candidate: uid=${uid} graduationYear=${data.graduationYear} ` +
      `schoolId=${data.schoolId || '(none)'} tenantId=${data.tenantId || '(none)'}`);
  }
  if (candidates.length > 100) {
    log(`graduated candidate: ... and ${candidates.length - 100} more`);
  }
  if (!DELETE_ENABLED || candidates.length === 0 || budget <= 0) {
    if (DELETE_ENABLED && candidates.length > 0 && budget <= 0) {
      log('graduated: delete cap already reached by earlier work; deferred to next run');
    }
    return 0;
  }

  let consumed = 0;
  let attempted = 0;
  for (const { uid } of candidates) {
    if (attempted >= budget) {
      log(`graduated: delete cap reached (${budget}); ` +
        'remaining candidates will be handled by the next run');
      break;
    }
    attempted += 1;
    if (attempted > 1 && (attempted - 1) % GRADUATED_PAUSE_EVERY === 0) {
      await sleep(GRADUATED_PAUSE_MS);
    }
    try {
      const freshSnap = await db.collection('users').doc(uid).get();
      const authUser = await auth.getUser(uid).catch(() => null);
      if (!freshSnap.exists
        || !isGraduatedDeletionEligible(freshSnap.data(), jstParts())
        || EXCLUDE_UIDS.has(uid)
        || (authUser && isExcluded(authUser))) {
        progress.graduatedSkipped += 1;
        log(`graduated skip (recheck): uid=${uid}`);
        continue;
      }
      const profile = freshSnap.data();
      const report = await deleteAllGraduatedUserData(db, uid, profile);
      if (report.failed.length > 0) {
        progress.graduatedFailed += 1;
        log(`graduated delete incomplete: uid=${uid} ` +
          `failed=[${report.failed.map((f) => f.label).join(', ')}]; ` +
          'profile and auth account kept for retry');
        continue;
      }
      if (authUser && authUser.email) {
        const ids = [...new Set([authUser.email, authUser.email.toLowerCase()])];
        for (const id of ids) {
          await db.collection('whitelist').doc(id).delete().catch(() => {});
        }
      }
      await db.collection('users').doc(uid).delete();
      if (authUser) await auth.deleteUser(uid);
      consumed += 1;
      progress.graduatedDeleted += 1;
      const deletedText = report.deleted.length
        ? report.deleted.map((x) => `${x.label} ${x.count}件`).join('、')
        : '関連データなし';
      log(`graduated deleted: uid=${uid} email=${maskEmail(authUser && authUser.email)} ` +
        `graduationYear=${profile.graduationYear} data=[${deletedText}]`);
      try {
        await db.collection('auditLogs').add({
          actorUid: 'patrol',
          actorName: '自動巡回（卒業ユーザー削除）',
          actorRole: 'system',
          action: 'graduated_user_auto_delete',
          targetType: 'user',
          targetId: uid,
          targetName: '',
          detail: `${profile.graduationYear}年度卒業: ${deletedText}`.slice(0, 500),
          schoolId: profile.schoolId || null,
          tenantId: profile.tenantId || null,
          createdAt: FieldValue.serverTimestamp(),
        });
      } catch (err) {
        progress.graduatedFailed += 1;
        console.error(
          `[patrol] graduated audit log failed: uid=${uid} ` +
            `error=${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } catch (err) {
      progress.graduatedFailed += 1;
      console.error(
        `[patrol] graduated delete failed: uid=${uid} ` +
          `error=${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return consumed;
}

async function main() {
  initializeApp({
    credential: applicationDefault(),
    projectId: PROJECT_ID,
  });
  const auth = getAuth();
  const db = getFirestore();

  log(
    `start: project=${PROJECT_ID} mode=${MODE} ` +
      `deleteEnabled=${DELETE_ENABLED} maxDelete=${MAX_DELETE} graceHours=24`,
  );
  if (!DELETE_ENABLED) {
    log('report mode: no account will be deleted in this run');
    if (MODE === 'delete') {
      log('WARNING: PATROL_MODE=delete but no exclusions configured ' +
        '(PATROL_EXCLUDE_UIDS / PATROL_EXCLUDE_EMAILS); deletion disabled');
    }
  }

  const users = await listAllUsers(auth);
  progress.totalUsers = users.length;
  log(`listed ${users.length} auth user(s)`);

  const profileUids = new Set();
  for (let i = 0; i < users.length; i += FIRESTORE_CHUNK) {
    const chunk = users.slice(i, i + FIRESTORE_CHUNK);
    const refs = chunk.map((u) => db.doc(`users/${u.uid}`));
    const snaps = await db.getAll(...refs);
    for (const snap of snaps) {
      if (snap.exists) profileUids.add(snap.id);
    }
  }
  progress.withProfile = profileUids.size;

  const now = Date.now();
  const candidates = [];
  for (const user of users) {
    if (profileUids.has(user.uid)) continue;
    if (isExcluded(user)) {
      progress.excluded += 1;
      continue;
    }
    const createdMs = new Date(user.metadata.creationTime).getTime();
    const graceMs = user.emailVerified ? GRACE_MS : GRACE_UNVERIFIED_MS;
    if (Number.isFinite(createdMs) && now - createdMs >= graceMs) {
      candidates.push({ user, createdMs });
    } else {
      progress.tooYoung += 1;
    }
  }
  progress.candidates = candidates.length;

  for (const { user, createdMs } of candidates) {
    log(
      `candidate: uid=${user.uid} email=${maskEmail(user.email)} ` +
        `created=${new Date(createdMs).toISOString()}`,
    );
  }

  const graduatedCap = graduatedDeleteCap(jstParts());
  const graduatedConsumed = await patrolGraduatedUsers(auth, db, graduatedCap);
  const remainingBudget = graduatedCap > MAX_DELETE
    ? MAX_DELETE
    : Math.max(0, MAX_DELETE - graduatedConsumed);

  if (DELETE_ENABLED && candidates.length > 0 && remainingBudget > 0) {
    const targets = candidates.slice(0, remainingBudget);
    if (candidates.length > targets.length) {
      log(
        `delete cap reached: deleting ${targets.length} of ${candidates.length} candidate(s); ` +
          'the rest will be handled by the next run',
      );
    }
    for (const { user, createdMs } of targets) {
      try {
        const [profileSnap, freshUser] = await Promise.all([
          db.doc(`users/${user.uid}`).get(),
          auth.getUser(user.uid).catch(() => null),
        ]);
        if (profileSnap.exists || !freshUser || isExcluded(freshUser)) {
          progress.skippedRecheck += 1;
          log(`skip (recheck): uid=${user.uid} email=${maskEmail(user.email)}`);
          continue;
        }
        const freshCreatedMs = new Date(freshUser.metadata.creationTime).getTime();
        const graceMs = freshUser.emailVerified ? GRACE_MS : GRACE_UNVERIFIED_MS;
        if (!Number.isFinite(freshCreatedMs) || Date.now() - freshCreatedMs < graceMs) {
          progress.skippedRecheck += 1;
          log(`skip (recheck grace): uid=${user.uid} email=${maskEmail(user.email)}`);
          continue;
        }
        await auth.deleteUser(user.uid);
        progress.deleted += 1;
        log(
          `deleted: uid=${user.uid} email=${maskEmail(user.email)} ` +
            `created=${new Date(createdMs).toISOString()}`,
        );
      } catch (err) {
        progress.deleteFailed += 1;
        console.error(
          `[patrol] delete failed: uid=${user.uid} email=${maskEmail(user.email)} ` +
            `error=${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  printSummary();
  return (progress.deleteFailed > 0 || progress.graduatedFailed > 0) ? 1 : 0;
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    console.error(
      `[patrol] fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
    );
    console.error(`[patrol] progress before failure: ${JSON.stringify(progress)}`);
    printSummary();
    process.exit(1);
  });
