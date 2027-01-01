(function () {
    'use strict';

    var GAS_URL = 'https://gakuboard-admin-password.gakuboard.workers.dev/';
    var FALLBACK_URL = 'https://script.google.com/macros/s/AKfycbzE_Czs3j-A--bb2-EDONlve1yeajt0N4RRfUFwOyfuRH4elDtCS1FOZAcBMoLS1Cgt9Q/exec';

    var PASSWORD_MIN_LENGTH = 8;
    var PASSWORD_MAX_LENGTH = 128;

    var REASON_MESSAGES = {
        auth: 'ログイン状態を確認できませんでした。再ログインしてください。',
        email_unverified: 'あなたのメールアドレスが未確認のため実行できません。メール確認を完了してから、再度ログインしてください。',
        mfa_required: '管理者ログイン確認の有効期限が切れています。一度ログアウトして再ログインし、認証アプリのコードを入力してから実行してください。',
        forbidden: 'このユーザーはあなたの管理範囲外のため、パスワードを設定できません。',
        not_found: '対象ユーザーが見つかりませんでした。一覧を再読み込みしてください。',
        no_password_provider: 'このユーザーはメール+パスワード方式ではないため、パスワードを設定できません。',
        not_changed_yet: 'パスワードがまだ変更されていません。新しいパスワードを設定してください。',
        busy: '混み合っています。少し待ってからお試しください。',
        unavailable: '設定できませんでした。時間をおいて再度お試しください。',
        bad_request: '入力を受け付けられませんでした。パスワードの長さを確認して、もう一度入力してください。'
    };

    function reasonMessage(data) {
        if (data && data.detail && /[ぁ-んァ-ヶ一-龠]/.test(String(data.detail))) {
            return String(data.detail);
        }
        return REASON_MESSAGES[data && data.reason] ||
            'うまくいきませんでした。時間をおいて再度お試しください。';
    }

    function newRequestId() {
        if (window.FieldCrypto && typeof window.FieldCrypto.newRequestId === 'function') {
            return window.FieldCrypto.newRequestId();
        }
        return window.crypto.randomUUID();
    }

    // 同じ依頼の再送では同じrequestIdを使うための照合用ハッシュ。
    // パスワード自体は保持しない（メモリ内のみ、保存・送信しない）。
    function fingerprint(text) {
        if (!window.crypto || !window.crypto.subtle) {
            return Promise.resolve('nohash:' + newRequestId());
        }
        return window.crypto.subtle.digest('SHA-256',
            new TextEncoder().encode(text)).then(function (buf) {
            return Array.prototype.map.call(new Uint8Array(buf), function (b) {
                return ('0' + b.toString(16)).slice(-2);
            }).join('');
        }).catch(function () { return 'nohash:' + newRequestId(); });
    }

    function callGas(user, payload) {
        return user.getIdToken().then(function (idToken) {
            payload.idToken = idToken;
            var opts = { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(payload) };
            var req = window.GBWorkerFetch
                ? window.GBWorkerFetch('admin-password', GAS_URL, FALLBACK_URL, opts, 20000)
                : fetch(GAS_URL, opts);
            return req.then(function (res) {
                return res.json();
            });
        });
    }

    function validateNewPassword(pw, confirmPw) {
        if (!pw || pw.length < PASSWORD_MIN_LENGTH ||
                pw.length > PASSWORD_MAX_LENGTH) {
            return 'パスワードは' + PASSWORD_MIN_LENGTH + '〜' +
                PASSWORD_MAX_LENGTH + '文字で入力してください。';
        }
        if (pw !== pw.trim()) {
            return 'パスワードの前後に空白は使えません。空白を取り除いて入力してください。';
        }
        if (pw !== confirmPw) return '確認用パスワードが一致しません。同じパスワードをもう一度入力してください。';
        return null;
    }


    function buildOverlay(titleText, descText) {
        var previouslyFocused = document.activeElement;
        var overlay = document.createElement('div');
        overlay.style.cssText =
            'position:fixed;inset:0;z-index:99999;background:rgba(17,24,39,.92);' +
            'display:flex;align-items:center;justify-content:center;padding:16px;';
        var box = document.createElement('div');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-labelledby', 'gb-pw-title');
        box.setAttribute('aria-describedby', 'gb-pw-desc');
        box.style.cssText =
            'background:#fff;border-radius:12px;padding:28px;max-width:420px;width:100%;' +
            'box-shadow:0 20px 50px rgba(0,0,0,.4);font-family:sans-serif;' +
            'max-height:90vh;overflow:auto;';
        var title = document.createElement('h2');
        title.id = 'gb-pw-title';
        title.textContent = titleText;
        title.style.cssText = 'font-size:20px;font-weight:700;margin:0 0 8px;';
        var desc = document.createElement('p');
        desc.id = 'gb-pw-desc';
        desc.textContent = descText;
        desc.style.cssText = 'font-size:14px;color:#374151;margin:0 0 16px;line-height:1.6;';
        box.appendChild(title);
        box.appendChild(desc);
        overlay.appendChild(box);
        document.body.appendChild(overlay);

        function close() {
            document.removeEventListener('keydown', onKeydown, true);
            if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            if (previouslyFocused && previouslyFocused !== document.body &&
                    document.contains(previouslyFocused) &&
                    typeof previouslyFocused.focus === 'function') {
                try { previouslyFocused.focus({ preventScroll: true }); }
                catch (e) { try { previouslyFocused.focus(); } catch (e2) { } }
            }
        }
        function onKeydown(e) {
            if (e.key !== 'Tab') return;
            var list = Array.prototype.slice.call(
                box.querySelectorAll('input, button')).filter(function (el) {
                    return !el.disabled;
                });
            if (!list.length) { e.preventDefault(); return; }
            var first = list[0];
            var last = list[list.length - 1];
            if (e.shiftKey && (document.activeElement === first ||
                    !box.contains(document.activeElement))) {
                e.preventDefault();
                last.focus();
            } else if (!e.shiftKey && (document.activeElement === last ||
                    !box.contains(document.activeElement))) {
                e.preventDefault();
                first.focus();
            }
        }
        document.addEventListener('keydown', onKeydown, true);
        return { overlay: overlay, box: box, close: close };
    }

    function addPasswordField(box, labelText, autocomplete) {
        var label = document.createElement('label');
        label.textContent = labelText;
        label.style.cssText =
            'display:block;font-size:14px;font-weight:700;color:#374151;margin:12px 0 4px;';
        var input = document.createElement('input');
        input.type = 'password';
        input.autocomplete = autocomplete;
        input.setAttribute('aria-label', labelText);
        input.style.cssText =
            'width:100%;box-sizing:border-box;border:1px solid #9ca3af;border-radius:8px;' +
            'padding:12px;font-size:16px;';
        label.appendChild(input);
        box.appendChild(label);
        return input;
    }

    function addMessage(box) {
        var msg = document.createElement('p');
        msg.setAttribute('role', 'status');
        msg.setAttribute('aria-live', 'polite');
        msg.style.cssText =
            'font-size:14px;color:#b91c1c;min-height:20px;margin:10px 0 0;line-height:1.6;';
        box.appendChild(msg);
        return msg;
    }

    function addPrimaryButton(box, text) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = text;
        btn.style.cssText =
            'width:100%;margin-top:16px;background:#2563eb;color:#fff;border:0;' +
            'border-radius:8px;padding:12px;font-size:16px;cursor:pointer;';
        box.appendChild(btn);
        return btn;
    }

    function addSecondaryButton(box, text) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = text;
        btn.style.cssText =
            'width:100%;margin-top:8px;background:none;border:0;color:#4b5563;' +
            'font-size:14px;cursor:pointer;padding:8px;';
        box.appendChild(btn);
        return btn;
    }


    function openSetPasswordForUser(uid, label) {
        if (!uid) {
            if (typeof showDialog === 'function') {
                showDialog('対象ユーザーを特定できませんでした。一覧を再読み込みして、もう一度お試しください。');
            }
            return;
        }
        var targetLabel = label || uid;
        if (!GAS_URL) {
            if (typeof showDialog === 'function') {
                showDialog('パスワード直接設定はまだ利用できません（サーバー設定が未完了です）。' +
                    'それまでは「パスワードリセット」メール、またはログイン画面の再設定をご利用ください。');
            }
            return;
        }
        var user = (typeof auth !== 'undefined') ? auth.currentUser : null;
        if (!user) {
            if (typeof showDialog === 'function') {
                showDialog('ログイン状態を確認できませんでした。再ログインしてください。');
            }
            return;
        }
        var ui = buildOverlay('パスワードを設定',
            '「' + targetLabel + '」のパスワードを直接設定します。' +
            '設定すると、本人の今のパスワードは使えなくなり、ログイン中の端末も' +
            'すべてログアウトされます。本人は次回ログイン時に、このパスワードから' +
            '自分だけが知る新しいパスワードへの変更を求められます。設定したパスワードは、' +
            '本人へ安全な方法で伝えてください。この操作は監査ログに記録されます' +
            '（パスワード自体は記録されません）。');
        var pwInput = addPasswordField(ui.box,
            '新しいパスワード（' + PASSWORD_MIN_LENGTH + '〜' +
            PASSWORD_MAX_LENGTH + '文字）', 'new-password');
        var confirmInput = addPasswordField(ui.box, '確認のためもう一度', 'new-password');
        var showLabel = document.createElement('label');
        showLabel.style.cssText =
            'display:flex;align-items:center;gap:6px;font-size:14px;color:#374151;margin-top:10px;cursor:pointer;';
        var showCheck = document.createElement('input');
        showCheck.type = 'checkbox';
        showCheck.addEventListener('change', function () {
            var t = showCheck.checked ? 'text' : 'password';
            pwInput.type = t;
            confirmInput.type = t;
        });
        showLabel.appendChild(showCheck);
        showLabel.appendChild(document.createTextNode(
            '入力したパスワードを表示する（周りに人がいない場所でのみ）'));
        ui.box.appendChild(showLabel);
        var msg = addMessage(ui.box);
        var submitBtn = addPrimaryButton(ui.box, 'このパスワードに設定する');
        var cancelBtn = addSecondaryButton(ui.box, 'キャンセル');
        pwInput.focus();

        var busy = false;
        var pendingRequest = null;
        function clearInputs() {
            pwInput.value = '';
            confirmInput.value = '';
            pwInput.type = 'password';
            confirmInput.type = 'password';
            showCheck.checked = false;
        }
        function finish() {
            clearInputs();
            ui.close();
        }
        cancelBtn.addEventListener('click', function () {
            if (!busy) finish();
        });
        pwInput.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); confirmInput.focus(); }
        });
        confirmInput.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitBtn.click(); }
        });
        submitBtn.addEventListener('click', function () {
            if (busy) return;
            var pw = pwInput.value;
            var invalid = validateNewPassword(pw, confirmInput.value);
            if (invalid) {
                msg.textContent = invalid;
                return;
            }
            var mfaToken = (window.AdminMfa && window.AdminMfa.token)
                ? window.AdminMfa.token(user.uid) : null;
            if (!mfaToken) {
                clearInputs();
                msg.textContent = REASON_MESSAGES.mfa_required;
                return;
            }
            busy = true;
            submitBtn.disabled = true;
            cancelBtn.disabled = true;
            submitBtn.textContent = '設定中…';
            msg.textContent = '';
            clearInputs();
            fingerprint(uid + '\n' + pw).then(function (fp) {
                // 通信失敗・処理中（busy）後の再送は、同じ対象・同じ
                // パスワードなら同じrequestIdで送り、二重設定を防ぐ。
                // 対象やパスワードが変われば新しいIDにする。
                if (!pendingRequest || pendingRequest.fingerprint !== fp) {
                    pendingRequest = { fingerprint: fp, requestId: newRequestId() };
                }
                return callGas(user, {
                    action: 'setPassword',
                    mfaToken: mfaToken,
                    targetUid: uid,
                    newPassword: pw,
                    requestId: pendingRequest.requestId
                });
            }).then(function (data) {
                pw = '';
                if (data && data.ok) {
                    pendingRequest = null;
                    finish();
                    var doneMsg = '「' + targetLabel + '」のパスワードを設定しました。' +
                        '設定したパスワードを本人へ安全な方法で伝えてください。' +
                        '本人は次回ログイン時に新しいパスワードへの変更を求められます。';
                    if (data.auditFailed && typeof gbAudit === 'function') {
                        gbAudit('password_set_by_admin', 'user', uid,
                            targetLabel, '管理者がパスワードを直接設定');
                        doneMsg += '（監査ログは画面側で補って記録しました）';
                    }
                    if (typeof showDialog === 'function') showDialog(doneMsg);
                    return;
                }
                msg.textContent = reasonMessage(data);
            }).catch(function () {
                pw = '';
                msg.textContent = '通信に失敗しました。設定できているか分からないため、' +
                    '対象ユーザーのログイン可否を確認してから、必要なら同じパスワードで再度設定してください' +
                    '（同じ依頼として扱われ、二重には設定されません）。';
            }).then(function () {
                busy = false;
                submitBtn.disabled = false;
                cancelBtn.disabled = false;
                submitBtn.textContent = 'このパスワードに設定する';
            });
        });
    }


    function isPasswordProviderUser(user) {
        return !!(user && Array.isArray(user.providerData) &&
            user.providerData.some(function (p) {
                return p && p.providerId === 'password';
            }));
    }

    var ensurePromise = null;
    var ensureUid = null;
    function ensureChanged(user, profile) {
        if (!user || !profile || profile.mustChangePassword !== true) {
            return Promise.resolve(true);
        }
        if (!isPasswordProviderUser(user)) {
            console.warn('mustChangePassword on non-password account; skipping gate');
            return Promise.resolve(true);
        }
        if (ensurePromise && ensureUid === user.uid) return ensurePromise;
        ensureUid = user.uid;
        ensurePromise = ensureChangedInner(user).then(function (ok) {
            if (!ok) { ensurePromise = null; ensureUid = null; }
            return ok;
        }, function (e) {
            ensurePromise = null;
            ensureUid = null;
            throw e;
        });
        return ensurePromise;
    }

    function ensureChangedInner(user) {
        return showChangeOverlay(user);
    }

    function showChangeOverlay(user) {
        return new Promise(function (resolve) {
            var ui = buildOverlay('パスワードの変更が必要です',
                '管理者が設定したパスワードでログインしています。' +
                '安全のため、自分だけが知る新しいパスワードに変更してください。' +
                '変更が終わるまで GakuBoard は使えません。');
            var currentInput = addPasswordField(ui.box,
                '今のパスワード（管理者から伝えられたもの）', 'current-password');
            var newInput = addPasswordField(ui.box,
                '新しいパスワード（' + PASSWORD_MIN_LENGTH + '〜' +
                PASSWORD_MAX_LENGTH + '文字）', 'new-password');
            var confirmInput = addPasswordField(ui.box,
                '新しいパスワード（確認）', 'new-password');
            var msg = addMessage(ui.box);
            var submitBtn = addPrimaryButton(ui.box, 'パスワードを変更する');
            var logoutBtn = addSecondaryButton(ui.box, 'ログアウト');
            currentInput.focus();

            var busy = false;
            var changed = false;
            var pendingCompleteId = null;
            function clearInputs() {
                currentInput.value = '';
                newInput.value = '';
                confirmInput.value = '';
            }
            function finish(ok) {
                clearInputs();
                ui.close();
                resolve(ok);
            }
            logoutBtn.addEventListener('click', function () {
                if (!busy) finish(false);
            });

            function completeOnServer() {
                if (!GAS_URL) {
                    msg.textContent = 'パスワードは変更できましたが、完了確認の' +
                        'サーバー設定が未完了のため進めません。管理者に連絡してください。';
                    return Promise.resolve(false);
                }
                if (!pendingCompleteId) pendingCompleteId = newRequestId();
                return callGas(user, {
                    action: 'completePasswordChange',
                    requestId: pendingCompleteId
                })
                    .then(function (data) {
                        if (data && data.ok) {
                            pendingCompleteId = null;
                            return true;
                        }
                        msg.textContent = reasonMessage(data);
                        return false;
                    })
                    .catch(function () {
                        msg.textContent = '通信に失敗しました。接続を確認して、' +
                            '「完了確認を再試行」を押してください。';
                        return false;
                    });
            }

            submitBtn.addEventListener('click', function () {
                if (busy) return;
                if (changed) {
                    busy = true;
                    submitBtn.disabled = true;
                    submitBtn.textContent = '確認中…';
                    completeOnServer().then(function (ok) {
                        busy = false;
                        submitBtn.disabled = false;
                        submitBtn.textContent = '完了確認を再試行';
                        if (ok) finish(true);
                    });
                    return;
                }
                var currentPw = currentInput.value;
                var newPw = newInput.value;
                var invalid = validateNewPassword(newPw, confirmInput.value);
                if (!currentPw) invalid = '今のパスワードを入力してください。';
                else if (!invalid && newPw === currentPw) {
                    invalid = '今のパスワードとは違うパスワードを設定してください。';
                }
                if (invalid) {
                    msg.textContent = invalid;
                    return;
                }
                busy = true;
                submitBtn.disabled = true;
                logoutBtn.disabled = true;
                submitBtn.textContent = '変更中…';
                msg.textContent = '';
                clearInputs();
                var credential = null;
                try {
                    credential = window.firebase.auth.EmailAuthProvider
                        .credential(user.email, currentPw);
                } catch (e) { }
                var reauth = (credential && user.reauthenticateWithCredential)
                    ? user.reauthenticateWithCredential(credential)
                    : Promise.reject(new Error('reauth-unavailable'));
                reauth.then(function () {
                    currentPw = '';
                    return user.updatePassword(newPw);
                }).then(function () {
                    newPw = '';
                    changed = true;
                    currentInput.disabled = true;
                    newInput.disabled = true;
                    confirmInput.disabled = true;
                    return completeOnServer();
                }).then(function (ok) {
                    busy = false;
                    submitBtn.disabled = false;
                    logoutBtn.disabled = false;
                    if (ok) { finish(true); return; }
                    submitBtn.textContent = changed
                        ? '完了確認を再試行' : 'パスワードを変更する';
                }).catch(function (e) {
                    currentPw = '';
                    newPw = '';
                    busy = false;
                    submitBtn.disabled = false;
                    logoutBtn.disabled = false;
                    submitBtn.textContent = 'パスワードを変更する';
                    var code = e && e.code;
                    if (code === 'auth/wrong-password' ||
                            code === 'auth/invalid-credential' ||
                            code === 'auth/invalid-login-credentials') {
                        msg.textContent = '今のパスワードが違います。管理者から伝えられたパスワードを入力してください。';
                    } else if (code === 'auth/weak-password') {
                        msg.textContent = 'パスワードが弱すぎます。' +
                            PASSWORD_MIN_LENGTH + '文字以上で設定してください。';
                    } else if (code === 'auth/too-many-requests') {
                        msg.textContent = '試行回数が多すぎます。しばらく時間をおいてから再度お試しください。';
                    } else if (code === 'auth/network-request-failed') {
                        msg.textContent = '通信に失敗しました。接続を確認して再度お試しください。';
                    } else {
                        msg.textContent = '変更できませんでした。時間をおいて再度お試しください。';
                    }
                    currentInput.focus();
                });
            });
        });
    }

    var PROVIDER_LABELS = {
        'password': 'パスワード',
        'google.com': 'Google',
        'microsoft.com': 'Microsoft'
    };
    function authProvidersLabel(data) {
        var list = data && Array.isArray(data.authProviders) ? data.authProviders : [];
        var labels = list.map(function (id) { return PROVIDER_LABELS[id] || 'その他'; })
            .filter(Boolean);
        return labels.length ? labels.join(' / ') : '不明';
    }
    function canSetPasswordByProviders(data) {
        var list = data && Array.isArray(data.authProviders) ? data.authProviders : [];
        if (!list.length) return true;
        return list.indexOf('password') !== -1;
    }

    window.openSetPasswordForUser = openSetPasswordForUser;
    window.gbAuthProvidersLabel = authProvidersLabel;
    window.gbCanSetPasswordByProviders = canSetPasswordByProviders;
    window.GbAdminPassword = {
        GAS_URL: GAS_URL,
        ensureChanged: ensureChanged
    };
})();
