// 管理者は追加認証を通過するまで鍵を受け取れない。
(function () {
    'use strict';

    var ADMIN_ROLES = ['super_admin', 'tenant_admin', 'school_admin'];
    var STORAGE_KEY = '_gb_mfa_v1';
    var GAS_URL = (window.FieldCrypto && window.FieldCrypto.GAS_URL) || '';
    var FALLBACK_URL = (window.FieldCrypto && window.FieldCrypto.FALLBACK_URL) || '';

    function loadSession(uid) {
        try {
            var rec = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
            if (rec && rec.uid === uid && rec.token && rec.exp > Date.now()) return rec;
        } catch (e) { }
        return null;
    }

    function saveSession(uid, token, exp) {
        try {
            sessionStorage.setItem(STORAGE_KEY,
                JSON.stringify({ uid: uid, token: token, exp: exp }));
        } catch (e) { }
    }

    function clear() {
        ensurePromise = null;
        ensureUid = null;
        ensureExp = 0;
        try { sessionStorage.removeItem(STORAGE_KEY); } catch (e) { }
    }

    function token(uid) {
        try {
            var rec = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
            if (!rec || !rec.token || !(rec.exp > Date.now())) return null;
            if (uid && rec.uid !== uid) return null;
            return rec.token;
        } catch (e) { return null; }
    }

    function callGas(user, payload) {
        return user.getIdToken().then(function (idToken) {
            payload.idToken = idToken;
            var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
            var timer = controller ? setTimeout(function () { controller.abort(); }, 20000) : null;
            var opts = {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify(payload)
            };
            if (controller) opts.signal = controller.signal;
            var req = (typeof window !== 'undefined' && window.GBWorkerFetch && FALLBACK_URL)
                ? window.GBWorkerFetch('tenant-key', GAS_URL, FALLBACK_URL, opts, 20000)
                : fetch(GAS_URL, opts);
            return req.then(function (res) {
                if (timer) clearTimeout(timer);
                return res.json();
            }, function (e) {
                if (timer) clearTimeout(timer);
                throw e;
            });
        });
    }

    var REASON_MESSAGES = {
        mismatch: 'コードが違います。最新のメールに書かれた6桁の数字を入力してください。',
        expired: 'コードの有効期限が切れました。再送してください。',
        locked: '試行回数の上限に達しました。コードを再送してください。',
        no_code: 'コードが発行されていません。再送してください。',
        too_soon: '再送は少し待ってからお試しください。',
        daily_limit: '本日の送信上限に達しました。明日以降にお試しください。',
        busy: '混み合っています。少し待ってからお試しください。',
        unavailable: '確認コードを送信できませんでした。時間をおいてお試しください。',
        email_unverified: 'あなたのメールアドレスが未確認のため、確認コードを送信できません。' +
            'メール確認を完了してから、再度ログインしてください。',
        auth: 'ログイン状態を確認できませんでした。再ログインしてください。'
    };

    var SEND_REASON_MESSAGES = {
        email_unverified: REASON_MESSAGES.email_unverified,
        auth: 'ログイン状態を確認できないため、確認コードを送信できません。' +
            '再ログインしてください。',
        daily_limit: '本日の送信上限に達したため、確認コードを送信できません。' +
            '明日以降にお試しください。',
        busy: '混み合っているため、確認コードを送信できません。' +
            '少し待ってから「コードを再送」をお試しください。',
        unavailable: '確認コードを送信できませんでした。' +
            '時間をおいて「コードを再送」をお試しください。'
    };

    function maskEmail(email) {
        var text = String(email || '').trim();
        var at = text.lastIndexOf('@');
        if (at <= 0 || at === text.length - 1) return '登録メールアドレス';
        return text.charAt(0) + '***@' + text.slice(at + 1);
    }

    function showOverlay(user) {
        var maskedEmail = maskEmail(user && user.email);
        var previouslyFocused = document.activeElement;
        return new Promise(function (resolve) {
            var overlay = document.createElement('div');
            overlay.id = 'gb-mfa-overlay';
            overlay.setAttribute('style',
                'position:fixed;inset:0;z-index:99999;background:rgba(17,24,39,.92);' +
                'display:flex;align-items:center;justify-content:center;padding:16px;');
            var box = document.createElement('div');
            box.setAttribute('role', 'dialog');
            box.setAttribute('aria-modal', 'true');
            box.setAttribute('aria-labelledby', 'gb-mfa-title');
            box.setAttribute('aria-describedby', 'gb-mfa-reason gb-mfa-desc');
            box.setAttribute('style',
                'background:#fff;border-radius:12px;padding:28px;max-width:380px;width:100%;' +
                'box-shadow:0 20px 50px rgba(0,0,0,.4);font-family:sans-serif;');
            var title = document.createElement('h2');
            title.id = 'gb-mfa-title';
            title.textContent = '管理者ログイン確認';
            title.setAttribute('style', 'font-size:20px;font-weight:700;margin:0 0 8px;');
            var reason = document.createElement('p');
            reason.id = 'gb-mfa-reason';
            reason.textContent = '管理者アカウントを守るため、パスワードに加えてメールで本人確認をします。';
            reason.setAttribute('style', 'font-size:14px;color:#374151;margin:0 0 8px;');
            var desc = document.createElement('p');
            desc.id = 'gb-mfa-desc';
            desc.textContent = '確認コードを ' + maskedEmail + ' に送信しています。';
            desc.setAttribute('style', 'font-size:14px;color:#4b5563;margin:0 0 16px;');
            var input = document.createElement('input');
            input.type = 'text';
            input.inputMode = 'numeric';
            input.autocomplete = 'one-time-code';
            input.maxLength = 12;
            input.placeholder = '6桁コード';
            input.setAttribute('aria-label', 'メールで届いた6桁の確認コード');
            input.setAttribute('style',
                'width:100%;box-sizing:border-box;border:1px solid #9ca3af;border-radius:8px;' +
                'padding:12px;font-size:20px;letter-spacing:.3em;text-align:center;');
            var msg = document.createElement('p');
            msg.setAttribute('role', 'status');
            msg.setAttribute('aria-live', 'polite');
            msg.setAttribute('style', 'font-size:14px;color:#b91c1c;min-height:20px;margin:10px 0 0;');
            var verifyBtn = document.createElement('button');
            verifyBtn.type = 'button';
            verifyBtn.textContent = '確認する';
            verifyBtn.setAttribute('style',
                'width:100%;margin-top:12px;background:#2563eb;color:#fff;border:0;' +
                'border-radius:8px;padding:12px;font-size:16px;cursor:pointer;');
            var row = document.createElement('div');
            row.setAttribute('style', 'display:flex;justify-content:space-between;margin-top:12px;');
            var resendBtn = document.createElement('button');
            resendBtn.type = 'button';
            resendBtn.textContent = 'コードを再送';
            resendBtn.setAttribute('style',
                'background:none;border:0;color:#2563eb;font-size:14px;cursor:pointer;padding:0;');
            var logoutBtn = document.createElement('button');
            logoutBtn.type = 'button';
            logoutBtn.textContent = 'ログアウト';
            logoutBtn.setAttribute('aria-label', '確認をやめてログアウトする');
            logoutBtn.setAttribute('style',
                'background:none;border:0;color:#4b5563;font-size:14px;cursor:pointer;padding:0;');
            row.appendChild(resendBtn);
            row.appendChild(logoutBtn);
            box.appendChild(title);
            box.appendChild(reason);
            box.appendChild(desc);
            box.appendChild(input);
            box.appendChild(msg);
            box.appendChild(verifyBtn);
            box.appendChild(row);
            overlay.appendChild(box);
            document.body.appendChild(overlay);
            input.focus();

            var busy = false;
            var finished = false;
            function setBusy(v) {
                busy = v;
                verifyBtn.disabled = v;
                resendBtn.disabled = v;
                verifyBtn.textContent = v ? '処理中…' : '確認する';
            }
            function requestCode() {
                if (busy) return;
                setBusy(true);
                msg.style.color = '#4b5563';
                msg.textContent = '確認コードを送信中…';
                callGas(user, { action: 'mfaRequest', mfaToken: token(user.uid) || undefined })
                    .then(function (data) {
                        if (data && data.ok) {
                            desc.textContent = '確認コードを ' + maskedEmail +
                                ' に送りました。10分以内に入力してください。';
                            msg.style.color = '#047857';
                            msg.textContent = data.alreadyVerified
                                ? '確認済みです。' : 'コードを送信しました。';
                            if (data.alreadyVerified) finish(true);
                        } else if (data && data.reason === 'too_soon') {
                            desc.textContent = '確認コードを ' + maskedEmail +
                                ' に送りました。10分以内に入力してください。';
                            msg.style.color = '#4b5563';
                            msg.textContent = '確認コードは送信済みです。' +
                                (data.retryAfterSec
                                    ? '再送はあと約' + data.retryAfterSec + '秒お待ちください。'
                                    : '再送は少し待ってからお試しください。');
                        } else {
                            desc.textContent = '確認コードを送信できませんでした。';
                            msg.style.color = '#b91c1c';
                            msg.textContent = SEND_REASON_MESSAGES[data && data.reason] ||
                                '確認コードの送信に失敗しました。' +
                                '「コードを再送」をお試しください。';
                        }
                    })
                    .catch(function () {
                        desc.textContent = '確認コードを送信できませんでした。';
                        msg.style.color = '#b91c1c';
                        msg.textContent = '通信に失敗したため送信できませんでした。' +
                            '接続を確認して「コードを再送」をお試しください。';
                    })
                    .then(function () { setBusy(false); });
            }
            function finish(ok) {
                if (finished) return;
                finished = true;
                document.removeEventListener('keydown', onOverlayKeydown, true);
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
                if (previouslyFocused && previouslyFocused !== document.body &&
                        document.contains(previouslyFocused) &&
                        typeof previouslyFocused.focus === 'function') {
                    try { previouslyFocused.focus({ preventScroll: true }); }
                    catch (e) { try { previouslyFocused.focus(); } catch (e2) { } }
                }
                resolve(ok);
            }
            function onOverlayKeydown(e) {
                if (e.key !== 'Tab') return;
                var list = [input, verifyBtn, resendBtn, logoutBtn].filter(function (el) {
                    return !el.disabled;
                });
                if (!list.length) { e.preventDefault(); return; }
                var first = list[0];
                var last = list[list.length - 1];
                if (e.shiftKey && (document.activeElement === first || !box.contains(document.activeElement))) {
                    e.preventDefault();
                    last.focus();
                } else if (!e.shiftKey && (document.activeElement === last || !box.contains(document.activeElement))) {
                    e.preventDefault();
                    first.focus();
                }
            }
            document.addEventListener('keydown', onOverlayKeydown, true);
            verifyBtn.addEventListener('click', function () {
                if (busy) return;
                var code = input.value
                    .replace(/[０-９]/g, function (c) {
                        return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
                    })
                    .replace(/[\s-]/g, '');
                if (!/^\d{6}$/.test(code)) {
                    msg.style.color = '#b91c1c';
                    msg.textContent = 'メールに書かれた6桁の数字を入力してください。';
                    input.focus();
                    return;
                }
                setBusy(true);
                msg.textContent = '';
                callGas(user, { action: 'mfaVerify', code: code })
                    .then(function (data) {
                        if (data && data.ok && data.mfaToken) {
                            if (!finished) saveSession(user.uid, data.mfaToken, data.expiresAt);
                            finish(true);
                            return;
                        }
                        msg.style.color = '#b91c1c';
                        msg.textContent = (REASON_MESSAGES[data && data.reason] ||
                            '確認に失敗しました。') +
                            (data && data.attemptsLeft != null
                                ? '（残り' + data.attemptsLeft + '回）' : '');
                        input.value = '';
                        input.focus();
                    })
                    .catch(function () {
                        msg.style.color = '#b91c1c';
                        msg.textContent = '通信に失敗しました。接続を確認してください。';
                    })
                    .then(function () { setBusy(false); });
            });
            input.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') verifyBtn.click();
            });
            resendBtn.addEventListener('click', requestCode);
            logoutBtn.addEventListener('click', function () { finish(false); });

            requestCode();
        });
    }

    var ensurePromise = null;
    var ensureUid = null;
    var ensureExp = 0;
    function ensure(user, profile) {
        if (!user || !profile || ADMIN_ROLES.indexOf(profile.role) === -1) {
            return Promise.resolve(true);
        }
        if (!GAS_URL) return Promise.resolve(false);
        var sess = loadSession(user.uid);
        var exp = sess ? sess.exp : 0;
        if (ensurePromise && ensureUid === user.uid && ensureExp > Date.now()) {
            return ensurePromise;
        }
        ensureUid = user.uid;
        ensureExp = exp > Date.now() ? exp : Date.now() + 10 * 60 * 1000;
        ensurePromise = ensureInner(user, profile).then(function (ok) {
            if (!ok) { ensurePromise = null; ensureUid = null; ensureExp = 0; }
            else {
                var s2 = loadSession(user.uid);
                ensureExp = s2 ? s2.exp : Date.now() + 10 * 60 * 1000;
            }
            return ok;
        }, function (e) { ensurePromise = null; ensureUid = null; ensureExp = 0; throw e; });
        return ensurePromise;
    }
    function ensureInner(user, profile) {
        var existing = loadSession(user.uid);
        var check = existing
            ? callGas(user, { action: 'mfaStatus', mfaToken: existing.token })
                .then(function (data) { return !!(data && data.ok && data.verified); })
                .catch(function () { return false; })
            : Promise.resolve(false);
        return check.then(function (verified) {
            if (verified) return true;
            clear();
            return showOverlay(user);
        });
    }

    window.AdminMfa = {
        ADMIN_ROLES: ADMIN_ROLES,
        ensure: ensure,
        token: token,
        clear: clear,
        isAdminRole: function (role) { return ADMIN_ROLES.indexOf(role) !== -1; }
    };

    var ADMIN_PAGES = /(tenant-admin|school-admin|super-admin)\.html$/;
    var PROTECTED_PAGES = /(tenant-admin|school-admin|super-admin|teacher-dashboard|student-dashboard|gakutalk|meeting|screenshare|whiteboard|submissions|quiz|stats|events|timetable|audit-log|rollover)\.html$/;
    if (PROTECTED_PAGES.test(window.location.pathname) &&
        window.__firebaseReady && typeof window.__firebaseReady.then === 'function') {
        window.__firebaseReady.then(function () {
            if (typeof auth === 'undefined') return;
            var unsub2 = auth.onAuthStateChanged(function (user) {
                unsub2();
                if (!user) window.location.replace('login.html');
            });
        }).catch(function () {});
    }
    if (ADMIN_PAGES.test(window.location.pathname) &&
        window.__firebaseReady && typeof window.__firebaseReady.then === 'function') {
        window.__firebaseReady.then(function () {
            if (typeof auth === 'undefined' || typeof db === 'undefined') return;
            var unsub = auth.onAuthStateChanged(function (user) {
                if (!user) {
                    unsub();
                    window.location.replace('login.html');
                    return;
                }
                unsub();
                db.collection('users').doc(user.uid).get().then(function (doc) {
                    var profile = doc.exists ? doc.data() : null;
                    if (!profile) {
                        if (typeof handleLogout === 'function') handleLogout();
                        else window.location.replace('login.html');
                        return false;
                    }
                    return ensure(user, profile);
                }).then(function (ok) {
                    if (!ok && typeof handleLogout === 'function') handleLogout();
                    if (ok && window.FieldCrypto) {
                        db.collection('users').doc(user.uid).get().then(function (doc) {
                            var p = doc.exists ? doc.data() : {};
                            var tid = p.tenantId ||
                                ((Array.isArray(p.affiliations) && p.affiliations[0]) || {}).tenantId;
                            if (tid) window.FieldCrypto.setCurrentTenant(tid);
                            var wasEncrypted = window.FieldCrypto.isEncryptedValue(p.name) ||
                                p.role === 'super_admin';
                            var keyPromise = p.role === 'super_admin'
                                ? window.FieldCrypto.ensureAllKeys(user)
                                    .then(function (r) { return r.ok && r.newly > 0; })
                                : window.FieldCrypto.ensureKey(user, tid);
                            return keyPromise.then(function (got) {
                                var flag = 'gb-key-reload:' + user.uid;
                                if (got && wasEncrypted && !sessionStorage.getItem(flag)) {
                                    sessionStorage.setItem(flag, '1');
                                    window.location.reload();
                                }
                            });
                        }).catch(function () { });
                    }
                }).catch(function (e) {
                    console.warn('admin MFA check failed:', e);
                });
            });
        }).catch(function () { });
    }
})();
