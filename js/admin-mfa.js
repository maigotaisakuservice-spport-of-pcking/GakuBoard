// js/admin-mfa.js — 管理者 MFA (メール確認コード、2026-12-18)
//
// tenant_admin / school_admin / super_admin のログイン時に、登録メールへ
// 送る6桁コード (10分・試行5回) の入力を必須にする。コード発行・照合は
// tenant-key GAS が行い、通過すると mfaToken (12時間) が発行される。
// 管理者のテナント鍵配布は GAS 側で mfaToken が無いと拒否されるため、
// 未確認セッションでは暗号化データを読めない。
// ただし Firestore ルールは MFA を判定できないため、平文フィールドの
// 読み取り自体はルールの範囲で可能 (画面はオーバーレイで塞ぐ)。
// トークンは sessionStorage のみに保持し、ログアウトで消去する。

(function () {
    'use strict';

    var ADMIN_ROLES = ['super_admin', 'tenant_admin', 'school_admin'];
    var STORAGE_KEY = '_gb_mfa_v1';
    var GAS_URL = (window.FieldCrypto && window.FieldCrypto.GAS_URL) || '';

    function loadSession(uid) {
        try {
            var rec = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null');
            if (rec && rec.uid === uid && rec.token && rec.exp > Date.now()) return rec;
        } catch (e) { /* ignore */ }
        return null;
    }

    function saveSession(uid, token, exp) {
        try {
            sessionStorage.setItem(STORAGE_KEY,
                JSON.stringify({ uid: uid, token: token, exp: exp }));
        } catch (e) { /* ignore */ }
    }

    function clear() {
        ensurePromise = null;
        ensureUid = null;
        ensureExp = 0;
        try { sessionStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
    }

    // uid 指定時はそのユーザーのトークンのみ返す (前任者の流用防止)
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
            // 応答が返らない場合にオーバーレイが「処理中…」のまま
            // 永久に止まるのを防ぐため、20秒で打ち切って再送可能にする。
            var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
            var timer = controller ? setTimeout(function () { controller.abort(); }, 20000) : null;
            var opts = {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                body: JSON.stringify(payload)
            };
            if (controller) opts.signal = controller.signal;
            return fetch(GAS_URL, opts).then(function (res) {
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

    // コード送信 (モーダル表示直後の自動送信を含む) の失敗文言。
    // 未入力の段階で「認証に失敗しました」と出すと入力ミスに見えるため、
    // 送信できなかったことと、その理由・次の手順を明示する。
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

    // 宛先メールを伏せ字にする (例: t***@example.jp)。
    // 共有端末でも「どのアドレスに送られたか」は分かり、全文は出さない。
    function maskEmail(email) {
        var text = String(email || '').trim();
        var at = text.lastIndexOf('@');
        if (at <= 0 || at === text.length - 1) return '登録メールアドレス';
        return text.charAt(0) + '***@' + text.slice(at + 1);
    }

    // オーバーレイを表示し、通過で true、ログアウト選択で false を返す。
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
            // なぜ追加の確認が要るのかを一文で示す (突然出て驚かないように)
            var reason = document.createElement('p');
            reason.id = 'gb-mfa-reason';
            reason.textContent = '管理者アカウントを守るため、パスワードに加えてメールで本人確認をします。';
            reason.setAttribute('style', 'font-size:14px;color:#374151;margin:0 0 8px;');
            var desc = document.createElement('p');
            desc.id = 'gb-mfa-desc';
            // 送信が成功するまでは「送りました」と断定しない。宛先は伏せ字で示す。
            desc.textContent = '確認コードを ' + maskedEmail + ' に送信しています。';
            desc.setAttribute('style', 'font-size:14px;color:#4b5563;margin:0 0 16px;');
            var input = document.createElement('input');
            input.type = 'text';
            input.inputMode = 'numeric';
            input.autocomplete = 'one-time-code';
            input.maxLength = 12; // 全角・空白入りで貼っても受け付ける (送信時に正規化)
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
                // 送信中はエラー色にせず、状態だけを中立に示す。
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
                            // 直前に送信済み。失敗ではなく案内として出す。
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
                    catch (e) { try { previouslyFocused.focus(); } catch (e2) { /* 復帰は補助 */ } }
                }
                resolve(ok);
            }
            // Tab でオーバーレイの外へ抜けないようにする。
            // Esc では閉じない (確認を飛ばせないため。やめる場合は「ログアウト」)。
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
                // 全角数字・空白・ハイフン入りでも受け付ける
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

    // 管理者ロールなら MFA 通過を保証する。通過/対象外で true、
    // ログアウト選択で false。GAS 未設定時は塞がず true (移行期間)。
    var ensurePromise = null;
    var ensureUid = null;
    var ensureExp = 0;
    function ensure(user, profile) {
        if (!user || !profile || ADMIN_ROLES.indexOf(profile.role) === -1) {
            return Promise.resolve(true);
        }
        if (!GAS_URL) return Promise.resolve(false); // 設定不在時は fail-closed
        // auth.js 共通ブロックと本ファイルの直接アクセスゲートが同時に呼んでも
        // オーバーレイとコード送信が二重にならないよう実行中Promiseを共有する。
        // ただし同一 uid・期限内の通過状態だけを共有し、ユーザー切替・期限切れ
        // では再確認する。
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

    // 管理画面へ直接アクセスした場合のゲート (ログイン経由は auth.js 側)。
    // 画面側のデータ読み込みと並行するため、オーバーレイで覆う形になる。
    var ADMIN_PAGES = /(tenant-admin|school-admin|super-admin)\.html$/;
    // 全保護ページ: 未ログインならログイン画面へ (2026-12-26)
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
                    // 未ログインで管理画面を開いたら即ログイン画面へ (2026-12-26)。
                    // MFA はログイン済みアカウント本人確認であり、ログインの代替ではない。
                    unsub();
                    window.location.replace('login.html');
                    return;
                }
                unsub();
                db.collection('users').doc(user.uid).get().then(function (doc) {
                    var profile = doc.exists ? doc.data() : null;
                    if (!profile) {
                        // プロフィールが無いまま管理画面に置き去りにしない
                        // (auth.js 共通ブロック側でも同じ判定で戻される)
                        if (typeof handleLogout === 'function') handleLogout();
                        else window.location.replace('login.html');
                        return false;
                    }
                    return ensure(user, profile);
                }).then(function (ok) {
                    if (!ok && typeof handleLogout === 'function') handleLogout();
                    // 通過後は鍵を取り直す (MFA 前は GAS が鍵を渡さないため)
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
                                // 鍵取得前に描画された enc:v2 表示を直すため1回だけ再読み込み
                                var flag = 'gb-key-reload:' + user.uid;
                                if (got && wasEncrypted && !sessionStorage.getItem(flag)) {
                                    sessionStorage.setItem(flag, '1');
                                    window.location.reload();
                                }
                            });
                        }).catch(function () { /* 表示は平文両対応で続く */ });
                    }
                }).catch(function (e) {
                    console.warn('admin MFA check failed:', e);
                });
            });
        }).catch(function () { /* 初期化失敗時は firebase-ready 側に任せる */ });
    }
})();
