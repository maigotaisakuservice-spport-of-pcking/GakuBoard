/* js/display-settings.js — 表示設定 (文字の大きさ)
 *
 * 端末側 (localStorage) だけに保存する設定。サーバー/Firestore には一切触れない。
 * 値は 'standard' | 'large' | 'xlarge'。<html> に gb-font-large /
 * gb-font-xlarge クラスを付け、倍率は css/common.css 側で定義する。
 * (ページごとの場当たり的な上書きはしない)
 *
 * <head> で common.css の直後に読み込むことで、描画前にクラスが付き、
 * 文字サイズのちらつき (FOUC) を防ぐ。
 *
 * 公開 API:
 *   window.gbGetFontSize()      -> 現在の設定値
 *   window.gbSetFontSize(value) -> 保存して即時反映
 *   window.openDisplaySettings()-> 設定モーダルを開く
 */
(function () {
    'use strict';

    var STORAGE_KEY = 'gakuboard:fontSize';
    var CLASS_BY_VALUE = { large: 'gb-font-large', xlarge: 'gb-font-xlarge' };
    var LABELS = { standard: '標準', large: '大きめ', xlarge: '特大' };

    function gbGetFontSize() {
        try {
            var v = localStorage.getItem(STORAGE_KEY);
            if (v === 'large' || v === 'xlarge' || v === 'standard') return v;
        } catch (e) { /* localStorage が使えない環境では標準 */ }
        return 'standard';
    }

    function applyFontSize(value) {
        var root = document.documentElement;
        root.classList.remove('gb-font-large');
        root.classList.remove('gb-font-xlarge');
        var cls = CLASS_BY_VALUE[value];
        if (cls) root.classList.add(cls);
    }

    function gbSetFontSize(value) {
        if (value !== 'large' && value !== 'xlarge') value = 'standard';
        try { localStorage.setItem(STORAGE_KEY, value); } catch (e) { /* 保存できなくても今の表示には反映する */ }
        applyFontSize(value);
    }

    // 読み込み直後に現在の設定を反映する
    applyFontSize(gbGetFontSize());

    function openDisplaySettings() {
        // 既に開いていたら二重に開かない
        if (document.getElementById('gb-display-settings-overlay')) return;

        var overlay = document.createElement('div');
        overlay.id = 'gb-display-settings-overlay';
        overlay.className = 'gb-dialog-overlay';
        // dialog.js の読み込み順に依存しないよう、最低限の見た目はインラインでも担保する
        overlay.setAttribute('style', 'position:fixed;inset:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem;');

        var box = document.createElement('div');
        box.className = 'gb-dialog';
        box.setAttribute('style', 'background:#fff;border-radius:0.75rem;box-shadow:0 20px 40px rgba(0,0,0,0.25);width:100%;max-width:24rem;padding:1.5rem;');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-label', '表示設定');

        var title = document.createElement('div');
        title.className = 'gb-dialog-title';
        title.textContent = '表示設定（文字の大きさ）';
        box.appendChild(title);

        var note = document.createElement('p');
        note.className = 'gb-dialog-message';
        note.textContent = '選ぶとすぐに切り替わります。この端末にだけ保存され、他の端末には影響しません。';
        box.appendChild(note);

        var list = document.createElement('div');
        list.style.display = 'flex';
        list.style.flexDirection = 'column';
        list.style.gap = '0.5rem';
        list.style.marginTop = '1rem';

        var buttons = {};
        function refreshSelected() {
            var current = gbGetFontSize();
            Object.keys(buttons).forEach(function (key) {
                var btn = buttons[key];
                var selected = key === current;
                btn.style.borderColor = selected ? '#2563eb' : '#cbd5e1';
                btn.style.background = selected ? '#eff6ff' : '#fff';
                btn.style.fontWeight = selected ? 'bold' : 'normal';
                btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
            });
        }

        ['standard', 'large', 'xlarge'].forEach(function (value) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = '文字の大きさ: ' + LABELS[value];
            btn.style.display = 'block';
            btn.style.width = '100%';
            btn.style.textAlign = 'left';
            btn.style.padding = '0.75rem 1rem';
            btn.style.border = '2px solid #cbd5e1';
            btn.style.borderRadius = '0.5rem';
            btn.style.background = '#fff';
            btn.style.cursor = 'pointer';
            // ボタン自体の文字も、その設定の大きさの目安になるようにする
            btn.style.fontSize = value === 'xlarge' ? '18px' : (value === 'large' ? '16px' : '14px');
            btn.addEventListener('click', function () {
                gbSetFontSize(value);
                refreshSelected();
            });
            buttons[value] = btn;
            list.appendChild(btn);
        });
        box.appendChild(list);

        var actions = document.createElement('div');
        actions.className = 'gb-dialog-actions';
        actions.style.display = 'flex';
        actions.style.justifyContent = 'flex-end';
        actions.style.marginTop = '1.25rem';
        var closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'gb-btn gb-btn-primary';
        closeBtn.textContent = '閉じる';
        closeBtn.addEventListener('click', close);
        actions.appendChild(closeBtn);
        box.appendChild(actions);

        function close() {
            document.removeEventListener('keydown', onKeydown, true);
            if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        }
        function onKeydown(e) {
            if (e.key === 'Escape') close();
        }
        overlay.addEventListener('click', function (e) {
            if (e.target === overlay) close();
        });
        document.addEventListener('keydown', onKeydown, true);

        overlay.appendChild(box);
        document.body.appendChild(overlay);
        refreshSelected();
        closeBtn.focus();
    }

    window.gbGetFontSize = gbGetFontSize;
    window.gbSetFontSize = gbSetFontSize;
    window.openDisplaySettings = openDisplaySettings;
})();
