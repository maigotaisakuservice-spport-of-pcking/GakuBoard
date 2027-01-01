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
        if (/^(https:\/\/|\/(?![\/\\])|\.\/|\.\.\/|#)/i.test(url)) {
            return window.escapeHtml(url);
        }
        return '#';
    };

    window.gbCsvCell = function (value) {
        var s = (value === null || value === undefined) ? '' : String(value);
        var dangerous = /^\s*[=+\-@|%\t\r]/.test(s);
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
    // インラインイベント属性の置き換え。CSP script-src-attr 'none' のため、
    // data-gb-<イベント>="関数名" と任意の data-gb-<イベント>-args="引数,..." で書き、ここで委譲する。
    // 引数は s:文字列（URIエンコード済み）/ n:数値 / b:true・false / this / event / value（要素のvalue）/ null。
    // 既定動作を止める場合は data-gb-prevent-default="1" を付ける。
    // 関数名は下記許可リストにあるものだけ実行する（属性を注入されても任意の関数は呼べない）。
    // 新しい画面操作を足すときは、ここへ関数名を追加すること。
    var GB_EVENT_ACTIONS = {
        __gbAddHidden: true, __gbHideDisplay: true, __gbPasswordInto: true, __gbReload: true,
        acceptMuteRequest: true, addMaterial: true, addMembersToClub: true, addPortalLink: true,
        addSchoolAdminToExistingSchool: true, addSchoolPortalLink: true,
        addSettingsScheduleRow: true, addSurveyOptionInput: true, addTenantAdminDirectly: true,
        addTenantPortalLink: true, analyzeRiskWithAI: true, applyAdminFilter: true,
        applySchoolUserFilter: true, applySupportTicketFilter: true, applyTenantFilter: true,
        applyTenantUserFilter: true, auditRender: true, auditRun: true, auditSetPreset: true,
        calLoadList: true, calOnToggle: true, calSave: true, changePage: true,
        checkSubmitUrlLink: true, clearBoard: true, clearSpotlight: true, closeAIConfig: true,
        closeCbtConfig: true, closeClubMembers: true, closeGakuCodeConfig: true, closeModals: true,
        closePreview: true, closeStudentPreview: true, closeSubmitModal: true,
        closeSurveyModal: true, closeVideo: true, closeViewer: true, copyMeetingLink: true,
        copyPrevSettingsScheduleDay: true, createAssignment: true, createClass: true,
        createClub: true, createInvite: true, createNewChannel: true, createSchoolSurvey: true,
        createSchoolWithAdmin: true, createSurvey: true, createTenantWithAdmin: true,
        createUserDirectly: true, createWhiteboard: true, dismissMuteRequest: true,
        draftAnnouncementWithAI: true, drawTextFromInput: true, editProfile: true,
        endMeeting: true, evCloseModal: true, evDeleteEvent: true, evMoveMonth: true,
        evOpenModal: true, evSaveEvent: true, executeCsvRows: true, executeTenantCsvRows: true,
        exitBoard: true, exitGroup: true, exitScreenshare: true, exportSchoolChanged: true,
        exportTypeChanged: true, filterSubmissionRows: true, finishAndSend: true, goBack: true,
        handleCsvInviteFile: true, handleGoogleLogin: true, handleLogin: true, handleLogout: true,
        handleMicrosoftLogin: true, handlePasswordReset: true, handleRegister: true,
        handleResendVerification: true, handleTenantCsvFile: true, hangup: true,
        hideSubmissions: true, joinActivity: true, launchActivity: true, loadDailyRecords: true,
        loadIncidents: true, loadInvites: true, loadStudentList: true,
        loadStudentsForClubAdd: true, loadSupportTickets: true, loadTenantAdmins: true,
        loadTenantUsers: true, loadUsers: true, onAudioSettingChange: true,
        onLobbySettingChange: true, openBroadcastSettings: true, openClassStudentPreview: true,
        openDisplaySettings: true, openNoticeForm: true, openPreview: true, openSettings: true,
        openStudentPreview: true, openSupportTicketDialog: true, performSubmitAssignment: true,
        performSubmitSurvey: true, postAnnouncement: true, qzAddQuestion: true,
        qzCloseDetail: true, qzCloseReview: true, qzDiscardDraft: true, qzOpenEditor: true,
        qzRequestCloseEditor: true, qzRequestCloseTake: true, qzSaveQuiz: true,
        qzSubmitAnswers: true, refreshTodayCard: true, rejoinViewer: true,
        renderAnnouncements: true, renderAssignments: true, renderDailyRows: true,
        renderStudentRows: true, renderSurveys: true, requestMuteAll: true,
        rolloverApplyBulkDataMode: true, rolloverExecute: true, rolloverPreview: true,
        runDataExport: true, saveAIConfig: true, saveAllFeedback: true,
        saveBroadcastSettings: true, saveCbtConfig: true, saveClassSettings: true,
        saveGakuCodeConfig: true, saveTeacherClassAdd: true, saveUserClassChange: true,
        selectMood: true, sendChatMessage: true, sendEmergencyAnnouncement: true,
        sendMessage: true, sendNormalAnnouncement: true, setColor: true, setTool: true,
        showAssignmentCreateModal: true, showSection: true, showStudentSection: true,
        showSurveyCreateModal: true, startGuest: true, startHost: true, startMeeting: true,
        statsDownloadCsv: true, statsDownloadYearCsv: true, statsRun: true, statsSetPreset: true,
        subDownloadCsv: true, submitAttendance: true, submitDaily: true, submitMfaReset: true,
        switchAnnounceTab: true, switchAttendTab: true, switchLearnTab: true,
        switchStudentContext: true, switchTab: true, toggleAuthMode: true, toggleCam: true,
        toggleCaptions: true, toggleCbt: true, toggleChatPanel: true,
        toggleExistingPasswordGen: true, toggleGakuTalk: true, toggleHand: true,
        toggleKbHelp: true, toggleLeaveMenu: true, toggleLessonMenu: true, toggleMic: true,
        toggleMoreMenu: true, toggleNameMenu: true, togglePanel: true, togglePasswordGen: true,
        togglePasswordVisibility: true, togglePermission: true, toggleReactionPopover: true,
        toggleRecording: true, toggleResetForm: true, toggleSettings: true, toggleShare: true,
        toggleSidebar: true, toggleStageFullscreen: true, toggleStudentDm: true,
        toggleStudentDraw: true, toggleStudentList: true, toggleSuspendDate: true,
        toggleTenantAI: true, toggleViewerFullscreen: true, toggleWebhookVisibility: true,
        ttAddEditorRow: true, ttCloseEditor: true, ttCopyPrevWeek: true, ttMoveWeek: true,
        ttSaveOverride: true, ttSelectDate: true, ttToggleRangePanel: true,
        validateSubmitUrlInput: true
    };
    var GB_EVENT_HELPERS = {
        __gbReload: function () { window.location.reload(); },
        __gbAddHidden: function (id) {
            var el = document.getElementById(id);
            if (el) el.classList.add('hidden');
        },
        __gbHideDisplay: function (id) {
            var el = document.getElementById(id);
            if (el) el.style.display = 'none';
        },
        __gbPasswordInto: function (id) {
            var el = document.getElementById(id);
            if (el && typeof window.generatePassword === 'function') {
                el.value = window.generatePassword();
            }
        }
    };
    function gbDecodeEventArg(token, el, e) {
        if (token === 'this') return el;
        if (token === 'event') return e;
        if (token === 'value') return el.value;
        if (token === 'null') return null;
        if (token.indexOf('s:') === 0) return decodeURIComponent(token.slice(2));
        if (token.indexOf('n:') === 0) return Number(token.slice(2));
        if (token.indexOf('b:') === 0) return token.slice(2) === 'true';
        return token;
    }
    function gbEventDelegation(type) {
        return function (e) {
            var el = (e.target && e.target.closest)
                ? e.target.closest('[data-gb-' + type + ']') : null;
            if (!el) return;
            var action = el.getAttribute('data-gb-' + type);
            if (!Object.prototype.hasOwnProperty.call(GB_EVENT_ACTIONS, action)) return;
            var fn = Object.prototype.hasOwnProperty.call(GB_EVENT_HELPERS, action)
                ? GB_EVENT_HELPERS[action] : window[action];
            if (typeof fn !== 'function') return;
            if (el.hasAttribute('data-gb-prevent-default')) e.preventDefault();
            var raw = el.getAttribute('data-gb-' + type + '-args');
            var args = raw ? raw.split(',').map(function (token) {
                return gbDecodeEventArg(token, el, e);
            }) : [];
            fn.apply(el, args);
        };
    }
    if (typeof document !== 'undefined' && !window.__gbActionDelegationInstalled) {
        window.__gbActionDelegationInstalled = true;
        document.addEventListener('click', gbEventDelegation('click'));
        document.addEventListener('change', gbEventDelegation('change'));
        document.addEventListener('input', gbEventDelegation('input'));
        document.addEventListener('submit', gbEventDelegation('submit'));
        // toggle はバブルしない環境があるためキャプチャで受ける（open の変化後に発火する）。
        document.addEventListener('toggle', gbEventDelegation('toggle'), true);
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
