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

    function buildDialog(message, opts, isConfirm) {
        return new Promise(function (resolve) {
            var overlay = document.createElement('div');
            overlay.className = 'gb-dialog-overlay';
            overlay.setAttribute('style', 'position:fixed;inset:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;');

            var box = document.createElement('div');
            box.className = 'gb-dialog';
            box.setAttribute('role', isConfirm ? 'alertdialog' : 'alert');
            box.setAttribute('style', 'background:#fff;color:#1f2937;border-radius:0.75rem;box-shadow:0 20px 40px rgba(0,0,0,0.25);width:100%;max-width:28rem;padding:1.5rem;font-family:sans-serif;');

            if (opts.title) {
                var titleEl = document.createElement('div');
                titleEl.className = 'gb-dialog-title';
                titleEl.setAttribute('style', 'font-weight:bold;font-size:1.125rem;margin-bottom:0.75rem;');
                titleEl.textContent = opts.title;
                box.appendChild(titleEl);
            }

            var msgEl = document.createElement('div');
            msgEl.className = 'gb-dialog-message';
            msgEl.setAttribute('style', 'font-size:14px;line-height:1.6;white-space:pre-wrap;word-break:break-word;');
            msgEl.textContent = message == null ? '' : String(message);
            box.appendChild(msgEl);

            var actions = document.createElement('div');
            actions.className = 'gb-dialog-actions';
            actions.setAttribute('style', 'display:flex;justify-content:flex-end;gap:0.5rem;margin-top:1.25rem;');

            var settled = false;
            function close(result) {
                if (settled) return;
                settled = true;
                document.removeEventListener('keydown', onKeydown, true);
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
                resolve(result);
            }

            function onKeydown(e) {
                if (e.key === 'Escape') { e.preventDefault(); close(isConfirm ? false : undefined); }
                if (e.key === 'Enter') { e.preventDefault(); close(isConfirm ? true : undefined); }
            }

            if (isConfirm) {
                var cancelBtn = document.createElement('button');
                cancelBtn.type = 'button';
                cancelBtn.className = 'gb-btn';
                cancelBtn.setAttribute('style', 'padding:0.5rem 1rem;border-radius:0.5rem;border:1px solid #cbd5e1;background:#fff;color:#1f2937;font-weight:bold;cursor:pointer;');
                cancelBtn.textContent = opts.cancelText || 'キャンセル';
                cancelBtn.addEventListener('click', function () { close(false); });
                actions.appendChild(cancelBtn);
            }

            var okBtn = document.createElement('button');
            okBtn.type = 'button';
            okBtn.className = 'gb-btn gb-btn-primary';
            okBtn.setAttribute('style', 'padding:0.5rem 1rem;border-radius:0.5rem;border:1px solid #2563eb;background:#2563eb;color:#fff;font-weight:bold;cursor:pointer;');
            okBtn.textContent = opts.okText || 'OK';
            okBtn.addEventListener('click', function () { close(isConfirm ? true : undefined); });
            actions.appendChild(okBtn);

            box.appendChild(actions);
            overlay.appendChild(box);
            overlay.addEventListener('click', function (e) {
                if (e.target === overlay) close(isConfirm ? false : undefined);
            });
            document.addEventListener('keydown', onKeydown, true);
            document.body.appendChild(overlay);
            okBtn.focus();
        });
    }

    window.showDialog = function (message, opts) {
        return buildDialog(message, opts || {}, false).then(function () { return undefined; });
    };

    window.showConfirm = function (message, opts) {
        return buildDialog(message, opts || {}, true).then(function (result) { return !!result; });
    };
})();
