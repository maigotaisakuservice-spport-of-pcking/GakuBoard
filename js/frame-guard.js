// 埋め込み表示では内容を出さない。
// 残存リスク: 配信基盤の制約で応答ヘッダーによる埋め込み禁止は設定できず、
// ページ内CSPでは埋め込み禁止を指定できないため、このJSが唯一の防御である。
// JSが無効な環境では防げず、ページ自体の読み込みも止まらない。
(function () {
    'use strict';
    var framed = false;
    try {
        framed = window.top !== window.self;
    } catch (e) {
        framed = true;
    }
    if (!framed) return;

    try {
        document.documentElement.style.visibility = 'hidden';
    } catch (e) { }

    function showBlock() {
        try {
            document.documentElement.style.visibility = '';
            // 背後の画面を操作できないようにする（対応ブラウザのみ）。
            if (document.body) {
                Array.prototype.forEach.call(document.body.children, function (el) {
                    try { el.inert = true; } catch (e) { }
                });
            }
            var overlay = document.createElement('div');
            overlay.setAttribute('role', 'alert');
            overlay.style.cssText =
                'position:fixed;inset:0;z-index:2147483647;background:#ffffff;color:#1f2937;' +
                'display:flex;flex-direction:column;align-items:center;justify-content:center;' +
                'gap:1rem;padding:2rem;text-align:center;font-family:sans-serif;';
            var title = document.createElement('p');
            title.style.cssText = 'font-size:1.25rem;font-weight:bold;margin:0;';
            title.textContent = 'この画面は埋め込み表示できません';
            var body = document.createElement('p');
            body.style.cssText = 'margin:0;max-width:32rem;line-height:1.7;';
            body.textContent = '安全のため、GakuBoard は他のページの中に表示された状態では' +
                '操作できません。下のボタンから GakuBoard を直接開いてください。';
            var link = document.createElement('a');
            link.href = window.location.href;
            link.target = '_top';
            link.rel = 'noopener noreferrer';
            link.style.cssText =
                'display:inline-block;background:#2563eb;color:#ffffff;font-weight:bold;' +
                'padding:0.75rem 1.5rem;border-radius:0.5rem;text-decoration:none;';
            link.textContent = 'GakuBoard を直接開く';
            overlay.appendChild(title);
            overlay.appendChild(body);
            overlay.appendChild(link);
            (document.body || document.documentElement).appendChild(overlay);
            // 警告表示が外されたり隠されたりしたら戻す。
            try {
                var observer = new MutationObserver(function () {
                    if (!overlay.isConnected) {
                        (document.body || document.documentElement).appendChild(overlay);
                    }
                    if (document.documentElement.style.visibility === 'hidden') {
                        document.documentElement.style.visibility = '';
                    }
                });
                observer.observe(document.documentElement,
                    { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
            } catch (e) { }
        } catch (e) { }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', showBlock);
    } else {
        showBlock();
    }
})();
