// 埋め込み表示では内容を出さない。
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
            var overlay = document.createElement('div');
            overlay.setAttribute('role', 'alert');
            overlay.setAttribute('style',
                'position:fixed;inset:0;z-index:2147483647;background:#ffffff;color:#1f2937;' +
                'display:flex;flex-direction:column;align-items:center;justify-content:center;' +
                'gap:1rem;padding:2rem;text-align:center;font-family:sans-serif;');
            var title = document.createElement('p');
            title.setAttribute('style', 'font-size:1.25rem;font-weight:bold;margin:0;');
            title.textContent = 'この画面は埋め込み表示できません';
            var body = document.createElement('p');
            body.setAttribute('style', 'margin:0;max-width:32rem;line-height:1.7;');
            body.textContent = '安全のため、GakuBoard は他のページの中に表示された状態では' +
                '操作できません。下のボタンから GakuBoard を直接開いてください。';
            var link = document.createElement('a');
            link.href = window.location.href;
            link.target = '_top';
            link.rel = 'noopener';
            link.setAttribute('style',
                'display:inline-block;background:#2563eb;color:#ffffff;font-weight:bold;' +
                'padding:0.75rem 1.5rem;border-radius:0.5rem;text-decoration:none;');
            link.textContent = 'GakuBoard を直接開く';
            overlay.appendChild(title);
            overlay.appendChild(body);
            overlay.appendChild(link);
            (document.body || document.documentElement).appendChild(overlay);
        } catch (e) { }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', showBlock);
    } else {
        showBlock();
    }
})();
