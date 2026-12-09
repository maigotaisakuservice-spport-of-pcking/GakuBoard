// js/auth.js
//
// ============================================================
// バッチA2（2026-12-03）での変更点
// 1. 招待フロー（Firestore ルール v3 前提。whitelist 文書ID = メールアドレス）:
//    - メール+パスワードの新規登録（handleRegister）を追加。アカウント作成「前」に
//      whitelist/{email} を get して招待を確認し、無ければアカウントを作らない。
//    - 招待があればプロフィール（users/{uid}）を招待と完全一致する内容で作成し、
//      招待文書を削除（消費）してからロール別ダッシュボードへ遷移する。
//    - Google / Microsoft ログインでプロフィールが無い場合は招待を確認し、
//      招待が無ければ auth.currentUser.delete() でアカウント自体を削除する。
//    - 従来 redirectBasedOnRole 内にあった「クエリで whitelist を探す」処理は廃止し、
//      文書ID = メールアドレスの get に置き換えた（ルールはクエリ照合できないため）。
// 2. ログイン UX:
//    - Firebase のエラーコードを日本語メッセージに変換する表を追加。
//    - 処理中は対象ボタンを無効化し「処理中…」と表示する。
//    - パスワード再設定（handlePasswordReset、sendPasswordResetEmail）を追加。
//    - 登録・ログインの入力チェック（メール形式、パスワード6文字以上、名前必須）を追加。
// 3. hCaptcha（login.html 側）:
//    - ロボット認証のトークンが無い間は認証系ボタンを押せない。
//    - これはクライアント側の抑止であり、トークンのサーバ側検証は未実装（将来課題）。
//      本格検証にはサーバ（Functions 等）が必要。
// 4. ログアウト時（handleLogout）に Firestore のローカルキャッシュを消去する
//    （共有端末対策: terminate() → clearPersistence() → signOut の順。
//     消去に失敗してもログアウト自体は止めない）。
// 5. 既存ユーザーの通常ログインとロール別リダイレクト先は従来通り。
// 6. 保護者アカウントの廃止（2026-12-09、ユーザー決定）: 第4波で追加した保護者
//    (role 'parent') 対応を撤去した。保護者の招待が残っていてもプロフィールは
//    作成せず、既存の保護者アカウントでログインした場合は終了の案内を表示して
//    サインアウトする。保護者は生徒のアカウントから子どもの情報を見る運用に変更。
// ============================================================

// ------------------------------------------------------------
// エラーメッセージ（日本語化）
// ------------------------------------------------------------
var AUTH_ERROR_MESSAGES_JA = {
    'auth/invalid-email': 'メールアドレスの形式が正しくありません。',
    'auth/user-disabled': 'このアカウントは無効化されています。管理者にお問い合わせください。',
    'auth/user-not-found': 'このメールアドレスのアカウントは見つかりませんでした。',
    'auth/wrong-password': 'パスワードが間違っています。',
    'auth/invalid-credential': 'メールアドレスまたはパスワードが間違っています。',
    'auth/invalid-login-credentials': 'メールアドレスまたはパスワードが間違っています。',
    'auth/email-already-in-use': 'このメールアドレスは既に登録されています。ログイン画面からログインしてください。',
    'auth/weak-password': 'パスワードが弱すぎます。6文字以上で設定してください。',
    'auth/operation-not-allowed': 'このログイン方法は現在有効になっていません。管理者にお問い合わせください。',
    'auth/too-many-requests': '試行回数が多すぎます。しばらく時間をおいてから再度お試しください。',
    'auth/network-request-failed': 'ネットワークに接続できませんでした。通信環境を確認して再度お試しください。',
    'auth/popup-closed-by-user': 'ログイン画面が閉じられました。もう一度お試しください。',
    'auth/cancelled-popup-request': 'ログイン処理がキャンセルされました。もう一度お試しください。',
    'auth/popup-blocked': 'ポップアップがブロックされました。ブラウザのポップアップ許可設定を確認してください。',
    'auth/account-exists-with-different-credential': 'このメールアドレスは別のログイン方法で登録されています。',
    'auth/credential-already-in-use': 'この認証情報は既に別のアカウントで使われています。',
    'auth/requires-recent-login': '安全のため、再ログインが必要です。一度ログアウトしてから再度お試しください。',
    'auth/expired-action-code': 'リンクの有効期限が切れています。再度お手続きください。',
    'auth/invalid-action-code': 'リンクが無効です。再度お手続きください。',
    'auth/missing-email': 'メールアドレスを入力してください。',
    'auth/unauthorized-domain': 'このドメインからのログインは許可されていません。管理者にお問い合わせください。',
    'auth/timeout': '処理がタイムアウトしました。通信環境を確認して再度お試しください。',
    'auth/internal-error': 'サーバー内部でエラーが発生しました。時間をおいて再度お試しください。'
};

function authErrorMessageJa(error) {
    if (error && error.code && AUTH_ERROR_MESSAGES_JA[error.code]) {
        return AUTH_ERROR_MESSAGES_JA[error.code];
    }
    var codeText = (error && error.code) ? '（' + error.code + '）' : '';
    return 'エラーが発生しました。時間をおいて再度お試しください。' + codeText;
}

// ------------------------------------------------------------
// 画面表示ヘルパー（login.html 以外の画面でも auth.js が読み込まれるため、
// 要素が無い場合は alert にフォールバックする）
// ------------------------------------------------------------
function showAuthError(message) {
    var errorDiv = document.getElementById('error-message');
    if (errorDiv) {
        errorDiv.textContent = message;
        errorDiv.classList.remove('hidden');
    } else {
        alert(message);
    }
}

function hideAuthError() {
    var errorDiv = document.getElementById('error-message');
    if (errorDiv) {
        errorDiv.classList.add('hidden');
        errorDiv.textContent = '';
    }
}

function showAuthInfo(message) {
    var infoDiv = document.getElementById('info-message');
    if (infoDiv) {
        infoDiv.textContent = message;
        infoDiv.classList.remove('hidden');
    } else {
        alert(message);
    }
}

function hideAuthInfo() {
    var infoDiv = document.getElementById('info-message');
    if (infoDiv) {
        infoDiv.classList.add('hidden');
        infoDiv.textContent = '';
    }
}

// ------------------------------------------------------------
// 処理中表示（ボタン無効化）
// ------------------------------------------------------------
function setAuthBusy(button, busy) {
    if (!button) return;
    if (busy) {
        if (!button.dataset.originalText) {
            button.dataset.originalText = button.textContent;
        }
        button.disabled = true;
        button.textContent = '処理中…';
    } else {
        button.disabled = false;
        if (button.dataset.originalText) {
            button.textContent = button.dataset.originalText;
        }
        // hCaptcha 未完了なら、認証系ボタンは再度ゲートで閉じる
        refreshCaptchaGate();
    }
}

// ------------------------------------------------------------
// hCaptcha（login.html 専用。ダッシュボード等の画面では要素が無いので何もしない）
// ------------------------------------------------------------
var _captchaVerified = false;

function onCaptchaVerified(token) {
    _captchaVerified = !!token;
    refreshCaptchaGate();
}

function onCaptchaExpired() {
    _captchaVerified = false;
    refreshCaptchaGate();
}

// トークンが無い間は、data-captcha-gate が付いたボタンを押せないようにする
function refreshCaptchaGate() {
    var buttons = document.querySelectorAll('[data-captcha-gate]');
    for (var i = 0; i < buttons.length; i++) {
        // 処理中表示のボタンは setAuthBusy 側で管理するのでここでは触らない
        if (buttons[i].textContent === '処理中…') continue;
        buttons[i].disabled = !_captchaVerified;
    }
}

function hasCaptchaToken() {
    // ウィジェット自体が無い画面（ダッシュボード等）ではゲートしない
    if (!document.querySelector('.h-captcha')) return true;
    if (typeof hcaptcha === 'undefined') return false;
    try {
        return !!hcaptcha.getResponse();
    } catch (e) {
        return _captchaVerified;
    }
}

function resetCaptcha() {
    _captchaVerified = false;
    if (typeof hcaptcha !== 'undefined') {
        try { hcaptcha.reset(); } catch (e) { /* ウィジェットが無い画面では無視 */ }
    }
    refreshCaptchaGate();
}

function checkCaptchaOrWarn() {
    if (hasCaptchaToken()) return true;
    showAuthError('ロボット認証（hCaptcha）を完了してください。');
    return false;
}

// ------------------------------------------------------------
// 入力チェック
// ------------------------------------------------------------
function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// ------------------------------------------------------------
// 招待（whitelist）まわり
// ------------------------------------------------------------
var NOT_INVITED_MESSAGE = '招待されていません。管理者に招待を依頼してください。';

// 利用停止 (users/{uid}.suspended === true) の共通メッセージ。
// CSV 一括処理 (状態 2) などで管理者が付け外しする。
var SUSPENDED_MESSAGE = 'このアカウントは利用停止中です。学校の管理者に連絡してください。';

// 保護者アカウント廃止（2026-12-09）の案内文
var PARENT_ACCOUNT_CLOSED_MESSAGE = '保護者アカウントは終了しました。お子さんのアカウントからご覧ください。';

// 招待文書（whitelist/{email}）を取得する。無ければ null。
async function fetchInvite(email) {
    if (!email) return null;
    var inviteDoc = await db.collection('whitelist').doc(email).get();
    if (!inviteDoc.exists) return null;
    return inviteDoc.data();
}

// 招待内容と完全一致するプロフィール文書データを作る
function buildProfileData(user, invite, name) {
    var profile = {
        email: user.email,
        role: invite.role,
        name: name || user.displayName || 'No Name',
        tenantId: (invite.tenantId !== undefined ? invite.tenantId : null),
        schoolId: (invite.schoolId !== undefined ? invite.schoolId : null),
        affiliations: [{
            schoolId: (invite.schoolId !== undefined ? invite.schoolId : null),
            classId: (invite.classId !== undefined ? invite.classId : null),
            role: invite.role
        }],
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    // ルール v3: 招待に classId がある場合、プロフィールにも一致する classId が必須
    if (invite.classId !== undefined) {
        profile.classId = invite.classId;
    }
    // 注: 保護者 (role 'parent') の招待は廃止済みのため、ここでは扱わない。
    // 呼び出し側 (handleRegister / redirectBasedOnRole) で事前に弾いている。
    return profile;
}

// プロフィールを作成し、招待を消費（削除）する
async function createProfileFromInvite(user, invite, name) {
    var profile = buildProfileData(user, invite, name);
    await db.collection('users').doc(user.uid).set(profile);
    try {
        await db.collection('whitelist').doc(user.email).delete();
    } catch (e) {
        // 招待の消費に失敗してもプロフィール作成自体は完了しているので進める
        console.warn('Failed to consume invite:', e);
    }
}

// ------------------------------------------------------------
// Login with Email/Password（既存ユーザー用）
// ------------------------------------------------------------
async function handleLogin() {
    var emailInput = document.getElementById('email');
    var passwordInput = document.getElementById('password');
    var button = document.getElementById('login-btn');
    var email = emailInput ? emailInput.value.trim() : '';
    var password = passwordInput ? passwordInput.value : '';

    hideAuthError();
    hideAuthInfo();

    if (!isValidEmail(email)) {
        showAuthError('メールアドレスの形式が正しくありません。');
        return;
    }
    if (!password) {
        showAuthError('パスワードを入力してください。');
        return;
    }
    if (!checkCaptchaOrWarn()) return;

    try {
        setAuthBusy(button, true);
        await auth.signInWithEmailAndPassword(email, password);
        await redirectBasedOnRole(false);
    } catch (error) {
        console.error("Login failed:", error);
        showAuthError('ログインに失敗しました: ' + authErrorMessageJa(error));
        resetCaptcha();
    } finally {
        setAuthBusy(button, false);
    }
}

// ------------------------------------------------------------
// 新規登録（メール+パスワード、招待必須）
// ------------------------------------------------------------
async function handleRegister() {
    var nameInput = document.getElementById('reg-name');
    var emailInput = document.getElementById('reg-email');
    var passwordInput = document.getElementById('reg-password');
    var button = document.getElementById('register-btn');
    var name = nameInput ? nameInput.value.trim() : '';
    var email = emailInput ? emailInput.value.trim() : '';
    var password = passwordInput ? passwordInput.value : '';

    hideAuthError();
    hideAuthInfo();

    if (!name) {
        showAuthError('名前を入力してください。');
        return;
    }
    if (!isValidEmail(email)) {
        showAuthError('メールアドレスの形式が正しくありません。');
        return;
    }
    if (!password || password.length < 6) {
        showAuthError('パスワードは6文字以上で入力してください。');
        return;
    }
    if (!checkCaptchaOrWarn()) return;

    var createdUser = null;
    var profileCreated = false;
    try {
        setAuthBusy(button, true);

        // 1. アカウント作成「前」に招待を確認する（招待が無ければアカウントを作らない）
        var invite = await fetchInvite(email);
        if (!invite) {
            showAuthError(NOT_INVITED_MESSAGE);
            resetCaptcha();
            return;
        }
        // 保護者アカウントは廃止済み。保護者の招待が残っていても登録は受け付けない。
        if (invite.role === 'parent') {
            showAuthError(PARENT_ACCOUNT_CLOSED_MESSAGE);
            resetCaptcha();
            return;
        }

        // 2. アカウント作成
        var credential = await auth.createUserWithEmailAndPassword(email, password);
        createdUser = credential.user;

        // 3. プロフィールを招待と完全一致する内容で作成し、招待を消費する
        await createProfileFromInvite(createdUser, invite, name);
        profileCreated = true;

        // 4. ロール別ダッシュボードへ
        await redirectBasedOnRole(false);
    } catch (error) {
        console.error("Registration failed:", error);
        // アカウントだけ作れてプロフィールが作れなかった場合は、孤立アカウントを残さないよう削除を試みる
        if (createdUser && !profileCreated) {
            try { await createdUser.delete(); } catch (e) { console.warn('Failed to delete orphan account:', e); }
            try { await auth.signOut(); } catch (e) { /* 無視 */ }
        }
        showAuthError('登録に失敗しました: ' + authErrorMessageJa(error));
        resetCaptcha();
    } finally {
        setAuthBusy(button, false);
    }
}

// ------------------------------------------------------------
// Login with Google / Microsoft（共通処理）
// ------------------------------------------------------------
async function handleOAuthLogin(provider, providerLabel, button) {
    hideAuthError();
    hideAuthInfo();
    if (!checkCaptchaOrWarn()) return;

    try {
        setAuthBusy(button, true);
        await auth.signInWithPopup(provider);
        // プロフィールが無い場合は招待を確認する。招待が無ければアカウント自体を削除する。
        await redirectBasedOnRole(true);
    } catch (error) {
        console.error(providerLabel + " Login failed:", error);
        showAuthError(providerLabel + 'ログインに失敗しました: ' + authErrorMessageJa(error));
        resetCaptcha();
    } finally {
        setAuthBusy(button, false);
    }
}

// Login with Google
async function handleGoogleLogin() {
    var provider = new firebase.auth.GoogleAuthProvider();
    await handleOAuthLogin(provider, 'Google', document.getElementById('google-btn'));
}

// Login with Microsoft
async function handleMicrosoftLogin() {
    var provider = new firebase.auth.OAuthProvider('microsoft.com');
    await handleOAuthLogin(provider, 'Microsoft', document.getElementById('microsoft-btn'));
}

// ------------------------------------------------------------
// パスワード再設定
// ------------------------------------------------------------
async function handlePasswordReset() {
    var emailInput = document.getElementById('reset-email');
    var loginEmailInput = document.getElementById('email');
    var button = document.getElementById('reset-btn');
    var email = emailInput ? emailInput.value.trim() : '';
    if (!email && loginEmailInput) {
        email = loginEmailInput.value.trim();
        if (emailInput) emailInput.value = email;
    }

    hideAuthError();
    hideAuthInfo();

    if (!isValidEmail(email)) {
        showAuthError('パスワード再設定用のメールアドレスの形式が正しくありません。');
        return;
    }

    try {
        setAuthBusy(button, true);
        await auth.sendPasswordResetEmail(email);
        showAuthInfo('パスワード再設定用のメールを送信しました。メール内のリンクから新しいパスワードを設定してください。');
    } catch (error) {
        console.error("Password reset failed:", error);
        showAuthError('パスワード再設定メールの送信に失敗しました: ' + authErrorMessageJa(error));
    } finally {
        setAuthBusy(button, false);
    }
}

// ------------------------------------------------------------
// Redirect logic
// deleteUninvited: プロフィールが無く招待も無い場合に、アカウント自体を削除するか
// （Google / Microsoft の初回サインイン時のみ true。それ以外は従来通りサインアウトのみ）
// ------------------------------------------------------------
async function redirectBasedOnRole(deleteUninvited) {
    const user = auth.currentUser;
    if (!user) return;

    try {
        // Fetch user profile from Firestore
        let userDoc = await db.collection('users').doc(user.uid).get();

        if (!userDoc.exists) {

            // 招待は文書ID = メールアドレスで get する（ルール v3 前提）
            const invite = await fetchInvite(user.email);

            if (invite && invite.role === 'parent') {
                // 保護者アカウントは廃止済み。招待が残っていてもプロフィールは作成しない。
                if (deleteUninvited) {
                    try {
                        await user.delete();
                    } catch (e) {
                        console.warn('Failed to delete parent-invited account:', e);
                        await auth.signOut();
                    }
                } else {
                    await auth.signOut();
                }
                showAuthError(PARENT_ACCOUNT_CLOSED_MESSAGE);
                return;
            }

            if (invite) {
                await createProfileFromInvite(user, invite, user.displayName);

                // Re-fetch to confirm
                userDoc = await db.collection('users').doc(user.uid).get();
            } else {
                if (deleteUninvited) {
                    // 招待されていないアカウントは残さない（作成直後なので本人の操作として削除できる）
                    try {
                        await user.delete();
                    } catch (e) {
                        console.warn('Failed to delete uninvited account:', e);
                        await auth.signOut();
                    }
                } else {
                    await auth.signOut();
                }
                showAuthError(NOT_INVITED_MESSAGE);
                return;
            }
        }

        const userData = userDoc.data();

        // 利用停止中のアカウントは、役割を問わずここで止める
        if (userData.suspended === true) {
            try { await auth.signOut(); } catch (e) { /* メッセージ表示は続ける */ }
            showAuthError(SUSPENDED_MESSAGE);
            return;
        }

        const role = userData.role;

        switch (role) {
            case 'super_admin':
                window.location.href = 'super-admin.html';
                break;
            case 'tenant_admin':
                window.location.href = 'tenant-admin.html';
                break;
            case 'school_admin':
                window.location.href = 'school-admin.html';
                break;
            case 'teacher':
                window.location.href = 'teacher-dashboard.html';
                break;
            case 'student':
                window.location.href = 'student-dashboard.html';
                break;
            case 'parent':
                // 保護者アカウントは 2026-12-09 に廃止した。保護者ホームへは遷移せず、
                // 終了の案内を表示してサインアウトする。
                await auth.signOut();
                showAuthError(PARENT_ACCOUNT_CLOSED_MESSAGE);
                break;
            default:
                console.error("Unknown role:", role);
                showAuthError('不明なロールです。管理者にお問い合わせください。');
        }

    } catch (error) {
        console.error("Error fetching user profile:", error);
        showAuthError('プロフィール情報の取得に失敗しました: ' + authErrorMessageJa(error));
    }
}

// ------------------------------------------------------------
// Logout function (to be used in dashboards)
// 共有端末対策: Firestore のローカルキャッシュ（オフライン永続化）を消してからサインアウトする。
// 消去に失敗してもログアウト自体は止めない。
// ------------------------------------------------------------
async function handleLogout() {
    // GAKU-Talk のキャッシュ (gakutalk:<種別>:<uid>) も消す。先読み・本体の
    // キャッシュは localStorage にも保存されるため、両ストレージ分を消去する。
    // キーは uid 付きのため他ユーザーのデータは混ざらないが、共有端末対策として明示的に消去する。
    // なお 'gakutalk:recentEmojis' (よく使う絵文字) はキャッシュではないため消さない。
    const gtCacheKinds = ['profile', 'groups', 'unread'];
    const isGtCacheKey = k => gtCacheKinds.some(kind => k.indexOf('gakutalk:' + kind + ':') === 0);
    try {
        Object.keys(sessionStorage).forEach(k => { if (isGtCacheKey(k)) sessionStorage.removeItem(k); });
    } catch (e) { /* 無視 */ }
    try {
        Object.keys(localStorage).forEach(k => { if (isGtCacheKey(k)) localStorage.removeItem(k); });
    } catch (e) { /* 無視 */ }

    try {
        if (window.db) {
            try {
                await db.terminate();
                if (typeof db.clearPersistence === 'function') {
                    await db.clearPersistence();
                } else if (typeof firebase !== 'undefined' && firebase.firestore && typeof firebase.firestore().clearPersistence === 'function') {
                    await firebase.firestore().clearPersistence();
                }
            } catch (e) {
                console.warn('Failed to clear Firestore local cache on logout:', e);
            }
        }
    } catch (e) {
        console.warn('Logout cache-clear step failed:', e);
    }

    try {
        await auth.signOut();
    } catch (error) {
        console.error("Logout failed:", error);
    }
    window.location.href = 'login.html';
}

// ------------------------------------------------------------
// 利用停止 (suspended) の共通ブロック（全画面）
// auth.js を読み込む全画面で、サインイン中のプロフィールに
// suspended === true が付いていたら、メッセージを表示してサインアウトし
// ログイン画面へ戻す。判定はこの 1 か所に集約する（各ダッシュボード側の
// 個別チェックは不要）。ログイン画面自体は redirectBasedOnRole 側で判定する
// ため、ここでは対象外にする。
// ------------------------------------------------------------
(function () {
    if (typeof window === 'undefined' || !window.__firebaseReady || typeof window.__firebaseReady.then !== 'function') return;
    if (/login\.html$/.test(window.location.pathname)) return;
    window.__firebaseReady.then(function () {
        if (typeof auth === 'undefined' || typeof db === 'undefined') return;
        auth.onAuthStateChanged(async function (user) {
            if (!user) return;
            try {
                var doc = await db.collection('users').doc(user.uid).get();
                if (doc.exists && doc.data().suspended === true) {
                    alert(SUSPENDED_MESSAGE);
                    try { await auth.signOut(); } catch (e) { /* 遷移は続ける */ }
                    window.location.href = 'login.html';
                }
            } catch (e) {
                // 判定に失敗しても画面は止めない（通信復旧後の再読み込みで再判定される）
                console.warn('suspended check failed:', e);
            }
        });
    }).catch(function () { /* 初期化失敗時の表示は firebase-ready 側に任せる */ });
})();
