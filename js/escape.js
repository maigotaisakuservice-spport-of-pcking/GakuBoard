// js/escape.js
// 共通エスケープ補助: ユーザー由来の文字列を innerHTML 等へ埋め込む前に必ず通すこと。
// 使い方: escapeHtml(value) / sanitizeUrl(value) / gbCsvCell(value)
// 一覧ボタン等で文書ID等の可変値を渡す場合は onclick 属性へ文字列埋め込みせず、
// data-gb-action="関数名" data-gb-arg="${escapeHtml(id)}" の形で書くこと
// (下部のイベント委譲ハンドラが呼び出す。第2引数は data-gb-arg2、
//  boolean の場合は data-gb-arg2-type="boolean" を併記する)。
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
        // タブ/改行等の制御文字を除去してから判定する。ブラウザは URL 内の
        // タブ・改行を無視するため、除去前に判定すると "java\tscript:" の
        // ような形が許可判定をすり抜けて javascript: として解釈され得る。
        var url = String(value).replace(/[\u0000-\u0020\u007f]/g, '');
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
        var dangerous = /^\s*[=+\-@|%]/.test(s);
        var pureNumber = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(s.trim());
        if (dangerous && !pureNumber) s = "'" + s;
        return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };

    // data-gb-action ボタンのイベント委譲 (XSS対策)。
    // 文書ID・uid 等の可変値を onclick 属性内へ JS 文字列として
    // 埋め込むと、値に引用符が含まれた場合に属性・JS文字列を
    // 突破して任意コード実行につながる。そのため可変値は escapeHtml() を
    // 通して data-gb-arg / data-gb-arg2 属性に入れ、ここで読み取って
    // 許可リスト内のグローバル関数だけを呼び出す。属性値の実体参照は
    // ブラウザが復号するので、関数は元の値をそのまま受け取る。
    var GB_ACTIONS = {
        openSubmitModal: true, openSurveyModal: true,
        deleteMaterial: true, deletePortalLink: true, viewSubmissions: true,
        deleteAssignment: true, saveFeedback: true, duplicateAssignment: true,
        distributeAssignment: true, viewSurveyResults: true,
        deleteSurvey: true, notifyAdmin: true, setRecordHandling: true,
        assignRecordHandler: true, editRecordNote: true,
        showAnnouncementConfirmations: true, editStudent: true, deleteAnnouncement: true, deleteEmergencyAnnouncement: true,
        showEmergencyConfirmations: true, openClassSettings: true,
        deleteClassFull: true, openUserClassChange: true, deleteUserFull: true,
        setAlertHandling: true, assignAlertHandler: true, editAlertNote: true,
        openAIConfig: true, renameTenant: true, deleteTenantFull: true,
        revokeAIUser: true, grantAIUser: true,
        toggleStudentDmSetting: true, viewSchoolAdmins: true,
        renameSchool: true, toggleDailyRecord: true, deleteSchoolFull: true,
        sendPasswordResetForUser: true, openSetPasswordForUser: true, deleteUser: true,
        openTeacherClassAdd: true, toggleSchoolUserSuspended: true,
        loadClubMembers: true, toggleTenantUserSuspended: true,
        openTransferIssue: true
    };
    if (typeof document !== 'undefined' && !window.__gbActionDelegationInstalled) {
        window.__gbActionDelegationInstalled = true;
        document.addEventListener('click', function (e) {
            var el = (e.target && e.target.closest)
                ? e.target.closest('[data-gb-action]') : null;
            if (!el || el.disabled) return;
            var action = el.getAttribute('data-gb-action');
            if (!Object.prototype.hasOwnProperty.call(GB_ACTIONS, action)) return;
            var fn = window[action];
            if (typeof fn !== 'function') return;
            var args = [el.getAttribute('data-gb-arg')];
            if (el.hasAttribute('data-gb-arg2')) {
                var arg2 = el.getAttribute('data-gb-arg2');
                args.push(el.getAttribute('data-gb-arg2-type') === 'boolean'
                    ? arg2 === 'true' : arg2);
            }
            fn.apply(null, args);
        });
    }
})();
