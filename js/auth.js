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
    if (error && error.message && /[ぁ-んァ-ヶ一-龠]/.test(error.message) && !error.code) {
        return String(error.message);
    }
    return 'うまくいきませんでした。時間をおいて再度お試しください。' +
        '直らない場合は、学校の管理者に連絡してください。';
}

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

function showAuthError(message, error) {
    var errorDiv = document.getElementById('error-message');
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
    refreshCaptchaGate();
}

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
    } catch (e) { }
}

function captchaRequired() {
    if (!document.querySelector('.h-captcha')) return false;
    return _captchaFailures >= CAPTCHA_FAILURE_THRESHOLD;
}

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
        if (typeof hcaptcha === 'undefined') {
            var notice = document.getElementById('captcha-load-error');
            if (notice) notice.classList.remove('hidden');
        }
        return true;
    }
    return false;
}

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

function refreshCaptchaGate() {
    var loadingNote = document.getElementById('auth-loading');
    if (loadingNote) loadingNote.classList.add('hidden');
    var required = captchaRequired();
    var section = document.getElementById('captcha-section');
    if (section) {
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
        if (_authOperationInProgress) {
            buttons[i].disabled = true;
            continue;
        }
        buttons[i].disabled = required && !_captchaVerified;
    }
}

function hasCaptchaToken() {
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
        try { hcaptcha.reset(); } catch (e) { }
    }
    refreshCaptchaGate();
}

function checkCaptchaOrWarn() {
    if (hasCaptchaToken()) return true;
    showAuthError('ロボットでないことの確認を完了してください。');
    return false;
}

refreshCaptchaGate();

(function () {
    try {
        if (!/login\.html$/.test(window.location.pathname)) return;
        var flash = sessionStorage.getItem('gb-auth-flash');
        if (flash) {
            sessionStorage.removeItem('gb-auth-flash');
            showAuthError(flash);
        }
    } catch (e) { }
})();

function isValidEmail(email) {
    return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(email);
}

function focusAuthInput(input) {
    if (input && typeof input.focus === 'function') input.focus();
}

function shouldCountAuthFailure(error) {
    var code = error && error.code;
    return code === 'auth/wrong-password' || code === 'auth/invalid-credential'
        || code === 'auth/invalid-login-credentials' || code === 'auth/user-not-found'
        || code === 'auth/invalid-email' || code === 'auth/email-already-in-use'
        || code === 'auth/weak-password';
}

var NOT_INVITED_MESSAGE = '招待されていません。学校の管理者に招待を依頼してください。招待を受けたメールアドレスでログインしているかも確認してください。後から招待された場合は、登録し直さず、同じ方法でもう一度ログインしてください。';

var SUSPENDED_MESSAGE = 'このアカウントは利用停止中です。学校の管理者に連絡してください。';

var LOCKED_MESSAGE = 'このアカウントは緊急停止中です。学校の管理者にお問い合わせください。';

var PARENT_ACCOUNT_CLOSED_MESSAGE = '保護者アカウントは終了しました。お子さんのアカウントからご覧ください。';

var GB_ALLOWED_ROLES = ['super_admin', 'tenant_admin', 'school_admin', 'teacher', 'student'];
var GB_ADMIN_ROLES = ['super_admin', 'tenant_admin', 'school_admin'];

function gbKeyFailureIsPlaintextOperation() {
    if (!window.FieldCrypto || typeof window.FieldCrypto.lastKeyError !== 'function') return true;
    var reason = window.FieldCrypto.lastKeyError();
    return reason === null || reason === undefined
        || reason === 'noKey' || reason === 'not-configured';
}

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

var _adminMfaLoadPromise = null;
// MFA成功時のcustom claim反映（getIdToken(true)）はAdminMfa.ensure内で
// 行う。ここを通る全経路（ログイン・管理画面・招待登録）で共通。
function ensureAdminMfa(user, profile) {
    if (!profile || GB_ADMIN_ROLES.indexOf(profile.role) === -1) {
        return Promise.resolve(true);
    }
    if (window.AdminMfa) return window.AdminMfa.ensure(user, profile);
    if (!_adminMfaLoadPromise) {
        _adminMfaLoadPromise = new Promise(function (resolve, reject) {
            var s = document.createElement('script');
            s.src = 'js/admin-mfa.js?v=20270101n';
            s.addEventListener('load', resolve);
            s.addEventListener('error', reject);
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
var _adminPasswordLoadPromise = null;
function ensurePasswordChanged(user, profile) {
    if (!profile || profile.mustChangePassword !== true) {
        return Promise.resolve(true);
    }
    if (window.GbAdminPassword) {
        return window.GbAdminPassword.ensureChanged(user, profile)
            .catch(function (e) {
                console.error('password change gate failed:', e);
                return false;
            });
    }
    if (!_adminPasswordLoadPromise) {
        _adminPasswordLoadPromise = new Promise(function (resolve, reject) {
            var s = document.createElement('script');
            s.src = 'js/admin-password.js?v=20270101n';
            s.addEventListener('load', resolve);
            s.addEventListener('error', reject);
            document.head.appendChild(s);
        });
    }
    return _adminPasswordLoadPromise.then(function () {
        return window.GbAdminPassword
            ? window.GbAdminPassword.ensureChanged(user, profile)
            : false;
    }).catch(function (e) {
        console.error('admin-password.js load failed:', e);
        _adminPasswordLoadPromise = null;
        return false;
    });
}
function checkProfileAccess(profile) {
    if (!profile) return 'アカウント情報が見つかりませんでした。学校の管理者に連絡してください。';
    if (profile.locked === true) return LOCKED_MESSAGE;
    if (profile.suspended === true) return SUSPENDED_MESSAGE;
    if (profile.role === 'parent') return PARENT_ACCOUNT_CLOSED_MESSAGE;
    if (GB_ALLOWED_ROLES.indexOf(profile.role) === -1) return 'アカウントの種類を確認できませんでした。学校の管理者に連絡してください。';
    return null;
}


async function applyTransferImport(user, userData) {
    try {
        if (!userData || userData.role !== 'student') return;
        var ref = db.collection('transferImports').doc(user.uid);
        var doc = await ref.get();
        if (!doc.exists) return;
        var imp = doc.data() || {};
        if (imp.tenantId !== userData.tenantId) return;
        if (imp.importedAt) {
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

var _adminUtilsLoadPromise = null;
function ensureAdminUtils() {
    if (typeof window.gbCsvDeleteAllUserData === 'function') return Promise.resolve(true);
    if (!_adminUtilsLoadPromise) {
        _adminUtilsLoadPromise = new Promise(function (resolve, reject) {
            var sc = document.createElement('script');
            sc.src = 'js/admin-utils.js?v=20261227m';
            sc.addEventListener('load', resolve);
            sc.addEventListener('error', reject);
            document.head.appendChild(sc);
        });
    }
    return _adminUtilsLoadPromise.then(function () {
        return typeof window.gbCsvDeleteAllUserData === 'function';
    }).catch(function () { return false; });
}

async function maybeAutoTransferSourceCleanup(user, profile) {
    var ref = db.collection('transferImports').doc(user.uid);
    var doc = await ref.get();
    if (!doc.exists) return null;
    var imp = doc.data() || {};
    if (!imp.tenantId) return null;
    var isSourceProfile = profile && profile.tenantId && profile.tenantId !== imp.tenantId;
    var state = imp.sourceDeleteState || 'pending';
    if (state === 'done') return null;
    if (!isSourceProfile && state === 'pending' && !imp.importedAt) {
        try {
            await ref.update({ sourceDeleteState: 'done',
                sourceDeletedAt: firebase.firestore.FieldValue.serverTimestamp() });
        } catch (e) { }
        return null;
    }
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
    if (!claimed) return null;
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
    if (isSourceProfile && typeof window.gbAudit === 'function') {
        try {
            await window.gbAudit('transfer_source_delete', 'user', user.uid,
                profile.name || profile.displayName || '',
                '転校移行に伴い本人ログイン時に移行元データを自動削除' +
                (failed.length ? '（一部失敗: ' + failed.map(function (f) { return f.label; }).join('、') + '）' : ''),
                { tenantId: sourceTenantId, schoolId: sourceSchoolId });
        } catch (e) { }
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
    } catch (e) { }
    if (imp.packageId) {
        try {
            await db.collection('transferPackages').doc(imp.packageId).update({
                status: 'completed',
                completedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        } catch (e) { }
    }
    return { profileGone: profileGone, failed: failed };
}

async function fetchInvite(email) {
    if (!email) return null;
    var inviteDoc = await db.collection('whitelist').doc(email).get();
    if (!inviteDoc.exists) return null;
    return inviteDoc.data();
}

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
        classIds: inviteClassId ? [inviteClassId] : [],
        authProviders: currentAuthProviders(user),
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    if (inviteClassId !== null) {
        profile.classId = inviteClassId;
    }
    return profile;
}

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
        console.warn('Failed to consume invite:', e);
    }
}

function isPasswordProviderUser(user) {
    return !!(user && Array.isArray(user.providerData)
        && user.providerData.some(function (p) { return p && p.providerId === 'password'; }));
}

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
    showAuthInfo((sentJustNow
        ? '確認メールを送りました。メール内のリンクを開いてからログインしてください。招待の確認は、そのログイン時に行います。'
        : 'メールアドレスの確認がまだ完了していません。確認メールのリンクを開いてから、もう一度ログインしてください。')
        + (extraNote || ''));
}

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
        if (typeof showAuthSection === 'function') showAuthSection('login');
        showAuthError('再送するには、先にログインしてください。確認が済んでいないままログインすると、再送ボタンが表示されます。');
        return;
    }
    try {
        if (typeof user.reload === 'function') { try { await user.reload(); } catch (e) { } }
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

async function syncPublicProfile(user, profile, schoolIdOverride) {
    try {
        if (!user || !profile || !profile.role) return;
        if (window.FieldCrypto && window.FieldCrypto.isEncryptedValue(profile.name)) return;
        var aff0 = (Array.isArray(profile.affiliations) && profile.affiliations[0]) || {};
        var schoolId = schoolIdOverride || profile.schoolId || aff0.schoolId || null;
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

        var credential = await auth.createUserWithEmailAndPassword(email, password);
        createdUser = credential.user;

        try { await createdUser.updateProfile({ displayName: name }); } catch (e) {
            console.warn('Failed to save display name:', e);
        }
        await createdUser.sendEmailVerification();
        verificationSent = true;
        var captchaJustShownOnSend = recordAuthFailure();

        try { await auth.signOut(); } catch (e) { }
        await clearLocalUserData({ skipFirestore: true });
        createdUser = null;
        showVerificationNotice(true, captchaJustShownOnSend
            ? 'ログイン時にロボットでないことの確認が表示されます。完了してからログインしてください。' : '');
        resetCaptcha();
    } catch (error) {
        console.error("Registration failed:", error);
        if (createdUser && !verificationSent) {
            try { await createdUser.delete(); } catch (e) { console.warn('Failed to delete orphan account:', e); }
            try { await auth.signOut(); } catch (e) { }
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
        await redirectBasedOnRole(true);
    } catch (error) {
        console.error(providerLabel + " Login failed:", error);
        if (error && (error.code === 'auth/popup-closed-by-user'
                || error.code === 'auth/cancelled-popup-request')) {
            showAuthInfo(providerLabel + 'ログインをキャンセルしました。続ける場合は、もう一度ボタンを押してください。');
        } else {
            showAuthError(providerLabel + 'ログインに失敗しました。' + authErrorMessageJa(error), error);
        }
        resetCaptcha();
    }
}

async function handleGoogleLogin(button) {
    var provider = new firebase.auth.GoogleAuthProvider();
    await handleOAuthLogin(provider, 'Google', button || document.getElementById('google-btn'));
}

async function handleMicrosoftLogin(button) {
    var provider = new firebase.auth.OAuthProvider('microsoft.com');
    await handleOAuthLogin(provider, 'Microsoft', button || document.getElementById('microsoft-btn'));
}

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
    if (!checkCaptchaOrWarn()) return;

    try {
        await auth.sendPasswordResetEmail(email);
        var captchaJustShownOnReset = recordAuthFailure();
        resetCaptcha();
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

async function redirectBasedOnRole(deleteUninvited) {
    const user = auth.currentUser;
    if (!user) return;

    try {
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
                        userDoc = { exists: false, data: function () { return null; } };
                    }
                }
            }
        } catch (e) {
            console.warn('Transfer source cleanup failed (will retry next login):', e);
        }

        if (!userDoc.exists) {
            if (isPasswordProviderUser(user)) {
                if (typeof user.reload === 'function') { try { await user.reload(); } catch (e) { } }
                if (!user.emailVerified) {
                    showVerificationNotice();
                    return;
                }
            }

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

                userDoc = await db.collection('users').doc(user.uid).get();
            } else {
                var uninvitedAccountDeleted = false;
                if (deleteUninvited) {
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

        const accessBlockReason = checkProfileAccess(userData);
        if (accessBlockReason) {
            await forceSignOutWithCleanup(accessBlockReason);
            return;
        }

        if (GB_ADMIN_ROLES.indexOf(userData.role) !== -1 && isPasswordProviderUser(user)) {
            if (typeof user.reload === 'function') { try { await user.reload(); } catch (e) { } }
            if (!user.emailVerified) {
                showVerificationNotice();
                return;
            }
        }

        if (userData.mustChangePassword === true) {
            var pwOk = await ensurePasswordChanged(user, userData);
            if (!pwOk) {
                await forceSignOutWithCleanup('パスワードの変更をキャンセルしました。');
                return;
            }
            userData.mustChangePassword = false;
        }

        if (GB_ADMIN_ROLES.indexOf(userData.role) !== -1) {
            var mfaOk = await ensureAdminMfa(user, userData);
            if (!mfaOk) {
                await forceSignOutWithCleanup('管理者ログイン確認をキャンセルしました。');
                return;
            }
        }

        if (!window.FieldCrypto) {
            await forceSignOutWithCleanup('データを安全に扱う仕組みを読み込めないためログインできません。ページを再読み込みしてください。');
            return;
        }
        if (window.FieldCrypto) {
            try {
                var tenantIdForKey = userData.tenantId ||
                    ((Array.isArray(userData.affiliations) && userData.affiliations[0]) || {}).tenantId;
                if (tenantIdForKey) window.FieldCrypto.setCurrentTenant(tenantIdForKey);
                var fetchKeyOnce = async function () {
                    return userData.role === 'super_admin'
                        ? (await window.FieldCrypto.ensureAllKeys(user)).ok
                        : await window.FieldCrypto.ensureKey(user, tenantIdForKey);
                };
                var gotKey = await fetchKeyOnce();
                if (!gotKey && (window.FieldCrypto.isEncryptedValue(userData.name)
                    || !gbKeyFailureIsPlaintextOperation())) {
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
                    var freshDoc = await db.collection('users').doc(user.uid).get();
                    if (freshDoc.exists) Object.assign(userData, freshDoc.data());
                }
            } catch (e) {
                console.warn('FieldCrypto key fetch failed:', e);
                if (window.FieldCrypto.isEncryptedValue(userData.name)) {
                    await forceSignOutWithCleanup(gbKeyFailureGuidance());
                    return;
                }
            }
        }

        await applyTransferImport(user, userData);

        await syncAuthProviders(user, userData);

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
                console.error("Unknown role:", role);
                await forceSignOutWithCleanup('アカウントの種類を確認できませんでした。学校の管理者に連絡してください。');
        }

    } catch (error) {
        console.error("Error fetching user profile:", error);
        if (error && !error.code && error.message
                && /[ぁ-んァ-ヶ一-龠]/.test(error.message)) {
            showAuthError(String(error.message), error);
        } else {
            showAuthError('アカウント情報の取得に失敗しました。' + authErrorMessageJa(error), error);
        }
    }
}

function deleteIndexedDbByName(name) {
    return new Promise(function (resolve) {
        var settled = false;
        var done = function () { if (!settled) { settled = true; resolve(); } };
        try {
            if (typeof indexedDB === 'undefined') { done(); return; }
            var request = indexedDB.deleteDatabase(name);
            request.addEventListener('success', done);
            request.addEventListener('error', done);
            request.addEventListener('blocked', function () { setTimeout(done, 2000); });
            setTimeout(done, 3000);
        } catch (e) { done(); }
    });
}

// ログアウト時は端末内の保存データを消す（共有端末対策）。失敗回数の記録は消さない。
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
        } catch (e) { }
    });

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
    } catch (e) { }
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

async function forceSignOutWithCleanup(message, options) {
    var opts = options || {};
    if (!opts.alreadySignedOut) {
        try {
            await auth.signOut();
        } catch (error) {
            console.error('Forced sign-out failed:', error);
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
    } catch (e) { }
    _authNavigatingAway = true; window.location.href = 'login.html';
    return true;
}

var _logoutInProgress = false;
async function handleLogout() {
    if (_logoutInProgress) return;
    _logoutInProgress = true;
    try {
        await auth.signOut();
    } catch (error) {
        console.error('Logout failed:', error);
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
                if (profile && profile.mustChangePassword === true) {
                    var pwOk2 = await ensurePasswordChanged(user, profile);
                    if (!pwOk2) {
                        await forceSignOutWithCleanup('パスワードの変更をキャンセルしました。');
                        return;
                    }
                }
                if (profile && /(tenant-admin|school-admin|super-admin)\.html$/.test(window.location.pathname)) {
                    var mfaOk2 = await ensureAdminMfa(user, profile);
                    if (!mfaOk2) {
                        await forceSignOutWithCleanup('管理者ログイン確認をキャンセルしました。');
                        return;
                    }
                }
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
                            try { sessionStorage.removeItem(reloadFlag); } catch (e) { }
                        }
                        if (!allRes.ok || (allRes.missing && allRes.missing.length) ||
                            (allRes.corrupt && allRes.corrupt.length)) {
                            console.warn('FieldCrypto: some tenant keys unavailable:',
                                allRes.missing, allRes.corrupt, window.FieldCrypto.lastKeyError());
                        }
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
                            sessionStorage.setItem(reloadFlag, '1');
                            window.location.reload();
                            return;
                        }
                        if (got && hadKey) {
                            try { sessionStorage.removeItem(reloadFlag); } catch (e) { }
                        }
                        if (!got) {
                            console.warn('FieldCrypto: no key for tenant:', window.FieldCrypto.lastKeyError());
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
                console.warn('profile access check failed:', e);
            }
        });
    }).catch(function () { });
})();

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
