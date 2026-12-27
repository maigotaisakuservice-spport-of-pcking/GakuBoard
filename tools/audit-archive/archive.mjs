// 監査ログ月次アーカイブ (2026-12-25 作成 / 2026-12-27 テナント・学校別フォルダ対応 /
// 2026-12-28 GAS 中継方式へ変更)
// auditLogs 全件を Google Drive「GakuBoard(削除厳禁)」フォルダへ JSON 保存し、
// 全ファイルの保存成功を確認してから Firestore 側を削除する。
// 一部でも保存に失敗したら削除しない (次回実行で再試行する)。
//
// 保存は GAS「GakuBoard 監査ログ保存」への中継で行う。Actions の
// サービスアカウントは Drive 容量ゼロでアップロードが 403 になるため、
// ファイル内容を GAS Web アプリへ POST し、オーナー権限で保存してもらう。
// 認証は共有シークレット (環境変数 AUDIT_ARCHIVE_GAS_URL /
// AUDIT_ARCHIVE_SECRET。GitHub Secrets から渡す。未設定なら実行前に中止し、
// Firestore 側は一切削除しない)。
// Firestore の読み取り・削除は従来どおり WIF のサービスアカウントで行う。
//
// 保存先の構成:
//   GakuBoard(削除厳禁)/
//     auditLogs-YYYY-MM.json                 … 全体ログ (全件。従来どおりの名前)
//     <テナント名>__<tenantId>/
//       auditLogs-YYYY-MM.json               … そのテナントの全ログ (学校分を含む)
//       <学校名>__<schoolId>/
//         auditLogs-YYYY-MM.json             … その学校のログ
// 振り分けは auditLogs 文書の tenantId / schoolId フィールドで行う
// (記録側 js/admin-utils.js の gbAudit 等が対象側の所属、無ければ実行者の
//  所属を入れる。どちらも無い文書は全体ログにのみ含める)。
//   - tenantId のみ      → 全体 + テナント
//   - tenantId + schoolId → 全体 + テナント + 学校
//   - schoolId のみ      → schools 文書から tenantId を補って上と同様。
//                          補えない場合は「所属不明」テナントフォルダ配下の学校へ
//   - どちらも無い       → 全体のみ
// テナント/学校フォルダは、その月にログがある分だけ作る (空フォルダは作らない)。
// フォルダ名の名前部分は tenants / schools 文書の name (平文フィールド)。
// 文書が削除済み等で名前が取れない場合は ID のみで作る。
//
// 重複防止・保存確認 (GAS 側と合わせて従来の保証を維持):
//   - 各 JSON には内容ハッシュ (exportedAt を除く) を付け、GAS 側で
//     appProperties.gbArchiveHash として記録する。同名・同ハッシュ・
//     同サイズの既存ファイルがあれば保存済みとして扱い、部分失敗後の
//     再実行で二重保存しない。
//   - 本文そのものの SHA-256 (bodySha256) も送り、GAS 側で照合して
//     転送破損を検知する。
//   - GAS は Drive 上のサイズ一致まで確認した場合のみ ok を返し、
//     こちらも応答の size / hash が期待値と一致することまで確認する。
//   - フォルダは GAS 側で appProperties の gbTenantId / gbSchoolId で
//     同定するため、テナント名・学校名が変わっても同じフォルダを再利用する。
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const UNKNOWN_TENANT_KEY = '__unknown__';

// ---------------------------------------------------------------
// 純粋関数 (テスト可能な部分)
// ---------------------------------------------------------------

// Drive のフォルダ名に使える形へ整える。'/' 等は '_' に置き換え、
// 制御文字を除き、長すぎる名前は切り詰める。空になったら fallback。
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

// tenantId / schoolId として有効な値か (空でない文字列のみ)。
function validId(v) {
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

// Firestore 文書 ID として安全に参照できるか (名前引き当て用)。
// スラッシュ等を含む値は doc() がパスとして解釈してしまうため引かない。
export function isSafeDocId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id);
}

// auditLogs の行を全体 / テナント別 / 学校別へ振り分ける。
// schoolTenant: Map<schoolId, tenantId|null> (schoolId のみ文書の補完用)
// 戻り値: {
//   all: rows,
//   unscopedCount: tenantId も schoolId も無い件数 (全体のみ),
//   tenants: Map<tenantKey, {
//     tenantId: string|null (所属不明は null),
//     rows: そのテナントの全ログ,
//     schools: Map<schoolId, { schoolId, rows }>,
//   }>,
// }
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

// フォルダ名: 「名前__ID」。名前が無い/暗号文らしい場合は ID のみ。
// ID を必ず含めることで同名テナント・同名学校でも衝突しない。
export function folderNameFor(name, id) {
  const safeId = sanitizeDriveName(id, 'unknown').slice(0, 100);
  const usable = typeof name === 'string' && name.trim() !== '' && !name.startsWith('enc:')
    ? sanitizeDriveName(name, '')
    : '';
  return usable ? `${usable}__${safeId}` : safeId;
}

// 保存する JSON ファイル一式の計画を作る。
// names: { tenantNames: Map<tenantId, name>, schoolNames: Map<schoolId, name> }
// 戻り値: [{ kind: 'all'|'tenant'|'school', tenantId, schoolId,
//            tenantFolderName, schoolFolderName, fileName, count, body, hash }]
// 並び順は全体 → テナント → その学校… (全体を最初に保存する)。
export function buildArchivePlan(rows, { stamp, exportedAt, schoolTenant, tenantNames, schoolNames }) {
  const grouped = groupAuditLogs(rows, schoolTenant);
  const fileName = `auditLogs-${stamp}.json`;
  const plan = [];
  const addFile = (kind, tenantId, schoolId, tenantFolderName, schoolFolderName, logs) => {
    const scope = { type: kind, tenantId: tenantId ?? null, schoolId: schoolId ?? null };
    const body = JSON.stringify({ exportedAt, scope, count: logs.length, logs }, null, 2);
    // exportedAt を除いた内容ハッシュ。再実行時の二重保存防止に使う。
    const hash = createHash('sha256')
      .update(JSON.stringify({ scope, count: logs.length, logs }))
      .digest('hex');
    plan.push({
      kind, tenantId: tenantId ?? null, schoolId: schoolId ?? null,
      tenantFolderName, schoolFolderName, fileName,
      count: logs.length, body, hash,
    });
  };

  addFile('all', null, null, null, null, grouped.all);

  // 振り分けの整合性チェック (バグで取りこぼしたまま削除しないためのガード)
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
    addFile('tenant', group.tenantId, null, tenantFolderName, null, group.rows);
    const schoolGroups = [...group.schools.values()]
      .sort((a, b) => a.schoolId.localeCompare(b.schoolId));
    for (const school of schoolGroups) {
      const schoolFolderName = folderNameFor(schoolNames.get(school.schoolId), school.schoolId);
      addFile('school', group.tenantId, school.schoolId, tenantFolderName, schoolFolderName, school.rows);
    }
  }
  return { plan, grouped };
}

// ---------------------------------------------------------------
// GAS 中継 (fetch を差し替え可能にしてある)
// ---------------------------------------------------------------

export class ArchiveSaveError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// GAS へ1ファイル保存を依頼する。応答の ok / size / hash が期待値と
// 一致することまで確認して初めて成功とする。
// 通信失敗・5xx は、GAS 側の重複防止 (内容ハッシュ) により再送しても
// 二重保存にならないため、間隔を空けて最大3回まで再試行する。
// 認証失敗 (unauthorized) は再試行しても直らないので即座に失敗させる。
export async function saveViaGas(config, file, stamp, fetchImpl = fetch) {
  const expectedSize = Buffer.byteLength(file.body, 'utf8');
  const payload = JSON.stringify({
    action: 'saveArchiveFile',
    secret: config.secret,
    file: {
      kind: file.kind,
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
        redirect: 'follow', // GAS は script.googleusercontent.com へリダイレクトする
      });
    } catch (e) {
      lastError = new ArchiveSaveError(`GAS への送信失敗 (${file.kind} ${file.fileName}): ${e.message}`);
      continue;
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* JSON でなければ下で失敗扱い */ }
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

// ---------------------------------------------------------------
// 本体
// ---------------------------------------------------------------

// tenants / schools 文書から名前 (と学校の所属テナント) を引く。
// 文書が無い場合は名前なしとして扱うが、読み取り自体が失敗した場合は
// ID のみの別フォルダを作って分割してしまわないよう全体を中止する。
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
  // 依存パッケージは実行時のみ読み込む (純粋関数のテストで不要なため)。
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
  const stamp = now.toISOString().slice(0, 7); // YYYY-MM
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
    + ` / 所属なし (全体のみ) ${grouped.unscopedCount}件 / 保存ファイル ${plan.length}件`,
  );

  // GAS 中継の設定が無ければ、保存も削除もせず中止する (fail-closed)。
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

  // 全ファイルを保存する。1件失敗しても残りは試み、失敗が1件でもあれば
  // 最後にエラーとして終了し、Firestore 側は一切削除しない。
  // 認証失敗のときだけ残りを打ち切る (全部同じ理由で失敗するため)。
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

  // 全ファイルの保存成功を確認してから削除する (500件ずつ)。
  // 削除対象は今回読み取った文書だけなので、実行中に増えたログは消えない。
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
