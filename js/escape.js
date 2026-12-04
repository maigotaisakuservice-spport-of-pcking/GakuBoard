// js/escape.js
// 共通エスケープ補助: ユーザー由来の文字列を innerHTML 等へ埋め込む前に必ず通すこと。
// 使い方: escapeHtml(value) / sanitizeUrl(value)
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
    window.sanitizeUrl = function (value) {
        if (value === null || value === undefined) return '#';
        var url = String(value).trim();
        if (!url) return '#';
        if (/^(https?:\/\/|\/|\.\/|\.\.\/|#)/i.test(url)) {
            return window.escapeHtml(url);
        }
        return '#';
    };
})();
