// js/dialog.js — alert()/confirm() の置き換え用ダイアログ (Phase B Wave 3)
// 使い方:
//   await showDialog("メッセージ");                       // OK ボタンのみ
//   const ok = await showConfirm("よろしいですか？");      // OK / キャンセル
//   const ok2 = await showConfirm("削除しますか？",        // 破壊的操作用
//       { danger: true, okText: "「○○」を削除する" });
//   await showDialog("保存できませんでした。通信環境を確認して、もう一度お試しください。",
//       { detail: error });                               // 技術詳細は折りたたみ表示
//   showToast("保存しました");                            // 成功通知 (操作を止めない)
// opts: { title, okText, cancelText, danger, detail }
// danger: true のときは実行ボタンを赤色にし、初期フォーカスをキャンセル側に
// 置き、Enter キーでは実行しない (実行は赤いボタンのクリック / Space のみ)。
// danger を指定しない既存の呼び出しは従来どおりの動作になる。
// メッセージは必ず textContent で描画する (innerHTML には入れない)。
// css/common.css の .gb-dialog* クラスを使うが、CSS が読み込めなかった場合でも
// 最低限表示できるようインラインスタイルのフォールバックを併記する。
//
// アクセシビリティ (2026-12-21 UX修正第2波 担当F):
//   role="dialog" + aria-modal、aria-labelledby / aria-describedby、
//   Esc で閉じる、Tab のフォーカストラップ、閉じたときのフォーカス復帰。
//
// エラー文の日本語化 (同上):
//   既存呼び出しの多くが「追加失敗: Missing or insufficient permissions.」や
//   「…失敗しました。\n(英語の生メッセージ)」の形で技術詳細を本文に混ぜているため、
//   表示直前にここで共通変換する。本文は「何が起きたか＋次にすること」にし、
//   英語の生メッセージ・エラーコードは「技術的な詳細」の折りたたみへ移す。
//   新規コードは gbFriendlyError(error, '保存') / gbShowErrorDialog('保存', error)
//   を使うと最初からこの形になる。
(function () {
    'use strict';

    // 開いているダイアログのスタック (末尾が最前面)。C4: Enter/Esc は最前面のものだけが受け取る。
    var openDialogs = [];
    var dialogSeq = 0;

    // ------------------------------------------------------------
    // エラー文の日本語化
    // ------------------------------------------------------------
    var JA_RE = /[ぁ-んァ-ヶ一-龠々ー]/;
    // よくある生エラー → 「次にすること」。上から順に最初に当たったものを使う。
    var ERROR_GUIDANCE = [
        [/permission-denied|insufficient permissions|not authorized|unauthorized/i,
            'この操作を行う権限がありません。一度ログインし直しても直らない場合は、学校の管理者に連絡してください。'],
        [/unauthenticated|auth\/|requires-recent-login|invalid-credential|wrong-password|user-not-found/i,
            'ログイン状態を確認できませんでした。一度ログアウトして、ログインし直してください。'],
        [/network|failed to fetch|load failed|offline|unavailable|deadline|timeout|timed out/i,
            '通信がうまくいきませんでした。通信環境を確認して、少し待ってからもう一度お試しください。'],
        [/quota|resource-exhausted|too-many-requests|rate limit/i,
            '利用が集中しているか、上限に達しています。時間をおいてからもう一度お試しください。'],
        [/already-exists|already in use|already-in-use/i,
            '同じものが既に登録されています。内容を確認してください。'],
        [/not-found|no document|does not exist/i,
            '対象が見つかりませんでした。ページを再読み込みして、もう一度お試しください。'],
        [/invalid-argument|invalid argument|failed-precondition|out-of-range/i,
            '入力内容を受け付けられませんでした。入力を確認して、もう一度お試しください。'],
        [/popup-blocked/i,
            'ポップアップがブロックされました。ブラウザの設定でこのサイトのポップアップを許可してください。'],
        [/popup-closed|cancelled|canceled/i,
            '操作がキャンセルされました。もう一度お試しください。']
    ];
    var GENERIC_GUIDANCE = '時間をおいて、もう一度お試しください。直らない場合は、学校の管理者に連絡してください。';
    // 生エラーらしい文字列か (英語のエラー文・エラーコード・例外名)
    var RAW_ERROR_RE = /(permission|missing|firebase|firestore|auth\/|network|failed|error|quota|unavailable|deadline|invalid|not[- ]found|already|resource|unauthenticated|internal|unknown|typeerror|referenceerror|syntaxerror|exception|denied|exceeded|aborted|cancelled|canceled|timeout|offline|fetch|could not|unable|connection|connect|server|socket|peer|not allowed|blocked)/i;

    function guidanceFor(raw) {
        for (var i = 0; i < ERROR_GUIDANCE.length; i++) {
            if (ERROR_GUIDANCE[i][0].test(raw)) return ERROR_GUIDANCE[i][1];
        }
        return GENERIC_GUIDANCE;
    }

    // 利用者に見せる文から内部用語を置き換える (技術詳細側は原文のまま)。
    // 管理画面で正式な用語として使われている語 (テナント名など) は触らない。
    function softenTerms(text) {
        return text
            .replace(/不明なロールです/g, 'アカウントの種類を確認できませんでした')
            .replace(/管理者にテナント鍵の発行を依頼/g, '管理者に利用開始の手続きを依頼')
            .replace(/テナント鍵/g, 'データを守るための鍵')
            .replace(/暗号化キーを取得できない/g, 'データを安全に扱う準備ができていない')
            .replace(/暗号化モジュールを読み込めない/g, 'データを安全に扱う仕組みを読み込めない')
            .replace(/プロフィールの読み込み/g, 'アカウント情報の読み込み')
            .replace(/プロフィール情報の取得/g, 'アカウント情報の取得')
            .replace(/プロフィールが見つかりません/g, 'アカウント情報が見つかりません')
            .replace(/プロフィールを保存しました/g, 'アカウント情報を保存しました')
            .replace(/ロボット認証（hCaptcha）/g, 'ロボットでないことの確認');
    }

    function detailTextOf(detail) {
        if (detail == null) return '';
        if (typeof detail === 'string') return detail.trim();
        var parts = [];
        if (detail.code) parts.push(String(detail.code));
        if (detail.message && String(detail.message) !== String(detail.code || '')) {
            parts.push(String(detail.message));
        }
        if (!parts.length) {
            try { parts.push(String(detail)); } catch (e) { /* 表示は補助 */ }
        }
        return parts.join('\n').trim();
    }

    // メッセージ本文から英語の生エラーを分離する。
    // 戻り値 { text, detail }。detail が空なら折りたたみは出さない。
    function normalizeMessage(message, explicitDetail) {
        var text = message == null ? '' : String(message);
        var detail = detailTextOf(explicitDetail);
        var trimmed = text.trim();

        // 1) 本文全体が英語の生エラー (e.message をそのまま渡した場合など)
        if (trimmed && !JA_RE.test(trimmed) && /[A-Za-z]{3,}/.test(trimmed) &&
                (RAW_ERROR_RE.test(trimmed) || trimmed.length > 0)) {
            if (!detail) detail = trimmed;
            return { text: 'うまくいきませんでした。' + guidanceFor(trimmed), detail: detail };
        }

        // 2) 末尾の「(英語の生メッセージ)」を分離する
        var paren = text.match(/\s*\(([^()]*)\)\s*$/);
        if (paren && /[A-Za-z]{3,}/.test(paren[1]) && !JA_RE.test(paren[1]) &&
                (/失敗|エラー|できません|読み込め/.test(text) || RAW_ERROR_RE.test(paren[1]))) {
            if (!detail) detail = paren[1].trim();
            text = text.slice(0, paren.index).trim();
        }

        // 3) 「追加失敗: 英語の生メッセージ」のコロン以降を分離する。
        //    成功メッセージ中の「Email: …」等を誤って切らないよう、
        //    前半が失敗を表すか、後半が生エラーらしい場合だけ分離する。
        var colon = text.match(/^([\s\S]*?[失敗エラーできません]{2,})\s*[:：]\s*([\s\S]+)$/);
        if (!colon) {
            var m2 = text.match(/^([\s\S]*?)\s*[:：]\s*([^\n]*[A-Za-z][^\n]*)$/);
            if (m2 && JA_RE.test(m2[1]) && !JA_RE.test(m2[2]) && RAW_ERROR_RE.test(m2[2]) && /[\s/.]/.test(m2[2].trim())) colon = m2;
        }
        if (colon && /[A-Za-z]/.test(colon[2]) && !JA_RE.test(colon[2])) {
            var head = colon[1].trim();
            var raw = colon[2].trim();
            if (!detail) detail = raw;
            // 「追加失敗」→「追加できませんでした。」のように文として閉じる
            if (!/[。！？]$/.test(head)) {
                head = head.replace(/(に失敗しました|が失敗しました|失敗|エラー)$/, 'できませんでした');
                if (!/[。！？]$/.test(head)) head += '。';
            }
            text = head;
            // 次にすることが本文に無ければ補う (既に案内がある文には足さない)
            if (!/(確認して|お試し|連絡して|再読み込み|ログインし直|時間をおいて|待ってから)/.test(text)) {
                text += guidanceFor(raw);
            }
        }

        return { text: softenTerms(text), detail: detail };
    }

    // error オブジェクトから「何が起きたか＋次にすること」と技術詳細を作る。
    // action は「保存」「送信」などの操作名 (省略可)。
    function friendlyError(error, action) {
        var raw = detailTextOf(error);
        var head = action ? String(action) + 'できませんでした。' : 'うまくいきませんでした。';
        // 日本語のエラーメッセージ (自前で投げた Error) はそのまま本文に使う
        if (error && error.message && JA_RE.test(error.message) && !error.code) {
            return { message: softenTerms(String(error.message)), detail: '' };
        }
        return { message: head + guidanceFor(raw), detail: raw };
    }

    window.gbNormalizeErrorMessage = normalizeMessage;
    window.gbFriendlyError = friendlyError;
    window.gbShowErrorDialog = function (action, error, opts) {
        var f = friendlyError(error, action);
        var o = Object.assign({}, opts || {}, { detail: f.detail || undefined });
        return window.showDialog(f.message, o);
    };

    function buildDialog(message, opts, isConfirm) {
        return new Promise(function (resolve) {
            var normalized = normalizeMessage(message, opts.detail != null ? opts.detail : opts.details);
            var previouslyFocused = document.activeElement;
            dialogSeq += 1;
            var titleId = 'gb-dialog-title-' + dialogSeq;
            var messageId = 'gb-dialog-message-' + dialogSeq;

            var overlay = document.createElement('div');
            overlay.className = 'gb-dialog-overlay';
            overlay.setAttribute('style', 'position:fixed;inset:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;');

            var box = document.createElement('div');
            box.className = 'gb-dialog';
            box.setAttribute('role', 'dialog');
            box.setAttribute('aria-modal', 'true');
            box.setAttribute('aria-describedby', messageId);
            if (opts.title) box.setAttribute('aria-labelledby', titleId);
            else box.setAttribute('aria-label', opts.input ? '入力' : (isConfirm ? '確認' : 'お知らせ'));
            box.setAttribute('style', 'background:#fff;color:#1f2937;border-radius:0.75rem;box-shadow:0 20px 40px rgba(0,0,0,0.25);width:100%;max-width:28rem;max-height:90vh;overflow-y:auto;padding:1.5rem;font-family:sans-serif;');

            if (opts.title) {
                var titleEl = document.createElement('div');
                titleEl.className = 'gb-dialog-title';
                titleEl.id = titleId;
                titleEl.setAttribute('style', 'font-weight:bold;font-size:1.125rem;margin-bottom:0.75rem;');
                titleEl.textContent = opts.title;
                box.appendChild(titleEl);
            }

            var msgEl = document.createElement('div');
            msgEl.className = 'gb-dialog-message';
            msgEl.id = messageId;
            msgEl.setAttribute('style', 'line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;');
            msgEl.textContent = normalized.text;
            box.appendChild(msgEl);

            // 技術詳細は折りたたみ (普段は見せず、問い合わせ時に開いてもらう)
            if (normalized.detail) {
                var detailsEl = document.createElement('details');
                detailsEl.className = 'gb-dialog-details';
                detailsEl.setAttribute('style', 'margin-top:0.75rem;font-size:0.8125rem;color:#4b5563;');
                var summaryEl = document.createElement('summary');
                summaryEl.textContent = '技術的な詳細（問い合わせのときに使います）';
                summaryEl.setAttribute('style', 'cursor:pointer;');
                var detailBody = document.createElement('div');
                detailBody.setAttribute('style', 'margin-top:0.375rem;white-space:pre-wrap;overflow-wrap:anywhere;background:#f3f4f6;border-radius:0.375rem;padding:0.5rem 0.625rem;');
                detailBody.textContent = normalized.detail;
                detailsEl.appendChild(summaryEl);
                detailsEl.appendChild(detailBody);
                box.appendChild(detailsEl);
            }

            // 入力付きダイアログ (prompt() の置き換え用)。入力値は textContent ではなく
            // input 要素の value で扱うため XSS の心配はない。
            var inputEl = null;
            if (opts.input) {
                inputEl = document.createElement('input');
                inputEl.type = 'text';
                inputEl.className = 'gb-dialog-input';
                inputEl.setAttribute('aria-label', opts.inputLabel || opts.placeholder || '入力欄');
                inputEl.setAttribute('style', 'width:100%;margin-top:0.75rem;padding:0.5rem 0.75rem;border:1px solid #9ca3af;border-radius:0.5rem;font-size:16px;box-sizing:border-box;');
                if (opts.placeholder) inputEl.placeholder = opts.placeholder;
                inputEl.maxLength = opts.maxLength || 1000; // 既定の上限 (呼び出し側で指定可)
                if (opts.defaultValue != null) inputEl.value = String(opts.defaultValue);
                box.appendChild(inputEl);
            }

            var actions = document.createElement('div');
            actions.className = 'gb-dialog-actions';
            // okText に対象名が入ると長くなるため、折り返して枠内に収める
            actions.setAttribute('style', 'display:flex;justify-content:flex-end;flex-wrap:wrap;gap:0.5rem;margin-top:1.25rem;');

            var settled = false;
            var cancelBtn = null;
            var entry = { close: null, onKeydown: null };
            function close(result) {
                if (settled) return;
                settled = true;
                document.removeEventListener('keydown', onKeydown, true);
                var idx = openDialogs.indexOf(entry);
                if (idx >= 0) openDialogs.splice(idx, 1);
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
                // 開く前にフォーカスがあった要素へ戻す (重なったダイアログでは下の
                // ダイアログ内の要素に戻る)。消えている場合は何もしない。
                if (previouslyFocused && previouslyFocused !== document.body &&
                        document.contains(previouslyFocused) &&
                        typeof previouslyFocused.focus === 'function') {
                    try { previouslyFocused.focus({ preventScroll: true }); }
                    catch (e) { try { previouslyFocused.focus(); } catch (e2) { /* 復帰は補助 */ } }
                }
                resolve(result);
            }
            entry.close = close;

            var inputErrorEl = null;
            function closeWithOk() {
                if (opts.input) {
                    var v = inputEl ? inputEl.value : null;
                    if (opts.required && !(v || '').trim()) {
                        // 空のまま「作成」等を押しても無言で閉じない
                        if (!inputErrorEl) {
                            inputErrorEl = document.createElement('div');
                            inputErrorEl.setAttribute('role', 'alert');
                            inputErrorEl.setAttribute('style', 'margin-top:0.5rem;font-size:0.8125rem;color:#b91c1c;');
                            box.insertBefore(inputErrorEl, actions);
                        }
                        inputErrorEl.textContent = opts.requiredMessage || '入力してください。';
                        if (inputEl) inputEl.focus();
                        return;
                    }
                    close(v);
                }
                else { close(isConfirm ? true : undefined); }
            }

            function closeWithCancel() {
                close(opts.input ? null : (isConfirm ? false : undefined));
            }

            function focusableElements() {
                var nodes = box.querySelectorAll(
                    'button:not([disabled]), input:not([disabled]), summary, a[href], [tabindex]:not([tabindex="-1"])');
                var list = [];
                for (var i = 0; i < nodes.length; i++) {
                    if (nodes[i].offsetParent !== null || nodes[i] === document.activeElement) list.push(nodes[i]);
                }
                return list;
            }

            function onKeydown(e) {
                // 最前面のダイアログ以外はキーを受け取らない (重なった下の確認が
                // 1回の Enter/Esc で「承認」として解決されるのを防ぐ)。
                if (openDialogs.length === 0 || openDialogs[openDialogs.length - 1] !== entry) return;
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    closeWithCancel();
                    return;
                }
                if (e.key === 'Tab') {
                    // フォーカストラップ: ダイアログの外へ Tab で抜けないようにする
                    var list = focusableElements();
                    if (!list.length) { e.preventDefault(); return; }
                    var first = list[0];
                    var last = list[list.length - 1];
                    var active = document.activeElement;
                    if (e.shiftKey && (active === first || !box.contains(active))) {
                        e.preventDefault();
                        last.focus();
                    } else if (!e.shiftKey && (active === last || !box.contains(active))) {
                        e.preventDefault();
                        first.focus();
                    }
                    return;
                }
                if (e.key === 'Enter') {
                    if (e.isComposing) return; // 日本語変換確定のEnterで送信しない
                    // summary (技術詳細の開閉) やリンク上ではその要素の動作を優先する
                    var ae = document.activeElement;
                    if (ae && (ae.tagName === 'SUMMARY' || ae.tagName === 'A')) return;
                    if (opts.danger) {
                        // 破壊的操作は Enter で即実行しない。キャンセルにフォーカスが
                        // ある場合だけ、そのままキャンセルとして閉じる (ボタンの既定動作)。
                        // 実行ボタンにフォーカスがある場合も Enter は無効化し、
                        // クリックか Space での明示的な実行だけを受け付ける。
                        if (cancelBtn && document.activeElement === cancelBtn) return;
                        e.preventDefault();
                        return;
                    }
                    // ボタンにフォーカスがある場合はそのボタンの動作を優先する
                    if (document.activeElement && document.activeElement.tagName === 'BUTTON' &&
                        document.activeElement !== okBtn) return;
                    e.preventDefault(); closeWithOk();
                }
            }
            entry.onKeydown = onKeydown;

            if (isConfirm || opts.input) {
                cancelBtn = document.createElement('button');
                cancelBtn.type = 'button';
                cancelBtn.className = 'gb-btn';
                cancelBtn.setAttribute('style', 'padding:0.5rem 1rem;border-radius:0.5rem;border:1px solid #9ca3af;background:#fff;color:#1f2937;font-weight:bold;cursor:pointer;max-width:100%;white-space:normal;overflow-wrap:anywhere;text-align:center;');
                cancelBtn.textContent = opts.cancelText || 'キャンセル';
                cancelBtn.addEventListener('click', function () { closeWithCancel(); });
                actions.appendChild(cancelBtn);
            }

            var okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = opts.danger ? 'gb-btn gb-btn-danger' : 'gb-btn gb-btn-primary';
            okBtn.setAttribute('style', opts.danger
                ? 'padding:0.5rem 1rem;border-radius:0.5rem;border:1px solid #b91c1c;background:#dc2626;color:#fff;font-weight:bold;cursor:pointer;max-width:100%;white-space:normal;overflow-wrap:anywhere;text-align:center;'
                : 'padding:0.5rem 1rem;border-radius:0.5rem;border:1px solid #2563eb;background:#2563eb;color:#fff;font-weight:bold;cursor:pointer;max-width:100%;white-space:normal;overflow-wrap:anywhere;text-align:center;');
            okBtn.textContent = opts.okText || 'OK';
            okBtn.addEventListener('click', function () { closeWithOk(); });
            actions.appendChild(okBtn);

            box.appendChild(actions);
            overlay.appendChild(box);
            overlay.addEventListener('click', function (e) {
                if (e.target === overlay) closeWithCancel();
            });
            document.addEventListener('keydown', onKeydown, true);
            document.body.appendChild(overlay);
            openDialogs.push(entry);
            // danger のときは誤って実行しないようキャンセル側に初期フォーカスを置く
            // (入力付きの最終確認でも同様。入力欄はクリック / Tab で選ぶ)。
            if (opts.danger && cancelBtn) cancelBtn.focus();
            else if (inputEl) inputEl.focus();
            else okBtn.focus();
        });
    }

    window.showDialog = function (message, opts) {
        return buildDialog(message, opts || {}, false).then(function () { return undefined; });
    };

    window.showConfirm = function (message, opts) {
        return buildDialog(message, opts || {}, true).then(function (result) { return !!result; });
    };

    // 入力付きダイアログ (prompt() の置き換え)。入力文字列を返し、キャンセル時は null。
    // opts: { title, placeholder, defaultValue, okText, cancelText, danger, inputLabel,
    //         maxLength, required, requiredMessage }  required: 空入力では閉じず欄下に知らせる
    // danger: true でも使える (削除の最終確認で対象名を入力させる場合など)。
    window.showInputDialog = function (message, opts) {
        var o = Object.assign({}, opts || {}, { input: true });
        return buildDialog(message, o, false);
    };

    // ------------------------------------------------------------
    // トースト (2026-12-21 UX修正第3波 担当H)
    // 「保存しました」等の成功通知は、OK を押すまで操作を止める
    // ダイアログではなく、画面下部に数秒だけ出るトーストにする。
    // エラー・確認・入力は従来どおりダイアログ (見落とし防止)。
    //   showToast("保存しました");
    //   showToast("送信しました", { duration: 5000 });
    // メッセージは textContent で描画する。スクリーンリーダー向けに
    // aria-live="polite" の領域へ入れ、フォーカスは奪わない。
    // ------------------------------------------------------------
    var toastContainer = null;
    function ensureToastContainer() {
        if (toastContainer && document.body.contains(toastContainer)) return toastContainer;
        toastContainer = document.createElement('div');
        toastContainer.className = 'gb-toast-container';
        toastContainer.setAttribute('aria-live', 'polite');
        toastContainer.setAttribute('aria-atomic', 'false');
        toastContainer.setAttribute('style',
            'position:fixed;left:50%;transform:translateX(-50%);bottom:1rem;z-index:10000;' +
            'display:flex;flex-direction:column;align-items:center;gap:0.5rem;' +
            'width:max-content;max-width:calc(100vw - 2rem);pointer-events:none;');
        document.body.appendChild(toastContainer);
        return toastContainer;
    }

    window.showToast = function (message, opts) {
        var o = opts || {};
        var text = softenTerms(String(message == null ? '' : message)).trim();
        if (!text || !document.body) return;
        var container = ensureToastContainer();
        // 連打・一括処理で積み上がりすぎないよう、古いものから落とす
        while (container.children.length >= 3) container.removeChild(container.firstChild);

        var toast = document.createElement('div');
        toast.className = 'gb-toast';
        toast.setAttribute('role', 'status');
        toast.setAttribute('style',
            'pointer-events:auto;display:flex;align-items:center;gap:0.75rem;' +
            'background:#1f2937;color:#fff;border-radius:9999px;' +
            'padding:0.625rem 1rem;box-shadow:0 10px 25px rgba(0,0,0,0.3);' +
            'font-size:0.875rem;font-weight:bold;line-height:1.4;max-width:100%;');

        var msgEl = document.createElement('span');
        msgEl.setAttribute('style', 'overflow-wrap:anywhere;white-space:pre-wrap;');
        msgEl.textContent = text;
        toast.appendChild(msgEl);

        var timer = null;
        function dismiss() {
            if (timer) { clearTimeout(timer); timer = null; }
            if (toast.parentNode) toast.parentNode.removeChild(toast);
        }
        var closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.textContent = '×';
        closeBtn.setAttribute('aria-label', '通知を閉じる');
        closeBtn.setAttribute('style',
            'flex:none;background:transparent;border:0;color:#d1d5db;cursor:pointer;' +
            'font-size:1rem;line-height:1;padding:0.25rem;min-width:1.75rem;min-height:1.75rem;');
        closeBtn.addEventListener('click', dismiss);
        toast.appendChild(closeBtn);

        container.appendChild(toast);
        var duration = (typeof o.duration === 'number' && o.duration > 0) ? o.duration : 3500;
        timer = setTimeout(dismiss, duration);
    };
    window.gbToast = window.showToast;
})();
