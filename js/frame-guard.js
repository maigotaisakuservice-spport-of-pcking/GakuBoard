// js/frame-guard.js — クリックジャッキング対策 (全ページ共通)
//
// GitHub Pages は HTTP ヘッダーを付けられず、CSP の frame-ancestors は
// meta 要素では無効なため、フレーム内表示を JS で検知して遮断する。
// GakuBoard の画面を iframe で埋め込む正規の用途は無い (GAKU-Talk 等も
// 新規タブで開く) ので、トップウィンドウでない場合は無条件に遮断する。
// 各ページの <head> 先頭 (CSP meta の直後) で読み込むこと。
(function () {
    'use strict';
    var framed = false;
    try {
        framed = window.top !== window.self;
    } catch (e) {
        // top へのアクセス自体が例外になる環境もフレーム内として扱う
        framed = true;
    }
    if (!framed) return;

    // まず描画を止める (遮断画面が出るまでの間も操作させない)。
    try {
        document.documentElement.style.visibility = 'hidden';
    } catch (e) { /* ignore */ }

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
        } catch (e) { /* 遮断表示に失敗しても visibility:hidden は維持される */ }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', showBlock);
    } else {
        showBlock();
    }
})();
