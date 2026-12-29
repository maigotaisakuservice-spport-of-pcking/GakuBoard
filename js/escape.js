// 利用者由来の文字列は、表示・属性・リンク・表計算出力の前に必ずここを通す。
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

    window.sanitizeUrl = function (value) {
        if (value === null || value === undefined) return '#';
        var url = String(value).replace(/[\u0000-\u0020\u007f]/g, '');
        if (!url) return '#';
        if (/^(https?:\/\/|\/(?![\/\\])|\.\/|\.\.\/|#)/i.test(url)) {
            return window.escapeHtml(url);
        }
        return '#';
    };

    window.gbCsvCell = function (value) {
        var s = (value === null || value === undefined) ? '' : String(value);
        var dangerous = /^\s*[=+\-@|%]/.test(s);
        var pureNumber = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(s.trim());
        if (dangerous && !pureNumber) s = "'" + s;
        return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };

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
