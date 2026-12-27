// GakuBoard 日次パトロール (バッチA6)
//
// 役割:
// 1. Firebase Auth にだけ存在し、Firestore の users/{uid} プロフィール文書が
//    無いアカウント（招待を経ずに作られた「空アカウント」）を検出する。
// 2. 年度更新期間 (3/20〜4/10) とその後1週間 (4/17まで) は上限を実質
//    無制限 (1,000,000件/回) にして卒業済み (graduated) の生徒アカウントと
//    そのデータを完全削除し、4/18〜12/31 は残りを通常上限で削除する。
//
// 安全設計:
// - 削除候補は「users 文書が無い」かつ「アカウント作成から24時間以上経過」の両方を
//   満たすものだけ。24時間の猶予は、登録フローの途中（アカウント作成直後で
//   プロフィール未作成）のユーザーを誤って消さないため。
// - 卒業ユーザーの削除は JST で3/20〜12/31 の間だけ行い (1/1〜3/19 は
//   候補の列挙自体をしない)、role='student'・graduated=true・
//   graduationYear が今年以前・緊急ロック中でない・除外リスト外の
//   すべてを満たすものだけを対象にする。graduatedAt がある場合は
//   今年4/11 (JST) より前の卒業処理であることも要求する
//   (年度途中に手作業で卒業扱いにされた人は翌年の年度更新期間まで消えない)。
//   3/20〜4/17 は卒業生削除の上限を1,000,000件/回 (実質無制限) にし、
//   4/18以降は通常上限 (既定25件/回、空アカウント削除と共有) に戻す。
//   実質無制限の期間でも列挙は500件ずつページングし、削除は1人ずつ
//   順番に行って定期的に小休止を入れる (Firestore 負荷対策)。
// - 卒業ユーザーの削除範囲は管理画面の完全削除
//   (js/admin-utils.js gbCsvDeleteAllUserData + users文書 + whitelist +
//   Authアカウント) と同範囲を Admin SDK で再現し、加えて部活・チャンネルの
//   メンバー所属 (channels.memberUids/memberNames)、GakuCabinet受験記録、
//   公開プロフィール、監査カウンタ、users配下サブコレクションも除去する。
//   途中のカテゴリ削除に失敗した場合は users文書/Auth を消さずに
//   翌日再試行する (プロフィールだけ消えて個人データが孤立するのを防ぐ)。
//   削除できたら auditLogs に graduated_user_auto_delete を1件残す。
// - 実際に削除するのは環境変数 PATROL_MODE が正確に 'delete' のときだけ。
//   それ以外の値（未設定・'report'・タイプミス等）はすべて報告のみモードになり、
//   一切削除しない（fail-safe）。
// - 削除モードでも1回の実行で削除するのは最大 PATROL_MAX_DELETE 件（既定25件）。
//   残りは翌日の実行に回る。ただし卒業生削除だけは3/20〜4/17の間、
//   上限を1,000,000件/回に引き上げる (空アカウント削除の上限は通常どおり)。
// - 認証は Application Default Credentials（GitHub Actions では Workload Identity
//   Federation 経由でサービスアカウント gakuboard-patrol を借用）。鍵ファイルは使わない。
//
// ログ: 候補・削除したアカウントの uid / メール / 作成日時を出す。メールは候補と
// 削除分だけに限定し、全ユーザーの一覧はログに出さない。
// 終了コード: 削除に失敗した件がある、または処理自体が異常終了した場合は非0。
// 異常終了時も、その時点までの進捗（集計）を標準エラーに出してから終わる。

import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const PROJECT_ID = 'gakuboard';

// --- 設定（環境変数） ---
const MODE = process.env.PATROL_MODE ?? 'report';
const MAX_DELETE = parsePositiveInt(process.env.PATROL_MAX_DELETE, 25);

const GRACE_MS = 24 * 60 * 60 * 1000; // 削除対象になるまでの猶予: 24時間
// メール未確認アカウントは確認リンクを開くまでプロフィールが作られないため、
// 猶予を長くする (招待ユーザーが確認遅れで消えるのを防ぐ)。
const GRACE_UNVERIFIED_MS = 72 * 60 * 60 * 1000;
// プロフィール文書が無いのが正常なアカウント (スーパー管理者等) の除外リスト。
// 環境変数でカンマ区切り指定: PATROL_EXCLUDE_UIDS / PATROL_EXCLUDE_EMAILS
const EXCLUDE_UIDS = new Set(
  (process.env.PATROL_EXCLUDE_UIDS ?? '').split(',').map((v) => v.trim()).filter(Boolean),
);
const EXCLUDE_EMAILS = new Set(
  (process.env.PATROL_EXCLUDE_EMAILS ?? '')
    .split(',').map((v) => v.trim().toLowerCase()).filter(Boolean),
);
// 除外リスト未設定のまま delete モードで走ると、プロフィール文書が無いのが
// 正常なアカウント (スーパー管理者等) を消しかねないため、除外が1件も
// 設定されていない場合は削除を無効化して報告のみに落とす (fail-safe)。
const DELETE_ENABLED = MODE === 'delete' &&
  (EXCLUDE_UIDS.size > 0 || EXCLUDE_EMAILS.size > 0);
function isExcluded(user) {
  return EXCLUDE_UIDS.has(user.uid) ||
    (user.email && EXCLUDE_EMAILS.has(user.email.toLowerCase()));
}
const LIST_PAGE_SIZE = 1000; // Auth listUsers の最大ページサイズ
const FIRESTORE_CHUNK = 100; // users 文書の存在確認をまとめて行う単位

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function log(message) {
  console.log(`[patrol ${new Date().toISOString()}] ${message}`);
}

// 公開リポジトリの Actions ログに実在メールを残さないようマスクする
// (先頭1文字 + ドメインのみ。特定は uid で行う)。
function maskEmail(email) {
  if (!email) return '(no email)';
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***@${email.slice(at + 1)}`;
}

// 異常終了時にも途中経過を報告できるよう、集計はモジュールスコープに置く。
const progress = {
  totalUsers: 0,
  withProfile: 0,
  tooYoung: 0, // プロフィール無しだが24時間未満のため見送った件数
  candidates: 0,
  excluded: 0,
  skippedRecheck: 0, // 削除直前再確認で見送った件数
  deleted: 0,
  deleteFailed: 0,
  graduatedCandidates: 0,
  graduatedDeleted: 0,
  graduatedFailed: 0,
  graduatedSkipped: 0, // 条件不一致・除外・再確認で見送った件数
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

// --- 卒業ユーザー自動削除 ---

const GRADUATED_SCAN_PAGE_SIZE = 500; // 列挙のページサイズ (負荷対策に小分け取得)
const GRADUATED_UNLIMITED_CAP = 1000000; // 3/20〜4/17 の卒業生削除上限 (実質無制限)
const GRADUATED_PAUSE_EVERY = 25; // この人数を処理するごとに小休止する
const GRADUATED_PAUSE_MS = 200;
const DELETE_BATCH_SIZE = 400; // Firestore バッチ上限500に対する余裕

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// JST の年月日 (日本は夏時間が無いため UTC+9 の固定換算でよい)。
function jstParts(now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return {
    year: jst.getUTCFullYear(),
    month: jst.getUTCMonth() + 1,
    day: jst.getUTCDate(),
  };
}

// 年度更新期間 (3/20〜4/10) とその後1週間 (4/17まで) か。
// この期間は卒業生削除の上限を実質無制限にする。
function graduatedUnlimitedWindowOpen(parts) {
  return (parts.month === 3 && parts.day >= 20) ||
    (parts.month === 4 && parts.day <= 17);
}

// 卒業生削除を行ってよい期間か (3/20〜12/31)。1/1〜3/19 は対象外。
function graduatedDeletionWindowOpen(parts) {
  return graduatedUnlimitedWindowOpen(parts) ||
    parts.month > 4 || (parts.month === 4 && parts.day >= 18);
}

// 卒業生削除の1回あたり上限。3/20〜4/17 は実質無制限、それ以外は通常上限。
function graduatedDeleteCap(parts) {
  return graduatedUnlimitedWindowOpen(parts)
    ? Math.max(GRADUATED_UNLIMITED_CAP, MAX_DELETE)
    : MAX_DELETE;
}

// 卒業ユーザーとして自動削除してよいか (fail-safe: 少しでも疑わしければ false)。
function isGraduatedDeletionEligible(data, parts) {
  if (!data || data.role !== 'student') return false;
  if (data.graduated !== true) return false;
  if (data.locked === true) return false; // 緊急ロック中は消さない
  const year = data.graduationYear;
  if (!Number.isInteger(year) || year < 2000 || year > parts.year) return false;
  // graduatedAt がある場合は今年4/11 (JST) より前の卒業処理だけを対象にする。
  // 3月実行 (graduationYear=前年度) でも4月実行 (graduationYear=今年) でも
  // その年の年度更新期間 (3/20) から対象になる。年度途中の手作業卒業は翌年まで対象外。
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

// 文書参照をバッチ削除する。削除件数を返す。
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

// クエリに一致する文書をすべて削除する (件数が多い場合に備えページング)。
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

// 学校/テナント範囲の親コレクション参照一覧。同じ学校の卒業生が複数いる場合に
// 列挙クエリを繰り返さないよう、実行内でキャッシュする。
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

// 1人分の関連データを削除する (gbCsvDeleteAllUserData と同範囲 + 追加分)。
// 戻り値: { deleted: [{label, count}], failed: [{label, error}] }
// users文書・whitelist・Authアカウントは呼び出し側で最後に消す。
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

  // GakuCabinet 受験記録と点数 (管理画面の完全削除には無い追加分)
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

  // GAKU-Talk: 学校/テナントのチャンネル + DM (dmIndex 経由)。
  // 発言・既読の削除に加え、メンバー所属 (memberUids/memberNames) も除去する。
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
    // 招待チャンネルの索引からもたどる (学校/テナント範囲外の招待先対策)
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

  // users配下の残りサブコレクション (channelIndex 等) と公開プロフィール・
  // 監査カウンタ (管理画面の完全削除には無い追加分)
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

// 卒業ユーザーを列挙し、上限 (budget) の範囲で削除する。
// 戻り値: 実際に削除した件数 (空アカウント削除と共有する上限の消費分。
// 試行自体も budget 件までで止めるが、失敗分は共有上限を消費しない)。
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
  // 列挙はページングして小分けに取得する (実質無制限の期間でも
  // 1回のクエリで大量取得しない)。候補が上限に達したら列挙を止める。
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
  // 卒業年度が古い順に処理する
  candidates.sort((a, b) =>
    (a.data.graduationYear - b.data.graduationYear) || a.uid.localeCompare(b.uid));
  progress.graduatedCandidates = candidates.length;
  // 候補が大量の日はログが膨らむため、先頭100件だけ個別に出す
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
    // 成功・失敗を問わず試行自体も上限内に収める (失敗が続く日に候補全件分の
    // 列挙クエリを発行して Firestore 負荷と実行時間を膨らませないため)
    if (attempted >= budget) {
      log(`graduated: delete cap reached (${budget}); ` +
        'remaining candidates will be handled by the next run');
      break;
    }
    attempted += 1;
    // 大量削除の日でも Firestore へ一気に負荷をかけないよう定期的に小休止する
    if (attempted > 1 && (attempted - 1) % GRADUATED_PAUSE_EVERY === 0) {
      await sleep(GRADUATED_PAUSE_MS);
    }
    try {
      // 削除直前再確認: 列挙後に卒業取り消し・ロック・除外追加があれば消さない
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
        // 一部でも失敗したらプロフィール/Auth は残して翌日再試行する
        progress.graduatedFailed += 1;
        log(`graduated delete incomplete: uid=${uid} ` +
          `failed=[${report.failed.map((f) => f.label).join(', ')}]; ` +
          'profile and auth account kept for retry');
        continue;
      }
      // 招待 (whitelist) は文書ID=メール。users文書のメールは暗号化されて
      // いる場合があるため、Authアカウントのメールを使う。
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
      // 監査ログ (Admin SDK 書き込みのためルールの action 許可リスト対象外。
      // 閲覧側 js/audit-log.js にラベルを持つ)。失敗しても削除は完了扱いに
      // するが、終了コードで異常を知らせる。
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

  // 1) 全 Auth ユーザーを列挙
  const users = await listAllUsers(auth);
  progress.totalUsers = users.length;
  log(`listed ${users.length} auth user(s)`);

  // 2) Firestore users/{uid} の存在を確認（まとめて取得）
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

  // 3) 削除候補の抽出: プロフィール無し かつ 作成から24時間以上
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

  // 4) 卒業ユーザーの自動削除 (3/20〜12/31・報告モードでは候補表示だけ)。
  // 通常期間は削除上限を空アカウント削除と共有する (合計で1回最大
  // MAX_DELETE 件)。3/20〜4/17 は卒業生削除だけ上限を実質無制限にし、
  // 空アカウント削除の上限 (MAX_DELETE 件) はそのまま残す。
  // 個人データの保持期間に関わるため卒業ユーザーを先に処理する。
  const graduatedCap = graduatedDeleteCap(jstParts());
  const graduatedConsumed = await patrolGraduatedUsers(auth, db, graduatedCap);
  const remainingBudget = graduatedCap > MAX_DELETE
    ? MAX_DELETE
    : Math.max(0, MAX_DELETE - graduatedConsumed);

  // 5) 空アカウント削除（delete モードのときだけ・上限つき）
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
        // 削除直前再確認: 候補抽出後にプロフィールが作られていたら消さない。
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
