// js/key-issue.js — テナント鍵 (利用開始手続き) の発行導線 (共通)
//
// 鍵未発行テナントでは CBT / クイズが起動エラーになるため、
//  1. 管理画面 (super-admin / tenant-admin / school-admin) に
//     「利用開始手続き（暗号化鍵）」パネルを出し、状態確認と
//     ワンクリック発行 (super_admin は未発行テナント一括、
//     tenant/school 管理者は自テナント分を試行し、権限が無ければ
//     サポート申請への導線を表示) を行う。
//  2. CBT / クイズ等の起動エラー画面に、発行手続きへの案内と
//     管理画面リンクを追記する (quiz.js / cbt-app.js は変更しない)。
// 鍵の発行可否の最終判定は GAS (tenant-key) 側が行う。ここでは
// 自分の所属テナント以外への発行は決して試みない。
(function () {
    'use strict';

    var inCbt = /\/cbt\//.test(window.location.pathname);
    var base = inCbt ? '../' : '';
    var page = window.location.pathname.split('/').pop() || '';
    var isAdminPage = ['super-admin.html', 'tenant-admin.html', 'school-admin.html']
        .indexOf(page) !== -1;

    function el(tag, style, text) {
        var node = document.createElement(tag);
        if (style) node.setAttribute('style', style);
        if (text) node.textContent = text;
        return node;
    }
    var btnStyle = 'display:inline-block;background:#2563eb;color:#fff;font-weight:bold;' +
        'padding:0.5rem 1rem;border:0;border-radius:0.5rem;cursor:pointer;font-size:0.875rem;';
    var ghostBtnStyle = 'display:inline-block;background:#fff;color:#1d4ed8;font-weight:bold;' +
        'padding:0.5rem 1rem;border:1px solid #2563eb;border-radius:0.5rem;cursor:pointer;font-size:0.875rem;';

    // ---------------------------------------------------------------
    // 2. 起動エラー画面への案内追記
    // ---------------------------------------------------------------
    function guidanceNode() {
        var box = el('div',
            'margin-top:1rem;padding:0.75rem 1rem;background:#fffbeb;border:1px solid #f59e0b;' +
            'border-radius:0.5rem;text-align:left;font-size:0.875rem;line-height:1.7;color:#92400e;');
        box.className = 'gb-key-guidance';
        box.appendChild(el('p', 'margin:0 0 0.5rem;font-weight:bold;',
            '組織の利用開始手続き（暗号化鍵の発行）が未完了の可能性があります'));
        box.appendChild(el('p', 'margin:0 0 0.5rem;',
            '生徒・先生の方は、学校の管理者に「GakuCabinet／クイズを開くと暗号化キーのエラーになる」と伝えてください。' +
            '管理者の方は、管理画面の「利用開始手続き（暗号化鍵）」から発行・申請できます。'));
        var links = el('p', 'margin:0;display:flex;gap:0.5rem;flex-wrap:wrap;');
        [['tenant-admin.html', 'テナント管理画面へ（管理者用）'],
         ['school-admin.html', '学校管理画面へ（管理者用）'],
         ['super-admin.html', '運用管理画面へ（管理者用）']].forEach(function (pair) {
            var a = el('a', ghostBtnStyle + 'text-decoration:none;', pair[1]);
            a.title = '管理者の方だけが開けます。生徒・先生の方は学校の管理者に伝えてください';
            a.href = base + pair[0];
            links.appendChild(a);
        });
        box.appendChild(links);
        return box;
    }

    function watchErrorScreens() {
        if (!document.body || typeof MutationObserver === 'undefined') return;
        var check = function () {
            // CBT 起動エラー
            var splashMsg = document.getElementById('cbt-splash-error-message');
            var splashBox = document.getElementById('cbt-splash-error');
            if (splashMsg && splashBox
                && splashMsg.textContent.indexOf('暗号化キー') !== -1
                && !splashBox.querySelector('.gb-key-guidance')) {
                var actions = splashBox.querySelector('.cbt-splash-actions');
                splashBox.insertBefore(guidanceNode(), actions || null);
            }
            // 共通ダイアログ (クイズ等の起動エラー)
            var overlays = document.querySelectorAll('.gb-dialog-overlay');
            for (var i = 0; i < overlays.length; i++) {
                var ov = overlays[i];
                if (ov.textContent.indexOf('暗号化キー') !== -1
                    && !ov.querySelector('.gb-key-guidance')) {
                    var msg = ov.querySelector('.gb-dialog-message');
                    if (msg && msg.parentNode) {
                        msg.parentNode.insertBefore(guidanceNode(), msg.nextSibling);
                    }
                }
            }
        };
        new MutationObserver(check).observe(document.body,
            { childList: true, subtree: true, characterData: true });
        check();
    }

    // ---------------------------------------------------------------
    // 1. 管理画面パネル
    // ---------------------------------------------------------------
    function audit(action, tenantId, detail) {
        try {
            if (typeof window.gbAudit === 'function') {
                return Promise.resolve(window.gbAudit(action, 'tenant', tenantId, '',
                    detail, { tenantId: tenantId })).catch(function () {});
            }
        } catch (e) { /* 監査失敗で発行自体は止めない */ }
        return Promise.resolve();
    }

    function buildPanel() {
        var details = el('details',
            'margin:0 0 1rem;padding:0.75rem 1rem;background:#eff6ff;border:1px solid #93c5fd;' +
            'border-radius:0.75rem;font-size:0.875rem;color:#1e3a8a;');
        details.id = 'gb-key-issue-panel';
        var summary = el('summary', 'cursor:pointer;font-weight:bold;',
            '利用開始手続き（暗号化鍵）の状態・発行');
        details.appendChild(summary);
        var status = el('p', 'margin:0.5rem 0;line-height:1.7;',
            '状態を確認しています…');
        status.id = 'gb-key-issue-status';
        details.appendChild(status);
        var actions = el('div', 'display:flex;gap:0.5rem;flex-wrap:wrap;');
        actions.id = 'gb-key-issue-actions';
        details.appendChild(actions);
        return { details: details, status: status, actions: actions };
    }

    function setStatus(panel, text, warn) {
        panel.status.textContent = text;
        panel.details.style.background = warn ? '#fffbeb' : '#eff6ff';
        panel.details.style.borderColor = warn ? '#f59e0b' : '#93c5fd';
        if (warn) panel.details.open = true;
    }

    function addButton(panel, label, style, onClick) {
        var btn = el('button', style, label);
        btn.type = 'button';
        btn.addEventListener('click', function () {
            btn.disabled = true;
            Promise.resolve(onClick()).catch(function (e) {
                console.warn('key-issue action failed:', e);
                setStatus(panel, '処理に失敗しました。通信環境を確認して、画面を再読み込みしてからもう一度お試しください。直らない場合は運用管理者に連絡してください。', true);
            }).then(function () { btn.disabled = false; });
        });
        panel.actions.appendChild(btn);
        return btn;
    }

    // super_admin: 未発行テナントを一括発行
    async function superFlow(panel, user) {
        var res = await window.FieldCrypto.ensureAllKeys(user);
        if (res && res.degraded) {
            setStatus(panel, '鍵サーバーに接続できないため、キャッシュ済みの鍵で継続中です' +
                '（最終取得から12時間まで）。未発行テナントの有無は接続回復後に再確認してください。', true);
            return;
        }
        if (!res || !res.ok) {
            setStatus(panel, '鍵の状態を確認できませんでした。時間をおいて再読み込みしてください。', true);
            return;
        }
        var missing = res.missing || [];
        var corrupt = res.corrupt || [];
        if (!missing.length && !corrupt.length) {
            // 全件発行済みならパネル自体を出さない (未発行時のみ表示)
            if (panel.details.parentNode) panel.details.parentNode.removeChild(panel.details);
            return;
        }
        setStatus(panel,
            (missing.length
                ? '暗号化鍵が未発行のテナントが ' + missing.length + ' 件あります。' +
                  '未発行のままでは、その組織で GakuCabinet／クイズが起動エラーになります。'
                : '未発行のテナントはありません。') +
            (corrupt.length
                ? '破損が疑われる鍵が ' + corrupt.length + ' 件あります。自動では上書きしないため、' +
                  '対象テナントを確認して個別に対応してください（この画面の一括発行では直りません）。'
                : ''),
            true);
        if (!missing.length) {
            addButton(panel, '画面を再読み込みして再確認する', ghostBtnStyle, function () {
                window.location.reload();
            });
            return;
        }
        addButton(panel, '未発行テナントの鍵を一括発行する', btnStyle, async function () {
            panel.actions.innerHTML = '';
            var okCount = 0;
            var failCount = 0;
            for (var i = 0; i < missing.length; i++) {
                var tid = missing[i];
                setStatus(panel, '発行中… (' + (i + 1) + '/' + missing.length + ')', true);
                var created = await window.FieldCrypto.createKey(user, tid)
                    .catch(function () { return null; });
                if (created && created.ok
                    && await window.FieldCrypto.ensureKey(user, tid).catch(function () { return false; })) {
                    okCount++;
                    await audit('tenant_key_issue', tid, '管理画面から未発行テナントの鍵を発行');
                } else {
                    failCount++;
                }
            }
            var after = await window.FieldCrypto.ensureAllKeys(user, { force: true })
                .catch(function () { return null; });
            setStatus(panel,
                '発行完了: 成功 ' + okCount + ' 件 / 失敗 ' + failCount + ' 件。' +
                (after && after.missing && after.missing.length
                    ? 'まだ未発行が ' + after.missing.length + ' 件残っています。'
                    : '全テナント発行済みになりました。'),
                failCount > 0);
            if (okCount > 0) {
                addButton(panel, '画面を再読み込みする', ghostBtnStyle, function () {
                    window.location.reload();
                });
            }
        });
    }

    // tenant_admin / school_admin: 自テナントの状態確認と発行試行・申請導線
    async function tenantFlow(panel, user, profile) {
        var tid = profile.tenantId
            || ((Array.isArray(profile.affiliations) && profile.affiliations[0]) || {}).tenantId;
        if (!tid) {
            setStatus(panel, '所属組織を確認できないため、鍵の状態を確認できません。', true);
            return;
        }
        var got = await window.FieldCrypto.ensureKey(user, tid).catch(function () { return false; });
        if (got && window.FieldCrypto.hasKey(tid, user.uid)) {
            var st = window.FieldCrypto.cacheStatus
                ? window.FieldCrypto.cacheStatus(user.uid) : null;
            // 発行済みならパネル自体を出さない (未発行時のみ表示)
            if (panel.details.parentNode) panel.details.parentNode.removeChild(panel.details);
            return;
        }
        var reason = window.FieldCrypto.lastKeyError
            ? window.FieldCrypto.lastKeyError() : null;
        if (reason !== 'noKey') {
            setStatus(panel, '鍵サーバーに接続できないため状態を確認できませんでした。' +
                '時間をおいて再読み込みしてください。', true);
            addButton(panel, '画面を再読み込みして再確認する', ghostBtnStyle, function () {
                window.location.reload();
            });
            return;
        }
        setStatus(panel,
            'この組織の暗号化鍵がまだ発行されていません。このままでは GakuCabinet／クイズが' +
            '起動エラーになります。下のボタンで発行を試みるか、運用管理者へ発行を申請してください。',
            true);
        addButton(panel, '暗号化鍵を発行する', btnStyle, async function () {
            panel.actions.innerHTML = '';
            var created = await window.FieldCrypto.createKey(user, tid)
                .catch(function () { return null; });
            var ok = created && created.ok
                && await window.FieldCrypto.ensureKey(user, tid).catch(function () { return false; });
            if (ok) {
                await audit('tenant_key_issue', tid, '管理画面から自テナントの鍵を発行');
                setStatus(panel, '暗号化鍵を発行しました。画面を再読み込みすると各機能が使えます。', false);
                addButton(panel, '画面を再読み込みする', ghostBtnStyle, function () {
                    window.location.reload();
                });
                return;
            }
            // 発行権限が無い場合は申請導線へ (サポートチケット)
            setStatus(panel,
                'このアカウントでは直接発行できませんでした。運用管理者へ発行を申請してください。' +
                'サポート問い合わせの件名例:「暗号化鍵（利用開始手続き）の発行依頼」' +
                '本文には組織名と「GakuCabinet／クイズが暗号化キーエラーで開けない」旨を書いてください。',
                true);
            if (typeof window.openSupportTicketDialog === 'function') {
                addButton(panel, 'サポートへ発行を申請する', btnStyle, function () {
                    return window.openSupportTicketDialog();
                });
            }
        });
    }

    function waitForMfaToken(user) {
        // 管理者は MFA 通過後でないと GAS が鍵を渡さないため、通過を待つ。
        // MFA モジュールが無い画面では待たずに進む (GAS 側で判定される)。
        if (!window.AdminMfa || typeof window.AdminMfa.token !== 'function') {
            return Promise.resolve();
        }
        return new Promise(function (resolve) {
            var tries = 0;
            var timer = setInterval(function () {
                tries++;
                if (window.AdminMfa.token(user.uid) || tries >= 180) {
                    clearInterval(timer);
                    resolve();
                }
            }, 1000);
        });
    }

    function initAdminPanel() {
        if (!window.__firebaseReady || typeof window.__firebaseReady.then !== 'function') return;
        window.__firebaseReady.then(function () {
            if (typeof auth === 'undefined' || typeof db === 'undefined') return;
            var unsub = auth.onAuthStateChanged(async function (user) {
                if (!user) return;
                unsub();
                var panelRef = null;
                try {
                    var doc = await db.collection('users').doc(user.uid).get();
                    if (!doc.exists) return;
                    var profile = doc.data() || {};
                    if (['super_admin', 'tenant_admin', 'school_admin']
                        .indexOf(profile.role) === -1) return;
                    if (!window.FieldCrypto) return;
                    var panel = buildPanel();
                    panelRef = panel;
                    var main = document.querySelector('main');
                    if (main) {
                        if (main.firstChild) main.insertBefore(panel.details, main.firstChild);
                        else main.appendChild(panel.details);
                    } else {
                        // <main>が無い画面ではヘッダー(nav)の後ろに入れる (上にずれ防止)
                        var nav = document.querySelector('nav.gb-header, nav');
                        var bar = document.getElementById('gb-target-bar');
                        var anchor = bar || nav;
                        panel.details.style.margin = '1rem';
                        if (anchor && anchor.parentNode) {
                            anchor.parentNode.insertBefore(panel.details, anchor.nextSibling);
                        } else {
                            document.body.appendChild(panel.details);
                        }
                    }
                    if (window.AdminMfa && typeof window.AdminMfa.token === 'function'
                        && !window.AdminMfa.token(user.uid)) {
                        setStatus(panel, '管理者ログイン確認（MFA）の完了後に、暗号化鍵の状態を確認します…', false);
                    }
                    await waitForMfaToken(user);
                    if (profile.role === 'super_admin') await superFlow(panel, user);
                    else await tenantFlow(panel, user, profile);
                } catch (e) {
                    console.warn('key-issue panel failed:', e);
                    // パネル表示後に失敗したら「確認しています…」のまま止めない
                    if (panelRef) {
                        setStatus(panelRef, '暗号化鍵の状態を確認できませんでした。通信環境を確認して、画面を再読み込みしてください。', true);
                    }
                }
            });
        }).catch(function () { /* 初期化失敗は firebase-ready 側の表示に任せる */ });
    }

    function init() {
        watchErrorScreens();
        if (isAdminPage) initAdminPanel();
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
