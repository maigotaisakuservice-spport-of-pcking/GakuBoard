// 監査ログ月次アーカイブ (2026-12-25)
// auditLogs 全件を Google Drive「GakuBoard(削除厳禁)」フォルダへ JSON 保存し、
// 保存成功を確認してから Firestore 側を削除する。保存に失敗したら削除しない。
// 認証: WIF で借用したサービスアカウント (datastore.user + Drive フォルダ共有が必要)。
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { GoogleAuth } from 'google-auth-library';

const FOLDER_NAMES = ['GakuBoard(削除厳禁)', 'GakuBoard（削除厳禁）'];
initializeApp({ credential: applicationDefault(), projectId: 'gakuboard' });
const db = getFirestore();

const snap = await db.collection('auditLogs').orderBy('createdAt').get().catch(async () => db.collection('auditLogs').get());
const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
console.log('auditLogs 件数:', rows.length);
if (!rows.length) { console.log('対象なし。終了します。'); process.exit(0); }

const now = new Date();
const stamp = now.toISOString().slice(0, 7); // YYYY-MM
const fileName = `auditLogs-${stamp}.json`;
const body = JSON.stringify({ exportedAt: now.toISOString(), count: rows.length, logs: rows }, null, 2);

const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/drive.file'] });
const client = await auth.getClient();
const token = (await client.getAccessToken()).token;
const headers = { Authorization: `Bearer ${token}` };

// フォルダ検索 (SA に共有されているフォルダのみ見える)
let folderId = null;
for (const name of FOLDER_NAMES) {
  const q = encodeURIComponent(`name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const res = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`, { headers });
  if (!res.ok) throw new Error('Drive フォルダ検索失敗: ' + res.status);
  const data = await res.json();
  if (data.files && data.files.length) { folderId = data.files[0].id; console.log('保存先フォルダ:', name); break; }
}
if (!folderId) throw new Error('Drive フォルダ「GakuBoard(削除厳禁)」が見つかりません。サービスアカウントへフォルダを共有してください。削除はしていません。');

// アップロード (multipart)
const boundary = 'gb' + Date.now();
const meta = JSON.stringify({ name: fileName, parents: [folderId], mimeType: 'application/json' });
const payload = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
const up = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size', {
  method: 'POST',
  headers: { ...headers, 'Content-Type': `multipart/related; boundary=${boundary}` },
  body: payload,
});
if (!up.ok) throw new Error('Drive アップロード失敗: ' + up.status + ' ' + (await up.text()).slice(0, 200));
const uploaded = await up.json();
console.log('Drive 保存完了:', uploaded.name, uploaded.size, 'bytes');

// 保存成功後に削除 (500件ずつ)
let deleted = 0;
for (let i = 0; i < snap.docs.length; i += 500) {
  const batch = db.batch();
  snap.docs.slice(i, i + 500).forEach(d => batch.delete(d.ref));
  await batch.commit();
  deleted += Math.min(500, snap.docs.length - i);
}
console.log('Firestore auditLogs 削除完了:', deleted, '件');
