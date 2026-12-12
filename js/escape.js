// js/escape.js
// 共通エスケープ補助: ユーザー由来の文字列を innerHTML 等へ埋め込む前に必ず通すこと。
// 使い方: escapeHtml(value) / sanitizeUrl(value) / gbCsvCell(value)
(function () {
    'use strict';

    window.escapeHtml = function (value) {
        if (value === null || value === undefined) return '';
        return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;')
            .replace(/\//g, '&#x2F;');
    };

    // URL用: http/https と相対パスのみ許可し、それ以外(javascript: 等)は '#' を返す。許可時もHTMLエスケープする。
    // プロトコル相対URL (//evil.example) は外部サイトへの誘導になるため拒否する。
    // ブラウザが \ を / と同様に扱う形 (/\\evil.example, \\\\evil.example) も同じく拒否する。
    window.sanitizeUrl = function (value) {
        if (value === null || value === undefined) return '#';
        var url = String(value).trim();
        if (!url) return '#';
        if (/^(https?:\/\/|\/(?![\/\\])|\.\/|\.\.\/|#)/i.test(url)) {
            return window.escapeHtml(url);
        }
        return '#';
    };

    // CSVセル用 (共通): 数式インジェクション対策として、先頭が
    // = + - @ タブ CR | % のセル (および空白の後にそれらが続くセル) には
    // ' を前置し、表計算ソフトで数式として解釈されないようにする。
    // ただし純粋な数値 (-5, +3.14 等) は数値のまま出す (集計CSVの数値を壊さないため)。
    // カンマ・引用符・改行を含む場合は引用符で囲む。
    window.gbCsvCell = function (value) {
        var s = (value === null || value === undefined) ? '' : String(value);
        var dangerous = /^[=+\-@\t\r|%]/.test(s) || /^ +[=+\-@|%]/.test(s);
        var pureNumber = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(s.trim());
        if (dangerous && !pureNumber) s = "'" + s;
        return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
})();
