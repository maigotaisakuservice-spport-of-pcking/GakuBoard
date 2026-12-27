// 小テストページ (第2波-c)
// データ分離: 正解は quizzes/{quizId}/key/answerKey に置き、生徒からは読めない
// (ルールで先生・学校管理者のみに制限)。生徒の回答は quizAnswers に本人の分だけ作成可で、
// 回答文書には点数を持たせない (作成後不変)。
// 点数は quizzes/{quizId}/scores/{studentUid} に分離する。生徒は結果公開
// (resultsPublished=true) の後でなければ自分の scores 文書を読めない (ルールで制限) ため、
// 公開前に点数を見る経路は無い。採点は先生の画面で key と回答を読んで一括実行し、
// scores へ書き込む。
// 結果公開の時に、正解を quizzes.publishedAnswers へ写す。
// 読み取りは画面表示・操作のタイミングだけ (購読・定期取得はしない)。

let qzUser = null;
let qzProfile = null;
let qzClasses = [];            // { id, name, schoolId, tenantId, ... }
let qzClassId = null;          // 先生・学校管理者が選択中のクラス
let qzQuizzes = [];            // 先生: 選択中クラスのテスト / 生徒: 自分の全クラスのテスト
let qzMyAnswers = {};          // 生徒: quizId -> { id, ...data }
let qzMyScores = {};           // 生徒: quizId -> scores 文書の data (結果公開済みのテストだけ読みに行く)
let qzDetail = null;           // 先生の詳細表示キャッシュ { quiz, roster, answersByStudent, scoresByStudent, keyAnswers }
let qzTaking = null;           // 生徒が回答中のテスト
let qzQuestionSeq = 0;         // 作成フォームの問題ブロック採番
let qzListLoadError = false;   // 一覧読み込み失敗時、空白でなくエラー表示にする
let qzClassLoadError = false;  // クラス読み込み失敗時、「クラスがありません」と区別して表示する
const qzBusy = new Set();      // 二重実行防止: 実行中の操作キー ('save' / 'publish:<quizId>' 等)
let qzCbtAvailable = false;    // GakuCabinet 利用可否 (確認済みで利用可能な時だけ true)
let qzCbtAvailabilityPromise = null; // availability 確認の二重実行防止
let qzBootUid = null;          // 起動したユーザーの uid (認証変化検知用)
let qzAuthLossHandled = false;

// 操作を開始できたら true。実行中なら false を返して二重送信を止める。
// ボタンが渡された場合は無効化し、qzEndBusy で元の状態に戻す。
function qzBeginBusy(key, btn) {
    if (qzBusy.has(key)) return false;
    qzBusy.add(key);
    if (btn) {
        btn._qzPrevDisabled = btn.disabled;
        btn.disabled = true;
        btn.style.opacity = '0.6';
        btn.style.cursor = 'not-allowed';
    }
    return true;
}

function qzEndBusy(key, btn) {
    qzBusy.delete(key);
    if (btn) {
        btn.disabled = !!btn._qzPrevDisabled;
        btn.style.opacity = '';
        btn.style.cursor = '';
    }
}

// 生のエラーメッセージを画面に出さない。自前の日本語案内だけそのまま使い、
// それ以外は汎用文に置き換える (詳細は console のみ)。
function qzGenericErrorText(action, error) {
    const raw = String((error && (error.code || error.message)) || error || '');
    const msg = error && error.message ? String(error.message) : '';
    if (msg && /[ぁ-んァ-ヶ一-龠]/.test(msg)
        && !/permission|firebase|firestore|auth\/|network|failed|quota|unavailable|invalid|not[- ]found|already|resource|unauthenticated|internal|unknown|typeerror|referenceerror|exception|denied|exceeded|aborted|cancelled|canceled|timeout|offline|fetch/i.test(msg)) {
        return msg;
    }
    const head = action ? action + 'できませんでした。' : 'うまくいきませんでした。';
    if (/permission-denied|insufficient permissions|not authorized|unauthorized/i.test(raw)) {
        return head + 'この操作を行う権限がありません。一度ログインし直しても直らない場合は、学校の管理者に連絡してください。';
    }
    if (/unauthenticated|auth\//i.test(raw)) {
        return head + 'ログイン状態を確認できませんでした。一度ログアウトして、ログインし直してください。';
    }
    if (/quota|resource-exhausted|too-many-requests|rate limit/i.test(raw)) {
        return head + '利用が集中しているか、上限に達しています。時間をおいてからもう一度お試しください。';
    }
    if (/already-exists|already in use/i.test(raw)) {
        return head + '同じものが既に登録されています。内容を確認してください。';
    }
    if (/not-found|no document|does not exist/i.test(raw)) {
        return head + '対象が見つかりませんでした。ページを再読み込みして、もう一度お試しください。';
    }
    if (/network|failed to fetch|load failed|offline|unavailable|deadline|timeout|timed out/i.test(raw)) {
        return head + '通信がうまくいきませんでした。通信環境を確認して、少し待ってからもう一度お試しください。';
    }
    return head + '時間をおいて、もう一度お試しください。直らない場合は、学校の管理者に連絡してください。';
}
function qzShowError(action, error) {
    console.error(action, error);
    return showDialog(qzGenericErrorText(action, error));
}

function qzIsStaff() {
    return qzProfile && (qzProfile.role === 'teacher' || qzProfile.role === 'school_admin');
}

function qzTsMs(d) {
    const t = d && d.createdAt;
    if (!t) return 0;
    if (typeof t.toDate === 'function') return t.toDate().getTime();
    if (typeof t.seconds === 'number') return t.seconds * 1000;
    return 0;
}

function qzFmtDate(ms) {
    if (!ms) return '';
    return new Date(ms).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' });
}

function qzCurrentClass() {
    return qzClasses.find(c => c.id === qzClassId) || null;
}

function qzClassName(classId) {
    const c = qzClasses.find(x => x.id === classId);
    return c ? (c.name || '(名称未設定)') : '';
}

function qzStatusBadge(quiz) {
    const badge = document.createElement('span');
    if (quiz.status === 'open') {
        badge.className = 'text-xs bg-green-500 text-white px-2 py-0.5 rounded-full';
        badge.textContent = '受付中';
    } else {
        badge.className = 'text-xs bg-gray-400 text-white px-2 py-0.5 rounded-full';
        badge.textContent = '締め切り';
    }
    return badge;
}


// 最後に選択したクラス (先生ダッシュボードと共通キー。本人分のみ・
// ログアウト時に js/auth.js が gb-last-class: を消去する)。
// 採用時は必ず読み込み済みクラス一覧に含まれるか確認する。
function qzSavedClassId() {
    if (!qzUser || !qzUser.uid) return null;
    try { return localStorage.getItem('gb-last-class:' + qzUser.uid); } catch (e) { return null; }
}
function qzSaveClassId(classId) {
    if (!qzUser || !qzUser.uid || !classId) return;
    try { localStorage.setItem('gb-last-class:' + qzUser.uid, classId); } catch (e) { /* 保存できなくても表示は続ける */ }
}
function qzShortName(name, fallback) {
    const s = String(name || '').trim() || fallback || '';
    return s.length > 30 ? s.slice(0, 30) + '…' : s;
}

// --- 端末内自動保存 (下書き・回答途中) ---
// サーバー側の下書きはルール上作れない (作成時 status は 'open' のみ許可) ため、
// 作成前の下書きと回答途中はこの端末にだけ自動保存する。キーはログアウト時に
// js/auth.js が消去する 'gtdraft:' プレフィックスに揃え、共有端末に残さない。
let qzEditorDirty = false;   // 作成フォームに未作成の入力があるか
let qzEditorClassId = null;  // 編集中の下書きが属するクラス
let qzDraftSaveTimer = null;
function qzEditorDraftKey(classId) {
    return (qzUser && qzUser.uid && classId) ? 'gtdraft:quiz-editor:' + qzUser.uid + ':' + classId : null;
}
function qzAnswerDraftKey(quizId) {
    return (qzUser && qzUser.uid && quizId) ? 'gtdraft:quiz-answer:' + qzUser.uid + ':' + quizId : null;
}
// 端末内下書きはテナント鍵で暗号化して保存する (正解・回答を平文で
// 共有端末に残さない)。鍵が無い場合は保存失敗として扱い、平文保存へは
// 落とさない。封筒には所有者 uid と保存時刻だけを持ち、7日で失効する。
const QZ_LOCAL_DRAFT_TTL_MS = 7 * 24 * 3600 * 1000;
function qzReadLocalDraft(key) {
    if (!key) return null;
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const v = JSON.parse(raw);
        if (!v || typeof v !== 'object' || Array.isArray(v)) {
            localStorage.removeItem(key);
            return null;
        }
        if (v.v !== 2 || typeof v.enc !== 'string') {
            localStorage.removeItem(key); // 旧形式の平文下書きは消す
            return null;
        }
        if (typeof v.savedAt !== 'number' || Date.now() - v.savedAt > QZ_LOCAL_DRAFT_TTL_MS) {
            localStorage.removeItem(key);
            return null;
        }
        if (!qzUser || v.uid !== qzUser.uid) return null;
        if (!window.FieldCrypto) return null;
        const value = window.FieldCrypto.decryptLocalDraft(qzUser.uid, key, v.enc);
        if (!value) return null;
        if (typeof value.savedAt === 'number'
            && Date.now() - value.savedAt > QZ_LOCAL_DRAFT_TTL_MS) {
            localStorage.removeItem(key);
            return null;
        }
        return value;
    } catch (e) { return null; }
}
let qzLocalDraftKeyRefreshAt = 0;
function qzWriteLocalDraft(key, value) {
    if (!key || !qzUser || !window.FieldCrypto) return false;
    try {
        const savedAt = (value && typeof value.savedAt === 'number') ? value.savedAt : Date.now();
        const enc = window.FieldCrypto.encryptLocalDraft(qzUser.uid, key, value);
        localStorage.setItem(key, JSON.stringify({
            v: 2, uid: qzUser.uid, savedAt: savedAt, enc: enc
        }));
        return true;
    } catch (e) {
        // 鍵キャッシュ期限切れ等なら鍵を取り直して一度だけ書き直す。
        // 平文保存へは落とさない。
        const now = Date.now();
        if (qzProfile && now - qzLocalDraftKeyRefreshAt > 60000) {
            qzLocalDraftKeyRefreshAt = now;
            const user = qzUser;
            qzEnsureCryptoKey(user).then(() => {
                if (qzUser && qzUser.uid === user.uid) qzWriteLocalDraft(key, value);
            }).catch(() => { /* 次の保存タイミングで再試行される */ });
        }
        return false;
    }
}
function qzRemoveLocalDraft(key) {
    if (!key) return;
    try { localStorage.removeItem(key); } catch (e) { /* 無視 */ }
}
// 旧形式の平文下書きと期限切れ封筒を起動時に掃除する
function qzSweepLegacyPlaintextDrafts() {
    try {
        const remove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key || key.indexOf('gtdraft:') !== 0) continue;
            let v = null;
            try { v = JSON.parse(localStorage.getItem(key)); } catch (e) { v = null; }
            if (!v || v.v !== 2 || typeof v.enc !== 'string'
                || typeof v.savedAt !== 'number'
                || Date.now() - v.savedAt > QZ_LOCAL_DRAFT_TTL_MS) remove.push(key);
        }
        remove.forEach(key => localStorage.removeItem(key));
    } catch (e) { /* 使えない環境は無視 */ }
}
function qzRemoveLocalDraftsOf(uid) {
    if (!uid) return;
    try {
        const remove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.indexOf('gtdraft:') === 0
                && key.indexOf(':' + uid + ':') !== -1) remove.push(key);
        }
        remove.forEach(key => localStorage.removeItem(key));
    } catch (e) { /* 無視 */ }
}
function qzFmtTime(ms) {
    return ms ? new Date(ms).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : '';
}
// 作成フォームの現在内容を読み取る (検証なし・下書き保存用)
function qzCollectEditor() {
    const questions = [];
    document.querySelectorAll('#qz-questions .qz-q').forEach(block => {
        const choices = [];
        let correct = -1;
        block.querySelectorAll('.qz-choices > div').forEach((row, ci) => {
            choices.push(row.querySelector('.qz-choice-text').value);
            if (row.querySelector('.qz-choice-correct').checked) correct = ci;
        });
        questions.push({ text: block.querySelector('.qz-q-text').value, choices: choices, correct: correct });
    });
    return { title: document.getElementById('qz-title').value, questions: questions };
}
function qzEditorHasContent(data) {
    if (!data) return false;
    if (String(data.title || '').trim()) return true;
    return (data.questions || []).some(q => String(q.text || '').trim()
        || (q.choices || []).some(c => String(c || '').trim()) || q.correct >= 0);
}
function qzSetDraftStatus(text) {
    const el = document.getElementById('qz-draft-status');
    if (el) el.textContent = text || '';
    const btn = document.getElementById('qz-discard-draft-btn');
    if (btn) btn.classList.toggle('hidden', !qzEditorDirty);
}
function qzSaveEditorDraft() {
    if (!qzEditorClassId) return;
    const data = qzCollectEditor();
    qzEditorDirty = qzEditorHasContent(data);
    const key = qzEditorDraftKey(qzEditorClassId);
    if (!qzEditorDirty) {
        qzRemoveLocalDraft(key);
        qzSetDraftStatus('');
        return;
    }
    const savedAt = Date.now();
    if (qzWriteLocalDraft(key, { ...data, savedAt: savedAt })) {
        qzSetDraftStatus('下書きをこの端末に暗号化して自動保存しました（' + qzFmtTime(savedAt) + '）。作成するまで生徒には見えません。');
    } else {
        qzSetDraftStatus('下書きを自動保存できませんでした。この画面を離れると入力内容が消えます。');
    }
}
function qzScheduleEditorDraftSave() {
    if (qzDraftSaveTimer) clearTimeout(qzDraftSaveTimer);
    qzDraftSaveTimer = setTimeout(qzSaveEditorDraft, 300);
}
// 離脱警告: 未作成の下書き / 未送信の回答があるまま画面を離れようとした時だけ
window.addEventListener('beforeunload', e => {
    const editorEl = document.getElementById('qz-editor');
    const editorOpen = !!editorEl && !editorEl.classList.contains('hidden');
    const takingAnswered = qzTaking && qzCollectTakeAnswers().some(a => a !== null);
    if ((editorOpen && qzEditorDirty) || takingAnswered) {
        e.preventDefault();
        e.returnValue = '';
    }
});
document.addEventListener('DOMContentLoaded', () => {
    const editor = document.getElementById('qz-editor');
    if (editor) {
        editor.addEventListener('input', qzScheduleEditorDraftSave);
        editor.addEventListener('change', qzScheduleEditorDraftSave);
    }
    const take = document.getElementById('qz-take');
    if (take) take.addEventListener('change', () => { qzSaveTakeDraft(); qzRenderTakeProgress(); });
});

// 起動後の認証変化で前ユーザーの表示・状態・鍵・端末下書きを残さない
function qzHandleAuthChangeAfterBoot(user) {
    if (!qzBootUid || qzAuthLossHandled) return;
    if (user && user.uid === qzBootUid) return;
    qzAuthLossHandled = true;
    const prevUid = qzBootUid;
    qzUser = null;
    qzProfile = null;
    qzClasses = [];
    qzQuizzes = [];
    qzMyAnswers = {};
    qzMyScores = {};
    qzDetail = null;
    qzTaking = null;
    qzEditorDirty = false;
    const main = document.getElementById('main');
    if (main) { main.innerHTML = ''; main.classList.add('hidden'); }
    qzRemoveLocalDraftsOf(prevUid);
    if (window.FieldCrypto) window.FieldCrypto.clearKeys();
    if (!user) window.location.replace('login.html');
    else window.location.reload();
}

// 全ロールで暗号化鍵必須。取得できなければ起動エラー (fail-open にしない)。
async function qzEnsureCryptoKey(user) {
    if (!window.FieldCrypto) {
        throw new Error('データを安全に扱う仕組みを読み込めないため表示できません。ページを再読み込みしてください。');
    }
    window.FieldCrypto.bindUser(user.uid);
    const tid = qzProfile.tenantId
        || ((Array.isArray(qzProfile.affiliations) && qzProfile.affiliations[0]) || {}).tenantId;
    if (!tid) {
        throw new Error('所属が設定されていないため表示できません。学校の管理者に連絡してください。');
    }
    window.FieldCrypto.setCurrentTenant(tid);
    if (qzProfile.role === 'school_admin' && typeof ensureAdminMfa === 'function') {
        const mfaOk = await ensureAdminMfa(user, qzProfile);
        if (!mfaOk) throw new Error('管理者ログイン確認をキャンセルしました。');
    }
    const hadKey = window.FieldCrypto.hasKey(tid, user.uid);
    const got = hadKey || await window.FieldCrypto.ensureKey(user, tid);
    if (!got || !window.FieldCrypto.hasKey(tid, user.uid)) {
        throw new Error('暗号化キーを取得できないため表示できません。時間をおいて再度ログインしてください。解決しない場合は学校の管理者に連絡してください。');
    }
    if (!hadKey && window.FieldCrypto.isEncryptedValue(qzProfile.name)) {
        const doc = await db.collection('users').doc(user.uid).get();
        if (doc.exists) qzProfile = doc.data();
    }
    if (window.FieldCrypto.isEncryptedValue(qzProfile.name)) {
        throw new Error('暗号化キーを取得できないため表示できません。時間をおいて再度ログインしてください。');
    }
}

window.__firebaseReady.then(() => {
    auth.onAuthStateChanged(async user => {
        if (qzBootUid) { qzHandleAuthChangeAfterBoot(user); return; }
        if (!user) { window.location.href = 'login.html'; return; }
        qzBootUid = user.uid;
        qzUser = user;
        qzSweepLegacyPlaintextDrafts();
        let doc;
        try {
            doc = await db.collection('users').doc(user.uid).get();
        } catch (e) {
            console.error(e);
            await showDialog(e && e.code === 'permission-denied'
                ? 'アカウント情報が見つかりませんでした。招待が完了しているか確認し、学校の管理者に連絡してください。ログイン画面に戻ります。'
                : 'アカウント情報の読み込みに失敗しました。通信環境を確認して、ログインし直してください。');
            window.location.href = 'login.html';
            return;
        }
        if (!doc.exists) {
            await showDialog('アカウント情報が見つかりませんでした。招待が完了しているか確認し、学校の管理者に連絡してください。ログイン画面に戻ります。');
            window.location.href = 'login.html';
            return;
        }
        qzProfile = doc.data();
        const role = qzProfile.role;
        if (!['student', 'teacher', 'school_admin'].includes(role)) {
            // 役割ごとに案内と戻り先を分ける (ログイン画面へ放り出さない)
            if (role === 'parent') {
                await showDialog('保護者用のアカウントは終了しました。お子さまのアカウントでログインしてご覧ください。');
                window.location.href = 'login.html';
            } else if (role === 'tenant_admin') {
                await showDialog('小テストは先生・学校管理者・生徒の画面です。テナント管理画面に戻ります。');
                window.location.href = 'tenant-admin.html';
            } else if (role === 'super_admin') {
                await showDialog('小テストは先生・学校管理者・生徒の画面です。管理画面に戻ります。');
                window.location.href = 'super-admin.html';
            } else {
                await showDialog('アカウントの種類を確認できませんでした。学校の管理者にお問い合わせください。');
                window.location.href = 'login.html';
            }
            return;
        }
        const backMap = {
            teacher: 'teacher-dashboard.html', student: 'student-dashboard.html',
            school_admin: 'school-admin.html'
        };
        document.getElementById('qz-back-link').href = backMap[role] || 'index.html';

        try {
            await qzEnsureCryptoKey(user);
        } catch (e) {
            console.error(e);
            await showDialog(qzGenericErrorText('表示', e) + 'ログイン画面に戻ります。');
            window.location.href = 'login.html';
            return;
        }
        if (qzAuthLossHandled || !auth.currentUser || auth.currentUser.uid !== user.uid) return;

        try {
            await qzLoadClasses();
        } catch (e) {
            console.error(e);
            // 失敗を「クラスがありません」と誤表示しないよう、失敗として覚えておく
            qzClassLoadError = true;
            await showDialog('クラスの読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。');
        }
        document.getElementById('loading').classList.add('hidden');
        if (qzClassLoadError || !qzClasses.length) {
            if (qzClassLoadError) {
                // 途中まで読めたクラスがあっても不完全なので、失敗表示に寄せる
                document.getElementById('empty-message').textContent =
                    'クラスの読み込みに失敗しました。ページを再読み込みしてください。';
                document.getElementById('empty-reload').classList.remove('hidden');
            }
            document.getElementById('empty').classList.remove('hidden');
            return;
        }
        document.getElementById('main').classList.remove('hidden');

        const select = document.getElementById('qz-class-select');
        select.innerHTML = '';
        qzClasses.forEach(c => {
            const opt = document.createElement('option');
            opt.value = c.id;
            opt.textContent = c.name || '(名称未設定)';
            select.appendChild(opt);
        });

        if (qzIsStaff()) {
            // CBT「GakuCabinetとして複製」の表示可否を裏で確認する (本体表示はブロックしない。
            // 利用可能な場合だけ行メニューに項目が出る)
            qzCheckCbtAvailability();
            document.getElementById('teacher-area').classList.remove('hidden');
            select.classList.toggle('hidden', qzClasses.length <= 1);
            select.onchange = e => qzSelectClass(e.target.value);
            const paramClassId = new URLSearchParams(window.location.search).get('classId');
            const savedClassId = qzSavedClassId();
            const initial = (paramClassId && qzClasses.some(c => c.id === paramClassId)) ? paramClassId
                : (savedClassId && qzClasses.some(c => c.id === savedClassId)) ? savedClassId
                : qzClasses[0].id;
            select.value = initial;
            await qzSelectClass(initial);
        } else {
            // 生徒は全クラス分をまとめて表示するのでクラス選択は出さない
            select.classList.add('hidden');
            document.getElementById('student-area').classList.remove('hidden');
            await qzLoadStudentData();
        }
    });
});

// timetable.js と同じ取得方法 (先生・生徒は自分の所属クラス、管理者は自校のクラス)
async function qzLoadClasses() {
    qzClasses = [];
    const role = qzProfile.role;
    const push = d => qzClasses.push({ id: d.id, ...d.data() });
    if (role === 'student' || role === 'teacher') {
        const ids = new Set();
        if (qzProfile.classId) ids.add(qzProfile.classId);
        if (Array.isArray(qzProfile.affiliations)) qzProfile.affiliations.forEach(a => { if (a && a.classId) ids.add(a.classId); });
        const arr = Array.from(ids);
        for (let i = 0; i < arr.length; i += 10) {
            const chunk = arr.slice(i, i + 10);
            const snap = await db.collection('classes').where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get();
            snap.forEach(push);
        }
    } else if (role === 'school_admin' && qzProfile.schoolId) {
        const snap = await db.collection('classes').where('schoolId', '==', qzProfile.schoolId).get();
        snap.forEach(push);
    }
    qzClasses.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ja'));
}

// ============================================================
// 先生・学校管理者
// ============================================================

async function qzSelectClass(classId) {
    qzSaveEditorDraft(); // クラス切替前に編集中の下書きを旧クラス分として保存する
    qzClassId = classId;
    qzSaveClassId(classId);
    qzCloseEditor();
    qzCloseDetail();
    await qzLoadQuizzes();
}

async function qzLoadQuizzes() {
    qzQuizzes = [];
    if (!qzClassId) { qzRenderList(); return; }
    try {
        // ルールの先生・学校管理者の読み取り条件は schoolId 一致のため、
        // classId だけのクエリでは証明できず一覧全体が permission-denied になる。
        // 選択中クラスの schoolId を併せて絞り込む（取れない場合のみ従来形）。
        const cls = qzClasses.find(c => c.id === qzClassId);
        const schoolId = (cls && cls.schoolId) || (qzProfile && qzProfile.schoolId) || null;
        let query = db.collection('quizzes').where('classId', '==', qzClassId);
        if (schoolId) query = query.where('schoolId', '==', schoolId);
        const snap = await query.get();
        snap.forEach(d => qzQuizzes.push({ id: d.id, ...d.data() }));
        qzQuizzes.sort((a, b) => qzTsMs(b) - qzTsMs(a));
        qzListLoadError = false;
    } catch (e) {
        console.error(e);
        qzListLoadError = true;
        await qzShowError('テスト一覧の読み込み', e);
    }
    qzRenderList();
}

function qzRenderList() {
    const wrap = document.getElementById('qz-list');
    wrap.innerHTML = '';
    if (!qzQuizzes.length) {
        const none = document.createElement('p');
        none.className = 'text-gray-400 text-sm';
        none.textContent = qzListLoadError
            ? 'テスト一覧の読み込みに失敗しました。ページを再読み込みしてください。'
            : 'このクラスのテストはまだありません。「新しいテストを作る」から作成できます。';
        wrap.appendChild(none);
        return;
    }
    qzQuizzes.forEach(quiz => {
        const card = document.createElement('div');
        card.className = 'border border-gray-200 rounded-lg p-3 flex flex-wrap items-center gap-2';
        const title = document.createElement('span');
        title.className = 'font-bold text-gray-800';
        title.textContent = quiz.title || '(タイトルなし)';
        card.appendChild(title);
        card.appendChild(qzStatusBadge(quiz));
        if (quiz.resultsPublished) {
            const pub = document.createElement('span');
            pub.className = 'text-xs bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded-full';
            pub.textContent = '結果公開済み';
            card.appendChild(pub);
        }
        const meta = document.createElement('span');
        meta.className = 'text-xs text-gray-400';
        meta.textContent = (Array.isArray(quiz.questions) ? quiz.questions.length : 0) + ' 問' + (qzTsMs(quiz) ? ' ・ ' + qzFmtDate(qzTsMs(quiz)) + ' 作成' : '');
        card.appendChild(meta);
        const spacer = document.createElement('span');
        spacer.className = 'flex-grow';
        card.appendChild(spacer);

        const detailBtn = document.createElement('button');
        detailBtn.type = 'button';
        detailBtn.className = 'gb-btn gb-btn-sm';
        detailBtn.textContent = '回答状況・結果';
        detailBtn.addEventListener('click', () => qzOpenDetail(quiz.id));
        card.appendChild(detailBtn);

        // 主操作（回答状況・結果）以外は「…」メニューへまとめる
        card.appendChild(qzRowMenu(quiz));

        wrap.appendChild(card);
    });
}

// 一覧行の「…」メニュー（結果公開・受付の締め切り/再開・削除）
function qzCloseRowMenus(except) {
    document.querySelectorAll('.qz-row-menu-list').forEach(list => {
        if (list === except) return;
        list.classList.add('hidden');
        const btn = list.parentElement && list.parentElement.querySelector('.qz-row-menu-btn');
        if (btn) btn.setAttribute('aria-expanded', 'false');
    });
}

document.addEventListener('click', e => {
    if (!e.target.closest('.qz-row-menu')) qzCloseRowMenus(null);
});
document.addEventListener('keydown', e => {
    if (e.key === 'Escape') qzCloseRowMenus(null);
});

function qzRowMenu(quiz) {
    const wrap = document.createElement('span');
    wrap.className = 'qz-row-menu relative inline-block';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qz-row-menu-btn gb-btn gb-btn-sm';
    btn.textContent = '…';
    btn.setAttribute('aria-label', 'その他の操作');
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    wrap.appendChild(btn);

    const list = document.createElement('span');
    list.className = 'qz-row-menu-list hidden absolute right-0 top-full z-20 mt-1 block min-w-max bg-white border border-gray-200 rounded-lg shadow-lg py-1';
    list.setAttribute('role', 'menu');
    wrap.appendChild(list);

    const addItem = (label, handler, danger, disabled) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'block w-full text-left px-4 py-2 text-sm ' +
            (disabled ? 'text-gray-300 cursor-not-allowed' : danger ? 'text-red-500 hover:bg-red-50' : 'text-gray-700 hover:bg-gray-100');
        item.textContent = label;
        item.setAttribute('role', 'menuitem');
        item.disabled = !!disabled;
        // 実行中は項目自体も無効化できるよう、ボタン要素を渡す
        item.addEventListener('click', () => { qzCloseRowMenus(null); handler(item); });
        list.appendChild(item);
        return item;
    };

    addItem(quiz.resultsPublished ? '結果公開済み' : '結果を公開する',
        item => qzPublishFromList(quiz, item), false, !!quiz.resultsPublished);
    // 結果公開済みのテストは受付を再開できない (正解を見た後の回答を防ぐ)。
    // 受付中のまま公開されてしまった旧データの「締め切る」だけは許可する。
    const reopenBlocked = quiz.status !== 'open' && !!quiz.resultsPublished;
    addItem(quiz.status === 'open' ? '締め切る' : reopenBlocked ? '受付を再開（結果公開済みのため不可）' : '受付を再開',
        item => qzToggleStatus(quiz, item), false, reopenBlocked);
    addItem('複製して新規作成', () => qzDuplicateQuiz(quiz), false, false);
    // CBT が利用可能な学校でのみ出す (契約/利用 OFF・未読込・エラー時は出さない)
    if (qzCbtAvailable) {
        addItem('GakuCabinetとして複製', item => qzDuplicateAsCbt(quiz, item), false, false);
    }
    addItem('削除', item => qzDeleteQuiz(quiz, item), true, false);

    btn.addEventListener('click', () => {
        const opening = list.classList.contains('hidden');
        qzCloseRowMenus(opening ? list : null);
        list.classList.toggle('hidden', !opening);
        btn.setAttribute('aria-expanded', opening ? 'true' : 'false');
    });
    return wrap;
}

// 一覧の「…」メニューから結果を公開する。詳細画面と同じ条件
// （受付締め切り済み・正解データあり・採点済みが1件以上）を満たす場合だけ公開する。
async function qzPublishFromList(quiz, btn) {
    if (quiz.resultsPublished) return;
    const busyKey = 'publish:' + quiz.id;
    if (!qzBeginBusy(busyKey, btn)) return;
    try {
        // 受付中に公開すると、正解を見てから回答できてしまうため締め切りが必須
        if (quiz.status === 'open') {
            await showDialog('受付中のため結果を公開できません。先に「締め切る」で受付を終了してから公開してください。');
            return;
        }
        const keyAnswers = await qzFetchKeyAnswers(quiz.id);
        if (!keyAnswers) { await showDialog('正解データが無いため公開できません'); return; }
        try {
            const graded = await db.collection('quizzes').doc(quiz.id).collection('scores').limit(1).get();
            if (graded.empty) { await showDialog('まだ採点されていません。「回答状況・結果」から採点してから公開してください。'); return; }
        } catch (e) {
            console.error(e);
            await qzShowError('採点状況の確認', e);
            return;
        }
        // 実行中フラグはこの関数が持っているので、qzDoPublish 側では取り直さない
        await qzDoPublish(quiz, keyAnswers, btn, true);
    } finally {
        qzEndBusy(busyKey, btn);
    }
}

// quizAnswers の読み取りルール (先生・学校管理者分岐) は schoolId 一致が条件のため、
// quizId だけのクエリでは証明できず一覧全体が permission-denied になる
// (テスト一覧で直したのと同じパターン)。対象テストの schoolId を併せて絞り込む。
function qzAnswersQuery(quiz) {
    let schoolId = quiz && quiz.schoolId;
    if (!schoolId && quiz) {
        const cls = qzClasses.find(c => c.id === quiz.classId);
        if (cls && cls.schoolId) schoolId = cls.schoolId;
    }
    if (!schoolId && qzProfile) schoolId = qzProfile.schoolId;
    let query = db.collection('quizAnswers').where('quizId', '==', quiz.id);
    if (schoolId) query = query.where('schoolId', '==', schoolId);
    return query;
}

async function qzToggleStatus(quiz, btn) {
    const busyKey = 'toggle:' + quiz.id;
    if (!qzBeginBusy(busyKey, btn)) return;
    try {
        const next = quiz.status === 'open' ? 'closed' : 'open';
        // 結果公開済みのテストは受付を再開できない (正解を見た後の回答を防ぐ)
        if (next === 'open' && quiz.resultsPublished) {
            await showDialog('結果が公開済みのため、受付を再開できません。');
            return;
        }
        if (next === 'closed' && !await showConfirm('「' + (quiz.title || '') + '」を受付締め切りにしますか？生徒は回答できなくなります（あとから受付を再開できます）。', { okText: '締め切る' })) return;
        try {
            // 再開時は、表示後に他の先生が公開していないか最新状態でも確認する
            if (next === 'open') {
                const fresh = await db.collection('quizzes').doc(quiz.id).get();
                if (!fresh.exists) { await showDialog('このテストは見つかりませんでした。'); return; }
                if (fresh.data().resultsPublished) {
                    quiz.resultsPublished = true;
                    qzRenderList();
                    await showDialog('結果が公開済みのため、受付を再開できません。');
                    return;
                }
            }
            await db.collection('quizzes').doc(quiz.id).update({ status: next });
            quiz.status = next;
            qzRenderList();
            if (qzDetail && qzDetail.quiz.id === quiz.id) { qzDetail.quiz.status = next; qzRenderDetail(); }
        } catch (e) {
            console.error(e);
            if (e && e.code === 'permission-denied') {
                await showDialog('このテストが見つかりませんでした。削除されている可能性があります。一覧を再読み込みします。');
                await qzLoadQuizzes();
            } else {
                await qzShowError('状態の変更', e);
            }
        }
    } finally {
        qzEndBusy(busyKey, btn);
    }
}

async function qzDeleteQuiz(quiz, btn) {
    const busyKey = 'delete:' + quiz.id;
    if (!qzBeginBusy(busyKey, btn)) return;
    try {
        const quizName = qzShortName(quiz.title, 'この小テスト');
        if (!await showConfirm('小テスト「' + quizName + '」を削除しますか？生徒の回答もすべて消えます。', { danger: true, okText: '「' + quizName + '」を削除' })) return;
        try {
            const snap = await qzAnswersQuery(quiz).get();
            const refs = [];
            snap.forEach(d => refs.push(db.collection('quizAnswers').doc(d.id)));
            const scoreSnap = await db.collection('quizzes').doc(quiz.id).collection('scores').get();
            scoreSnap.forEach(d => refs.push(d.ref));
            refs.push(db.collection('quizzes').doc(quiz.id).collection('key').doc('answerKey'));
            refs.push(db.collection('quizzes').doc(quiz.id));
            for (let i = 0; i < refs.length; i += 400) {
                const batch = db.batch();
                refs.slice(i, i + 400).forEach(r => batch.delete(r));
                await batch.commit();
            }
            if (qzDetail && qzDetail.quiz.id === quiz.id) qzCloseDetail();
            await qzLoadQuizzes();
            if (typeof showToast === 'function') showToast('削除しました'); else await showDialog('削除しました');
        } catch (e) {
            console.error(e);
            await showDialog('削除に失敗しました。一部の回答や点数だけ先に削除されている可能性があります。一覧を再読み込みして状態を確認し、残っていればもう一度削除してください。');
            await qzLoadQuizzes();
        }
    } finally {
        qzEndBusy(busyKey, btn);
    }
}

// --- テスト作成 ---

// prefill を渡すとその内容で開く (複製)。渡さない場合は端末内の下書きを復元する。
function qzOpenEditor(prefill) {
    const cls = qzCurrentClass();
    if (!cls) { showDialog('クラスが選択されていません'); return; }
    qzEditorClassId = cls.id;
    document.getElementById('qz-editor-class').textContent = cls.name || '(名称未設定)';
    qzHideEditorErrors();
    const draft = prefill || qzReadLocalDraft(qzEditorDraftKey(cls.id));
    document.getElementById('qz-title').value = (draft && draft.title) || '';
    document.getElementById('qz-questions').innerHTML = '';
    const questions = (draft && Array.isArray(draft.questions) && draft.questions.length)
        ? draft.questions.slice(0, 20) : [null];
    questions.forEach(q => qzAddQuestion(q));
    qzEditorDirty = qzEditorHasContent(qzCollectEditor());
    if (prefill) {
        qzSaveEditorDraft();
        qzSetDraftStatus('複製した内容を下書きとしてこの端末に暗号化して保存しました。確認して「作成する（受付を開始）」を押してください。');
    } else if (draft && qzEditorDirty) {
        qzSetDraftStatus('この端末に自動保存されていた下書きを復元しました'
            + (draft.savedAt ? '（' + qzFmtTime(draft.savedAt) + ' 保存）' : '') + '。'
            + (Array.isArray(draft.questions) && draft.questions.length > 20
                ? '下書きが20問を超えていたため、先頭20問だけ復元しました。' : ''));
    } else {
        qzSetDraftStatus('');
    }
    document.getElementById('qz-editor').classList.remove('hidden');
    document.getElementById('qz-editor').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// 複製操作の監査記録 (正解データの読み取りを伴うため)。
// 記録に失敗したら呼び出し側で明示し、黙って成功扱いにしない。
// v3.33: 本体 gbAudit / CBT と同じ仕組みに統一する。
// auditCounters を監査文書と同一トランザクションで増分し、
// 文書IDを uid.seq.gen 形式にする (ルールが6時間窓・ロール別
// 上限を強制。単独 add では作成できない)。quiz.html は
// admin-utils.js / cbt-api.js を読まないためここに実装する。
async function qzAuditDuplicate(action, targetId, targetName, detail, quiz) {
    const cls = quiz ? qzClasses.find(c => c.id === quiz.classId) : null;
    const data = {
        actorUid: qzUser.uid,
        actorName: qzProfile.name || qzProfile.displayName || '',
        actorRole: qzProfile.role || '',
        action: action,
        targetType: action === 'quiz_duplicate_to_cbt' ? 'cbt_exam' : 'quiz',
        targetId: targetId || '',
        targetName: targetName || '',
        detail: String(detail || '').slice(0, 500),
        schoolId: (quiz && quiz.schoolId) || (cls && cls.schoolId) || qzProfile.schoolId || null,
        tenantId: (quiz && quiz.tenantId) || (cls && cls.tenantId) || qzProfile.tenantId || null,
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    const caps = { teacher: 600, school_admin: 3000, tenant_admin: 6000, super_admin: 6000 };
    const cap = caps[qzProfile.role] || 600;
    const counterRef = db.collection('auditCounters').doc(qzUser.uid);
    const counterSnap = await counterRef.get();
    // v3.35: 必須フィールド欠落の旧形文書は初期形へ移行する。
    const counterData = counterSnap.exists ? (counterSnap.data() || {}) : null;
    if (!counterData || counterData.count === undefined
        || counterData.gen === undefined
        || counterData.windowStart === undefined) {
        try {
            await counterRef.set({
                count: 0, gen: 0,
                windowStart: firebase.firestore.FieldValue.serverTimestamp(),
                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        } catch (e) { /* 同時作成の競合なら既に存在する */ }
    }
    await db.runTransaction(async tx => {
        const snap = await tx.get(counterRef);
        if (!snap.exists) throw new Error('監査ログ用カウンタを初期化できませんでした。再試行してください。');
        const counter = snap.data() || {};
        const winMs = counter.windowStart && typeof counter.windowStart.toMillis === 'function'
            ? counter.windowStart.toMillis() : null;
        const expired = winMs === null || winMs <= Date.now() - 6 * 3600e3 - 30000;
        const seq = expired ? 1 : (counter.count || 0) + 1;
        const gen = expired ? (counter.gen || 0) + 1 : (counter.gen || 0);
        if (seq > cap) {
            throw new Error('監査ログの記録上限（6時間で' + cap + '件）に達しています。時間をおいてから再試行してください。');
        }
        const ref = db.collection('auditLogs').doc(qzUser.uid + '.' + seq + '.' + gen);
        // 存在確認の tx.get(ref) は、存在しない文書でもルール
        // v3.36 が自 uid 接頭辞の get だけを許可する。
        const existing = await tx.get(ref);
        if (existing.exists) throw new Error('監査ログの記録が競合しました。再試行してください。');
        tx.update(counterRef, {
            count: seq,
            gen: gen,
            windowStart: expired
                ? firebase.firestore.FieldValue.serverTimestamp()
                : counter.windowStart,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        tx.set(ref, data);
    });
}

// 既存テストを複製して作成フォームを開く (正解も含めて引き継ぐ)。
// 現在の下書きがある場合は上書き確認をしてから差し替える。
async function qzDuplicateQuiz(quiz) {
    const cls = qzCurrentClass();
    if (!cls || quiz.classId !== cls.id) { await showDialog('複製先のクラスが選択されていません'); return; }
    qzSaveEditorDraft(); // 編集中の最新入力も下書きに反映してから上書き判定する
    const existing = qzReadLocalDraft(qzEditorDraftKey(cls.id));
    if (existing && qzEditorHasContent(existing)
        && !await showConfirm('このクラスには保存中の下書きがあります。複製した内容で下書きを上書きしますか？')) return;
    // 編集フォームの上限 (20問・選択肢6つ) を超える分は無言で切り捨てず明示する
    const srcQuestions = Array.isArray(quiz.questions) ? quiz.questions : [];
    const overChoices = srcQuestions.filter(q => Array.isArray(q.choices) && q.choices.length > 6).length;
    if (srcQuestions.length > 20 || overChoices > 0) {
        const notes = [];
        if (srcQuestions.length > 20) {
            notes.push('問題が' + srcQuestions.length + '問ありますが、作成フォームに入るのは先頭20問までで、21問目以降は複製されません');
        }
        if (overChoices > 0) {
            notes.push('選択肢が7つ以上ある問題が' + overChoices + '問あり、各問題の選択肢は先頭6つまでしか複製されません');
        }
        if (!await showConfirm(notes.join('。\n') + '。\nこの内容で複製を続けますか？')) return;
    }
    const keyAnswers = await qzFetchKeyAnswers(quiz.id);
    const questions = (Array.isArray(quiz.questions) ? quiz.questions : []).map((q, qi) => ({
        text: q.text || '',
        choices: Array.isArray(q.choices) ? q.choices.slice(0, 6) : [],
        correct: (keyAnswers && typeof keyAnswers[qi] === 'number') ? keyAnswers[qi] : -1
    }));
    try {
        await qzAuditDuplicate('quiz_duplicate', quiz.id, quiz.title || '',
            '小テストを複製 (問題数: ' + srcQuestions.length + ')', quiz);
    } catch (auditError) {
        console.error('複製の監査記録に失敗しました', auditError);
        await showDialog('監査記録を残せなかったため、複製を中止しました。時間をおいてもう一度お試しください。直らない場合は学校の管理者に連絡してください。');
        return;
    }
    qzOpenEditor({ title: (quiz.title || '') + '（コピー）', questions: questions.length ? questions : [null] });
    if (!keyAnswers) await showDialog('正解データを読み込めなかったため、正解のチェックは引き継げていません。各問題で正解を選び直してください。');
}

// --- GakuCabinet への複製 (別サービス。js/cbt-api.js の CbtApi 経由でのみ呼ぶ) ---
// quiz.html は本体側の所有ファイルではないため、CbtApi はここで動的に読み込む。
// 未読込・読み込み失敗・契約/利用 OFF の時はメニュー項目自体を出さず、
// 既存の小テスト機能には影響させない (fail-safe)。本体は CBT コレクションへ
// 直接アクセスしない。
function qzLoadCbtApi() {
    if (typeof CbtApi !== 'undefined' && CbtApi) return Promise.resolve(CbtApi);
    return new Promise(resolve => {
        const script = document.createElement('script');
        script.src = 'js/cbt-api.js?v=20261227d';
        script.onload = () => resolve((typeof CbtApi !== 'undefined' && CbtApi) ? CbtApi : null);
        script.onerror = () => resolve(null);
        document.head.appendChild(script);
    });
}

function qzCbtProfile(classId) {
    if (!qzUser || !qzProfile) return null;
    return Object.assign({}, qzProfile, {
        uid: qzUser.uid,
        classId: classId || qzClassId || qzProfile.classId || null
    });
}

function qzCheckCbtAvailability() {
    if (qzCbtAvailabilityPromise) return qzCbtAvailabilityPromise;
    qzCbtAvailabilityPromise = (async () => {
        try {
            const api = await qzLoadCbtApi();
            if (!api || typeof api.getAvailability !== 'function') return false;
            const a = await api.getAvailability(qzCbtProfile());
            // 契約上の available と実装上の enabled のどちらでも判定できるようにする
            qzCbtAvailable = !!(a && (a.available === true || a.enabled === true));
        } catch (e) {
            console.warn('CBT availability check failed:', e);
            qzCbtAvailable = false;
        }
        // 一覧が既に描かれていれば、メニュー項目を反映するために描き直す
        if (qzCbtAvailable && qzIsStaff() && qzQuizzes.length) qzRenderList();
        return qzCbtAvailable;
    })();
    return qzCbtAvailabilityPromise;
}

// 既存小テストを CBT の下書き試験として複製する。
// 既定値: mode=quiz / 期間は今日から7日間 / 制限時間なし / 受験1回まで /
// 結果公開は先生の操作後 (manual) / 正解・解説は結果公開後に表示 / 各問1点。
// 公開はしない (draft) ので、内容と期間は CBT 画面で確認・変更してから公開する。
async function qzDuplicateAsCbt(quiz, btn) {
    const busyKey = 'cbt-duplicate:' + quiz.id;
    if (!qzBeginBusy(busyKey, btn)) return;
    try {
        const cls = qzClasses.find(c => c.id === quiz.classId) || qzCurrentClass();
        if (!cls || quiz.classId !== cls.id) { await showDialog('複製先のクラスが選択されていません'); return; }
        const api = await qzLoadCbtApi();
        if (!api || typeof api.createExam !== 'function') {
            await showDialog('GakuCabinet を読み込めませんでした。通信環境を確認して、ページを再読み込みしてください。');
            return;
        }
        // 実行時点でも利用可否を確認する (表示後に設定が変わっている場合に備える)
        let available = false;
        try {
            const a = await api.getAvailability(qzCbtProfile(quiz.classId));
            available = !!(a && (a.available === true || a.enabled === true));
        } catch (e) { console.warn('CBT availability check failed:', e); }
        if (!available) {
            qzCbtAvailable = false;
            qzRenderList();
            await showDialog('この学校では現在 GakuCabinet を利用できません（契約または学校の利用設定が有効になっていません）。');
            return;
        }
        const srcQuestions = Array.isArray(quiz.questions) ? quiz.questions : [];
        if (!srcQuestions.length) { await showDialog('問題が無いため、GakuCabinetとして複製できません'); return; }
        // CBT の上限 (100問) 超過は複製時に切り捨てられてしまうため止める
        if (srcQuestions.length > 100) {
            await showDialog('この小テストは' + srcQuestions.length + '問あり、GakuCabinetの上限（100問）を超えているため複製できません。問題数を100問以下にしてから複製してください。');
            return;
        }
        const keyAnswers = await qzFetchKeyAnswers(quiz.id);
        if (!keyAnswers) {
            await showDialog('正解データを読み込めなかったため、GakuCabinetとして複製できませんでした。通信環境を確認して、もう一度お試しください。');
            return;
        }
        const questions = [];
        const answers = {};
        for (let qi = 0; qi < srcQuestions.length; qi++) {
            const q = srcQuestions[qi] || {};
            const choices = Array.isArray(q.choices) ? q.choices.slice() : [];
            const correct = keyAnswers[qi];
            if (choices.length > 8) {
                await showDialog('問題' + (qi + 1) + ' の選択肢が' + choices.length + 'つあり、GakuCabinetの上限（8つ）を超えているため複製できません。選択肢を8つ以下にしてから複製してください。');
                return;
            }
            if (!String(q.text || '').trim() || choices.length < 2
                || typeof correct !== 'number' || correct < 0 || correct >= choices.length) {
                await showDialog('問題' + (qi + 1) + ' の問題文・選択肢・正解を確認できないため、GakuCabinetとして複製できませんでした。');
                return;
            }
            const qid = 'q' + (qi + 1);
            questions.push({ qid: qid, type: 'single', text: q.text, choices: choices, points: 1, tags: [] });
            answers[qid] = correct;
        }
        const startsAt = new Date();
        const endsAt = new Date(startsAt.getTime() + 7 * 24 * 60 * 60 * 1000);
        const fmt = d => d.toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' });
        const title = (quiz.title || '(タイトルなし)') + '（CBT）';
        if (!await showConfirm(
            '小テスト「' + qzShortName(quiz.title, 'この小テスト') + '」を GakuCabinet の下書き試験として複製しますか？\n\n'
            + '・対象クラス: ' + (cls.name || '(名称未設定)') + '\n'
            + '・問題: ' + questions.length + ' 問（各1点・単一選択、正解も引き継ぎます）\n'
            + '・実施期間の既定値: ' + fmt(startsAt) + ' 〜 ' + fmt(endsAt) + '（今日から7日間）\n'
            + '・制限時間なし／受験は1回まで／結果公開は先生の操作後／正解は結果公開後に表示\n\n'
            + '複製した試験は下書きのままなので、生徒にはまだ見えません。CBT画面で内容と期間を確認してから公開してください。元の小テストはそのまま残ります。',
            { title: 'GakuCabinetとして複製', okText: '下書きとして複製する' })) return;
        const data = {
            title: title,
            description: '',
            mode: 'quiz',
            status: 'draft',
            classIds: [quiz.classId],
            startsAt: startsAt,
            endsAt: endsAt,
            durationMin: 0,
            shuffleQuestions: false,
            shuffleChoices: false,
            maxAttempts: 1,
            publishMode: 'manual',
            showAnswers: true,
            questions: questions
        };
        const keyData = { answers: answers, explanations: {} };
        let result = null;
        try {
            result = await api.createExam(qzCbtProfile(quiz.classId), data, keyData);
        } catch (e) {
            console.error(e);
            await showDialog(qzGenericErrorText('GakuCabinetへの複製', e)
                + '\n元の小テストはそのまま残っています。');
            return;
        }
        const examId = (result && (result.examId || result.id)) || (typeof result === 'string' ? result : '');
        let auditNote = '';
        try {
            await qzAuditDuplicate('quiz_duplicate_to_cbt', examId, title,
                '小テストをGakuCabinetへ複製 (複製元クイズ: ' + quiz.id
                + '、問題数: ' + questions.length + ')', quiz);
        } catch (auditError) {
            console.error('複製の監査記録に失敗しました', auditError);
            auditNote = '\nただし監査記録を残せませんでした。複製した下書きを確認し、学校の管理者に連絡してください。';
        }
        const openCbt = await showConfirm(
            'GakuCabinetの下書き試験として複製しました' + (examId ? '（試験ID: ' + examId + '）' : '') + '。' + auditNote + '\n'
            + 'まだ公開されていないので、生徒には見えません。CBT画面で内容と期間を確認してから公開してください。',
            { title: '複製が完了しました', okText: 'GakuCabinetを別タブで開く', cancelText: '閉じる' });
        if (openCbt) window.open('cbt/', '_blank', 'noopener');
    } finally {
        qzEndBusy(busyKey, btn);
    }
}

function qzCloseEditor() {
    const ed = document.getElementById('qz-editor');
    if (ed) ed.classList.add('hidden');
}

// 一覧へ戻るボタン用: 下書きがある時は確認する (下書き自体は端末に残る)
async function qzRequestCloseEditor() {
    qzSaveEditorDraft();
    if (qzEditorDirty && !await showConfirm('作成途中の下書きがあります。下書きはこの端末に保存され、次に「新しいテストを作る」を開いた時に続きから編集できます。一覧へ戻りますか？')) return;
    qzCloseEditor();
}

async function qzDiscardDraft() {
    if (!await showConfirm('下書きを破棄しますか？入力内容は消えます。', { danger: true, okText: '下書きを破棄' })) return;
    qzRemoveLocalDraft(qzEditorDraftKey(qzEditorClassId));
    document.getElementById('qz-title').value = '';
    document.getElementById('qz-questions').innerHTML = '';
    qzAddQuestion();
    qzEditorDirty = false;
    qzHideEditorErrors();
    qzSetDraftStatus('');
}

function qzAddQuestion(prefill) {
    const wrap = document.getElementById('qz-questions');
    if (wrap.children.length >= 20) { showDialog('問題は20問までにしてください'); return; }
    const seq = ++qzQuestionSeq;
    const block = document.createElement('div');
    block.className = 'qz-q border border-gray-200 rounded-lg p-3 space-y-2 bg-gray-50';

    const head = document.createElement('div');
    head.className = 'flex items-center gap-2';
    const label = document.createElement('span');
    label.className = 'qz-q-label font-bold text-sm text-gray-700';
    head.appendChild(label);
    const spacer = document.createElement('span');
    spacer.className = 'flex-grow';
    head.appendChild(spacer);
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'text-sm text-red-500 hover:text-red-700';
    delBtn.textContent = 'この問題を削除';
    delBtn.addEventListener('click', () => { block.remove(); qzRenumberQuestions(); qzScheduleEditorDraftSave(); });
    head.appendChild(delBtn);
    block.appendChild(head);

    const text = document.createElement('input');
    text.type = 'text';
    text.className = 'qz-q-text w-full border p-2 rounded text-sm bg-white';
    text.placeholder = '問題文';
    text.maxLength = 1000;
    block.appendChild(text);

    const choices = document.createElement('div');
    choices.className = 'qz-choices space-y-2';
    block.appendChild(choices);

    const addChoiceBtn = document.createElement('button');
    addChoiceBtn.type = 'button';
    addChoiceBtn.className = 'text-sm text-blue-600 hover:text-blue-800';
    addChoiceBtn.textContent = '＋ 選択肢を追加';
    addChoiceBtn.addEventListener('click', () => qzAddChoice(block, seq, ''));
    block.appendChild(addChoiceBtn);

    const hint = document.createElement('p');
    hint.className = 'text-xs text-gray-400';
    hint.textContent = '正解の選択肢にチェックを入れてください。空の選択肢があると作成できません（使わない選択肢は「削除」で消してください）。';
    block.appendChild(hint);

    if (prefill && prefill.text) text.value = prefill.text;
    wrap.appendChild(block);
    const prefillChoices = (prefill && Array.isArray(prefill.choices) && prefill.choices.length)
        ? prefill.choices.slice(0, 6) : ['', '', '', ''];
    while (prefillChoices.length < 2) prefillChoices.push('');
    prefillChoices.forEach((c, ci) => qzAddChoice(block, seq, c, prefill && prefill.correct === ci));
    qzRenumberQuestions();
    if (!prefill) qzScheduleEditorDraftSave();
}

function qzAddChoice(block, seq, value, isCorrect) {
    const choices = block.querySelector('.qz-choices');
    if (choices.children.length >= 6) { showDialog('選択肢は6つまでにしてください'); return; }
    const row = document.createElement('div');
    row.className = 'flex items-center gap-2';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'qz-correct-' + seq;
    radio.className = 'qz-choice-correct flex-none';
    radio.checked = !!isCorrect;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'qz-choice-text flex-grow border p-2 rounded text-sm bg-white';
    input.placeholder = '選択肢';
    input.maxLength = 500;
    input.value = value || '';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'text-red-500 hover:text-red-700 text-sm flex-none px-1';
    del.textContent = '削除';
    del.addEventListener('click', () => {
        if (choices.children.length <= 2) { showDialog('選択肢は2つ以上必要です'); return; }
        row.remove();
        qzScheduleEditorDraftSave();
    });
    row.appendChild(radio);
    row.appendChild(input);
    row.appendChild(del);
    choices.appendChild(row);
}

function qzRenumberQuestions() {
    document.querySelectorAll('#qz-questions .qz-q').forEach((el, i) => {
        const label = el.querySelector('.qz-q-label');
        if (label) label.textContent = '問題 ' + (i + 1);
    });
}

// 作成フォームの検証。最初の1件で止めず、全ての不備を集めて返す。
// errors: [{ msg, el }] (el は該当箇所への移動・フォーカス先)
function qzValidateEditor() {
    const errors = [];
    const titleEl = document.getElementById('qz-title');
    const title = titleEl.value.trim();
    if (!title) errors.push({ msg: 'タイトルを入力してください', el: titleEl });
    const questions = [];
    const answers = [];
    const blocks = document.querySelectorAll('#qz-questions .qz-q');
    if (!blocks.length) errors.push({ msg: '問題を1つ以上追加してください', el: document.getElementById('qz-questions') });
    blocks.forEach((block, i) => {
        const textEl = block.querySelector('.qz-q-text');
        const text = textEl.value.trim();
        if (!text) errors.push({ msg: '問題 ' + (i + 1) + ' の問題文を入力してください', el: textEl });
        const choices = [];
        let correct = -1;
        block.querySelectorAll('.qz-choices > div').forEach((row, ci) => {
            const input = row.querySelector('.qz-choice-text');
            const v = input.value.trim();
            // 空の選択肢行を黙って落とさない (選択肢3・4が空のまま作成できてしまうため)
            if (!v) {
                errors.push({ msg: '問題 ' + (i + 1) + ' の選択肢 ' + (ci + 1) + ' が空です。入力するか、使わない選択肢は「削除」で消してください', el: input });
                return;
            }
            if (row.querySelector('.qz-choice-correct').checked) correct = choices.length;
            choices.push(v);
        });
        if (choices.length < 2) errors.push({ msg: '問題 ' + (i + 1) + ' の選択肢は2つ以上入力してください', el: block });
        if (new Set(choices).size !== choices.length) errors.push({ msg: '問題 ' + (i + 1) + ' に同じ選択肢が重複しています', el: block });
        if (correct < 0) errors.push({ msg: '問題 ' + (i + 1) + ' の正解を選んでください', el: block.querySelector('.qz-choice-correct') || block });
        questions.push({ text: text, choices: choices });
        answers.push(correct);
    });
    return { errors: errors, title: title, questions: questions, answers: answers };
}

function qzHideEditorErrors() {
    const box = document.getElementById('qz-editor-errors');
    if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
}

// 不備を全件一覧表示し、各行を押すと該当箇所へ移動して強調する
function qzShowEditorErrors(errors) {
    const box = document.getElementById('qz-editor-errors');
    if (!box) return;
    box.innerHTML = '';
    const head = document.createElement('p');
    head.className = 'font-bold mb-1';
    head.textContent = '作成できない箇所が ' + errors.length + ' 件あります。行を押すと該当箇所へ移動します。';
    box.appendChild(head);
    const list = document.createElement('ul');
    list.className = 'list-disc pl-5 space-y-1';
    errors.forEach(err => {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'text-left underline hover:text-red-900';
        btn.textContent = err.msg;
        btn.addEventListener('click', () => qzFocusEditorError(err.el));
        li.appendChild(btn);
        list.appendChild(li);
    });
    box.appendChild(list);
    box.classList.remove('hidden');
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function qzFocusEditorError(el) {
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (typeof el.focus === 'function') setTimeout(() => el.focus({ preventScroll: true }), 350);
    const prev = el.style.outline;
    el.style.outline = '3px solid #f87171';
    setTimeout(() => { el.style.outline = prev; }, 2000);
}

async function qzSaveQuiz() {
    const btn = document.getElementById('qz-save-btn');
    if (!qzBeginBusy('save', btn)) return;
    try {
        const cls = qzCurrentClass();
        if (!cls) { await showDialog('クラスが選択されていません'); return; }
        const { errors, title, questions, answers } = qzValidateEditor();
        if (errors.length) {
            qzShowEditorErrors(errors);
            qzSaveEditorDraft();
            return;
        }
        qzHideEditorErrors();
        try {
            const ref = db.collection('quizzes').doc();
            await ref.set({
                title: title,
                classId: cls.id,
                schoolId: cls.schoolId || qzProfile.schoolId || null,
                tenantId: cls.tenantId || qzProfile.tenantId || null,
                createdBy: qzUser.uid,
                questions: questions,
                status: 'open',
                resultsPublished: false,
                createdAt: firebase.firestore.FieldValue.serverTimestamp()
            });
            try {
                await ref.collection('key').doc('answerKey').set({ answers: answers });
            } catch (e) {
                // 正解の保存に失敗したら、テスト本体だけが残らないよう消してから失敗として扱う
                try { await ref.delete(); } catch (_) { /* 掃除の失敗は無視 */ }
                throw e;
            }
            // 作成できたら端末内の下書きは消す
            qzRemoveLocalDraft(qzEditorDraftKey(cls.id));
            qzEditorDirty = false;
            qzSetDraftStatus('');
            qzCloseEditor();
            await qzLoadQuizzes();
            if (typeof showToast === 'function') showToast('テストを作成しました。受付中です。'); else await showDialog('テストを作成しました。受付中です。');
        } catch (e) {
            console.error(e);
            qzSaveEditorDraft(); // 失敗時も入力を失わない
            await qzShowError('作成', e);
        }
    } finally {
        qzEndBusy('save', btn);
    }
}

// --- 回答状況・採点・公開 ---

// stats.js と同じ取得方法
// ルール v3.22: 先生は担当クラスの生徒しか読めないため、対象クラスが
// トップ classId の生徒を主クエリにし、classIds array-contains 分を
// try/catch で併合する (証明失敗でも主クエリ分で表示を続行)。
// 学校管理者は従来どおり自校の生徒全員から所属で絞る。
async function qzLoadRoster(quiz) {
    const cls = qzClasses.find(c => c.id === quiz.classId);
    const schoolId = (cls && cls.schoolId) || qzProfile.schoolId;
    const tenantId = (cls && cls.tenantId) || qzProfile.tenantId;
    const classId = quiz.classId;
    const byId = new Map();
    const addDoc = doc => {
        const d = doc.data();
        if (d.classId === classId || (d.affiliations && d.affiliations.some(a => a.classId === classId))
            || (Array.isArray(d.classIds) && d.classIds.includes(classId))) {
            if (!byId.has(doc.id)) byId.set(doc.id, { id: doc.id, ...d });
        }
    };
    if (qzProfile.role === 'teacher') {
        const snap = await db.collection('users')
            .where('classId', '==', classId)
            .where('schoolId', '==', schoolId)
            .where('tenantId', '==', tenantId)
            .where('role', '==', 'student').get();
        snap.forEach(addDoc);
        try {
            const mergeSnap = await db.collection('users')
                .where('classIds', 'array-contains', classId)
                .where('schoolId', '==', schoolId)
                .where('tenantId', '==', tenantId)
                .where('role', '==', 'student').get();
            mergeSnap.forEach(addDoc);
        } catch (e) {
            console.warn('classIds 名簿マージに失敗しました (主クエリ分で続行):', e);
        }
    } else {
        const snap = await db.collection('users')
            .where('schoolId', '==', schoolId)
            .where('tenantId', '==', tenantId)
            .where('role', '==', 'student').get();
        snap.forEach(addDoc);
    }
    const students = Array.from(byId.values());
    students.sort((a, b) => { const na = parseInt(a.attendanceNumber, 10), nb = parseInt(b.attendanceNumber, 10); if (isNaN(na) && isNaN(nb)) return String(a.name || '').localeCompare(String(b.name || ''), 'ja'); if (isNaN(na)) return 1; if (isNaN(nb)) return -1; return na - nb; });
    return students;
}

async function qzFetchKeyAnswers(quizId) {
    try {
        const keyDoc = await db.collection('quizzes').doc(quizId).collection('key').doc('answerKey').get();
        if (keyDoc.exists && Array.isArray(keyDoc.data().answers)) return keyDoc.data().answers;
    } catch (e) {
        console.warn('正解の読み込みに失敗しました', e);
    }
    return null;
}

async function qzOpenDetail(quizId) {
    const quiz = qzQuizzes.find(q => q.id === quizId);
    if (!quiz) return;
    document.getElementById('qz-detail-title').textContent = quiz.title || '(タイトルなし)';
    const body = document.getElementById('qz-detail-body');
    body.innerHTML = '<p class="text-gray-400 text-sm">読み込み中...</p>';
    document.getElementById('qz-detail').classList.remove('hidden');
    document.getElementById('qz-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    try {
        const [roster, ansSnap, scoreSnap, keyAnswers] = await Promise.all([
            qzLoadRoster(quiz),
            qzAnswersQuery(quiz).get(),
            db.collection('quizzes').doc(quizId).collection('scores').get(),
            qzFetchKeyAnswers(quizId)
        ]);
        const answersByStudent = {};
        ansSnap.forEach(d => { answersByStudent[d.data().studentId] = { id: d.id, ...d.data() }; });
        const scoresByStudent = {};
        scoreSnap.forEach(d => { scoresByStudent[d.id] = d.data(); });
        qzDetail = { quiz: quiz, roster: roster, answersByStudent: answersByStudent, scoresByStudent: scoresByStudent, keyAnswers: keyAnswers };
        qzRenderDetail();
    } catch (e) {
        console.error(e);
        body.innerHTML = '';
        const p = document.createElement('p');
        p.className = 'text-red-500 text-sm';
        p.textContent = qzGenericErrorText('読み込み', e);
        body.appendChild(p);
    }
}

function qzCloseDetail() {
    const el = document.getElementById('qz-detail');
    if (el) el.classList.add('hidden');
    qzDetail = null;
}

// 「締め切る → 採点 → 公開」の進行ステップ。次にやることを1行で示す。
function qzBuildSteps(quiz, answeredCount, gradedCount) {
    const closed = quiz.status !== 'open';
    const graded = answeredCount > 0 && gradedCount >= answeredCount;
    const published = !!quiz.resultsPublished;
    const steps = [
        { label: '1. 受付を締め切る', done: closed },
        { label: '2. 採点する', done: graded || published },
        { label: '3. 結果を公開する', done: published }
    ];
    const currentIdx = steps.findIndex(st => !st.done);
    const wrap = document.createElement('div');
    wrap.className = 'mb-4';
    const bar = document.createElement('div');
    bar.className = 'flex flex-wrap items-center gap-2';
    steps.forEach((st, i) => {
        if (i > 0) {
            const arrow = document.createElement('span');
            arrow.className = 'text-gray-300';
            arrow.textContent = '→';
            bar.appendChild(arrow);
        }
        const badge = document.createElement('span');
        badge.className = 'text-xs px-2 py-1 rounded-full font-bold ' + (st.done
            ? 'bg-green-100 text-green-700'
            : i === currentIdx ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-400');
        badge.textContent = (st.done ? '✓ ' : '') + st.label;
        bar.appendChild(badge);
    });
    wrap.appendChild(bar);
    const next = document.createElement('p');
    next.className = 'text-xs text-gray-500 mt-1';
    next.textContent = published
        ? '結果は公開済みです。生徒は自分の点数と正解を見られます。'
        : !closed
            ? '次にやること: 回答がそろったら「締め切る」で受付を終了してください（受付中は結果を公開できません）。'
            : answeredCount === 0
                ? '次にやること: 回答がまだありません。回答が来たら採点できます。'
                : !graded
                    ? '次にやること: 「採点する」で全員の回答を採点してください（採点済み ' + gradedCount + ' / 回答 ' + answeredCount + ' 件）。'
                    : '次にやること: 「結果を公開する」で生徒に点数と正解を見せられます。';
    wrap.appendChild(next);
    return wrap;
}

function qzRenderDetail() {
    if (!qzDetail) return;
    const { quiz, roster, answersByStudent, scoresByStudent, keyAnswers } = qzDetail;
    const body = document.getElementById('qz-detail-body');
    body.innerHTML = '';

    const total = Array.isArray(quiz.questions) ? quiz.questions.length : 0;
    const answeredCount = Object.keys(answersByStudent).length;
    const gradedCount = Object.keys(scoresByStudent).length;

    const summary = document.createElement('div');
    summary.className = 'flex flex-wrap items-center gap-2 mb-4';
    const sumText = document.createElement('span');
    sumText.className = 'text-sm text-gray-600';
    sumText.textContent = '回答済み ' + answeredCount + ' 人（名簿 ' + roster.length + ' 人）・ 採点済み ' + gradedCount + ' 件 ・ 全 ' + total + ' 問';
    summary.appendChild(sumText);
    summary.appendChild(qzStatusBadge(quiz));
    if (quiz.resultsPublished) {
        const pub = document.createElement('span');
        pub.className = 'text-xs bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded-full';
        pub.textContent = '結果公開済み';
        summary.appendChild(pub);
    }
    const spacer = document.createElement('span');
    spacer.className = 'flex-grow';
    summary.appendChild(spacer);

    const reopenBlocked = quiz.status !== 'open' && !!quiz.resultsPublished;
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = reopenBlocked
        ? 'bg-gray-300 text-gray-500 px-4 py-2 rounded text-sm'
        : 'bg-amber-500 text-white px-4 py-2 rounded text-sm hover:bg-amber-600';
    toggleBtn.textContent = quiz.status === 'open' ? '締め切る' : reopenBlocked ? '受付を再開（公開済みのため不可）' : '受付を再開';
    toggleBtn.disabled = reopenBlocked;
    toggleBtn.addEventListener('click', () => qzToggleStatus(quiz, toggleBtn));
    summary.appendChild(toggleBtn);

    const gradeBtn = document.createElement('button');
    gradeBtn.type = 'button';
    gradeBtn.id = 'qz-grade-btn';
    gradeBtn.className = 'bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700';
    gradeBtn.textContent = '採点する';
    gradeBtn.disabled = answeredCount === 0;
    if (answeredCount === 0) gradeBtn.className = 'bg-gray-300 text-gray-500 px-4 py-2 rounded text-sm';
    gradeBtn.addEventListener('click', qzGrade);
    summary.appendChild(gradeBtn);

    if (!quiz.resultsPublished) {
        const pubBtn = document.createElement('button');
        pubBtn.type = 'button';
        pubBtn.id = 'qz-publish-btn';
        pubBtn.className = 'bg-indigo-600 text-white px-4 py-2 rounded text-sm hover:bg-indigo-700';
        pubBtn.textContent = '結果を公開する';
        // 受付中・未採点でも押せるようにし、公開できない理由をダイアログで知らせる
        pubBtn.addEventListener('click', () => qzPublish(pubBtn));
        summary.appendChild(pubBtn);
    }
    body.appendChild(summary);
    body.appendChild(qzBuildSteps(quiz, answeredCount, gradedCount));

    if (!keyAnswers) {
        const warn = document.createElement('p');
        warn.className = 'text-sm text-amber-600 mb-3';
        warn.textContent = '正解データを読み込めませんでした。採点と見直し表示はできません。';
        body.appendChild(warn);
    }

    const list = document.createElement('div');
    list.className = 'space-y-2';
    const rosterIds = new Set(roster.map(s => s.id));
    roster.forEach(s => list.appendChild(qzDetailRow(quiz, s, answersByStudent[s.id], scoresByStudent[s.id], keyAnswers)));
    // 名簿から外れた生徒 (転出等) の回答も落とさない
    Object.values(answersByStudent).forEach(a => {
        if (!rosterIds.has(a.studentId)) {
            list.appendChild(qzDetailRow(quiz, { id: a.studentId, name: a.studentName || '(名前なし)' }, a, scoresByStudent[a.studentId], keyAnswers));
        }
    });
    if (!roster.length && !answeredCount) {
        const none = document.createElement('p');
        none.className = 'text-gray-400 text-sm';
        none.textContent = 'このクラスの生徒が見つかりませんでした。生徒の所属設定を確認してください（学校管理者の画面で確認できます）。';
        list.appendChild(none);
    }
    body.appendChild(list);
}

function qzDetailRow(quiz, student, answer, scoreEntry, keyAnswers) {
    const total = Array.isArray(quiz.questions) ? quiz.questions.length : 0;
    const row = document.createElement('div');
    row.className = 'border border-gray-200 rounded-lg p-3';
    const head = document.createElement('div');
    head.className = 'flex flex-wrap items-center gap-2';
    const name = document.createElement('span');
    name.className = 'font-bold text-gray-800';
    name.textContent = (student.attendanceNumber ? student.attendanceNumber + '番 ' : '') + (student.name || '(名前なし)');
    head.appendChild(name);
    const state = document.createElement('span');
    if (answer) {
        state.className = 'text-xs bg-green-100 text-green-700 px-2 py-0.5 rounded-full';
        state.textContent = '回答済み';
    } else {
        state.className = 'text-xs bg-gray-100 text-gray-500 px-2 py-0.5 rounded-full';
        state.textContent = '未回答';
    }
    head.appendChild(state);
    if (answer && scoreEntry && scoreEntry.score != null) {
        const score = document.createElement('span');
        score.className = 'text-sm font-bold text-indigo-700';
        score.textContent = scoreEntry.score + ' / ' + total + ' 点';
        head.appendChild(score);
    }
    const spacer = document.createElement('span');
    spacer.className = 'flex-grow';
    head.appendChild(spacer);
    row.appendChild(head);

    if (answer && keyAnswers) {
        const reviewWrap = document.createElement('div');
        reviewWrap.className = 'hidden mt-3 space-y-3';
        (Array.isArray(quiz.questions) ? quiz.questions : []).forEach((q, qi) => {
            reviewWrap.appendChild(qzReviewQuestion(q, qi, answer.answers ? answer.answers[qi] : null, keyAnswers[qi], true));
        });
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'text-sm text-blue-600 hover:text-blue-800';
        toggle.textContent = '回答を見る';
        toggle.addEventListener('click', () => {
            const opening = reviewWrap.classList.contains('hidden');
            reviewWrap.classList.toggle('hidden');
            toggle.textContent = opening ? '回答を閉じる' : '回答を見る';
        });
        head.appendChild(toggle);
        row.appendChild(reviewWrap);
    }
    return row;
}

// 1問分の見直し表示 (先生用・生徒用で共用)。showCorrect=false の場合は正解を出さない。
function qzReviewQuestion(q, qi, myAnswer, correctAnswer, showCorrect) {
    const block = document.createElement('div');
    block.className = 'border border-gray-100 rounded-lg p-3 bg-gray-50';
    const title = document.createElement('p');
    title.className = 'font-bold text-sm text-gray-800 mb-2';
    const isCorrect = myAnswer != null && correctAnswer != null && myAnswer === correctAnswer;
    title.textContent = '問題 ' + (qi + 1) + ': ' + (q.text || '') + (showCorrect ? (isCorrect ? ' （○）' : ' （×）') : '');
    block.appendChild(title);
    (q.choices || []).forEach((choice, ci) => {
        const line = document.createElement('div');
        let cls = 'text-sm px-2 py-1 rounded ';
        let mark = '';
        if (showCorrect && ci === correctAnswer) { cls += 'bg-green-100 text-green-800'; mark = ' ← 正解'; }
        if (ci === myAnswer) { cls += (showCorrect && !isCorrect) ? ' bg-red-100 text-red-800' : ' font-bold'; mark += ' ← あなたの回答'; }
        line.className = cls || 'text-sm px-2 py-1';
        line.textContent = (ci + 1) + '. ' + choice + mark;
        block.appendChild(line);
    });
    if (myAnswer == null) {
        const none = document.createElement('p');
        none.className = 'text-xs text-gray-400 mt-1';
        none.textContent = '（未回答）';
        block.appendChild(none);
    }
    return block;
}

async function qzGrade() {
    if (!qzDetail) return;
    const { quiz, keyAnswers } = qzDetail;
    const btn = document.getElementById('qz-grade-btn');
    const busyKey = 'grade:' + quiz.id;
    if (!qzBeginBusy(busyKey, btn)) return;
    try {
        if (!keyAnswers) { await showDialog('正解データが無いため採点できません'); return; }
        if (!Array.isArray(quiz.questions)) { await showDialog('問題データを読み取れないため採点できません。再ログインしてからお試しください。'); return; }
        if (!await showConfirm('全員の回答を採点しますか？（採点済みの回答も再計算します）', { okText: '採点する' })) return;
        try {
            const snap = await qzAnswersQuery(quiz).get();
            const updates = [];
            let undecryptable = false;
            snap.forEach(d => {
                const a = d.data();
                if (!Array.isArray(a.answers)) { undecryptable = true; return; }
                let score = 0;
                (Array.isArray(quiz.questions) ? quiz.questions : []).forEach((q, qi) => {
                    if (a.answers && a.answers[qi] != null && a.answers[qi] === keyAnswers[qi]) score++;
                });
                updates.push({ studentId: a.studentId, score: score });
            });
            if (undecryptable) { await showDialog('回答データを読み取れない生徒がいるため採点を中止しました（点数は上書きしていません）。再ログインしてからお試しください。'); return; }
            if (!updates.length) { await showDialog('採点できる回答がありません。生徒が回答してから採点してください。'); return; }
            // 点数は回答文書ではなく quizzes/{quizId}/scores/{studentUid} に書く
            // (生徒は結果公開まで自分の scores 文書を読めない)
            const scoresRef = db.collection('quizzes').doc(quiz.id).collection('scores');
            for (let i = 0; i < updates.length; i += 400) {
                const batch = db.batch();
                updates.slice(i, i + 400).forEach(u => {
                    batch.set(scoresRef.doc(u.studentId), {
                        score: u.score,
                        gradedAt: firebase.firestore.FieldValue.serverTimestamp(),
                        studentId: u.studentId
                    });
                });
                await batch.commit();
            }
            await qzOpenDetail(quiz.id);
            if (typeof showToast === 'function') showToast('採点しました（' + updates.length + ' 件）'); else await showDialog('採点しました（' + updates.length + ' 件）');
        } catch (e) {
            console.error(e);
            await qzShowError('採点', e);
        }
    } finally {
        qzEndBusy(busyKey, btn);
    }
}

async function qzPublish(btn) {
    if (!qzDetail) return;
    const { quiz, keyAnswers, scoresByStudent } = qzDetail;
    if (quiz.resultsPublished) return;
    const busyKey = 'publish:' + quiz.id;
    const pubBtn = btn || document.getElementById('qz-publish-btn');
    if (!qzBeginBusy(busyKey, pubBtn)) return;
    try {
        // 受付中に公開すると、正解を見てから回答できてしまうため締め切りが必須
        if (quiz.status === 'open') {
            await showDialog('受付中のため結果を公開できません。先に受付を締め切ってから公開してください。');
            return;
        }
        if (!keyAnswers) { await showDialog('正解データが無いため公開できません'); return; }
        if (!scoresByStudent || !Object.keys(scoresByStudent).length) {
            await showDialog('まだ採点されていません。先に「採点する」で採点してから公開してください。');
            return;
        }
        // 実行中フラグはこの関数が持っているので、qzDoPublish 側では取り直さない
        await qzDoPublish(quiz, keyAnswers, pubBtn, true);
    } finally {
        qzEndBusy(busyKey, pubBtn);
    }
}

// 結果公開の本体。busyHeld=true の場合は呼び出し側が実行中フラグと
// ボタン無効化を持っている (qzPublish / qzPublishFromList 経由)。
async function qzDoPublish(quiz, keyAnswers, btn, busyHeld) {
    const busyKey = 'publish:' + quiz.id;
    if (!busyHeld && !qzBeginBusy(busyKey, btn)) return;
    try {
        if (quiz.resultsPublished) return;
        // 受付中に公開すると、正解を見てから回答できてしまうため締め切りが必須
        if (quiz.status === 'open') {
            await showDialog('受付中のため結果を公開できません。先に受付を締め切ってから公開してください。');
            return;
        }
        if (!await showConfirm('結果を公開しますか？生徒が自分の点数と正解を見られるようになります。公開は取り消せません。', { danger: true, okText: '結果を公開する' })) return;
        try {
            // 確認の間に受付が再開されていないか、最新状態でも確認する
            const fresh = await db.collection('quizzes').doc(quiz.id).get();
            if (!fresh.exists) { await showDialog('このテストは見つかりませんでした。'); return; }
            if (fresh.data().resultsPublished) {
                quiz.resultsPublished = true;
                qzRenderList();
                if (qzDetail && qzDetail.quiz.id === quiz.id) qzRenderDetail();
                await showDialog('このテストの結果はすでに公開されています。');
                return;
            }
            if (fresh.data().status === 'open') {
                quiz.status = 'open';
                qzRenderList();
                if (qzDetail && qzDetail.quiz.id === quiz.id) qzRenderDetail();
                await showDialog('受付中のため結果を公開できません。先に受付を締め切ってから公開してください。');
                return;
            }
            await db.collection('quizzes').doc(quiz.id).update({
                resultsPublished: true,
                publishedAnswers: keyAnswers
            });
            quiz.resultsPublished = true;
            quiz.publishedAnswers = keyAnswers;
            qzRenderList();
            if (qzDetail && qzDetail.quiz.id === quiz.id) qzRenderDetail();
            if (typeof showToast === 'function') showToast('結果を公開しました'); else await showDialog('結果を公開しました');
        } catch (e) {
            console.error(e);
            await qzShowError('公開', e);
        }
    } finally {
        if (!busyHeld) qzEndBusy(busyKey, btn);
    }
}

// ============================================================
// 生徒
// ============================================================

async function qzLoadStudentData() {
    qzQuizzes = [];
    qzMyAnswers = {};
    qzMyScores = {};
    try {
        for (const cls of qzClasses) {
            const snap = await db.collection('quizzes').where('classId', '==', cls.id).get();
            snap.forEach(d => qzQuizzes.push({ id: d.id, ...d.data() }));
        }
        qzQuizzes.sort((a, b) => qzTsMs(b) - qzTsMs(a));
        const ansSnap = await db.collection('quizAnswers').where('studentId', '==', qzUser.uid).get();
        ansSnap.forEach(d => { qzMyAnswers[d.data().quizId] = { id: d.id, ...d.data() }; });
        // 自分の点数は scores から読む。結果公開済みのテストだけが読み取り可
        // (公開前はルールで拒否されるため、読みに行かない)
        const published = qzQuizzes.filter(q => q.resultsPublished && qzMyAnswers[q.id]);
        await Promise.all(published.map(async q => {
            try {
                const s = await db.collection('quizzes').doc(q.id).collection('scores').doc(qzUser.uid).get();
                if (s.exists) qzMyScores[q.id] = s.data();
            } catch (err) {
                console.error(err);
            }
        }));
        qzListLoadError = false;
    } catch (e) {
        console.error(e);
        qzListLoadError = true;
        await qzShowError('テスト一覧の読み込み', e);
    }
    qzRenderStudentList();
}

function qzRenderStudentList() {
    const wrap = document.getElementById('qz-student-list');
    wrap.innerHTML = '';
    if (!qzQuizzes.length) {
        const none = document.createElement('p');
        none.className = 'text-gray-400 text-sm';
        none.textContent = qzListLoadError
            ? 'テスト一覧の読み込みに失敗しました。ページを再読み込みしてください。'
            : 'テストはまだありません。先生がテストを作ると、ここに表示されます。';
        wrap.appendChild(none);
        return;
    }
    qzQuizzes.forEach(quiz => {
        const my = qzMyAnswers[quiz.id];
        const total = Array.isArray(quiz.questions) ? quiz.questions.length : 0;
        const card = document.createElement('div');
        card.className = 'border border-gray-200 rounded-lg p-3 flex flex-wrap items-center gap-2';
        const title = document.createElement('span');
        title.className = 'font-bold text-gray-800';
        title.textContent = quiz.title || '(タイトルなし)';
        card.appendChild(title);
        if (qzClasses.length > 1) {
            const cls = document.createElement('span');
            cls.className = 'text-xs text-gray-400';
            cls.textContent = qzClassName(quiz.classId);
            card.appendChild(cls);
        }
        card.appendChild(qzStatusBadge(quiz));
        if (quiz.resultsPublished) {
            const pub = document.createElement('span');
            pub.className = 'text-xs bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded-full';
            pub.textContent = '結果公開済み';
            card.appendChild(pub);
        }
        const spacer = document.createElement('span');
        spacer.className = 'flex-grow';
        card.appendChild(spacer);

        if (my) {
            const state = document.createElement('span');
            state.className = 'text-xs bg-green-100 text-green-700 px-2 py-0.5 rounded-full';
            state.textContent = '回答済み';
            card.appendChild(state);
            const myScore = qzMyScores[quiz.id];
            if (quiz.resultsPublished && myScore && myScore.score != null) {
                const score = document.createElement('span');
                score.className = 'text-sm font-bold text-indigo-700';
                score.textContent = myScore.score + ' / ' + total + ' 点';
                card.appendChild(score);
                const reviewBtn = document.createElement('button');
                reviewBtn.type = 'button';
                reviewBtn.className = 'gb-btn gb-btn-sm';
                reviewBtn.textContent = '見直し';
                reviewBtn.addEventListener('click', () => qzOpenReview(quiz.id));
                card.appendChild(reviewBtn);
            } else if (quiz.resultsPublished) {
                // 結果自体は公開済みで、この生徒の採点結果が無い (未採点) 状態
                const wait = document.createElement('span');
                wait.className = 'text-xs text-gray-400';
                wait.textContent = '採点結果がまだありません';
                card.appendChild(wait);
                const reviewBtn = document.createElement('button');
                reviewBtn.type = 'button';
                reviewBtn.className = 'gb-btn gb-btn-sm';
                reviewBtn.textContent = '見直し';
                reviewBtn.addEventListener('click', () => qzOpenReview(quiz.id));
                card.appendChild(reviewBtn);
            } else {
                const wait = document.createElement('span');
                wait.className = 'text-xs text-gray-400';
                wait.textContent = '結果は公開後に見られます';
                card.appendChild(wait);
            }
        } else if (quiz.status === 'open' && !quiz.resultsPublished) {
            const draft = qzReadLocalDraft(qzAnswerDraftKey(quiz.id));
            if (draft && Array.isArray(draft.answers) && draft.answers.some(a => a !== null && a !== undefined)) {
                const badge = document.createElement('span');
                badge.className = 'text-xs bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full';
                badge.textContent = '回答途中（端末に保存済み）';
                card.appendChild(badge);
            }
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700';
            btn.textContent = (draft && Array.isArray(draft.answers) && draft.answers.some(a => a !== null && a !== undefined)) ? '続きから回答する' : '回答する';
            btn.addEventListener('click', () => qzOpenTake(quiz.id));
            card.appendChild(btn);
        } else if (quiz.resultsPublished) {
            // 結果公開済みのテストには回答できない (正解を見た後の回答を防ぐ)
            const closed = document.createElement('span');
            closed.className = 'text-xs text-gray-400';
            closed.textContent = '結果公開済みのため回答できません（未回答）';
            card.appendChild(closed);
        } else {
            const closed = document.createElement('span');
            closed.className = 'text-xs text-gray-400';
            closed.textContent = '締め切りました（未回答）';
            card.appendChild(closed);
        }
        wrap.appendChild(card);
    });
}

// 回答画面の現在選択 (未回答は null)
function qzCollectTakeAnswers() {
    if (!qzTaking) return [];
    const total = Array.isArray(qzTaking.questions) ? qzTaking.questions.length : 0;
    const answers = [];
    for (let qi = 0; qi < total; qi++) {
        const checked = document.querySelector('input[name="qz-take-' + qi + '"]:checked');
        answers.push(checked ? parseInt(checked.value, 10) : null);
    }
    return answers;
}
function qzSaveTakeDraft() {
    if (!qzTaking) return;
    const answers = qzCollectTakeAnswers();
    const key = qzAnswerDraftKey(qzTaking.id);
    const note = document.getElementById('qz-take-autosave');
    if (!answers.some(a => a !== null)) {
        qzRemoveLocalDraft(key);
        if (note) note.textContent = '';
        return;
    }
    const savedAt = Date.now();
    const ok = qzWriteLocalDraft(key, { answers: answers, savedAt: savedAt });
    if (note) note.textContent = ok
        ? '回答をこの端末に暗号化して自動保存しました（' + qzFmtTime(savedAt) + '）。送信するまで先生には見えません。'
        : '自動保存できませんでした。この画面を離れると回答が消えます。';
}
function qzRenderTakeProgress() {
    if (!qzTaking) return;
    const answers = qzCollectTakeAnswers();
    const done = answers.filter(a => a !== null).length;
    const total = answers.length;
    const label = document.getElementById('qz-take-progress');
    if (label) label.textContent = '回答済み ' + done + ' / ' + total + ' 問' + (done < total ? '（残り ' + (total - done) + ' 問）' : '（全問回答済み）');
    const bar = document.getElementById('qz-take-progress-bar');
    if (bar) bar.style.width = (total ? Math.round(done / total * 100) : 0) + '%';
    // 未回答の問題ブロックを薄く目立たせる
    document.querySelectorAll('#qz-take-body .qz-take-block').forEach((block, qi) => {
        block.style.borderColor = answers[qi] === null ? '#fcd34d' : '';
    });
}

async function qzOpenTake(quizId) {
    const quiz = qzQuizzes.find(q => q.id === quizId);
    if (!quiz || qzMyAnswers[quizId]) return;
    // 一覧表示後に公開・締め切りされた場合に備え、ここでも確認する
    if (quiz.resultsPublished) {
        await showDialog('このテストは結果が公開済みのため、回答できません。');
        await qzLoadStudentData();
        return;
    }
    if (quiz.status !== 'open') {
        await showDialog('このテストは受付が終了しています。');
        await qzLoadStudentData();
        return;
    }
    qzTaking = quiz;
    document.getElementById('qz-take-title').textContent = quiz.title || '(タイトルなし)';
    const body = document.getElementById('qz-take-body');
    body.innerHTML = '';
    (Array.isArray(quiz.questions) ? quiz.questions : []).forEach((q, qi) => {
        const block = document.createElement('div');
        block.className = 'qz-take-block border border-gray-100 rounded-lg p-3 bg-gray-50';
        const title = document.createElement('p');
        title.className = 'font-bold text-sm text-gray-800 mb-2';
        title.textContent = '問題 ' + (qi + 1) + ': ' + (q.text || '');
        block.appendChild(title);
        (q.choices || []).forEach((choice, ci) => {
            const label = document.createElement('label');
            label.className = 'flex items-center gap-2 text-sm px-2 py-1 rounded hover:bg-white cursor-pointer';
            const radio = document.createElement('input');
            radio.type = 'radio';
            radio.name = 'qz-take-' + qi;
            radio.value = String(ci);
            const span = document.createElement('span');
            span.textContent = (ci + 1) + '. ' + choice;
            label.appendChild(radio);
            label.appendChild(span);
            block.appendChild(label);
        });
        body.appendChild(block);
    });
    // 端末内の自動保存があれば復元する
    const draft = qzReadLocalDraft(qzAnswerDraftKey(quiz.id));
    let restored = false;
    if (draft && Array.isArray(draft.answers)) {
        draft.answers.forEach((a, qi) => {
            if (typeof a !== 'number') return;
            const radio = document.querySelector('input[name="qz-take-' + qi + '"][value="' + a + '"]');
            if (radio) { radio.checked = true; restored = true; }
        });
    }
    const note = document.getElementById('qz-take-autosave');
    if (note) note.textContent = restored
        ? 'この端末に自動保存されていた回答を復元しました' + (draft.savedAt ? '（' + qzFmtTime(draft.savedAt) + ' 保存）' : '') + '。'
        : '';
    qzRenderTakeProgress();
    document.getElementById('qz-student-list-section').classList.add('hidden');
    document.getElementById('qz-review').classList.add('hidden');
    document.getElementById('qz-take').classList.remove('hidden');
    document.getElementById('qz-take').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function qzCloseTake() {
    qzTaking = null;
    document.getElementById('qz-take').classList.add('hidden');
    document.getElementById('qz-student-list-section').classList.remove('hidden');
    qzRenderStudentList(); // 「回答途中」バッジを最新にする
}

// 一覧へ戻るボタン用: 回答途中なら確認する (自動保存は端末に残る)
async function qzRequestCloseTake() {
    qzSaveTakeDraft();
    const answered = qzCollectTakeAnswers().filter(a => a !== null).length;
    if (answered > 0 && !await showConfirm('回答途中の内容はこの端末に暗号化して自動保存されています。テスト一覧へ戻りますか？')) return;
    qzCloseTake();
}

async function qzSubmitAnswers() {
    const btn = document.getElementById('qz-submit-btn');
    if (!qzBeginBusy('submit', btn)) return;
    try {
        const quiz = qzTaking;
        if (!quiz) return;
        // 結果公開済みのテストには回答できない (正解を見た後の回答を防ぐ)
        if (quiz.resultsPublished) {
            await showDialog('このテストは結果が公開済みのため、回答できません。');
            qzCloseTake();
            await qzLoadStudentData();
            return;
        }
        const collected = qzCollectTakeAnswers();
        const unanswered = collected.map((a, qi) => a === null ? qi + 1 : null).filter(Boolean);
        if (unanswered.length) {
            qzSaveTakeDraft();
            await showDialog('未回答の問題があります: 問題 ' + unanswered.join('、') + '\nすべて回答してから送信してください。');
            const block = document.querySelectorAll('#qz-take-body .qz-take-block')[unanswered[0] - 1];
            if (block) {
                block.scrollIntoView({ behavior: 'smooth', block: 'center' });
                block.style.outline = '3px solid #f87171';
                setTimeout(() => { block.style.outline = ''; }, 2000);
            }
            return;
        }
        const answers = collected;
        if (!await showConfirm('回答を送信しますか？送信は1回だけで、あとから変更できません。', { danger: true, okText: '回答を送信する' })) return;
        try {
            // 二重送信の最終確認 (受付状態・結果公開も合わせて再確認する)
            const quizDoc = await db.collection('quizzes').doc(quiz.id).get();
            if (!quizDoc.exists || quizDoc.data().status !== 'open' || quizDoc.data().resultsPublished) {
                await showDialog(quizDoc.exists && quizDoc.data().resultsPublished
                    ? 'このテストは結果が公開済みのため、回答できません。'
                    : 'このテストは受付が終了しています。');
                qzCloseTake();
                await qzLoadStudentData();
                return;
            }
            const dup = await db.collection('quizAnswers')
                .where('quizId', '==', quiz.id)
                .where('studentId', '==', qzUser.uid)
                .limit(1).get();
            if (!dup.empty) {
                qzRemoveLocalDraft(qzAnswerDraftKey(quiz.id));
                await showDialog('すでに回答済みです。');
                qzCloseTake();
                await qzLoadStudentData();
                return;
            }
            const cls = qzClasses.find(c => c.id === quiz.classId);
            const ref = await db.collection('quizAnswers').add({
                quizId: quiz.id,
                classId: quiz.classId,
                schoolId: quiz.schoolId || (cls && cls.schoolId) || qzProfile.schoolId || null,
                tenantId: quiz.tenantId || (cls && cls.tenantId) || qzProfile.tenantId || null,
                studentId: qzUser.uid,
                studentName: qzProfile.name || '',
                answers: answers,
                createdAt: firebase.firestore.FieldValue.serverTimestamp()
            });
            qzMyAnswers[quiz.id] = { id: ref.id, quizId: quiz.id, answers: answers };
            qzRemoveLocalDraft(qzAnswerDraftKey(quiz.id)); // 送信できたら自動保存は消す
            qzCloseTake();
            qzRenderStudentList();
            await showDialog('回答を送信しました');
        } catch (e) {
            console.error(e);
            if (e && e.code === 'permission-denied') {
                await showDialog('このテストが見つかりませんでした。削除されたか、受付が終了した可能性があります。一覧を再読み込みします。');
                qzCloseTake();
                await qzLoadStudentData();
            } else {
                await qzShowError('送信', e);
            }
        }
    } finally {
        qzEndBusy('submit', btn);
    }
}

function qzOpenReview(quizId) {
    const quiz = qzQuizzes.find(q => q.id === quizId);
    const my = qzMyAnswers[quizId];
    if (!quiz || !my || !quiz.resultsPublished) return;
    document.getElementById('qz-review-title').textContent = quiz.title || '(タイトルなし)';
    const body = document.getElementById('qz-review-body');
    body.innerHTML = '';
    const total = Array.isArray(quiz.questions) ? quiz.questions.length : 0;
    const myScore = qzMyScores[quizId];
    if (myScore && myScore.score != null) {
        const score = document.createElement('p');
        score.className = 'text-lg font-bold text-indigo-700';
        score.textContent = 'あなたの点数: ' + myScore.score + ' / ' + total + ' 点';
        body.appendChild(score);
    } else {
        const note = document.createElement('p');
        note.className = 'text-sm text-gray-400';
        // 結果自体は公開済みで、この生徒の採点結果が無い (未採点) 状態
        note.textContent = 'あなたの採点結果はまだありません。先生が採点すると点数が表示されます。';
        body.appendChild(note);
    }
    const correct = Array.isArray(quiz.publishedAnswers) ? quiz.publishedAnswers : null;
    if (!correct) {
        const note = document.createElement('p');
        note.className = 'text-sm text-gray-400';
        note.textContent = '正解データが公開されていないため、自分の回答だけを表示します。';
        body.appendChild(note);
    }
    (Array.isArray(quiz.questions) ? quiz.questions : []).forEach((q, qi) => {
        body.appendChild(qzReviewQuestion(q, qi, my.answers ? my.answers[qi] : null, correct ? correct[qi] : null, !!correct));
    });
    document.getElementById('qz-student-list-section').classList.add('hidden');
    document.getElementById('qz-take').classList.add('hidden');
    document.getElementById('qz-review').classList.remove('hidden');
    document.getElementById('qz-review').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function qzCloseReview() {
    document.getElementById('qz-review').classList.add('hidden');
    document.getElementById('qz-student-list-section').classList.remove('hidden');
}
