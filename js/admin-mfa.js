// 管理者は追加認証を通過するまで鍵を受け取れない。
(function () {
    'use strict';

    var ADMIN_ROLES = ['super_admin', 'tenant_admin', 'school_admin'];
    var STORAGE_KEY = '_gb_mfa_v1';
    var GAS_URL = (window.FieldCrypto && window.FieldCrypto.GAS_URL) || '';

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

    function expiresAt(uid) {
        var rec = loadSession(uid);
        return rec ? rec.exp : 0;
    }

    // MFA成功時にWorkerがcustom claim (mfa/mfaExp) を発行する。
    // IDトークンを取り直さないとrules側にclaimが届かないため、
    // claimIssued/claimValidのときは getIdToken(true) で反映する。
    // 反映に失敗してもMFA自体は成功として扱う（移行期はclaim不在でも
    // rulesが許す。次回ensureのmfaStatusで再試行される）。
    function tokenClaimExp(user) {
        if (!user || typeof user.getIdTokenResult !== 'function') {
            return Promise.resolve(0);
        }
        return user.getIdTokenResult().then(function (result) {
            var exp = result && result.claims ? result.claims.mfaExp : 0;
            return (result && result.claims && result.claims.mfa === true
                && typeof exp === 'number') ? exp * 1000 : 0;
        }).catch(function () { return 0; });
    }
    function refreshClaimToken(user, minExpMs) {
        if (!user || typeof user.getIdToken !== 'function') {
            return Promise.resolve(false);
        }
        return tokenClaimExp(user).then(function (currentExp) {
            if (minExpMs && currentExp >= minExpMs - 60000) return true;
            return user.getIdToken(true).then(function () {
                return tokenClaimExp(user);
            }).then(function (refreshedExp) {
                if (!minExpMs || refreshedExp >= minExpMs - 60000) return true;
                // 発行直後は反映が遅れる場合があるため一度だけ再試行する。
                return new Promise(function (resolve) {
                    setTimeout(resolve, 1000);
                }).then(function () {
                    return user.getIdToken(true);
                }).then(function () {
                    return tokenClaimExp(user);
                }).then(function (retryExp) {
                    return retryExp >= minExpMs - 60000;
                });
            });
        }).catch(function () { return false; });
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
            var req = fetch(GAS_URL, opts);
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
        mismatch: 'コードが違います。認証アプリに表示された6桁の数字を入力してください。',
        expired: '登録の有効期限が切れました。画面を再読み込みしてやり直してください。',
        locked: '試行回数の上限に達しました。15分ほど待ってからお試しください。',
        not_enrolled: '認証アプリが未登録です。画面を再読み込みして登録してください。',
        already_enrolled: '認証アプリは登録済みです。アプリのコードを入力してください。',
        totp_only: 'メールコードは廃止されました。認証アプリのコードを入力してください。',
        busy: '混み合っています。少し待ってからお試しください。',
        unavailable: '確認できませんでした。時間をおいてお試しください。',
        email_unverified: 'あなたのメールアドレスが未確認のため、管理者確認を利用できません。' +
            'メール確認を完了してから、再度ログインしてください。',
        auth: 'ログイン状態を確認できませんでした。再ログインしてください。',
    };

    function showOverlay(user) {
        var previouslyFocused = document.activeElement;
        return new Promise(function (resolve) {
            var overlay = document.createElement('div');
            overlay.id = 'gb-mfa-overlay';
            overlay.style.cssText =
                'position:fixed;inset:0;z-index:99999;background:rgba(17,24,39,.92);' +
                'display:flex;align-items:center;justify-content:center;padding:16px;';
            var box = document.createElement('div');
            box.setAttribute('role', 'dialog');
            box.setAttribute('aria-modal', 'true');
            box.setAttribute('aria-labelledby', 'gb-mfa-title');
            box.setAttribute('aria-describedby', 'gb-mfa-reason gb-mfa-desc');
            box.style.cssText =
                'background:#fff;border-radius:12px;padding:28px;max-width:380px;width:100%;' +
                'box-shadow:0 20px 50px rgba(0,0,0,.4);font-family:sans-serif;';
            var title = document.createElement('h2');
            title.id = 'gb-mfa-title';
            title.textContent = '管理者ログイン確認';
            title.style.cssText = 'font-size:20px;font-weight:700;margin:0 0 8px;';
            var reason = document.createElement('p');
            reason.id = 'gb-mfa-reason';
            reason.textContent = '管理者アカウントを守るため、パスワードに加えて認証アプリで本人確認をします。';
            reason.style.cssText = 'font-size:14px;color:#374151;margin:0 0 8px;';
            var desc = document.createElement('p');
            desc.id = 'gb-mfa-desc';
            desc.textContent = '認証アプリの状態を確認しています。';
            desc.style.cssText = 'font-size:14px;color:#4b5563;margin:0 0 16px;';
            var enrollBox = document.createElement('div');
            enrollBox.style.cssText = 'display:none;margin:0 0 16px;';
            var input = document.createElement('input');
            input.type = 'text';
            input.inputMode = 'numeric';
            input.autocomplete = 'one-time-code';
            input.maxLength = 12;
            input.placeholder = '6桁コード';
            input.setAttribute('aria-label', '認証アプリの6桁コード');
            input.style.cssText =
                'width:100%;box-sizing:border-box;border:1px solid #9ca3af;border-radius:8px;' +
                'padding:12px;font-size:20px;letter-spacing:.3em;text-align:center;';
            var msg = document.createElement('p');
            msg.setAttribute('role', 'status');
            msg.setAttribute('aria-live', 'polite');
            msg.style.cssText = 'font-size:14px;color:#b91c1c;min-height:20px;margin:10px 0 0;';
            var verifyBtn = document.createElement('button');
            verifyBtn.type = 'button';
            verifyBtn.textContent = '確認する';
            verifyBtn.style.cssText =
                'width:100%;margin-top:12px;background:#2563eb;color:#fff;border:0;' +
                'border-radius:8px;padding:12px;font-size:16px;cursor:pointer;';
            var row = document.createElement('div');
            row.style.cssText = 'display:flex;justify-content:space-between;margin-top:12px;';
            var resendBtn = document.createElement('button');
            resendBtn.type = 'button';
            resendBtn.textContent = '登録をやり直す';
            resendBtn.style.cssText =
                'background:none;border:0;color:#2563eb;font-size:14px;cursor:pointer;padding:0;';
            var logoutBtn = document.createElement('button');
            logoutBtn.type = 'button';
            logoutBtn.textContent = 'ログアウト';
            logoutBtn.setAttribute('aria-label', '確認をやめてログアウトする');
            logoutBtn.style.cssText =
                'background:none;border:0;color:#4b5563;font-size:14px;cursor:pointer;padding:0;';
            row.appendChild(resendBtn);
            row.appendChild(logoutBtn);
            box.appendChild(title);
            box.appendChild(reason);
            box.appendChild(desc);
            box.appendChild(enrollBox);
            box.appendChild(input);
            box.appendChild(msg);
            box.appendChild(verifyBtn);
            box.appendChild(row);
            overlay.appendChild(box);
            document.body.appendChild(overlay);
            input.focus();

            var busy = false;
            var mode = 'verify';
            var finished = false;
            function setBusy(v) {
                busy = v;
                verifyBtn.disabled = v;
                resendBtn.disabled = v;
                verifyBtn.textContent = v ? '処理中…' : (mode === 'recovery-saved' ? '保存しました' : '確認する');
            }
            function requestCode() {
                if (busy) return;
                setBusy(true);
                msg.style.color = '#4b5563';
                msg.textContent = '確認中…';
                callGas(user, { action: 'mfaEnrollStart', mfaToken: token(user.uid) || undefined })
                    .then(function (data) {
                        if (data && data.ok && data.alreadyVerified) {
                            var sess = loadSession(user.uid);
                            var refresh = (data.claimIssued || data.claimValid)
                                ? refreshClaimToken(user, sess ? sess.exp : 0)
                                : Promise.resolve(false);
                            return refresh.then(function () { finish(true); });
                        }
                        if (data && data.ok && data.secret) {
                            mode = 'enroll';
                            title.textContent = '認証アプリの初回登録';
                            desc.textContent = 'まだ登録されていません。認証アプリ（Google Authenticator等）に' +
                                '次のキーを登録し、アプリに表示された6桁コードを入力してください。' +
                                '登録は10分以内に完了してください。';
                            enrollBox.style.display = 'block';
                            enrollBox.textContent = '';
                            var keyLabel = document.createElement('p');
                            keyLabel.textContent = '登録キー（手入力用）';
                            keyLabel.style.cssText = 'font-size:12px;color:#4b5563;margin:0 0 4px;';
                            var keyText = document.createElement('p');
                            keyText.textContent = data.secret.replace(/(.{4})/g, '$1 ').trim();
                            keyText.style.cssText =
                                'font-family:monospace;font-size:15px;word-break:break-all;' +
                                'background:#f3f4f6;border-radius:8px;padding:10px;margin:0 0 8px;';
                            var link = document.createElement('a');
                            link.href = data.otpauthUrl;
                            link.textContent = 'この端末の認証アプリで開く';
                            link.style.cssText = 'font-size:14px;color:#2563eb;';
                            enrollBox.appendChild(keyLabel);
                            enrollBox.appendChild(keyText);
                            enrollBox.appendChild(link);
                            msg.textContent = '';
                        } else if (data && data.reason === 'already_enrolled') {
                            mode = 'verify';
                            enrollBox.style.display = 'none';
                            title.textContent = '管理者ログイン確認';
                            desc.textContent = '認証アプリに表示された6桁コードを入力してください。' +
                                'アプリを使えない場合はリカバリーコードも入力できます。';
                            msg.textContent = '';
                        } else {
                            desc.textContent = '管理者確認を開始できませんでした。';
                            msg.style.color = '#b91c1c';
                            msg.textContent = REASON_MESSAGES[data && data.reason] ||
                                '時間をおいて「登録をやり直す」をお試しください。';
                        }
                    })
                    .catch(function () {
                        desc.textContent = '管理者確認を開始できませんでした。';
                        msg.style.color = '#b91c1c';
                        msg.textContent = '通信に失敗しました。接続を確認して「登録をやり直す」をお試しください。';
                    })
                    .then(function () { setBusy(false); input.focus(); });
            }
            function showRecoveryCodes(codes) {
                desc.textContent = '登録が完了しました。端末を失くしたときのための' +
                    'リカバリーコードです。今だけ表示されます。安全な場所に保存してください。' +
                    '各コードは1回だけ使えます。';
                enrollBox.style.display = 'block';
                enrollBox.textContent = '';
                var list = document.createElement('p');
                list.textContent = codes.join('\n');
                list.style.cssText =
                    'font-family:monospace;font-size:15px;white-space:pre-line;' +
                    'background:#f3f4f6;border-radius:8px;padding:10px;margin:0;';
                enrollBox.appendChild(list);
                input.style.display = 'none';
                resendBtn.style.display = 'none';
                msg.textContent = '';
                verifyBtn.textContent = '保存しました';
                mode = 'recovery-saved';
                verifyBtn.focus();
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
                if (mode === 'recovery-saved') { finish(true); return; }
                var code = input.value
                    .replace(/[０-９]/g, function (c) {
                        return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
                    })
                    .replace(/[\s]/g, '').toUpperCase();
                if (mode === 'enroll' && !/^\d{6}$/.test(code)) {
                    msg.style.color = '#b91c1c';
                    msg.textContent = '認証アプリの6桁コードを入力してください。';
                    input.focus();
                    return;
                }
                if (mode !== 'enroll' &&
                        !/^(\d{6}|[A-Za-z2-7]{5}-?[A-Za-z2-7]{5})$/.test(code)) {
                    msg.style.color = '#b91c1c';
                    msg.textContent = '認証アプリの6桁コード、またはリカバリーコードを入力してください。';
                    input.focus();
                    return;
                }
                setBusy(true);
                msg.textContent = '';
                callGas(user, { action: mode === 'enroll' ? 'mfaEnrollConfirm' : 'mfaVerify', code: code })
                    .then(function (data) {
                        if (data && data.ok && data.mfaToken) {
                            if (!finished) saveSession(user.uid, data.mfaToken, data.expiresAt);
                            var refresh = data.claimIssued
                                ? refreshClaimToken(user, data.expiresAt || 0)
                                : Promise.resolve(false);
                            return refresh.then(function () {
                                if (Array.isArray(data.recoveryCodes)
                                        && data.recoveryCodes.length) {
                                    showRecoveryCodes(data.recoveryCodes);
                                } else {
                                    finish(true);
                                }
                            });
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
                .then(function (data) {
                    var verified = !!(data && data.ok && data.verified);
                    if (verified) {
                        // サーバーのセッション期限（最長4時間）を正とし、
                        // 保存済みセッションと鍵キャッシュをそれに合わせる。
                        var serverExp = (typeof data.expiresAt === 'number'
                            && data.expiresAt > Date.now()) ? data.expiresAt : 0;
                        if (serverExp) {
                            saveSession(user.uid, existing.token, serverExp);
                            if (window.FieldCrypto
                                    && typeof window.FieldCrypto.capCacheExpiry === 'function') {
                                window.FieldCrypto.capCacheExpiry(serverExp);
                            }
                        } else if (typeof data.sessionTtlMs === 'number'
                                && data.sessionTtlMs > 0
                                && window.FieldCrypto
                                && typeof window.FieldCrypto.capCacheExpiry === 'function') {
                            // expiresAtが無い場合のみ、TTL上限で鍵キャッシュを切り詰める。
                            window.FieldCrypto.capCacheExpiry(
                                Math.min(existing.exp, Date.now() + data.sessionTtlMs));
                        }
                    }
                    if (verified && (data.claimIssued || data.claimValid)) {
                        return refreshClaimToken(user,
                            (typeof data.expiresAt === 'number'
                                && data.expiresAt > Date.now())
                                ? data.expiresAt : existing.exp)
                            .then(function () { return true; });
                    }
                    return verified;
                })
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
        expiresAt: expiresAt,
        token: token,
        clear: clear,
        refreshClaimToken: refreshClaimToken,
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
