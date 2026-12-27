// 監査ログ月次アーカイブ (2026-12-25 作成 / 2026-12-27 テナント・学校別フォルダ対応)
// auditLogs 全件を Google Drive「GakuBoard(削除厳禁)」フォルダへ JSON 保存し、
// 全ファイルの保存成功を確認してから Firestore 側を削除する。
// 一部でも保存に失敗したら削除しない (次回実行で再試行する)。
// 認証: WIF で借用したサービスアカウント (datastore.user + Drive フォルダ共有が必要)。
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
// drive.file スコープの制約への対応:
//   - ルートフォルダは従来どおり、サービスアカウントへ共有されたものを名前検索する。
//   - テナント/学校フォルダと各 JSON はこのスクリプトが作成するので、
//     以後の実行でも検索できる。フォルダは appProperties の gbTenantId /
//     gbSchoolId で同定するため、テナント名・学校名が変わっても同じフォルダを
//     再利用する (フォルダ名は現行名へ追随させるが、追随失敗は警告のみ)。
//   - 人が手作業で作った同名フォルダは drive.file では見えないことがあり、
//     その場合はスクリプト作成のフォルダが別にできる (手作業で作らないこと)。
//   - 部分失敗後の再実行で同じ内容を二重保存しないよう、各 JSON には
//     appProperties.gbArchiveHash (内容ハッシュ) を付け、同名・同ハッシュの
//     既存ファイルがあれば保存済みとして扱う。
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const ROOT_FOLDER_NAMES = ['GakuBoard(削除厳禁)', 'GakuBoard（削除厳禁）'];
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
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

// Drive 検索クエリの文字列リテラル用エスケープ (' と \ をエスケープする)。
export function escapeDriveQueryValue(raw) {
  return String(raw).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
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

// appProperties の値には長さ制限があるため、長すぎる ID はハッシュ化する。
export function propValueFor(id) {
  const s = String(id);
  return Buffer.byteLength(s, 'utf8') <= 100
    ? s
    : 'sha256:' + createHash('sha256').update(s).digest('hex');
}

// ---------------------------------------------------------------
// Drive API (fetch を差し替え可能にしてある)
// ---------------------------------------------------------------

export class DriveError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function driveList(headers, query, fetchImpl) {
  const files = [];
  let pageToken = null;
  do {
    const params = new URLSearchParams({
      q: query,
      fields: 'nextPageToken,files(id,name,size,appProperties,createdTime)',
      pageSize: '100',
      orderBy: 'createdTime',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await fetchImpl(`https://www.googleapis.com/drive/v3/files?${params}`, { headers });
    if (!res.ok) throw new DriveError('Drive 検索失敗: ' + res.status, res.status);
    const data = await res.json();
    files.push(...(data.files ?? []));
    pageToken = data.nextPageToken ?? null;
  } while (pageToken);
  return files;
}

// 親フォルダ直下でフォルダを探す。まず appProperties の同定キー、
// 次にフォルダ名で探す (どちらも最古のものを採用し、複数あれば警告)。
export async function findChildFolder(headers, parentId, folderName, propKey, propValue, fetchImpl = fetch) {
  const base = `'${escapeDriveQueryValue(parentId)}' in parents`
    + ` and mimeType='${DRIVE_FOLDER_MIME}' and trashed=false`;
  const byProp = await driveList(
    headers,
    `${base} and appProperties has { key='${escapeDriveQueryValue(propKey)}' and value='${escapeDriveQueryValue(propValue)}' }`,
    fetchImpl,
  );
  if (byProp.length) {
    if (byProp.length > 1) console.warn(`警告: 同定キー ${propKey}=${propValue} のフォルダが ${byProp.length} 件あります。最古のものを使います。`);
    return byProp[0];
  }
  const byName = await driveList(
    headers,
    `${base} and name='${escapeDriveQueryValue(folderName)}'`,
    fetchImpl,
  );
  if (byName.length) {
    if (byName.length > 1) console.warn(`警告: フォルダ「${folderName}」が ${byName.length} 件あります。最古のものを使います。`);
    return byName[0];
  }
  return null;
}

// フォルダが無ければ作る。既存フォルダの名前が現行名と違う場合は
// 追随を試みるが、失敗しても保存自体は続ける (警告のみ)。
export async function ensureChildFolder(headers, parentId, folderName, propKey, propValue, fetchImpl = fetch) {
  const existing = await findChildFolder(headers, parentId, folderName, propKey, propValue, fetchImpl);
  if (existing) {
    // 名前検索で見つけたフォルダには同定キーが無いことがあるので付与し、
    // 名前が現行名と違えば追随させる。どちらも失敗は警告のみ。
    if (existing.name !== folderName || existing.appProperties?.[propKey] !== propValue) {
      try {
        const res = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(existing.id)}?supportsAllDrives=true`,
          {
            method: 'PATCH',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: folderName, appProperties: { [propKey]: propValue } }),
          },
        );
        if (!res.ok) throw new DriveError('フォルダ名の追随失敗: ' + res.status, res.status);
        if (existing.name !== folderName) console.log(`フォルダ名を更新: ${existing.name} → ${folderName}`);
      } catch (e) {
        console.warn(`警告: フォルダ「${folderName}」の名前・同定キーを更新できませんでした (${e.message})。既存フォルダへ保存を続けます。`);
      }
    }
    return existing.id;
  }
  const res = await fetchImpl('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: folderName,
      parents: [parentId],
      mimeType: DRIVE_FOLDER_MIME,
      appProperties: { [propKey]: propValue },
    }),
  });
  if (!res.ok) {
    throw new DriveError(`Drive フォルダ作成失敗 (${folderName}): ${res.status} ${(await res.text()).slice(0, 200)}`, res.status);
  }
  const created = await res.json();
  if (!created.id) throw new DriveError(`Drive フォルダ作成応答に id がありません (${folderName})`, res.status);
  console.log('フォルダ作成:', folderName);
  return created.id;
}

// JSON を1ファイル保存する。同名・同内容ハッシュの既存ファイルがあれば
// 保存済みとして扱う (部分失敗後の再実行で二重保存しない)。
// 保存後は応答のサイズが本文バイト数と一致することまで確認する。
export async function uploadJsonFile(headers, parentId, file, stamp, fetchImpl = fetch) {
  const expectedSize = Buffer.byteLength(file.body, 'utf8');
  const existing = await driveList(
    headers,
    `'${escapeDriveQueryValue(parentId)}' in parents and trashed=false`
      + ` and name='${escapeDriveQueryValue(file.fileName)}'`
      + ` and appProperties has { key='gbArchiveHash' and value='${file.hash}' }`,
    fetchImpl,
  );
  const already = existing.find((f) => Number(f.size) === expectedSize);
  if (already) {
    console.log(`保存済みのためスキップ: ${file.fileName} (${file.kind}, ${file.count}件)`);
    return { status: 'existing', id: already.id };
  }

  const boundary = 'gb' + randomUUID();
  const meta = JSON.stringify({
    name: file.fileName,
    parents: [parentId],
    mimeType: 'application/json',
    appProperties: {
      gbArchiveHash: file.hash,
      gbArchiveKind: file.kind,
      gbArchiveStamp: stamp,
    },
  });
  const payload = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`
    + `--${boundary}\r\nContent-Type: application/json\r\n\r\n${file.body}\r\n--${boundary}--`;
  const up = await fetchImpl(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,size',
    {
      method: 'POST',
      headers: { ...headers, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: payload,
    },
  );
  if (!up.ok) {
    throw new DriveError(`Drive アップロード失敗 (${file.kind} ${file.fileName}): ${up.status} ${(await up.text()).slice(0, 200)}`, up.status);
  }
  const uploaded = await up.json();
  if (!uploaded.id || Number(uploaded.size) !== expectedSize) {
    throw new DriveError(
      `Drive 保存確認失敗 (${file.kind} ${file.fileName}): 応答 size=${uploaded.size} / 期待 ${expectedSize}`,
      up.status,
    );
  }
  console.log(`Drive 保存完了: ${file.fileName} (${file.kind}, ${file.count}件, ${uploaded.size} bytes)`);
  return { status: 'uploaded', id: uploaded.id };
}

// ルートフォルダ「GakuBoard(削除厳禁)」を探す (従来方式)。
async function findRootFolder(headers, fetchImpl = fetch) {
  for (const name of ROOT_FOLDER_NAMES) {
    const files = await driveList(
      headers,
      `name='${escapeDriveQueryValue(name)}' and mimeType='${DRIVE_FOLDER_MIME}' and trashed=false`,
      fetchImpl,
    );
    if (files.length) {
      if (files.length > 1) console.warn(`警告: ルートフォルダ「${name}」が ${files.length} 件見えています。最古のものを使います。`);
      console.log('保存先フォルダ:', name);
      return files[0].id;
    }
  }
  return null;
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
  const { GoogleAuth } = await import('google-auth-library');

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

  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/drive.file'] });
  const client = await auth.getClient();
  const token = (await client.getAccessToken()).token;
  const headers = { Authorization: `Bearer ${token}` };

  const rootFolderId = await findRootFolder(headers);
  if (!rootFolderId) {
    throw new Error('Drive フォルダ「GakuBoard(削除厳禁)」が見つかりません。サービスアカウントへフォルダを共有してください。削除はしていません。');
  }

  // 全ファイルを保存する。1件失敗しても残りは試み、失敗が1件でもあれば
  // 最後にエラーとして終了し、Firestore 側は一切削除しない。
  // 認証切れ (401) のときだけ残りを打ち切る。
  const errors = [];
  const tenantFolderIds = new Map(); // tenantFolderName -> folderId
  const schoolFolderIds = new Map(); // tenantFolderName + '\n' + schoolFolderName -> folderId
  let saved = 0;
  for (const file of plan) {
    try {
      let parentId = rootFolderId;
      if (file.kind !== 'all') {
        if (!tenantFolderIds.has(file.tenantFolderName)) {
          tenantFolderIds.set(file.tenantFolderName, await ensureChildFolder(
            headers, rootFolderId, file.tenantFolderName,
            'gbTenantId', propValueFor(file.tenantId ?? UNKNOWN_TENANT_KEY),
          ));
        }
        parentId = tenantFolderIds.get(file.tenantFolderName);
      }
      if (file.kind === 'school') {
        const key = file.tenantFolderName + '\n' + file.schoolFolderName;
        if (!schoolFolderIds.has(key)) {
          schoolFolderIds.set(key, await ensureChildFolder(
            headers, parentId, file.schoolFolderName,
            'gbSchoolId', propValueFor(file.schoolId),
          ));
        }
        parentId = schoolFolderIds.get(key);
      }
      await uploadJsonFile(headers, parentId, file, stamp);
      saved += 1;
    } catch (e) {
      errors.push(`${file.kind} tenant=${file.tenantId ?? '-'} school=${file.schoolId ?? '-'}: ${e.message}`);
      console.error('保存失敗:', errors[errors.length - 1]);
      if (e instanceof DriveError && e.status === 401) {
        errors.push('認証エラーのため残りの保存を打ち切りました。');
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
