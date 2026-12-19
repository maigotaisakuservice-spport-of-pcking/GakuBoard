// js/dialog.js — alert()/confirm() の置き換え用ダイアログ (Phase B Wave 3)
// 使い方:
//   await showDialog("メッセージ");                       // OK ボタンのみ
//   const ok = await showConfirm("よろしいですか？");      // OK / キャンセル
// opts: { title, okText, cancelText }
// メッセージは必ず textContent で描画する (innerHTML には入れない)。
// css/common.css の .gb-dialog* クラスを使うが、CSS が読み込めなかった場合でも
// 最低限表示できるようインラインスタイルのフォールバックを併記する。
(function () {
    'use strict';

    // 開いているダイアログのスタック (末尾が最前面)。C4: Enter/Esc は最前面のものだけが受け取る。
    var openDialogs = [];

    function buildDialog(message, opts, isConfirm) {
        return new Promise(function (resolve) {
            var overlay = document.createElement('div');
            overlay.className = 'gb-dialog-overlay';
            overlay.setAttribute('style', 'position:fixed;inset:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;');

            var box = document.createElement('div');
            box.className = 'gb-dialog';
            box.setAttribute('role', isConfirm ? 'alertdialog' : 'alert');
            box.setAttribute('style', 'background:#fff;color:#1f2937;border-radius:0.75rem;box-shadow:0 20px 40px rgba(0,0,0,0.25);width:100%;max-width:28rem;max-height:90vh;overflow-y:auto;padding:1.5rem;font-family:sans-serif;');

            if (opts.title) {
                var titleEl = document.createElement('div');
                titleEl.className = 'gb-dialog-title';
                titleEl.setAttribute('style', 'font-weight:bold;font-size:1.125rem;margin-bottom:0.75rem;');
                titleEl.textContent = opts.title;
                box.appendChild(titleEl);
            }

            var msgEl = document.createElement('div');
            msgEl.className = 'gb-dialog-message';
            msgEl.setAttribute('style', 'line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;');
            msgEl.textContent = message == null ? '' : String(message);
            box.appendChild(msgEl);

            // 入力付きダイアログ (prompt() の置き換え用)。入力値は textContent ではなく
            // input 要素の value で扱うため XSS の心配はない。
            var inputEl = null;
            if (opts.input) {
                inputEl = document.createElement('input');
                inputEl.type = 'text';
                inputEl.className = 'gb-dialog-input';
                inputEl.setAttribute('style', 'width:100%;margin-top:0.75rem;padding:0.5rem 0.75rem;border:1px solid #cbd5e1;border-radius:0.5rem;font-size:16px;box-sizing:border-box;');
                if (opts.placeholder) inputEl.placeholder = opts.placeholder;
                inputEl.maxLength = opts.maxLength || 1000; // 既定の上限 (呼び出し側で指定可)
                if (opts.defaultValue != null) inputEl.value = String(opts.defaultValue);
                box.appendChild(inputEl);
            }

            var actions = document.createElement('div');
            actions.className = 'gb-dialog-actions';
            actions.setAttribute('style', 'display:flex;justify-content:flex-end;gap:0.5rem;margin-top:1.25rem;');

            var settled = false;
            var entry = { close: null, onKeydown: null };
            function close(result) {
                if (settled) return;
                settled = true;
                document.removeEventListener('keydown', onKeydown, true);
                var idx = openDialogs.indexOf(entry);
                if (idx >= 0) openDialogs.splice(idx, 1);
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
                resolve(result);
            }
            entry.close = close;

            function closeWithOk() {
                if (opts.input) { close(inputEl ? inputEl.value : null); }
                else { close(isConfirm ? true : undefined); }
            }

            function closeWithCancel() {
                close(opts.input ? null : (isConfirm ? false : undefined));
            }

            function onKeydown(e) {
                // 最前面のダイアログ以外はキーを受け取らない (重なった下の確認が
                // 1回の Enter/Esc で「承認」として解決されるのを防ぐ)。
                if (openDialogs.length === 0 || openDialogs[openDialogs.length - 1] !== entry) return;
                if (e.key === 'Escape') { e.preventDefault(); closeWithCancel(); }
                if (e.key === 'Enter') {
                    if (e.isComposing) return; // 日本語変換確定のEnterで送信しない
                    // ボタンにフォーカスがある場合はそのボタンの動作を優先する
                    if (document.activeElement && document.activeElement.tagName === 'BUTTON' &&
                        document.activeElement !== okBtn) return;
                    e.preventDefault(); closeWithOk();
                }
            }
            entry.onKeydown = onKeydown;

            if (isConfirm || opts.input) {
                var cancelBtn = document.createElement('button');
                cancelBtn.type = 'button';
                cancelBtn.className = 'gb-btn';
                cancelBtn.setAttribute('style', 'padding:0.5rem 1rem;border-radius:0.5rem;border:1px solid #cbd5e1;background:#fff;color:#1f2937;font-weight:bold;cursor:pointer;');
                cancelBtn.textContent = opts.cancelText || 'キャンセル';
                cancelBtn.addEventListener('click', function () { closeWithCancel(); });
                actions.appendChild(cancelBtn);
            }

            var okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = 'gb-btn gb-btn-primary';
            okBtn.setAttribute('style', 'padding:0.5rem 1rem;border-radius:0.5rem;border:1px solid #2563eb;background:#2563eb;color:#fff;font-weight:bold;cursor:pointer;');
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
            if (inputEl) inputEl.focus(); else okBtn.focus();
        });
    }

    window.showDialog = function (message, opts) {
        return buildDialog(message, opts || {}, false).then(function () { return undefined; });
    };

    window.showConfirm = function (message, opts) {
        return buildDialog(message, opts || {}, true).then(function (result) { return !!result; });
    };

    // 入力付きダイアログ (prompt() の置き換え)。入力文字列を返し、キャンセル時は null。
    // opts: { title, placeholder, defaultValue, okText, cancelText }
    window.showInputDialog = function (message, opts) {
        var o = Object.assign({}, opts || {}, { input: true });
        return buildDialog(message, o, false);
    };
})();
