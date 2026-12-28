// js/support-ticket.js — サポートチケット (2026-12-10 新規作成)
//
// テナント管理者・学校管理者が運営へ問い合わせるための共通ダイアログ。
// - 送信前に Q&A (js/qa-data.js) と文字 bigram で照合し、近い Q&A を提案する
// (ブラウザ内処理のみ。Firebase への負荷はゼロ)。
// - チケット本体は Firestore の supportTickets コレクションに保存する。
// - GAS (Google Apps Script) は通知メール送信と上限カウントのみ担当する。
// GAS のコードとデプロイ手順は ~/workspace/gakuboard-gas/support-ticket/ 参照。
// - 上限: 1ユーザー1日3件 / 未対応 (open) は1人2件まで / 1テナント1日10件 /
// 送信間隔10分 / 本文2000字まで / 添付なし。
// 未対応件数はここで、件数・間隔の上限は GAS 側で数えて強制する。
// - 返信はメールで行う (アプリ内返信は無い)。
//
// 前提: js/escape.js / js/dialog.js / js/qa-data.js が読み込まれていること。
// Firebase は window.__firebaseReady 完了後に auth / db / firebase を使う。
(function () {
'use strict';

// GAS Web アプリの URL。デプロイ後にここへ設定する。
// 空文字の間は GAS 通知をスキップし、チケット作成のみで完了する
// (上限カウントも効かないため、本番運用前に必ず設定すること)。
var SUPPORT_TICKET_GAS_URL = 'https://script.google.com/macros/s/AKfycbxdvq08Eh83p9m3K2y5hHLzQ_AV2Df5b5J3bEGVy2n8PkqVSPoXP4QQG2s-n8stIo5l/exec';

// 上限に当たったときに表示する直接の問い合わせ先 (差し替え可能)。

var CATEGORIES = [
{ value: 'usage', label: '使い方'},
{ value: 'bug', label: '不具合'},
{ value: 'request', label: '要望'},
{ value: 'other', label: 'その他'}
];
var MAX_OPEN_TICKETS = 2;
var MAX_SUBJECT_LENGTH = 200;
var MAX_BODY_LENGTH = 2000;
var QA_SUGGEST_THRESHOLD = 0.3;
var QA_SUGGEST_MAX = 3;

function categoryLabel(value) {
for (var i = 0; i < CATEGORIES.length; i++) {
if (CATEGORIES[i].value === value) return CATEGORIES[i].label;
}
return value || '';
}

// ---- Q&A 照合 (文字 bigram の重なり) ----

// 照合用に正規化する: 小文字化し、空白・記号類を落とす。
function normalizeForMatch(text) {
return String(text || '')
.toLowerCase()
.replace(/[\s　、。・「」『』（）()\[\]{}<>:：;；!！?？.,'"`~〜\-_=+*\/\\|@#$%^&]/g, '');
}

function bigrams(text) {
var set = {};
var t = normalizeForMatch(text);
for (var i = 0; i + 1 < t.length; i++) {
set[t.substring(i, i + 2)] = true;
}
return set;
}

// 質問文の一致を回答文より重く見る。スコアは問い合わせ側の bigram 数で割る。
function scoreQa(queryBigrams, queryCount, item) {
if (!queryCount) return 0;
var qSet = bigrams(item.q);
var aSet = bigrams(item.a);
var qHit = 0;
var aHit = 0;
Object.keys(queryBigrams).forEach(function (bg) {
if (qSet[bg]) qHit++;
else if (aSet[bg]) aHit++;
});
return (qHit * 2 + aHit) / (queryCount * 2);
}

function findSimilarQa(subject, body) {
var data = window.GB_QA_DATA || [];
var query = bigrams((subject || '') + ' ' + (body || ''));
var queryCount = Object.keys(query).length;
if (queryCount < 3) return [];
var scored = [];
data.forEach(function (item) {
var score = scoreQa(query, queryCount, item);
if (score >= QA_SUGGEST_THRESHOLD) {
scored.push({ item: item, score: score});
}
});
scored.sort(function (x, y) { return y.score - x.score;});
return scored.slice(0, QA_SUGGEST_MAX);
}

// ---- ダイアログ ----

var dialogOpen = false;

function el(tag, className, text) {
var node = document.createElement(tag);
if (className) node.className = className;
if (text!= null) node.textContent = text;
return node;
}

var SUPPORT_CONTACT_EMAIL = 'pcdaimaou+gakuboard[ @ ]gmail.com（[ ]を消して送信してください）';

function limitMessage(detail) {
return '送信の上限に達しています。' + (detail? '（' + detail + '）': '') +
'\nお急ぎの場合は、直接メールでお問い合わせください: ' + SUPPORT_CONTACT_EMAIL;
}

async function loadMyProfile() {
await window.__firebaseReady;
var user = window.auth && window.auth.currentUser;
if (!user) return null;
var doc = await window.db.collection('users').doc(user.uid).get();
if (!doc.exists) return null;
var profile = doc.data() || {};
if (window.FieldCrypto && profile.tenantId) {
window.FieldCrypto.setCurrentTenant(profile.tenantId);
if (await window.FieldCrypto.ensureKey(user, profile.tenantId)) {
var fresh = await window.db.collection('users').doc(user.uid).get();
if (fresh.exists) profile = fresh.data() || profile;
}
}
profile.uid = user.uid;
if (!profile.email || (window.FieldCrypto && window.FieldCrypto.isEncryptedValue(profile.email))) {
profile.email = user.email || '';
}
return profile;
}

window.openSupportTicketDialog = async function () {
if (dialogOpen) return;
dialogOpen = true;
try {
var profile = await loadMyProfile();
if (!profile) {
await window.showDialog('ログイン情報を確認できませんでした。再度ログインしてお試しください。');
return;
}
if (profile.role!== 'tenant_admin' && profile.role!== 'school_admin') {
await window.showDialog('サポートへの問い合わせは、テナント管理者・学校管理者のみ利用できます。');
return;
}
if (!profile.tenantId || (profile.role === 'school_admin' &&!profile.schoolId)) {
await window.showDialog('所属情報を確認できませんでした。管理者にご相談ください。');
return;
}
await showTicketForm(profile);
} catch (e) {
console.error('support ticket dialog error:', e);
await window.showDialog('問い合わせ画面を開けませんでした。通信環境を確認してお試しください。');
} finally {
dialogOpen = false;
}
};

function showTicketForm(profile) {
return new Promise(function (resolve) {
var overlay = el('div', 'gb-dialog-overlay');
overlay.setAttribute('style', 'position:fixed;inset:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:9998;padding:1rem;');
var box = el('div', 'gb-dialog');
box.setAttribute('role', 'dialog');
box.setAttribute('aria-label', 'サポートへ問い合わせ');
box.setAttribute('style', 'background:#fff;color:#1f2937;border-radius:0.75rem;box-shadow:0 20px 40px rgba(0,0,0,0.25);width:100%;max-width:36rem;max-height:90vh;overflow-y:auto;padding:1.5rem;font-family:sans-serif;');

var title = el('div', null, 'サポートへ問い合わせ');
title.setAttribute('style', 'font-weight:bold;font-size:1.125rem;margin-bottom:0.5rem;');
box.appendChild(title);
var introText = '返信はメールでお送りします。送信前に、近いQ&Aがないか自動で確認します。';
// サポート休業期間中は、対応時期を先に伝える (公式サイトのお知らせと同文面)
if (new Date() < new Date(2027, 2, 1)) {
introText += ' 現在サポートは休業中（2026年12月25日〜2027年3月1日）のため、期間中のお問い合わせは休業明けに順次対応いたします。緊急停止等の重大な事案への対応は、休業期間中も引き続き行います。';
}
var intro = el('p', null, introText);
intro.setAttribute('style', 'font-size:13px;color:#4b5563;margin-bottom:1rem;');
box.appendChild(intro);

function field(labelText) {
var wrap = el('div');
wrap.setAttribute('style', 'margin-bottom:0.75rem;');
var label = el('label', null, labelText);
label.setAttribute('style', 'display:block;font-size:13px;font-weight:bold;color:#374151;margin-bottom:0.25rem;');
wrap.appendChild(label);
box.appendChild(wrap);
return wrap;
}
var inputStyle = 'width:100%;padding:0.5rem 0.75rem;border:1px solid #cbd5e1;border-radius:0.5rem;font-size:14px;box-sizing:border-box;';

var categorySelect = el('select');
categorySelect.setAttribute('style', inputStyle);
CATEGORIES.forEach(function (c) {
var opt = el('option', null, c.label);
opt.value = c.value;
categorySelect.appendChild(opt);
});
field('カテゴリ').appendChild(categorySelect);

var subjectInput = el('input');
subjectInput.type = 'text';
subjectInput.maxLength = MAX_SUBJECT_LENGTH;
subjectInput.placeholder = '例: 招待した人が登録できません';
subjectInput.setAttribute('style', inputStyle);
field('件名（' + MAX_SUBJECT_LENGTH + '字まで）').appendChild(subjectInput);

var bodyInput = el('textarea');
bodyInput.rows = 6;
bodyInput.maxLength = MAX_BODY_LENGTH;
bodyInput.placeholder = 'どの画面で、何をしようとして、何が起きたか（表示されたメッセージの文面）を書いてください。';
bodyInput.setAttribute('style', inputStyle + 'resize:vertical;');
var bodyWrap = field('本文（' + MAX_BODY_LENGTH + '字まで）');
bodyWrap.appendChild(bodyInput);
var bodyCount = el('div', null, '0 / ' + MAX_BODY_LENGTH + '字');
bodyCount.setAttribute('style', 'font-size:12px;color:#6b7280;text-align:right;');
bodyWrap.appendChild(bodyCount);

var emailInput = el('input');
emailInput.type = 'email';
emailInput.maxLength = 254;
emailInput.value = profile.email || '';
emailInput.setAttribute('style', inputStyle);
field('連絡先メールアドレス（返信先）').appendChild(emailInput);

// 近いQ&Aの提案エリア
var suggestBox = el('div');
suggestBox.setAttribute('style', 'display:none;background:#eff6ff;border:1px solid #bfdbfe;border-radius:0.5rem;padding:0.75rem 1rem;margin-bottom:0.75rem;');
box.appendChild(suggestBox);

var errorBox = el('div');
errorBox.setAttribute('style', 'display:none;background:#fef2f2;border:1px solid #fecaca;color:#991b1b;border-radius:0.5rem;padding:0.75rem 1rem;margin-bottom:0.75rem;font-size:13px;white-space:pre-wrap;word-break:break-word;');
box.appendChild(errorBox);

var actions = el('div');
actions.setAttribute('style', 'display:flex;justify-content:flex-end;gap:0.5rem;margin-top:1rem;');
var cancelBtn = el('button', 'gb-btn', 'キャンセル');
cancelBtn.type = 'button';
cancelBtn.setAttribute('style', 'padding:0.5rem 1rem;border-radius:0.5rem;border:1px solid #cbd5e1;background:#fff;color:#1f2937;font-weight:bold;cursor:pointer;');
var submitBtn = el('button', 'gb-btn gb-btn-primary', '送信する');
submitBtn.type = 'button';
submitBtn.setAttribute('style', 'padding:0.5rem 1rem;border-radius:0.5rem;border:1px solid #2563eb;background:#2563eb;color:#fff;font-weight:bold;cursor:pointer;');
actions.appendChild(cancelBtn);
actions.appendChild(submitBtn);
box.appendChild(actions);
overlay.appendChild(box);

var settled = false;
function close() {
if (settled) return;
settled = true;
document.removeEventListener('keydown', onKeydown, true);
if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
resolve();
}
function onKeydown(e) {
if (e.key === 'Escape' &&!submitBtn.disabled) { e.preventDefault(); close();}
}
cancelBtn.addEventListener('click', close);
overlay.addEventListener('click', function (e) {
if (e.target === overlay &&!submitBtn.disabled) close();
});
document.addEventListener('keydown', onKeydown, true);

function showError(message) {
errorBox.textContent = message;
errorBox.style.display = message? 'block': 'none';
}

// 入力のたびに（少し待って）Q&A照合を更新する
var suggestTimer = null;
function refreshSuggestions() {
bodyCount.textContent = bodyInput.value.length + ' / ' + MAX_BODY_LENGTH + '字';
if (suggestTimer) clearTimeout(suggestTimer);
suggestTimer = setTimeout(function () {
var hits = findSimilarQa(subjectInput.value, bodyInput.value);
suggestBox.innerHTML = '';
if (!hits.length) {
suggestBox.style.display = 'none';
return;
}
var head = el('p', null, '近いQ&Aがありました。解決しない場合は、そのまま送信してください。');
head.setAttribute('style', 'font-size:13px;font-weight:bold;color:#1e40af;margin-bottom:0.5rem;');
suggestBox.appendChild(head);
hits.forEach(function (hit) {
var row = el('div');
row.setAttribute('style', 'margin-bottom:0.5rem;');
var link = el('a', null, 'Q. ' + hit.item.q);
link.href = 'qa.html#' + hit.item.section;
link.target = '_blank';
link.rel = 'noopener';
link.setAttribute('style', 'font-size:13px;color:#2563eb;text-decoration:underline;');
row.appendChild(link);
var ans = el('p', null, hit.item.a);
ans.setAttribute('style', 'font-size:12px;color:#374151;margin-top:0.15rem;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;');
row.appendChild(ans);
suggestBox.appendChild(row);
});
suggestBox.style.display = 'block';
}, 300);
}
subjectInput.addEventListener('input', refreshSuggestions);
bodyInput.addEventListener('input', refreshSuggestions);

submitBtn.addEventListener('click', async function () {
var category = categorySelect.value;
var subject = subjectInput.value.trim();
var body = bodyInput.value.trim();
var email = emailInput.value.trim();
showError('');
if (!subject) { showError('件名を入力してください。'); subjectInput.focus(); return;}
if (subject.length > MAX_SUBJECT_LENGTH) { showError('件名は' + MAX_SUBJECT_LENGTH + '字以内で入力してください。'); return;}
if (!body) { showError('本文を入力してください。'); bodyInput.focus(); return;}
if (body.length > MAX_BODY_LENGTH) { showError('本文は' + MAX_BODY_LENGTH + '字以内で入力してください。'); return;}
if (!email) { showError('連絡先メールアドレス（返信先）を入力してください。'); emailInput.focus(); return;}
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showError('連絡先メールアドレスの形式を確認してください（例: name@example.com）。'); emailInput.focus(); return;}

submitBtn.disabled = true;
cancelBtn.disabled = true;
submitBtn.textContent = '送信中...';
try {
var result = await submitTicket(profile, {
category: category, subject: subject, body: body, email: email
});
if (result.ok) {
close();
await window.showDialog(result.message, { title: 'サポートへ問い合わせ'});
} else {
showError(result.message);
}
} catch (e) {
console.error('support ticket submit error:', e);
showError((e && e.code && String(e.code).indexOf('field-crypto/') === 0)
? '暗号化キーを取得できないため送信できません。再ログインしてからお試しください。'
: '送信に失敗しました。通信環境を確認してお試しください。\nお急ぎの場合は、直接メールでお問い合わせください: ' + SUPPORT_CONTACT_EMAIL);
} finally {
if (!settled) {
submitBtn.disabled = false;
cancelBtn.disabled = false;
submitBtn.textContent = '送信する';
}
}
});

document.body.appendChild(overlay);
subjectInput.focus();
});
}

// ---- 送信処理 ----

async function submitTicket(profile, form) {
await window.__firebaseReady;
var db = window.db;

// 未対応チケットが上限に達していたら作成しない
var openSnap = await db.collection('supportTickets')
.where('uid', '==', profile.uid)
.where('status', '==', 'open')
.limit(MAX_OPEN_TICKETS)
.get();
if (openSnap.size >= MAX_OPEN_TICKETS) {
return { ok: false, message: limitMessage('未対応の問い合わせが' + MAX_OPEN_TICKETS + '件あります。対応完了をお待ちください')};
}

var ticket = {
tenantId: profile.tenantId,
schoolId: profile.role === 'school_admin'? profile.schoolId: null,
uid: profile.uid,
email: form.email,
role: profile.role,
category: form.category,
subject: form.subject,
body: form.body,
status: 'open',
createdAt: window.firebase.firestore.FieldValue.serverTimestamp()
};
var ref = await db.collection('supportTickets').add(ticket);
if (typeof gbAudit === 'function') await gbAudit('support_ticket_create', 'support_ticket', ref.id, form.subject, 'カテゴリ: ' + form.category, { tenantId: profile.tenantId, schoolId: ticket.schoolId });

if (!SUPPORT_TICKET_GAS_URL) {
// GAS 未設定: チケット作成のみで完了 (上限カウント・通知は無し)
console.warn('SUPPORT_TICKET_GAS_URL が未設定のため、通知メールは送信されていません。');
return { ok: true, message: '問い合わせを受け付けました。返信はメールでお送りします。'};
}

var gasResult;
try {
gasResult = await postToGas(profile, ref.id, form);
} catch (e) {
// 通信自体の失敗: チケットは残し、スーパー管理者画面の一覧で拾えるようにする
console.error('support ticket GAS notify error:', e);
return { ok: true, message: '問い合わせを受け付けました（通知に失敗した可能性があります）。返信はメールでお送りします。'};
}

if (gasResult && gasResult.ok === false && gasResult.reason === 'limit') {
// 上限超過: 作成したチケットを取り消す
try { await ref.delete();} catch (e) { console.error('support ticket rollback error:', e);}
return { ok: false, message: limitMessage(gasResult.detail || '')};
}
if (!gasResult || gasResult.ok!== true) {
console.error('support ticket GAS notify rejected:', gasResult);
return { ok: true, message: '問い合わせを受け付けました（通知に失敗した可能性があります）。返信はメールでお送りします。'};
}
return { ok: true, message: '問い合わせを受け付けました。受付完了のメールをお送りしました。返信はメールでお送りします。'};
}

async function postToGas(profile, ticketId, form) {
var user = window.auth.currentUser;
var idToken = await user.getIdToken();
var payload = {
idToken: idToken,
ticketId: ticketId,
tenantId: profile.tenantId,
schoolId: profile.role === 'school_admin'? profile.schoolId: null,
uid: profile.uid,
email: form.email,
role: profile.role,
category: form.category,
categoryLabel: categoryLabel(form.category),
subject: form.subject,
body: form.body
};
var controller = (typeof AbortController!== 'undefined')? new AbortController(): null;
var timer = controller? setTimeout(function () { controller.abort();}, 20000): null;
try {
// GAS Web アプリは CORS プリフライトを受け付けないため、
// Content-Type: text/plain の単純リクエストで JSON 文字列を送る。
var res = await fetch(SUPPORT_TICKET_GAS_URL, {
method: 'POST',
headers: { 'Content-Type': 'text/plain;charset=utf-8'},
body: JSON.stringify(payload),
signal: controller? controller.signal: undefined
});
if (!res.ok) throw new Error('GAS HTTP ' + res.status);
return await res.json();
} finally {
if (timer) clearTimeout(timer);
}
}

// 照合ロジックの再利用・確認用
window.GB_SUPPORT_TICKET = {
categories: CATEGORIES,
categoryLabel: categoryLabel,
findSimilarQa: findSimilarQa
};
})();
