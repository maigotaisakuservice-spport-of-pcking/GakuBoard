// js/auth.js
//
// ============================================================
// バッチA2（2026-12-03）での変更点
// 1. 招待フロー（Firestore ルール v3 前提。whitelist 文書ID = メールアドレス）:
//    - メール+パスワードの新規登録（handleRegister）を追加。アカウント作成後、
//      確認メールを送ってサインアウトする。招待 (whitelist/{email}) の確認は
//      ルール上メール確認済みでないと get 自体が権限エラーになるため、
//      確認後のログイン時 (redirectBasedOnRole) に行う。招待が無ければ
//      その時点で案内してサインアウトする（プロフィール無しアカウントは
//      定期パトロールが掃除する）。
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
//    - Bot 対策のため、最初は表示しない。メール/パスワード認証に3回連続で
//      失敗したら表示し、以降はロボット認証の完了が必須になる（2026-12-10、
//      ユーザー指示）。失敗回数は localStorage に保持し、成功でリセットする。
//    - これはクライアント側の抑止であり、トークンのサーバ側検証は未実装（将来課題）。
//      本格検証にはサーバ（Functions 等）が必要。
// 4. ログアウト時（handleLogout）に端末内の利用者データを消去する
//    （共有端末対策: signOut 成功後に Firestore キャッシュ・GAKU-Talk キャッシュ・
//     下書き・ホワイトボード IndexedDB 等を消去してから遷移する。
//     signOut に失敗した場合は遷移せずエラーを表示する）。
//    強制サインアウト（利用停止・緊急ロックアウト・保護者・招待なし等）も
//    同じ共通消去（forceSignOutWithCleanup）を通す。
// 5. 既存ユーザーの通常ログインとロール別リダイレクト先は従来通り。
// 6. 招待登録のメール確認（2026-12-13、ルール v3.18 H-4 対応）:
//    メール+パスワード登録は「アカウント作成→招待確認→確認メール送信」で止め、
//    プロフィール作成はメール確認後のログイン時（redirectBasedOnRole）に行う。
//    未確認のままログインした場合は確認案内＋再送ボタンを表示し、プロフィール
//    作成は試みない（既にプロフィールがある既存ユーザーは従来どおり入れる）。
//    登録時に入力した名前は Auth の displayName に保存して確認後へ引き継ぐ。
//    Google / Microsoft は従来どおり（プロバイダ側で確認済みのため）。
// 7. 公開プロフィール（publicProfiles/{uid}）の同期: 会議参加者の氏名・先生
//    判定を生徒にも表示できるよう、氏名・role・schoolId のみを同校所属者が
//    読める文書へログイン時に同期する（users 文書全体は開かない）。
// 8. 保護者アカウントの廃止（2026-12-09、ユーザー決定）: 第4波で追加した保護者
//    (role 'parent') 対応を撤去した。保護者の招待が残っていてもプロフィールは
//    作成せず、既存の保護者アカウントでログインした場合は終了の案内を表示して
//    サインアウトする。保護者は生徒のアカウントから子どもの情報を見る運用に変更。
// 9. 認証処理の同時実行防止: ログイン/登録/Google/Microsoft/確認メール
//    再送/パスワード再設定は実行中フラグで排他し、全認証ボタンを無効化して
//    finally で復帰する（hCaptcha ゲートは復帰時に再適用）。
//    ログイン/登録/確認案内/再設定セクションは排他表示（login.html）。
// ============================================================

// ------------------------------------------------------------
// エラーメッセージ（日本語化）
// ------------------------------------------------------------
var AUTH_ERROR_MESSAGES_JA = {
    'auth/invalid-email': 'メールアドレスの形式が正しくありません。',
    'auth/user-disabled': 'このアカウントは緊急停止中です。学校の管理者にお問い合わせください。',
    'auth/user-not-found': 'このメールアドレスのアカウントは見つかりませんでした。入力を確認してください。初めての方は、招待を受けたメールアドレスで新規登録してください。',
    'auth/wrong-password': 'パスワードが間違っています。',
    'auth/invalid-credential': 'メールアドレスまたはパスワードが間違っています。',
    'auth/invalid-login-credentials': 'メールアドレスまたはパスワードが間違っています。',
    'auth/email-already-in-use': 'このメールアドレスは既に登録されています。ログイン画面からログインしてください。',
    'auth/weak-password': 'パスワードが弱すぎます。6文字以上で設定してください。',
    'auth/operation-not-allowed': 'このログイン方法は現在有効になっていません。学校から案内された方法でログインするか、学校の管理者にお問い合わせください。',
    'auth/too-many-requests': '試行回数が多すぎます。しばらく時間をおいてから再度お試しください。',
    'auth/network-request-failed': 'ネットワークに接続できませんでした。通信環境を確認して再度お試しください。',
    'auth/popup-closed-by-user': 'ログイン画面が閉じられました。もう一度お試しください。',
    'auth/cancelled-popup-request': 'ログイン処理がキャンセルされました。もう一度お試しください。',
    'auth/popup-blocked': 'ポップアップがブロックされました。ブラウザのポップアップ許可設定を確認してください。',
    'auth/account-exists-with-different-credential': 'このメールアドレスは別のログイン方法で登録されています。学校から案内された方法（Google／Microsoft／メール）でログインしてください。',
    'auth/credential-already-in-use': 'この認証情報は既に別のアカウントで使われています。招待を受けたメールアドレスのアカウントでログインしてください。直らない場合は学校の管理者に連絡してください。',
    'auth/requires-recent-login': '安全のため、再ログインが必要です。一度ログアウトしてから再度お試しください。',
    'auth/expired-action-code': 'リンクの有効期限が切れています。ログイン画面から確認メール／再設定メールを再送して、新しいリンクを開いてください。',
    'auth/invalid-action-code': 'リンクが無効です。既に使用済みか、途中で切れた可能性があります。ログイン画面からメールを再送して、新しいリンクを開いてください。',
    'auth/missing-email': 'メールアドレスを入力してください。',
    'auth/unauthorized-domain': 'このページからのログインは許可されていません。学校から案内されたアドレスで開き直してください。直らない場合は学校の管理者にお問い合わせください。',
    'auth/user-token-expired': 'ログインの有効期限が切れました。もう一度ログインしてください。',
    'auth/invalid-user-token': 'ログイン状態を確認できませんでした。もう一度ログインしてください。',
    'auth/quota-exceeded': '利用が集中しているか、上限に達しています。時間をおいてからもう一度お試しください。',
    'auth/operation-not-supported-in-this-environment': 'このブラウザ／表示方法ではそのログイン方法を使えません。ブラウザで直接このページを開いてお試しください。',
    'auth/missing-password': 'パスワードを入力してください。',
    'auth/email-change-needs-verification': 'メールアドレスの確認が完了していません。確認メールのリンクを開いてから、もう一度お試しください。',
    'auth/timeout': '処理に時間がかかりすぎました。通信環境を確認して再度お試しください。',
    'auth/internal-error': 'うまくいきませんでした。時間をおいて再度お試しください。',
    // アカウント情報の取得など、ログイン後の読み取りで出るコード
    'permission-denied': 'この操作を行う権限がありません。一度ログインし直しても直らない場合は、学校の管理者に連絡してください。',
    'unauthenticated': 'ログイン状態を確認できませんでした。一度ログアウトして、ログインし直してください。',
    'unavailable': '通信がうまくいきませんでした。通信環境を確認して、少し待ってからもう一度お試しください。',
    'deadline-exceeded': '処理に時間がかかりすぎました。通信環境を確認して、もう一度お試しください。',
    'resource-exhausted': '利用が集中しているか、上限に達しています。時間をおいてからもう一度お試しください。',
    'not-found': '対象が見つかりませんでした。ページを再読み込みして、もう一度お試しください。',
    'already-exists': '同じものが既に登録されています。内容を確認してください。',
    'invalid-argument': '入力内容を受け付けられませんでした。入力を確認して、もう一度お試しください。',
    'failed-precondition': '今の状態ではこの操作ができません。ページを再読み込みして、もう一度お試しください。',
    'aborted': '操作が途中で止まりました。もう一度お試しください。',
    'cancelled': '操作がキャンセルされました。もう一度お試しください。',
    'internal': 'うまくいきませんでした。時間をおいて再度お試しください。',
    'unknown': 'うまくいきませんでした。時間をおいて再度お試しください。'
};

function authErrorMessageJa(error) {
    if (error && error.code && AUTH_ERROR_MESSAGES_JA[error.code]) {
        return AUTH_ERROR_MESSAGES_JA[error.code];
    }
    // 自前で投げた日本語メッセージはそのまま使う。
    // 英語の生メッセージやエラーコードは本文に出さず、showAuthError の
    // 「技術的な詳細」折りたたみへ回す (2026-12-21 UX修正第2波 担当F)。
    if (error && error.message && /[ぁ-んァ-ヶ一-龠]/.test(error.message) && !error.code) {
        return String(error.message);
    }
    return 'うまくいきませんでした。時間をおいて再度お試しください。' +
        '直らない場合は、学校の管理者に連絡してください。';
}

// 技術詳細 (エラーコード・英語の生メッセージ) を折りたたみ用に取り出す
function authErrorDetail(error) {
    if (!error) return '';
    if (typeof error === 'string') return error;
    var parts = [];
    if (error.code) parts.push(String(error.code));
    if (error.message && /[A-Za-z]/.test(error.message) &&
            !/[ぁ-んァ-ヶ一-龠]/.test(error.message)) {
        parts.push(String(error.message));
    }
    return parts.join('\n');
}

// ------------------------------------------------------------
// 画面表示ヘルパー（login.html 以外の画面でも auth.js が読み込まれるため、
// 要素が無い場合は alert にフォールバックする）
// ------------------------------------------------------------
// message は「何が起きたか＋次にすること」。error を渡すと、エラーコード等の
// 技術詳細を折りたたみで添える (本文には英語の生メッセージを出さない)。
function showAuthError(message, error) {
    var errorDiv = document.getElementById('error-message');
    // 本文に英語の生エラーが混ざっていたら共通変換で分離する (js/dialog.js)
    var text = message == null ? '' : String(message);
    var detail = authErrorDetail(error);
    if (window.gbNormalizeErrorMessage) {
        var normalized = window.gbNormalizeErrorMessage(text, detail || undefined);
        text = normalized.text;
        detail = normalized.detail;
    }
    if (errorDiv) {
        errorDiv.textContent = '';
        var body = document.createElement('div');
        body.style.whiteSpace = 'pre-wrap';
        body.textContent = text;
        errorDiv.appendChild(body);
        if (detail) {
            var detailsEl = document.createElement('details');
            detailsEl.style.marginTop = '0.5rem';
            detailsEl.style.fontSize = '0.8125rem';
            var summaryEl = document.createElement('summary');
            summaryEl.textContent = '技術的な詳細（問い合わせのときに使います）';
            summaryEl.style.cursor = 'pointer';
            var detailBody = document.createElement('div');
            detailBody.style.whiteSpace = 'pre-wrap';
            detailBody.style.overflowWrap = 'anywhere';
            detailBody.style.marginTop = '0.25rem';
            detailBody.textContent = detail;
            detailsEl.appendChild(summaryEl);
            detailsEl.appendChild(detailBody);
            errorDiv.appendChild(detailsEl);
        }
        errorDiv.classList.remove('hidden');
        // 入力欄の下のボタンから実行した場合でも、画面上部のエラーに
        // 気付けるよう表示位置へ寄せる。
        if (typeof errorDiv.scrollIntoView === 'function') {
            errorDiv.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    } else if (window.showDialog) {
        window.showDialog(text, detail ? { detail: detail } : undefined);
    } else {
        alert(text);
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
        if (typeof infoDiv.scrollIntoView === 'function') {
            infoDiv.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    } else if (window.showDialog) {
        window.showDialog(message);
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
// 処理中表示（ボタン無効化）と同時実行防止
// ログイン / 登録 / Google / Microsoft / 確認メール再送 / パスワード再設定は
// どれか1つでも実行中なら他を開始しない（二重クリック・Enter 連打・
// 別ボタンの連打で signIn やメール送信が並行実行されるのを防ぐ）。
// 実行中は認証系ボタンをすべて無効化し、終了時 (finally) に復帰する。
// 復帰時は hCaptcha ゲートを再適用するため、ロボット認証が必須で
// 未完了の間はゲート対象ボタンが押せる状態に戻ることはない。
// ------------------------------------------------------------
var AUTH_ACTION_BUTTON_IDS = [
    'login-btn', 'register-btn', 'google-btn', 'microsoft-btn',
    'reg-google-btn', 'reg-microsoft-btn',
    'verify-resend-btn', 'reset-btn'
];
var _authOperationInProgress = false;
var _authNavigatingAway = false;

function isAuthOperationInProgress() {
    return _authOperationInProgress;
}

function authActionButtons() {
    var buttons = [];
    for (var i = 0; i < AUTH_ACTION_BUTTON_IDS.length; i++) {
        var button = document.getElementById(AUTH_ACTION_BUTTON_IDS[i]);
        if (button) buttons.push(button);
    }
    return buttons;
}

// 認証処理の開始を試みる。既に実行中なら false を返し、呼び出し側は何もしない。
function beginAuthOperation(button) {
    if (_authOperationInProgress) return false;
    _authOperationInProgress = true;
    var buttons = authActionButtons();
    for (var i = 0; i < buttons.length; i++) {
        buttons[i].disabled = true;
    }
    if (button) {
        if (!button.dataset.originalText) {
            button.dataset.originalText = button.textContent;
        }
        button.disabled = true;
        button.textContent = '処理中…';
    }
    return true;
}

// 認証処理の終了（finally から必ず呼ぶ）。画面遷移が始まっている場合は
// 遷移完了までの間も再実行できないよう無効化したままにする。
function endAuthOperation(button) {
    if (button && button.dataset.originalText) {
        button.textContent = button.dataset.originalText;
    }
    if (_authNavigatingAway) return;
    _authOperationInProgress = false;
    var buttons = authActionButtons();
    for (var i = 0; i < buttons.length; i++) {
        buttons[i].disabled = false;
    }
    // hCaptcha 未完了なら、認証系ボタンは再度ゲートで閉じる
    refreshCaptchaGate();
}

// 互換用（従来の単一ボタン無効化）。新規コードは begin/endAuthOperation を使う。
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
        refreshCaptchaGate();
    }
}

// ------------------------------------------------------------
// hCaptcha（login.html 専用。ダッシュボード等の画面では要素が無いので何もしない）
// Bot 対策のため最初は表示せず、メール/パスワード認証に3回連続で失敗したら
// 表示して、以降はロボット認証の完了を必須にする（2026-12-10、ユーザー指示）。
// 表示状態はページごとに保持し、リロード後も引き継ぐ。
// 認証に成功したらリセットし、次回は再び非表示から始まる。
// 保存値は符号化した文字列で、読み取れない値は表示側に倒す。
// ------------------------------------------------------------
var CAPTCHA_FAILURE_THRESHOLD = 3;
var _captchaVerified = false;
var _captchaFailures = loadCaptchaFailures();

function captchaPageTag() {
    var page = (typeof window !== 'undefined' && window.location && window.location.pathname)
        ? window.location.pathname : 'login';
    var hash = 0x811c9dc5;
    for (var i = 0; i < page.length; i++) {
        hash ^= page.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36);
}

function captchaFailureStorageKey() {
    return '_gb_meta_8c41.' + captchaPageTag();
}

function captchaValueChecksum(count) {
    var text = '8c41.' + captchaPageTag() + '.' + count;
    var hash = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    // 末尾の数文字だけを照合用に使う
    return (hash % 1679616).toString(36);
}

function encodeCaptchaFailures(count) {
    var masked = ((count + 7) * 37 + 11) ^ 0x2f6e;
    return masked.toString(36) + '.' + captchaValueChecksum(count);
}

function decodeCaptchaFailures(raw) {
    if (typeof raw !== 'string') return null;
    var parts = raw.split('.');
    if (parts.length !== 2) return null;
    var masked = parseInt(parts[0], 36);
    if (isNaN(masked) || masked.toString(36) !== parts[0]) return null;
    var shifted = (masked ^ 0x2f6e) - 11;
    if (shifted < 0 || shifted % 37 !== 0) return null;
    var count = shifted / 37 - 7;
    if (count < 0 || count > 10000 || Math.floor(count) !== count) return null;
    if (parts[1] !== captchaValueChecksum(count)) return null;
    return count;
}

function removeLegacyCaptchaFailureKeys() {
    var legacyKeys = [];
    for (var i = 0; i < localStorage.length; i++) {
        var key = localStorage.key(i);
        if (key && key.indexOf('gb-captcha-failures:') === 0) legacyKeys.push(key);
    }
    for (var j = 0; j < legacyKeys.length; j++) {
        localStorage.removeItem(legacyKeys[j]);
    }
}

function loadCaptchaFailures() {
    try {
        removeLegacyCaptchaFailureKeys();
        var raw = localStorage.getItem(captchaFailureStorageKey());
        if (raw === null) return 0;
        var value = decodeCaptchaFailures(raw);
        // 値が読み取れない場合は、表示が必要な状態として扱う
        return (value === null) ? CAPTCHA_FAILURE_THRESHOLD : value;
    } catch (e) {
        return 0;
    }
}

function saveCaptchaFailures() {
    try {
        if (_captchaFailures > 0) {
            localStorage.setItem(captchaFailureStorageKey(), encodeCaptchaFailures(_captchaFailures));
        } else {
            localStorage.removeItem(captchaFailureStorageKey());
        }
    } catch (e) { /* 保存できない環境ではページ内変数のみで数える */ }
}

// ロボット認証が必須になっているか（ウィジェットがあり、失敗回数が閾値以上）
function captchaRequired() {
    if (!document.querySelector('.h-captcha')) return false;
    return _captchaFailures >= CAPTCHA_FAILURE_THRESHOLD;
}

// メール/パスワード認証の失敗を記録する。今回の失敗で初めて表示される場合は
// true を返す（呼び出し側が案内文を足すため）。
function recordAuthFailure() {
    var wasRequired = captchaRequired();
    _captchaFailures++;
    saveCaptchaFailures();
    refreshCaptchaGate();
    var nowRequired = captchaRequired();
    if (nowRequired && !wasRequired) {
        var section = document.getElementById('captcha-section');
        if (section && typeof section.scrollIntoView === 'function') {
            section.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        // hCaptcha 自体が読み込めていない場合は、読み込み失敗の案内も出す
        if (typeof hcaptcha === 'undefined') {
            var notice = document.getElementById('captcha-load-error');
            if (notice) notice.classList.remove('hidden');
        }
        return true;
    }
    return false;
}

// 認証に成功したら失敗カウンタをリセットする
function recordAuthSuccess() {
    if (_captchaFailures === 0) return;
    _captchaFailures = 0;
    saveCaptchaFailures();
    refreshCaptchaGate();
}

function onCaptchaVerified(token) {
    _captchaVerified = !!token;
    refreshCaptchaGate();
}

function onCaptchaExpired() {
    _captchaVerified = false;
    refreshCaptchaGate();
}

// ロボット認証が必須な間だけウィジェットを表示し、トークンが無い間は
// data-captcha-gate が付いたボタンを押せないようにする。
// 必須でない間はウィジェットを隠し、ボタンはそのまま押せる。
function refreshCaptchaGate() {
    // auth.js が読み込めた時点で「読み込み中」の案内は不要
    var loadingNote = document.getElementById('auth-loading');
    if (loadingNote) loadingNote.classList.add('hidden');
    var required = captchaRequired();
    var section = document.getElementById('captcha-section');
    if (section) {
        // 確認案内・再設定セクション表示中はロボット認証欄を出さない
        // （ゲート対象のログイン/登録ボタン自体が表示されていないため。
        // ログイン/登録へ戻った時点でこの関数が再び表示を判定する）。
        var loginSection = document.getElementById('login-section');
        var registerSection = document.getElementById('register-section');
        var resetSection = document.getElementById('reset-section');
        var authSectionVisible = (!loginSection && !registerSection)
            || (loginSection && !loginSection.classList.contains('hidden'))
            || (registerSection && !registerSection.classList.contains('hidden'))
            || (resetSection && !resetSection.classList.contains('hidden'));
        var showSection = required && authSectionVisible;
        section.classList.toggle('hidden', !showSection);
        section.classList.toggle('flex', showSection);
    }
    var buttons = document.querySelectorAll('[data-captcha-gate]');
    for (var i = 0; i < buttons.length; i++) {
        // 認証処理の実行中は、ゲート条件を満たしていても押せる状態に戻さない
        if (_authOperationInProgress) {
            buttons[i].disabled = true;
            continue;
        }
        buttons[i].disabled = required && !_captchaVerified;
    }
}

function hasCaptchaToken() {
    // ロボット認証が必須でない間（通常時・ウィジェットが無い画面）はゲートしない
    if (!captchaRequired()) return true;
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
    showAuthError('ロボットでないことの確認を完了してください。');
    return false;
}

// 初期表示: 失敗回数が閾値未満ならウィジェットを隠してボタンを押せる状態にし、
// 前回までに閾値へ達していればウィジェットを表示してゲートを閉じる。
// auth.js は body 末尾で読み込まれるため、この時点で要素は存在する。
refreshCaptchaGate();

// 強制サインアウト（共通消去つき）でログイン画面へ戻した直後の理由表示。
// 消去で Firestore を terminate するため画面を読み直す必要があり、
// 理由文は sessionStorage 経由で1回だけ引き継ぐ。
(function () {
    try {
        if (!/login\.html$/.test(window.location.pathname)) return;
        var flash = sessionStorage.getItem('gb-auth-flash');
        if (flash) {
            sessionStorage.removeItem('gb-auth-flash');
            showAuthError(flash);
        }
    } catch (e) { /* 表示できなくてもログイン自体は続けられる */ }
})();

// ------------------------------------------------------------
// 入力チェック
// ------------------------------------------------------------
function isValidEmail(email) {
    // 学校配布アドレス想定のASCII形式。日本語ドメイン等は Firebase 側でも
    // 弾かれるため、送信前に分かりやすく止める。
    return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(email);
}

// 入力エラー時は該当欄へフォーカスを移す（どの欄か迷わせない）。
function focusAuthInput(input) {
    if (input && typeof input.focus === 'function') input.focus();
}

// ロボット認証の失敗回数に数えるのは、入力内容に起因する認証失敗だけ。
// 通信障害・上限・内部エラーで数えると、回線が悪いだけで確認が
// 必須になってしまうため数えない。
function shouldCountAuthFailure(error) {
    var code = error && error.code;
    return code === 'auth/wrong-password' || code === 'auth/invalid-credential'
        || code === 'auth/invalid-login-credentials' || code === 'auth/user-not-found'
        || code === 'auth/invalid-email' || code === 'auth/email-already-in-use'
        || code === 'auth/weak-password';
}

// ------------------------------------------------------------
// 招待（whitelist）まわり
// ------------------------------------------------------------
var NOT_INVITED_MESSAGE = '招待されていません。学校の管理者に招待を依頼してください。招待を受けたメールアドレスでログインしているかも確認してください。後から招待された場合は、登録し直さず、同じ方法でもう一度ログインしてください。';

// 利用停止 (users/{uid}.suspended === true) の共通メッセージ。
// CSV 一括処理 (状態 2) などで管理者が付け外しする。
var SUSPENDED_MESSAGE = 'このアカウントは利用停止中です。学校の管理者に連絡してください。';

// 緊急ロックアウト (users/{uid}.locked === true) の共通メッセージ。
// 攻撃時の非常停止で付けられ、解除はスーパー管理者の判断による。
// アカウント無効化が間に合っていない場合の保険として、ログイン成功後にも判定する。
var LOCKED_MESSAGE = 'このアカウントは緊急停止中です。学校の管理者にお問い合わせください。';

// 保護者アカウント廃止（2026-12-09）の案内文
var PARENT_ACCOUNT_CLOSED_MESSAGE = '保護者アカウントは終了しました。お子さんのアカウントからご覧ください。';

// プロフィール必須・利用停止・緊急ロックアウト・保護者・不明ロールの共通チェック。
// 利用可なら null、不可なら利用者に見せる理由文を返す。
// 各画面（ログイン後の振り分け・GAKU-Talk・プレビュー等）はこの判定を共用し、
// 画面ごとに条件を書き分けないこと。
var GB_ALLOWED_ROLES = ['super_admin', 'tenant_admin', 'school_admin', 'teacher', 'student'];
var GB_ADMIN_ROLES = ['super_admin', 'tenant_admin', 'school_admin'];

// 鍵取得失敗が「鍵未発行テナント / GAS未設定の平文運用」かどうか。
// この場合だけ鍵なしで進める。それ以外の失敗 (通信・拒否・取り違え等) は
// 本人の氏名が平文でも進めない: 他人の氏名・お知らせ等は暗号化されて
// おり、鍵なしで進むと暗号文表示と保存失敗が混在する上、平文で書ける
// 経路に落ちる画面があり得るため (fail-closed)。
// 旧 field-crypto (lastKeyError 未設定のまま false) は null を平文運用と
// みなす (GAS未設定構成を壊さないため)。
function gbKeyFailureIsPlaintextOperation() {
    if (!window.FieldCrypto || typeof window.FieldCrypto.lastKeyError !== 'function') return true;
    var reason = window.FieldCrypto.lastKeyError();
    return reason === null || reason === undefined
        || reason === 'noKey' || reason === 'not-configured';
}

// 鍵取得失敗時の案内文。鍵未発行 (noKey) の場合は発行手続きへの
// 導線 (管理画面の「利用開始手続き（暗号化鍵）」パネル、js/key-issue.js)
// を明示する。それ以外 (GAS 障害等) は再試行を案内する。
function gbKeyFailureGuidance() {
    var reason = (window.FieldCrypto && typeof window.FieldCrypto.lastKeyError === 'function')
        ? window.FieldCrypto.lastKeyError() : null;
    if (reason === 'noKey') {
        return '組織の利用開始手続き（暗号化鍵の発行）が未完了のため表示できません。' +
            '管理者の方は管理画面の「利用開始手続き（暗号化鍵）」から発行・申請してください。' +
            '生徒・先生の方は学校の管理者にこの旨を伝えてください。';
    }
    return '暗号化キーを取得できないため表示できません。時間をおいて再度ログインしてください。' +
        '解決しない場合は学校の管理者に連絡してください。';
}

// 管理者 MFA を保証する。admin-mfa.js を読み込んでいない画面でも
// 素通りしないよう、未読込なら動的に読み込んでから判定する
// (2026-12-18: HTML 側の script タグ未push で MFA が出なかった)。
// 読み込み自体に失敗したら管理画面へ進ませない (false)。
var _adminMfaLoadPromise = null;
function ensureAdminMfa(user, profile) {
    if (!profile || GB_ADMIN_ROLES.indexOf(profile.role) === -1) {
        return Promise.resolve(true);
    }
    if (window.AdminMfa) return window.AdminMfa.ensure(user, profile);
    if (!_adminMfaLoadPromise) {
        _adminMfaLoadPromise = new Promise(function (resolve, reject) {
            var s = document.createElement('script');
            s.src = 'js/admin-mfa.js?v=20261221f';
            s.onload = resolve;
            s.onerror = reject;
            document.head.appendChild(s);
        });
    }
    return _adminMfaLoadPromise.then(function () {
        return window.AdminMfa ? window.AdminMfa.ensure(user, profile) : false;
    }).catch(function (e) {
        console.error('admin-mfa.js load failed:', e);
        return false;
    });
}
// 管理者が直接設定したパスワードの初回変更強制は廃止 (2026-12-27 ユーザー決定)。
// mustChangePassword フラグは記録として残るが、ログインを止めない。
// 本体は js/admin-password.js (未読込の画面では動的に読み込む。
// 読み込み自体に失敗したら進ませない = fail-closed)。
var _adminPasswordLoadPromise = null;
function ensurePasswordChanged(user, profile) {
    return Promise.resolve(true);
}
function checkProfileAccess(profile) {
    if (!profile) return 'アカウント情報が見つかりませんでした。学校の管理者に連絡してください。';
    if (profile.locked === true) return LOCKED_MESSAGE;
    if (profile.suspended === true) return SUSPENDED_MESSAGE;
    if (profile.role === 'parent') return PARENT_ACCOUNT_CLOSED_MESSAGE;
    if (GB_ALLOWED_ROLES.indexOf(profile.role) === -1) return 'アカウントの種類を確認できませんでした。学校の管理者に連絡してください。';
    return null;
}


// 転校移行の引継ぎ予約 (transferImports/{uid}) を取り込む。
// 移行先管理者が登録した予約を、移行先プロフィール作成後の初回ログインで
// 本人が取り込む。出欠・健康観察は本人の書き込みとして登録する。
async function applyTransferImport(user, userData) {
    try {
        if (!userData || userData.role !== 'student') return;
        var ref = db.collection('transferImports').doc(user.uid);
        var doc = await ref.get();
        if (!doc.exists) return;
        var imp = doc.data() || {};
        if (imp.tenantId !== userData.tenantId) return;
        if (imp.importedAt) {
            // 取込済み。移行元削除が終わっていれば予約を消す
            if (!imp.sourceDeleteState || imp.sourceDeleteState === 'done') {
                await ref.delete();
            }
            return;
        }
        var payload = JSON.parse(imp.payload || '{}');
        var update = {};
        if (payload.name) { update.name = payload.name; update.displayName = payload.name; }
        if (payload.kana) update.kana = payload.kana;
        if (Object.keys(update).length) {
            await db.collection('users').doc(user.uid).update(update);
            Object.assign(userData, update);
        }
        var classId = userData.classId || imp.classId || null;
        var existing = await db.collection('attendance')
            .where('studentId', '==', user.uid)
            .where('tenantId', '==', userData.tenantId).get();
        var seen = {};
        existing.forEach(function (d) {
            var a = d.data() || {};
            seen[a.date + '|' + (a.type || a.status || '')] = true;
        });
        for (var i = 0; i < (payload.attendance || []).length; i++) {
            var a = payload.attendance[i];
            if (seen[a.date + '|' + a.type]) continue;
            await db.collection('attendance').add({
                studentId: user.uid,
                studentName: userData.name || payload.name || '',
                classId: classId,
                schoolId: userData.schoolId,
                tenantId: userData.tenantId,
                date: a.date, type: a.type,
                reason: a.reason || '転校前の引継ぎ',
                suspendUntil: a.suspendUntil || null,
                createdAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        }
        for (var j = 0; j < (payload.daily || []).length; j++) {
            var r = payload.daily[j];
            await db.collection('daily_records').add({
                studentId: user.uid,
                studentName: userData.name || payload.name || '',
                classId: classId,
                schoolId: userData.schoolId,
                tenantId: userData.tenantId,
                mood: r.mood, temperature: r.temperature,
                comment: r.comment || '',
                createdAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        }
        // 取込完了を先に記録する (健康観察の二重取込防止)。
        // 移行元削除が未完了なら予約は残し、次回ログインで削除を再試行する。
        if (!imp.sourceDeleteState || imp.sourceDeleteState === 'done') {
            await ref.delete();
        } else {
            await ref.update({
                importedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        }
    } catch (e) {
        console.warn('Transfer import failed (will retry next login):', e);
    }
}

// 転校移行: 移行元データの自動削除 (本人ログイン時)。
// 移行先で受け入れ済み (transferImports あり) の生徒がログインしたら、
// 移行元プロフィール・関連データを自動削除し、そのまま移行先
// プロフィール作成へ進める。管理者の手動確認は不要。
// 削除失敗時は状態を transferImports に残し、次回ログインで再試行する
// (引継ぎ取込後も予約を残す)。二重実行はトランザクションの
// 状態遷移 (pending/failed -> deleting) で防ぐ。
var _adminUtilsLoadPromise = null;
function ensureAdminUtils() {
    if (typeof window.gbCsvDeleteAllUserData === 'function') return Promise.resolve(true);
    if (!_adminUtilsLoadPromise) {
        _adminUtilsLoadPromise = new Promise(function (resolve, reject) {
            var sc = document.createElement('script');
            sc.src = 'js/admin-utils.js?v=20261227m';
            sc.onload = resolve;
            sc.onerror = reject;
            document.head.appendChild(sc);
        });
    }
    return _adminUtilsLoadPromise.then(function () {
        return typeof window.gbCsvDeleteAllUserData === 'function';
    }).catch(function () { return false; });
}

async function maybeAutoTransferSourceCleanup(user, profile) {
    // 戻り値: null=対象外 / {profileGone:true}=移行元プロフィール削除済み
    var ref = db.collection('transferImports').doc(user.uid);
    var doc = await ref.get();
    if (!doc.exists) return null;
    var imp = doc.data() || {};
    if (!imp.tenantId) return null;
    var isSourceProfile = profile && profile.tenantId && profile.tenantId !== imp.tenantId;
    var state = imp.sourceDeleteState || 'pending';
    if (state === 'done') return null;
    if (!isSourceProfile && state === 'pending' && !imp.importedAt) {
        // 移行先プロフィール作成前なのに移行元プロフィールが無い
        // (旧方式で管理者が削除済み等)。削除は完了扱いにして進める。
        try {
            await ref.update({ sourceDeleteState: 'done',
                sourceDeletedAt: firebase.firestore.FieldValue.serverTimestamp() });
        } catch (e) { /* 次回再判定 */ }
        return null;
    }
    // 二重実行防止: 状態を deleting に遷移できた実行だけが削除する。
    // deleting のまま10分以上経過していたら中断とみなして再取得する。
    var claimed = false;
    try {
        claimed = await db.runTransaction(async function (tx) {
            var snap = await tx.get(ref);
            if (!snap.exists) return false;
            var cur = snap.data() || {};
            var curState = cur.sourceDeleteState || 'pending';
            if (curState === 'done') return false;
            if (curState === 'deleting' && cur.sourceDeleteStartedAt
                && cur.sourceDeleteStartedAt.toDate
                && Date.now() - cur.sourceDeleteStartedAt.toDate().getTime() < 10 * 60 * 1000) {
                return false;
            }
            tx.update(ref, {
                sourceDeleteState: 'deleting',
                sourceDeleteStartedAt: firebase.firestore.FieldValue.serverTimestamp(),
                sourceDeleteAttempts: (cur.sourceDeleteAttempts || 0) + 1
            });
            return true;
        });
    } catch (e) {
        console.warn('Transfer cleanup claim failed:', e);
        return null;
    }
    if (!claimed) return null; // 別タブ実行中など。次回ログインで再判定
    var sourceTenantId = isSourceProfile ? profile.tenantId : (imp.sourceTenantId || null);
    var sourceSchoolId = isSourceProfile ? (profile.schoolId || null) : (imp.sourceSchoolId || null);
    var failed = [];
    try {
        if (await ensureAdminUtils()) {
            var res = await window.gbCsvDeleteAllUserData(db, user.uid, {
                schoolId: sourceSchoolId,
                tenantId: sourceTenantId,
                targetSchoolId: sourceSchoolId,
                executorRole: 'student_self'
            });
            failed = (res && res.failed) || [];
        } else {
            failed = [{ label: '削除モジュール読込' }];
        }
    } catch (e) {
        failed = [{ label: '削除実行', error: e }];
    }
    // 監査ログ (移行元プロフィールがある間だけ書ける。失敗しても止めない)
    if (isSourceProfile && typeof window.gbAudit === 'function') {
        try {
            await window.gbAudit('transfer_source_delete', 'user', user.uid,
                profile.name || profile.displayName || '',
                '転校移行に伴い本人ログイン時に移行元データを自動削除' +
                (failed.length ? '（一部失敗: ' + failed.map(function (f) { return f.label; }).join('、') + '）' : ''),
                { tenantId: sourceTenantId, schoolId: sourceSchoolId });
        } catch (e) { /* 監査失敗で移行を止めない */ }
    }
    var profileGone = !isSourceProfile;
    if (isSourceProfile) {
        try {
            await db.collection('users').doc(user.uid).delete();
            profileGone = true;
        } catch (e) {
            failed.push({ label: '移行元プロフィール', error: e });
        }
    }
    try {
        await ref.update(failed.length ? {
            sourceDeleteState: 'failed',
            sourceDeleteFailedLabels: failed.map(function (f) { return f.label; }).slice(0, 20)
        } : {
            sourceDeleteState: 'done',
            sourceDeletedAt: firebase.firestore.FieldValue.serverTimestamp(),
            sourceDeleteFailedLabels: []
        });
    } catch (e) { /* 状態記録失敗時は次回再試行 */ }
    if (imp.packageId) {
        try {
            await db.collection('transferPackages').doc(imp.packageId).update({
                status: 'completed',
                completedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        } catch (e) { /* パッケージ表示のみ。失敗しても移行は進める */ }
    }
    return { profileGone: profileGone, failed: failed };
}

// 招待文書（whitelist/{email}）を取得する。無ければ null。
async function fetchInvite(email) {
    if (!email) return null;
    var inviteDoc = await db.collection('whitelist').doc(email).get();
    if (!inviteDoc.exists) return null;
    return inviteDoc.data();
}

// 招待内容と完全一致するプロフィール文書データを作る。
// affiliations は招待の classId のみから作る単一要素に固定する
// (招待以外の所属を混入させない)。ID 系は文字列以外を null に倒す。
// ログイン方式 (providerId) の一覧。管理画面のユーザー一覧表示と、
// パスワード直接設定ボタンの表示判定に使う。本人のログイン時に
// プロフィールへ記録する (既存ユーザーは次回ログインで付く)。
var GB_AUTH_PROVIDER_IDS = ['password', 'google.com', 'microsoft.com'];
function currentAuthProviders(user) {
    var found = {};
    if (user && Array.isArray(user.providerData)) {
        user.providerData.forEach(function (pr) {
            if (pr && GB_AUTH_PROVIDER_IDS.indexOf(pr.providerId) !== -1) {
                found[pr.providerId] = true;
            }
        });
    }
    return GB_AUTH_PROVIDER_IDS.filter(function (id) { return found[id]; });
}

// 既存プロフィールの authProviders を現在のログイン方式に合わせる。
// 変わっていない場合は書き込まない (Firestore 負荷対策)。
// 失敗してもログインは止めない (表示が「不明」のままになるだけ)。
async function syncAuthProviders(user, profile) {
    try {
        var providers = currentAuthProviders(user);
        if (!providers.length) return;
        var existing = (profile && Array.isArray(profile.authProviders))
            ? profile.authProviders : [];
        var same = existing.length === providers.length &&
            providers.every(function (id) { return existing.indexOf(id) !== -1; });
        if (same) return;
        await db.collection('users').doc(user.uid).update({ authProviders: providers });
        if (profile) profile.authProviders = providers;
    } catch (e) {
        console.warn('Failed to sync auth providers:', e);
    }
}

function buildProfileData(user, invite, name) {
    var inviteTenantId = (typeof invite.tenantId === 'string' && invite.tenantId) ? invite.tenantId : null;
    var inviteSchoolId = (typeof invite.schoolId === 'string' && invite.schoolId) ? invite.schoolId : null;
    var inviteClassId = (typeof invite.classId === 'string' && invite.classId) ? invite.classId : null;
    var profile = {
        email: user.email,
        role: invite.role,
        name: String(name || user.displayName || 'No Name').slice(0, 100),
        tenantId: inviteTenantId,
        schoolId: inviteSchoolId,
        affiliations: [{
            schoolId: inviteSchoolId,
            classId: inviteClassId,
            role: invite.role
        }],
        // ルール v3.22: 先生の users 読み取り判定と array-contains 名簿クエリ用に、
        // 所属クラス ID の一覧を classIds へ非正規化する (affiliations と同期)。
        // 招待にクラスが無ければ空配列。
        classIds: inviteClassId ? [inviteClassId] : [],
        authProviders: currentAuthProviders(user),
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    // ルール v3: 招待に classId がある場合、プロフィールにも一致する classId が必須
    if (inviteClassId !== null) {
        profile.classId = inviteClassId;
    }
    // 注: 保護者 (role 'parent') の招待は廃止済みのため、ここでは扱わない。
    // 呼び出し側 (handleRegister / redirectBasedOnRole) で事前に弾いている。
    return profile;
}

// プロフィールを作成し、招待を消費（削除）する。
// 作成前に招待先テナントの鍵を取得する (GAS はプロフィール作成前でも
// メール確認済み招待本人に鍵を渡す)。鍵が取れなければ平文プロフィールを
// 作らずに失敗させる (fail-closed。招待は消費しないので再試行できる)。
async function createProfileFromInvite(user, invite, name) {
    var profile = buildProfileData(user, invite, name);
    if (!window.FieldCrypto) {
        throw new Error('データを安全に扱う仕組みを読み込めないため登録できません。ページを再読み込みして、もう一度お試しください。');
    }
    if (GB_ADMIN_ROLES.indexOf(invite.role) !== -1) {
        var mfaOk = await ensureAdminMfa(user, { role: invite.role });
        if (!mfaOk) throw new Error('管理者ログイン確認をキャンセルしました。');
    }
    if (profile.tenantId) window.FieldCrypto.setCurrentTenant(profile.tenantId);
    var gotKey = await window.FieldCrypto.ensureKey(user, profile.tenantId);
    if (!gotKey) {
        throw new Error('データを安全に扱う準備ができていないため登録できません。' +
            '学校の管理者に利用開始の手続きを依頼してから、再度ログインしてください。');
    }
    await db.collection('users').doc(user.uid).set(profile);
    try {
        await db.collection('whitelist').doc(user.email).delete();
    } catch (e) {
        // 招待の消費に失敗してもプロフィール作成自体は完了しているので進める
        console.warn('Failed to consume invite:', e);
    }
}

// メール+パスワードのアカウントか（Google / Microsoft は対象外）
function isPasswordProviderUser(user) {
    return !!(user && Array.isArray(user.providerData)
        && user.providerData.some(function (p) { return p && p.providerId === 'password'; }));
}

// メール確認案内＋再送ボタンを表示する（login.html の #verify-section）。
// ログイン / 登録 / 確認案内 / 再設定は排他表示とし、確認案内を出すときは
// 他のセクションを必ず隠す（login.html の showAuthSection に委ね、
// 無い画面ではここで同じ排他処理を行う）。
function showVerificationNotice(sentJustNow, extraNote) {
    if (typeof showAuthSection === 'function') {
        showAuthSection('verify');
    } else {
        var sectionIds = ['login-section', 'register-section', 'verify-section', 'reset-section'];
        for (var i = 0; i < sectionIds.length; i++) {
            var section = document.getElementById(sectionIds[i]);
            if (section) section.classList.toggle('hidden', sectionIds[i] !== 'verify-section');
        }
        refreshCaptchaGate();
    }
    // 未確認のままログインして来た場合は、このタイミングではメールを
    // 送っていないため「送りました」とは言わない。
    showAuthInfo((sentJustNow
        ? '確認メールを送りました。メール内のリンクを開いてからログインしてください。招待の確認は、そのログイン時に行います。'
        : 'メールアドレスの確認がまだ完了していません。確認メールのリンクを開いてから、もう一度ログインしてください。')
        + (extraNote || ''));
}

// 確認メールの再送（未確認でログインした状態で押す）
async function handleResendVerification() {
    var button = document.getElementById('verify-resend-btn');
    if (!beginAuthOperation(button)) return;
    try {
        await handleResendVerificationInner();
    } finally {
        endAuthOperation(button);
    }
}

async function handleResendVerificationInner() {
    var button = document.getElementById('verify-resend-btn');
    hideAuthError();
    hideAuthInfo();
    var user = auth.currentUser;
    if (!user) {
        // 登録直後はサインアウト済みで再送できない。行き止まりにせず
        // ログイン画面へ戻し、未確認のままログインすれば再送できる旨を伝える。
        if (typeof showAuthSection === 'function') showAuthSection('login');
        showAuthError('再送するには、先にログインしてください。確認が済んでいないままログインすると、再送ボタンが表示されます。');
        return;
    }
    try {
        if (typeof user.reload === 'function') { try { await user.reload(); } catch (e) { /* 再送は続ける */ } }
        if (user.emailVerified) {
            if (typeof showAuthSection === 'function') showAuthSection('login');
            showAuthInfo('メールアドレスの確認は完了しています。そのままログインしてください。');
            return;
        }
        await user.sendEmailVerification();
        showAuthInfo('確認メールを再送しました。メール内のリンクを開いてからログインしてください。');
    } catch (error) {
        console.error('Resend verification failed:', error);
        showAuthError('確認メールの再送に失敗しました。' + authErrorMessageJa(error)
            + (error && error.code === 'auth/too-many-requests'
                ? '短時間に何度も再送はできません。届いたメール（迷惑メールフォルダ含む）を先に確認してください。' : ''), error);
    }
}

// 公開プロフィール（氏名・role・schoolId のみ）を同期する。
// 会議で生徒が他参加者の氏名・先生判定を表示するための最小限の公開範囲で、
// users 文書（メール等を含む）は同校生徒には開かない。失敗してもログインは止めない。
async function syncPublicProfile(user, profile, schoolIdOverride) {
    try {
        if (!user || !profile || !profile.role) return;
        // 復号できていない氏名を別文書へコピーすると AAD 不一致で永久に
        // 復号不能になるため、暗号文のままでは同期しない。
        if (window.FieldCrypto && window.FieldCrypto.isEncryptedValue(profile.name)) return;
        var aff0 = (Array.isArray(profile.affiliations) && profile.affiliations[0]) || {};
        var schoolId = schoolIdOverride || profile.schoolId || aff0.schoolId || null;
        // publicProfiles 文書自体は tenantId を持たないため、暗号化に使う
        // テナントを明示する (鍵なし平文保存を防ぐ)。
        var tenantId = profile.tenantId || aff0.tenantId || null;
        if (tenantId && window.FieldCrypto) window.FieldCrypto.setCurrentTenant(tenantId);
        await db.collection('publicProfiles').doc(user.uid).set({
            name: profile.name || user.displayName || '',
            role: profile.role,
            schoolId: schoolId,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        console.warn('Failed to sync public profile:', e);
    }
}

// ------------------------------------------------------------
// Login with Email/Password（既存ユーザー用）
// ------------------------------------------------------------
async function handleLogin() {
    var button = document.getElementById('login-btn');
    if (!beginAuthOperation(button)) return;
    try {
        await handleLoginInner();
    } finally {
        endAuthOperation(button);
    }
}

async function handleLoginInner() {
    var emailInput = document.getElementById('email');
    var passwordInput = document.getElementById('password');
    var button = document.getElementById('login-btn');
    // 招待文書IDは小文字のメールアドレスのため、入力も小文字にそろえる
    var email = emailInput ? emailInput.value.trim().toLowerCase() : '';
    var password = passwordInput ? passwordInput.value : '';

    hideAuthError();
    hideAuthInfo();

    if (!isValidEmail(email)) {
        showAuthError('メールアドレスの形式が正しくありません。入力を確認してください。');
        focusAuthInput(emailInput);
        return;
    }
    if (!password) {
        showAuthError('パスワードを入力してください。');
        focusAuthInput(passwordInput);
        return;
    }
    if (!checkCaptchaOrWarn()) return;

    try {
        await auth.signInWithEmailAndPassword(email, password);
        recordAuthSuccess();
        await redirectBasedOnRole(false);
    } catch (error) {
        console.error("Login failed:", error);
        var captchaJustShown = shouldCountAuthFailure(error) ? recordAuthFailure() : false;
        showAuthError('ログインに失敗しました。' + authErrorMessageJa(error)
            + (captchaJustShown ? ' ロボットでないことの確認が表示されました。完了してから再度お試しください。' : ''), error);
        resetCaptcha();
    }
}

// ------------------------------------------------------------
// 新規登録（メール+パスワード、招待必須）
// ------------------------------------------------------------
async function handleRegister() {
    var button = document.getElementById('register-btn');
    if (!beginAuthOperation(button)) return;
    try {
        await handleRegisterInner();
    } finally {
        endAuthOperation(button);
    }
}

async function handleRegisterInner() {
    var nameInput = document.getElementById('reg-name');
    var emailInput = document.getElementById('reg-email');
    var passwordInput = document.getElementById('reg-password');
    var passwordConfirmInput = document.getElementById('reg-password-confirm');
    var button = document.getElementById('register-btn');
    var name = nameInput ? nameInput.value.trim() : '';
    var email = emailInput ? emailInput.value.trim().toLowerCase() : '';
    var password = passwordInput ? passwordInput.value : '';
    var passwordConfirm = passwordConfirmInput ? passwordConfirmInput.value : '';

    hideAuthError();
    hideAuthInfo();

    if (!name) {
        showAuthError('名前を入力してください。');
        focusAuthInput(nameInput);
        return;
    }
    if (name.length > 100) {
        showAuthError('名前は100文字以内で入力してください。');
        focusAuthInput(nameInput);
        return;
    }
    if (!isValidEmail(email)) {
        showAuthError('メールアドレスの形式が正しくありません。入力を確認してください。');
        focusAuthInput(emailInput);
        return;
    }
    if (!password || password.length < 6 || password.length > 128) {
        showAuthError('パスワードは6〜128文字で入力してください。');
        focusAuthInput(passwordInput);
        return;
    }
    if (password !== passwordConfirm) {
        showAuthError('パスワード（確認）が一致しません。同じパスワードをもう一度入力してください。');
        focusAuthInput(passwordConfirmInput);
        return;
    }
    if (!checkCaptchaOrWarn()) return;

    var createdUser = null;
    var verificationSent = false;
    try {

        // 1. アカウントを作成する。招待の確認はここでは行わない:
        //    whitelist の get はルール上メール確認済みが必須で、作成直後
        //    （未確認）に読むと招待の有無にかかわらず権限エラーになる。
        //    招待判定は確認後のログイン時 (redirectBasedOnRole) が行う。
        var credential = await auth.createUserWithEmailAndPassword(email, password);
        createdUser = credential.user;

        // 2. 名前を Auth の displayName に保存し（確認後のログインでプロフィール
        //    作成に使う）、確認メールを送る。プロフィールはここでは作らない
        //    （ルール v3.18: 招待経由の本人作成は email_verified 必須）。
        try { await createdUser.updateProfile({ displayName: name }); } catch (e) {
            console.warn('Failed to save display name:', e);
        }
        await createdUser.sendEmailVerification();
        verificationSent = true;
        // 確認メールの連送抑止のため、再設定メールと同様に送信自体を
        // ロボット認証の失敗回数に数える（成功でリセットすると、招待の
        // 有無が分かる前に任意のアドレスへ送り続けられてしまうため）。
        var captchaJustShownOnSend = recordAuthFailure();

        // 3. 確認リンクを開いてからログインしてもらうため、いったんサインアウトする
        try { await auth.signOut(); } catch (e) { /* 案内表示は続ける */ }
        await clearLocalUserData({ skipFirestore: true });
        createdUser = null; // アカウントは残す（catch 側の削除を走らせない）
        showVerificationNotice(true, captchaJustShownOnSend
            ? 'ログイン時にロボットでないことの確認が表示されます。完了してからログインしてください。' : '');
        resetCaptcha();
    } catch (error) {
        console.error("Registration failed:", error);
        // アカウントだけ作れて確認メールも送れなかった場合は、孤立アカウントを残さないよう削除を試みる
        // （確認メール送信済みならアカウントは残し、再送・ログインで続きができる）
        if (createdUser && !verificationSent) {
            try { await createdUser.delete(); } catch (e) { console.warn('Failed to delete orphan account:', e); }
            try { await auth.signOut(); } catch (e) { /* 無視 */ }
            // ログイン画面に留まって再試行できるよう Firestore 消去だけ省く
            await clearLocalUserData({ skipFirestore: true });
        }
        var captchaJustShownOnError = shouldCountAuthFailure(error) ? recordAuthFailure() : false;
        showAuthError('登録に失敗しました。' + authErrorMessageJa(error)
            + (error && error.code === 'auth/email-already-in-use'
                ? '登録済みの方はログインしてください。パスワードが分からない場合は、ログイン画面の「パスワードをお忘れですか？」から再設定できます。' : '')
            + (captchaJustShownOnError ? ' ロボットでないことの確認が表示されました。完了してから再度お試しください。' : ''), error);
        resetCaptcha();
    }
}

// ------------------------------------------------------------
// Login with Google / Microsoft（共通処理）
// ------------------------------------------------------------
async function handleOAuthLogin(provider, providerLabel, button) {
    if (!beginAuthOperation(button)) return;
    try {
        await handleOAuthLoginInner(provider, providerLabel, button);
    } finally {
        endAuthOperation(button);
    }
}

async function handleOAuthLoginInner(provider, providerLabel, button) {
    hideAuthError();
    hideAuthInfo();
    if (!checkCaptchaOrWarn()) return;

    try {
        await auth.signInWithPopup(provider);
        recordAuthSuccess();
        // プロフィールが無い場合は招待を確認する。招待が無ければアカウント自体を削除する。
        await redirectBasedOnRole(true);
    } catch (error) {
        // ソーシャルログインの失敗・キャンセルでは失敗カウンタを増やさない
        console.error(providerLabel + " Login failed:", error);
        if (error && (error.code === 'auth/popup-closed-by-user'
                || error.code === 'auth/cancelled-popup-request')) {
            // 本人が閉じただけなので、エラー色ではなく案内として出す
            showAuthInfo(providerLabel + 'ログインをキャンセルしました。続ける場合は、もう一度ボタンを押してください。');
        } else {
            showAuthError(providerLabel + 'ログインに失敗しました。' + authErrorMessageJa(error), error);
        }
        resetCaptcha();
    }
}

// Login with Google (ログイン画面・新規登録画面の両ボタンから呼ばれる。
// 招待があれば登録も自動で完了する)
async function handleGoogleLogin(button) {
    var provider = new firebase.auth.GoogleAuthProvider();
    await handleOAuthLogin(provider, 'Google', button || document.getElementById('google-btn'));
}

// Login with Microsoft (同上)
async function handleMicrosoftLogin(button) {
    var provider = new firebase.auth.OAuthProvider('microsoft.com');
    await handleOAuthLogin(provider, 'Microsoft', button || document.getElementById('microsoft-btn'));
}

// ------------------------------------------------------------
// パスワード再設定
// ------------------------------------------------------------
async function handlePasswordReset() {
    var button = document.getElementById('reset-btn');
    if (!beginAuthOperation(button)) return;
    try {
        await handlePasswordResetInner();
    } finally {
        endAuthOperation(button);
    }
}

async function handlePasswordResetInner() {
    var emailInput = document.getElementById('reset-email');
    var loginEmailInput = document.getElementById('email');
    var button = document.getElementById('reset-btn');
    var email = emailInput ? emailInput.value.trim().toLowerCase() : '';
    if (!email && loginEmailInput) {
        email = loginEmailInput.value.trim().toLowerCase();
        if (emailInput) emailInput.value = email;
    }

    hideAuthError();
    hideAuthInfo();

    if (!isValidEmail(email)) {
        showAuthError('メールアドレスの形式が正しくありません。入力を確認してください。');
        focusAuthInput(emailInput);
        return;
    }
    // メール爆撃対策: 失敗カウンタが閾値以上なら hCaptcha 必須。
    // 再設定メールの送信自体もカウンタに数え、連送でゲートが掛かるようにする。
    if (!checkCaptchaOrWarn()) return;

    try {
        await auth.sendPasswordResetEmail(email);
        var captchaJustShownOnReset = recordAuthFailure();
        resetCaptcha();
        // 未登録アドレスでも成功として返る設定があり得るため断定しない
        showAuthInfo('登録されているメールアドレスの場合は、パスワード再設定用のメールを送信しました。'
            + 'メール内のリンクから新しいパスワードを設定してください。'
            + '届かない場合は、アドレスの入力間違いと迷惑メールフォルダを確認してください。'
            + (captchaJustShownOnReset
                ? '次回からロボットでないことの確認が表示されます。完了してからお試しください。' : ''));
    } catch (error) {
        console.error("Password reset failed:", error);
        var captchaJustShownOnResetError = recordAuthFailure();
        showAuthError('パスワード再設定メールの送信に失敗しました。' + authErrorMessageJa(error)
            + (captchaJustShownOnResetError
                ? ' ロボットでないことの確認が表示されました。完了してから再度お試しください。' : ''), error);
        resetCaptcha();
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
        // プロフィール未作成（招待前・招待なし）の場合、ルール上
        // 自分の users 文書の get 自体が権限エラーになることがある。
        // その場合は「プロフィールなし」として招待判定へ進み、
        // 招待が無ければ分かりやすい案内を出す（汎用エラーにしない）。
        let userDoc;
        try {
            userDoc = await db.collection('users').doc(user.uid).get();
        } catch (profileError) {
            if (profileError && (profileError.code === 'permission-denied' ||
                profileError.code === 'failed-precondition')) {
                userDoc = { exists: false, data: function () { return null; } };
            } else {
                throw profileError;
            }
        }

        // 転校移行: 受け入れ済みなら移行元データを自動削除する。
        // 移行元プロフィールが消えたら、下の招待分岐で移行先
        // プロフィール作成へそのまま進む。
        try {
            var cleanupProfile = userDoc.exists ? userDoc.data() : null;
            if (!cleanupProfile || cleanupProfile.role === 'student') {
                var cleanup = await maybeAutoTransferSourceCleanup(user, cleanupProfile);
                if (cleanup && cleanup.profileGone && userDoc.exists) {
                    try {
                        userDoc = await db.collection('users').doc(user.uid).get();
                    } catch (regetError) {
                        if (!regetError || (regetError.code !== 'permission-denied'
                                && regetError.code !== 'failed-precondition')) {
                            throw regetError;
                        }
                        // 移行元プロフィール削除後は自分の文書が無く
                        // get が権限エラーになる。「プロフィールなし」
                        // として下の招待分岐へ進む。
                        userDoc = { exists: false, data: function () { return null; } };
                    }
                }
            }
        } catch (e) {
            console.warn('Transfer source cleanup failed (will retry next login):', e);
        }

        if (!userDoc.exists) {
            // メール+パスワード登録で未確認の間はプロフィール作成を試みない
            // （ルールでも拒否される）。確認案内＋再送ボタンを出して止める。
            // 既にプロフィールがある既存ユーザーはこの分岐に入らないため影響なし。
            if (isPasswordProviderUser(user)) {
                if (typeof user.reload === 'function') { try { await user.reload(); } catch (e) { /* 判定は続ける */ } }
                if (!user.emailVerified) {
                    showVerificationNotice();
                    return;
                }
            }

            // 招待は文書ID = メールアドレスで get する（ルール v3 前提）
            // 招待なし・メール未確認等で権限エラーになる場合も
            // 「招待なし」として案内する（汎用エラーにしない）。
            let invite = null;
            try {
                invite = await fetchInvite(user.email);
            } catch (inviteError) {
                if (!inviteError || (inviteError.code !== 'permission-denied' &&
                    inviteError.code !== 'failed-precondition')) {
                    throw inviteError;
                }
            }

            if (invite && invite.role === 'parent') {
                // 保護者アカウントは廃止済み。招待が残っていてもプロフィールは作成しない。
                var parentAccountDeleted = false;
                if (deleteUninvited) {
                    try {
                        await user.delete();
                        parentAccountDeleted = true;
                    } catch (e) {
                        console.warn('Failed to delete parent-invited account:', e);
                    }
                }
                await forceSignOutWithCleanup(PARENT_ACCOUNT_CLOSED_MESSAGE, { alreadySignedOut: parentAccountDeleted });
                return;
            }

            // 招待の期限切れ・内容不正は、汎用の権限エラーにせず
            // 再招待の依頼として案内する（ルールでも作成は拒否される）。
            var inviteExpiresAt = invite && invite.expiresAt
                && typeof invite.expiresAt.toDate === 'function'
                ? invite.expiresAt.toDate().getTime() : null;
            if (invite && inviteExpiresAt !== null && inviteExpiresAt <= Date.now()) {
                await forceSignOutWithCleanup('招待の有効期限が切れています。学校の管理者に、もう一度招待を依頼してください。');
                return;
            }
            if (invite && GB_ALLOWED_ROLES.indexOf(invite.role) === -1) {
                await forceSignOutWithCleanup('招待の内容を確認できませんでした。学校の管理者に、招待のやり直しを依頼してください。');
                return;
            }

            if (invite) {
                await createProfileFromInvite(user, invite, user.displayName);

                // Re-fetch to confirm
                userDoc = await db.collection('users').doc(user.uid).get();
            } else {
                var uninvitedAccountDeleted = false;
                if (deleteUninvited) {
                    // 招待されていないアカウントは残さない（作成直後なので本人の操作として削除できる）
                    try {
                        await user.delete();
                        uninvitedAccountDeleted = true;
                    } catch (e) {
                        console.warn('Failed to delete uninvited account:', e);
                    }
                }
                await forceSignOutWithCleanup(NOT_INVITED_MESSAGE, { alreadySignedOut: uninvitedAccountDeleted });
                return;
            }
        }

        const userData = userDoc.data();

        // 緊急ロックアウト・利用停止・保護者・不明ロールは、役割を問わずここで止める
        // (アカウント無効化が間に合っていない場合の保険。判定は共通チェックに集約)
        const accessBlockReason = checkProfileAccess(userData);
        if (accessBlockReason) {
            await forceSignOutWithCleanup(accessBlockReason);
            return;
        }

        // 管理者でメール未確認 (直接作成された管理者など) は、MFA コードが
        // 送られず行き止まりになるため、先に確認案内＋再送ボタンを出す
        // (2026-12-24)。サインイン状態のまま止めるので再送が押せる。
        if (GB_ADMIN_ROLES.indexOf(userData.role) !== -1 && isPasswordProviderUser(user)) {
            if (typeof user.reload === 'function') { try { await user.reload(); } catch (e) { /* 判定は続ける */ } }
            if (!user.emailVerified) {
                showVerificationNotice();
                return;
            }
        }

        // 初回変更強制は廃止済み (ensurePasswordChanged は常時 true)。
        if (userData.mustChangePassword === true) {
            var pwOk = await ensurePasswordChanged(user, userData);
            if (!pwOk) {
                await forceSignOutWithCleanup('パスワードの変更をキャンセルしました。');
                return;
            }
            userData.mustChangePassword = false;
        }

        // 管理者 MFA: メール確認コード通過前は管理画面へ進ませない
        if (GB_ADMIN_ROLES.indexOf(userData.role) !== -1) {
            var mfaOk = await ensureAdminMfa(user, userData);
            if (!mfaOk) {
                await forceSignOutWithCleanup('管理者ログイン確認をキャンセルしました。');
                return;
            }
        }

        // 個人情報暗号化: テナント鍵を取得してから進む。
        // 鍵未発行テナント / GAS未設定の平文運用だけ鍵なしで進める。
        // それ以外の取得失敗は、本人の氏名が平文でも進めない
        // (他人のデータは暗号化されており、鍵なしでは表示・保存が壊れる)。
        if (!window.FieldCrypto) {
            await forceSignOutWithCleanup('データを安全に扱う仕組みを読み込めないためログインできません。ページを再読み込みしてください。');
            return;
        }
        if (window.FieldCrypto) {
            try {
                var tenantIdForKey = userData.tenantId ||
                    ((Array.isArray(userData.affiliations) && userData.affiliations[0]) || {}).tenantId;
                if (tenantIdForKey) window.FieldCrypto.setCurrentTenant(tenantIdForKey);
                // super_admin は所属テナントが無いため全テナント鍵を一括取得する
                // (横断閲覧で enc:v2 のまま表示されるのを防ぐ)。
                var fetchKeyOnce = async function () {
                    return userData.role === 'super_admin'
                        ? (await window.FieldCrypto.ensureAllKeys(user)).ok
                        : await window.FieldCrypto.ensureKey(user, tenantIdForKey);
                };
                var gotKey = await fetchKeyOnce();
                if (!gotKey && (window.FieldCrypto.isEncryptedValue(userData.name)
                    || !gbKeyFailureIsPlaintextOperation())) {
                    // GAS の一時的な失敗に備えて1回だけ再試行する。
                    await new Promise(function (r) { setTimeout(r, 1000); });
                    gotKey = await fetchKeyOnce();
                    if (!gotKey && (window.FieldCrypto.isEncryptedValue(userData.name)
                        || !gbKeyFailureIsPlaintextOperation())) {
                        console.warn('FieldCrypto: no key:', window.FieldCrypto.lastKeyError());
                        await forceSignOutWithCleanup(gbKeyFailureGuidance());
                        return;
                    }
                }
                if (gotKey) {
                    // 鍵取得前に読んだプロフィールは暗号文のままの可能性があるため読み直す
                    var freshDoc = await db.collection('users').doc(user.uid).get();
                    if (freshDoc.exists) Object.assign(userData, freshDoc.data());
                }
            } catch (e) {
                console.warn('FieldCrypto key fetch failed:', e);
                // 例外で鍵確保を判定できない場合も、暗号化プロフィールでは進めない。
                if (window.FieldCrypto.isEncryptedValue(userData.name)) {
                    await forceSignOutWithCleanup(gbKeyFailureGuidance());
                    return;
                }
            }
        }

        // 転校移行の引継ぎ予約があれば取り込む
        await applyTransferImport(user, userData);

        // ログイン方式をプロフィールに記録する (既存ユーザーはここで付く)
        await syncAuthProviders(user, userData);

        // 公開プロフィール（氏名・role・schoolId のみ）を同期する
        await syncPublicProfile(user, userData);

        const role = userData.role;

        switch (role) {
            case 'super_admin':
                _authNavigatingAway = true; window.location.href = 'super-admin.html';
                break;
            case 'tenant_admin':
                _authNavigatingAway = true; window.location.href = 'tenant-admin.html';
                break;
            case 'school_admin':
                _authNavigatingAway = true; window.location.href = 'school-admin.html';
                break;
            case 'teacher':
                _authNavigatingAway = true; window.location.href = 'teacher-dashboard.html';
                break;
            case 'student':
                _authNavigatingAway = true; window.location.href = 'student-dashboard.html';
                break;
            default:
                // parent・不明ロールは上の共通チェックで弾かれるため通常ここには来ない
                console.error("Unknown role:", role);
                await forceSignOutWithCleanup('アカウントの種類を確認できませんでした。学校の管理者に連絡してください。');
        }

    } catch (error) {
        console.error("Error fetching user profile:", error);
        if (error && !error.code && error.message
                && /[ぁ-んァ-ヶ一-龠]/.test(error.message)) {
            // 鍵未発行・MFAキャンセル等の自前案内はそのまま出す
            // (「取得に失敗しました。キャンセルしました」のような矛盾を避ける)
            showAuthError(String(error.message), error);
        } else {
            showAuthError('アカウント情報の取得に失敗しました。' + authErrorMessageJa(error), error);
        }
    }
}

// ------------------------------------------------------------
// 端末内の利用者データの共通消去（共有端末対策）
// ログアウト・強制サインアウトのどちらもここを通す。
// 消すもの:
//   - Firestore のローカルキャッシュ（terminate → clearPersistence）
//   - GAKU-Talk キャッシュ・よく使う絵文字 (gakutalk:*)
//   - GAKU-Talk の下書き (gtdraft:*、未送信文が残るため)
//   - 旧SOS機能の再送待ち記録 (gb-sos-last-sent:*、廃止前の残存分)
//   - Q&A の役割表示用キー (gb-qa-role 等、qa.html が保存する)
//   - ホワイトボードの IndexedDB (GakuBoardDB、ボードのスナップショット)
// 消さないもの: 文字サイズ・会議の音声設定などの端末設定、
//   hCaptcha の失敗回数（消すと Bot 抑止がリセットされてしまうため）。
// 消去に失敗しても呼び出し側のサインアウト自体は止めない。
// ------------------------------------------------------------
function deleteIndexedDbByName(name) {
    return new Promise(function (resolve) {
        var settled = false;
        var done = function () { if (!settled) { settled = true; resolve(); } };
        try {
            if (typeof indexedDB === 'undefined') { done(); return; }
            var request = indexedDB.deleteDatabase(name);
            request.onsuccess = done;
            request.onerror = done;
            // 別タブ（ホワイトボード等）が開いていると blocked になる。
            // 削除は接続が閉じれば進むため、ここでは長く待たずに進める。
            request.onblocked = function () { setTimeout(done, 2000); };
            setTimeout(done, 3000);
        } catch (e) { done(); }
    });
}

// options.skipFirestore: ログイン画面に留まったまま再試行させる経路用。
// Firestore を terminate すると読み直すまで使えなくなるため、その場合だけ省く
// （キー・IndexedDB の消去は行う）。
async function clearLocalUserData(options) {
    var opts = options || {};
    var userDataKeyPrefixes = ['gakutalk:', 'gtdraft:', 'gb-sos-last-sent:', 'gb-key-reload:', 'gb-allkeys-reload:', 'gb-last-class:'];
    var userDataExactKeys = ['gb-qa-role', 'gb-role', 'gb_role', 'gakuboard-role', 'userRole', 'role', '_gb_tk_v1', '_gb_tk_tenant_v1', '_gb_mfa_v1'];
    if (window.FieldCrypto) window.FieldCrypto.clearKeys();
    if (window.AdminMfa) window.AdminMfa.clear();
    var isUserDataKey = function (k) {
        return !!k && (userDataExactKeys.indexOf(k) !== -1
            || userDataKeyPrefixes.some(function (p) { return k.indexOf(p) === 0; }));
    };
    [window.sessionStorage, window.localStorage].forEach(function (storage) {
        try {
            Object.keys(storage).forEach(function (k) { if (isUserDataKey(k)) storage.removeItem(k); });
        } catch (e) { /* 使えない環境では無視 */ }
    });

    // ホワイトボードのスナップショット (whiteboard.html の GakuBoardDB)。
    // 将来 DB 名が増えても拾えるよう、列挙できる環境では名前で絞って消す。
    var idbNames = ['GakuBoardDB'];
    try {
        if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
            var dbs = await indexedDB.databases();
            (dbs || []).forEach(function (d) {
                if (d && d.name && /gaku|whiteboard/i.test(d.name) && idbNames.indexOf(d.name) === -1) {
                    idbNames.push(d.name);
                }
            });
        }
    } catch (e) { /* 列挙できない環境では既知の名前だけ消す */ }
    await Promise.all(idbNames.map(deleteIndexedDbByName));

    try {
        if (!opts.skipFirestore && window.db) {
            await db.terminate();
            if (typeof db.clearPersistence === 'function') {
                await db.clearPersistence();
            } else if (typeof firebase !== 'undefined' && firebase.firestore && typeof firebase.firestore().clearPersistence === 'function') {
                await firebase.firestore().clearPersistence();
            }
        }
    } catch (e) {
        console.warn('Failed to clear Firestore local cache:', e);
    }
}

// 強制サインアウト（利用停止・緊急ロックアウト・保護者・招待なし・不明ロール）。
// signOut → 共通消去 → ログイン画面へ戻し、理由を1回だけ表示する。
// signOut に失敗した場合は遷移せずエラーを表示する（消去もしない。
// セッションが残っている状態でキャッシュだけ消すと画面が壊れるため）。
// options.alreadySignedOut: アカウント削除済み等で既にサインアウト状態の場合 true。
async function forceSignOutWithCleanup(message, options) {
    var opts = options || {};
    if (!opts.alreadySignedOut) {
        try {
            await auth.signOut();
        } catch (error) {
            console.error('Forced sign-out failed:', error);
            // signOut 失敗時も暗号化鍵と MFA トークンだけは消す (共有端末対策)
            try { if (window.FieldCrypto) window.FieldCrypto.clearKeys(); } catch (e) {}
            try { if (window.AdminMfa) window.AdminMfa.clear(); } catch (e) {}
            try { sessionStorage.removeItem('_gb_tk_v1'); sessionStorage.removeItem('_gb_tk_tenant_v1'); sessionStorage.removeItem('_gb_mfa_v1'); } catch (e) {}
            showAuthError((message ? message + '\n' : '')
                + 'サインアウトに失敗しました。通信環境を確認して、ページを再読み込みしてください。');
            return false;
        }
    }
    await clearLocalUserData();
    try {
        if (message) sessionStorage.setItem('gb-auth-flash', message);
    } catch (e) { /* 理由表示は補助。遷移は続ける */ }
    _authNavigatingAway = true; window.location.href = 'login.html';
    return true;
}

// ------------------------------------------------------------
// Logout function (to be used in dashboards)
// signOut が成功してから共通消去を行い、ログイン画面へ遷移する。
// signOut に失敗した場合は遷移せずエラーを表示する（セッションは残るため
// そのまま再試行できる）。
// ------------------------------------------------------------
var _logoutInProgress = false;
async function handleLogout() {
    if (_logoutInProgress) return;
    _logoutInProgress = true;
    try {
        await auth.signOut();
    } catch (error) {
        console.error('Logout failed:', error);
        // signOut 失敗時も暗号化鍵と MFA トークンだけは消す (共有端末対策)
        try { if (window.FieldCrypto) window.FieldCrypto.clearKeys(); } catch (e) {}
        try { if (window.AdminMfa) window.AdminMfa.clear(); } catch (e) {}
        try { sessionStorage.removeItem('_gb_tk_v1'); sessionStorage.removeItem('_gb_tk_tenant_v1'); sessionStorage.removeItem('_gb_mfa_v1'); } catch (e) {}
        _logoutInProgress = false;
        showAuthError('ログアウトに失敗しました。通信環境を確認して、もう一度お試しください。', error);
        return;
    }
    await clearLocalUserData();
    _authNavigatingAway = true; window.location.href = 'login.html';
}

// ------------------------------------------------------------
// プロフィール必須・利用停止・緊急ロックアウト・保護者・不明ロールの
// 共通ブロック（auth.js を読み込む全画面）
// サインイン中のプロフィールが共通チェックに引っかかったら、共通消去つきで
// 強制サインアウトしログイン画面へ戻す（理由はログイン画面で表示）。
// ログイン画面自体は redirectBasedOnRole 側で判定するため対象外。
// 描画前に自前で同じ共通チェックを行う画面（GAKU-Talk）は、読み込み前に
// window.__gbOwnAccessCheck = true を立てて二重実行を避けること。
// ------------------------------------------------------------
(function () {
    if (typeof window === 'undefined' || !window.__firebaseReady || typeof window.__firebaseReady.then !== 'function') return;
    if (/login\.html$/.test(window.location.pathname)) return;
    if (window.__gbOwnAccessCheck) return;
    window.__firebaseReady.then(function () {
        if (typeof auth === 'undefined' || typeof db === 'undefined') return;
        auth.onAuthStateChanged(async function (user) {
            if (!user) return;
            try {
                var doc;
                try {
                    doc = await db.collection('users').doc(user.uid).get();
                } catch (profileError) {
                    if (profileError && (profileError.code === 'permission-denied'
                            || profileError.code === 'failed-precondition')) {
                        // 自分の users 文書が無い場合、get 自体が権限エラーになる。
                        // 壊れた画面に置き去りにせず、理由を出してログインへ戻す。
                        await forceSignOutWithCleanup(checkProfileAccess(null));
                        return;
                    }
                    throw profileError;
                }
                var profile = doc.exists ? doc.data() : null;
                var blockReason = checkProfileAccess(profile);
                if (blockReason) {
                    await forceSignOutWithCleanup(blockReason);
                    return;
                }
                // 初回変更強制は廃止済み。
                if (profile && profile.mustChangePassword === true) {
                    var pwOk2 = await ensurePasswordChanged(user, profile);
                    if (!pwOk2) {
                        await forceSignOutWithCleanup('パスワードの変更をキャンセルしました。');
                        return;
                    }
                }
                // 管理画面への直接アクセスでも MFA を必須にする
                // (鍵キャッシュがあると下の鍵取得経路を通らず素通りするため)
                if (profile && /(tenant-admin|school-admin|super-admin)\.html$/.test(window.location.pathname)) {
                    var mfaOk2 = await ensureAdminMfa(user, profile);
                    if (!mfaOk2) {
                        await forceSignOutWithCleanup('管理者ログイン確認をキャンセルしました。');
                        return;
                    }
                }
                // 暗号化鍵の常時確保: 直接アクセス・別タブ・セッション復元では
                // sessionStorage に鍵が無い。自分の氏名が平文でも他人の氏名・
                // お知らせ・課題等は暗号化されているため、氏名の暗号化有無に
                // かかわらず所属テナントの鍵を取り直す。管理者は MFA 通過後で
                // ないと GAS が鍵を渡さないため先に MFA を通す (監査・年度更新・
                // 行事・時間割など管理系画面でも同じ)。
                if (profile && !window.FieldCrypto) {
                    await forceSignOutWithCleanup('データを安全に扱う仕組みを読み込めないため表示できません。ページを再読み込みしてください。');
                    return;
                }
                if (profile && window.FieldCrypto) {
                    var tid = profile.tenantId ||
                        ((Array.isArray(profile.affiliations) && profile.affiliations[0]) || {}).tenantId;
                    if (tid) window.FieldCrypto.setCurrentTenant(tid);
                    var isAdmin = GB_ADMIN_ROLES.indexOf(profile.role) !== -1;
                    if (isAdmin) {
                        var mfaOk3 = await ensureAdminMfa(user, profile);
                        if (!mfaOk3) {
                            await forceSignOutWithCleanup('管理者ログイン確認をキャンセルしました。');
                            return;
                        }
                    }
                    var reloadFlag = 'gb-key-reload:' + user.uid;
                    if (profile.role === 'super_admin') {
                        var allRes = await window.FieldCrypto.ensureAllKeys(user);
                        if (allRes.ok && allRes.newly > 0 && !sessionStorage.getItem(reloadFlag)) {
                            sessionStorage.setItem(reloadFlag, '1');
                            window.location.reload();
                            return;
                        }
                        if (allRes.ok && allRes.newly === 0) {
                            try { sessionStorage.removeItem(reloadFlag); } catch (e) { /* ignore */ }
                        }
                        if (!allRes.ok || (allRes.missing && allRes.missing.length) ||
                            (allRes.corrupt && allRes.corrupt.length)) {
                            console.warn('FieldCrypto: some tenant keys unavailable:',
                                allRes.missing, allRes.corrupt, window.FieldCrypto.lastKeyError());
                        }
                        // 一部テナントの鍵欠落は警告に留めるが、鍵が1つも無く
                        // 取得も失敗している場合は鍵なしで進めない
                        // (平文運用構成を除く)。
                        if (!allRes.ok && !gbKeyFailureIsPlaintextOperation()
                            && !(typeof window.FieldCrypto.hasAnyKey === 'function'
                                && window.FieldCrypto.hasAnyKey(user.uid))) {
                            await forceSignOutWithCleanup(gbKeyFailureGuidance());
                            return;
                        }
                    } else if (tid) {
                        var hadKey = window.FieldCrypto.hasKey(tid);
                        var got = hadKey || await window.FieldCrypto.ensureKey(user, tid);
                        if (got && !hadKey && !sessionStorage.getItem(reloadFlag)) {
                            // 鍵取得前に描画された enc:v2 表示を直すため1回だけ再読み込み
                            sessionStorage.setItem(reloadFlag, '1');
                            window.location.reload();
                            return;
                        }
                        if (got && hadKey) {
                            try { sessionStorage.removeItem(reloadFlag); } catch (e) { /* ignore */ }
                        }
                        if (!got) {
                            console.warn('FieldCrypto: no key for tenant:', window.FieldCrypto.lastKeyError());
                            // 鍵未発行 / GAS未設定の平文運用だけ鍵なしで進める。
                            // それ以外の失敗は氏名が平文でも進めない (1回だけ再試行)。
                            if (window.FieldCrypto.isEncryptedValue(profile.name)
                                || !gbKeyFailureIsPlaintextOperation()) {
                                await new Promise(function (r) { setTimeout(r, 1000); });
                                got = await window.FieldCrypto.ensureKey(user, tid);
                                if (got && !sessionStorage.getItem(reloadFlag)) {
                                    sessionStorage.setItem(reloadFlag, '1');
                                    window.location.reload();
                                    return;
                                }
                                if (!got && (window.FieldCrypto.isEncryptedValue(profile.name)
                                    || !gbKeyFailureIsPlaintextOperation())) {
                                    await forceSignOutWithCleanup(gbKeyFailureGuidance());
                                    return;
                                }
                            }
                        }
                    }
                }
            } catch (e) {
                // 判定に失敗しても画面は止めない（通信復旧後の再読み込みで再判定される）
                console.warn('profile access check failed:', e);
            }
        });
    }).catch(function () { /* 初期化失敗時の表示は firebase-ready 側に任せる */ });
})();

// 未ログインガード (2026-12-26): 保護ページは Auth 状態を判定し、
// 未ログインなら即ログイン画面へ。MFA はログインの代替ではない。
(function () {
    var PROTECTED = /(tenant-admin|school-admin|super-admin|teacher-dashboard|student-dashboard|gakutalk|meeting|screenshare|whiteboard|submissions|quiz|stats|events|timetable|audit-log|rollover)\.html$/;
    if (!PROTECTED.test(window.location.pathname)) return;
    if (!window.__firebaseReady || typeof window.__firebaseReady.then !== 'function') return;
    window.__firebaseReady.then(function () {
        if (typeof auth === 'undefined') return;
        var unsub = auth.onAuthStateChanged(function (user) {
            unsub();
            if (!user) window.location.replace('login.html');
        });
    }).catch(function () {});
})();
