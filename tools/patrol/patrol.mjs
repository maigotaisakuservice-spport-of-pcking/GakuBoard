// GakuBoard 日次パトロール (バッチA6)
//
// 役割: Firebase Auth にだけ存在し、Firestore の users/{uid} プロフィール文書が
// 無いアカウント（招待を経ずに作られた「空アカウント」）を検出する。
//
// 安全設計:
// - 削除候補は「users 文書が無い」かつ「アカウント作成から24時間以上経過」の両方を
//   満たすものだけ。24時間の猶予は、登録フローの途中（アカウント作成直後で
//   プロフィール未作成）のユーザーを誤って消さないため。
// - 実際に削除するのは環境変数 PATROL_MODE が正確に 'delete' のときだけ。
//   それ以外の値（未設定・'report'・タイプミス等）はすべて報告のみモードになり、
//   一切削除しない（fail-safe）。
// - 削除モードでも1回の実行で削除するのは最大 PATROL_MAX_DELETE 件（既定25件）。
//   残りは翌日の実行に回る。
// - 認証は Application Default Credentials（GitHub Actions では Workload Identity
//   Federation 経由でサービスアカウント gakuboard-patrol を借用）。鍵ファイルは使わない。
//
// ログ: 候補・削除したアカウントの uid / メール / 作成日時を出す。メールは候補と
// 削除分だけに限定し、全ユーザーの一覧はログに出さない。
// 終了コード: 削除に失敗した件がある、または処理自体が異常終了した場合は非0。
// 異常終了時も、その時点までの進捗（集計）を標準エラーに出してから終わる。

import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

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
};

function printSummary() {
  log(
    `summary: totalUsers=${progress.totalUsers} withProfile=${progress.withProfile} ` +
      `skippedTooYoung=${progress.tooYoung} excluded=${progress.excluded} ` +
      `skippedRecheck=${progress.skippedRecheck} candidates=${progress.candidates} ` +
      `deleted=${progress.deleted} deleteFailed=${progress.deleteFailed} mode=${MODE}`,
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

  // 4) 削除（delete モードのときだけ・上限つき）
  if (DELETE_ENABLED && candidates.length > 0) {
    const targets = candidates.slice(0, MAX_DELETE);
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
  return progress.deleteFailed > 0 ? 1 : 0;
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
