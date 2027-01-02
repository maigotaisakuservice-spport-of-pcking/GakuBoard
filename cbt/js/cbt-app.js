'use strict';

(function () {
    if (window.top === window.self) return;
    var framed = true;
    try {
        window.top.location.replace(window.self.location.href);
    } catch (e) {  }
    if (framed) {
        document.documentElement.style.display = 'none';
        throw new Error('GakuCabinet cannot be displayed in a frame.');
    }
})();

function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
}

function btn(label, className, handler, title) {
    var b = el('button', className || 'gb-btn gb-btn-sm', label);
    b.type = 'button';
    if (title) b.title = title;
    if (handler) b.addEventListener('click', handler);
    return b;
}

var cbtBusy = new Set();
function beginBusy(key, button) {
    if (cbtBusy.has(key)) return false;
    cbtBusy.add(key);
    if (button) { button._prevDisabled = button.disabled; button.disabled = true; button.style.opacity = '0.6'; }
    return true;
}
function endBusy(key, button) {
    cbtBusy.delete(key);
    if (button) { button.disabled = !!button._prevDisabled; button.style.opacity = ''; }
}

function genericErrorText(action, error) {
    var raw = String((error && (error.code || error.message)) || error || '');
    var msg = error && error.message ? String(error.message) : '';
    if (msg && /[ぁ-んァ-ヶ一-龠]/.test(msg)
        && !/permission|firebase|firestore|auth\/|network|failed|quota|unavailable|invalid|not[- ]found|already|resource|unauthenticated|internal|unknown|typeerror|referenceerror|exception|denied|exceeded|aborted|cancelled|canceled|timeout|offline|fetch/i.test(msg)) {
        return msg;
    }
    var head = action ? action + 'できませんでした。' : 'うまくいきませんでした。';
    if (/permission-denied|insufficient permissions|not authorized|unauthorized/i.test(raw)) {
        return head + 'この操作を行う権限がありません。一度ログインし直しても直らない場合は、学校の管理者に連絡してください。';
    }
    if (/unauthenticated|auth\//i.test(raw)) {
        return head + 'ログイン状態を確認できませんでした。一度ログアウトして、ログインし直してください。';
    }
    if (/quota|resource-exhausted|too-many-requests|rate limit/i.test(raw)) {
        return head + '利用が集中しているか、上限に達しています。時間をおいてからもう一度お試しください。';
    }
    if (/already-exists|already in use/i.test(raw)) {
        return head + '同じものが既に登録されています。内容を確認してください。';
    }
    if (/not-found|no document|does not exist/i.test(raw)) {
        return head + '対象が見つかりませんでした。ページを再読み込みして、もう一度お試しください。';
    }
    if (/network|failed to fetch|load failed|offline|unavailable|deadline|timeout|timed out/i.test(raw)) {
        return head + '通信がうまくいきませんでした。通信環境を確認して、少し待ってからもう一度お試しください。';
    }
    return head + '時間をおいて、もう一度お試しください。直らない場合は、学校の管理者に連絡してください。';
}

function showError(action, error) {
    console.error(action, error);
    return showDialog(genericErrorText(action, error));
}

function loadErrorText(action, error) {
    console.error(action, error);
    return genericErrorText(action, error);
}

function toast(msg) {
    if (window.showToast) window.showToast(msg);
}

function tsMs(v) { return window.CbtApi.tsMs(v); }

function validDate(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || Math.abs(ms) > 8640000000000000) return null;
    var d = new Date(ms);
    return isNaN(d.getTime()) ? null : d;
}

function fmtDateTime(ms) {
    var d = validDate(ms);
    if (!ms || !d) return '未設定';
    try {
        return d.toLocaleString('ja-JP', {
            month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });
    } catch (e) {
        return (d.getMonth() + 1) + '/' + d.getDate() + ' '
            + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
}

function fmtDateTimeFull(ms) {
    var d = validDate(ms);
    if (!ms || !d) return '';
    try {
        return d.toLocaleString('ja-JP', {
            year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });
    } catch (e) {
        return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' '
            + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
}

function toLocalInputValue(ms) {
    if (!ms || !validDate(ms)) return '';
    var d = new Date(ms);
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
        + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function fromLocalInputValue(v) {
    if (!v) return null;
    var t = new Date(v).getTime();
    return isNaN(t) ? null : t;
}

var MODE_LABELS = { quiz: '小テスト', check: '確認テスト', exam: '定期考査相当' };
var TYPE_LABELS = { single: '単一選択', multi: '複数選択', short: '短答', number: '数値', essay: '記述' };
var STATUS_LABELS = { draft: '下書き', open: '受付中', closed: '締切', published: '結果公開済み', deleting: '削除中' };
var PUBLISH_LABELS = { immediate: '採点完了次第（自動）', manual: '先生の操作後', scheduled: '日時指定' };

function labelOf(labels, value) {
    return (value && Object.prototype.hasOwnProperty.call(labels, value)) ? labels[value] : '';
}
var STATUS_CLASSES = {
    draft: 'cbt-badge cbt-badge-draft',
    open: 'cbt-badge cbt-badge-open',
    closed: 'cbt-badge cbt-badge-closed',
    published: 'cbt-badge cbt-badge-published'
};
function statusBadge(status) {
    var known = Object.prototype.hasOwnProperty.call(STATUS_LABELS, status);
    return el('span', known ? STATUS_CLASSES[status] : 'cbt-badge cbt-badge-draft',
        known ? STATUS_LABELS[status] : '状態不明');
}

var SCOPE_TYPES = ['classes', 'grade', 'school', 'tenant'];
function normalizedScopeType(value) {
    return SCOPE_TYPES.indexOf(value) !== -1 ? value : 'classes';
}
function verifiedScopeLabel(exam) {
    if (!exam) return '';
    var type = normalizedScopeType(exam.scopeType);
    if (type === 'classes') return '';
    var label = typeof exam.scopeLabel === 'string' ? exam.scopeLabel.trim() : '';
    if (type === 'grade') {
        var grade = (typeof exam.scopeGrade === 'number' && Number.isInteger(exam.scopeGrade)
            && exam.scopeGrade >= 1 && exam.scopeGrade <= 12) ? exam.scopeGrade : null;
        if (grade !== null
            && (label === grade + '学年全体' || label === grade + '学年（担当クラス）')) return label;
        return grade !== null ? grade + '学年全体' : '学年全体';
    }
    if (type === 'school') {
        return (label === '学校全体' || label === '学校全体（一部）') ? label : '学校全体';
    }
    return (label === 'テナント全体' || label === 'テナント全体（一部）') ? label : 'テナント全体';
}

function sectionHead(title, backHandler, backLabel) {
    var head = el('div', 'flex flex-wrap items-center gap-2 mb-4');
    head.appendChild(el('h3', 'font-bold text-lg text-gray-700', title));
    head.appendChild(el('span', 'flex-grow'));
    if (backHandler) head.appendChild(btn(backLabel || '試験一覧に戻る', 'gb-btn gb-btn-sm', backHandler));
    return head;
}

function hideSections(ids) {
    ids.forEach(function (id) {
        var node = document.getElementById(id);
        if (node) node.classList.add('hidden');
    });
}
function showSection(id) {
    var node = document.getElementById(id);
    if (node) {
        node.classList.remove('hidden');
        node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    return node;
}

var cbtUser = null;
var cbtProfile = null;
var cbtClasses = [];
var cbtExams = [];
var cbtMyAttempts = [];
var cbtEditor = null;
var cbtGrading = null;
var cbtAnalysis = null;
var cbtTaking = null;
var cbtBootDone = false;
var cbtBootUid = null;
var cbtAuthLossHandled = false;

function isStaff() {
    return cbtProfile && ['teacher', 'school_admin', 'tenant_admin', 'super_admin'].indexOf(cbtProfile.role) !== -1;
}
var cbtScopeClasses = [];
function className(classId) {
    var c = cbtClasses.find(function (x) { return x.id === classId; })
        || cbtScopeClasses.find(function (x) { return x.id === classId; });
    return c ? (c.name || '(名称未設定)') : classId;
}
function examClassNames(exam) {
    return (exam.classIds || []).map(className).join('、') || '対象クラス未設定';
}

function examScopeText(exam) {
    var label = verifiedScopeLabel(exam);
    if (label) return label + '（' + (exam.classIds || []).length + 'クラス）';
    return examClassNames(exam);
}

document.getElementById('cbt-logout-btn').addEventListener('click', async function () {
    try {
        await auth.signOut();
    } catch (e) {
        await showError('ログアウト', e);
        return;
    }
    try {
        if (typeof clearLocalUserData === 'function') await clearLocalUserData();
        else if (window.FieldCrypto) window.FieldCrypto.clearKeys();
    } catch (e) {  }
    window.location.href = '../login.html';
});

var cbtBootStartedAt = Date.now();
var CBT_BOOT_STEPS = ['api', 'auth', 'availability', 'list'];
var CBT_BOOT_STATUS = {
    api: 'APIを呼び出し中です',
    auth: '認証を確認しています',
    availability: '利用可否を確認しています',
    list: '試験一覧を取得しています'
};

function setBootStep(step) {
    var idx = CBT_BOOT_STEPS.indexOf(step);
    document.querySelectorAll('#cbt-splash-steps li').forEach(function (li) {
        var liIdx = CBT_BOOT_STEPS.indexOf(li.getAttribute('data-step'));
        li.classList.toggle('cbt-step-done', liIdx < idx);
        li.classList.toggle('cbt-step-active', liIdx === idx);
    });
    var fill = document.getElementById('cbt-splash-bar-fill');
    if (fill) fill.style.width = Math.round(idx / CBT_BOOT_STEPS.length * 100) + '%';
    var status = document.getElementById('cbt-splash-status');
    if (status && CBT_BOOT_STATUS[step]) status.textContent = CBT_BOOT_STATUS[step];
}

function completeBootSteps() {
    document.querySelectorAll('#cbt-splash-steps li').forEach(function (li) {
        li.classList.add('cbt-step-done');
        li.classList.remove('cbt-step-active');
    });
    var fill = document.getElementById('cbt-splash-bar-fill');
    if (fill) fill.style.width = '100%';
    var status = document.getElementById('cbt-splash-status');
    if (status) status.textContent = '準備ができました';
}

async function finishBoot() {
    completeBootSteps();
    var wait = 600 - (Date.now() - cbtBootStartedAt);
    if (wait > 0) await new Promise(function (resolve) { setTimeout(resolve, wait); });
    var splash = document.getElementById('cbt-loading');
    if (!splash) return;
    var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
        splash.classList.add('hidden');
        return;
    }
    splash.classList.add('cbt-splash-done');
    setTimeout(function () { splash.classList.add('hidden'); }, 220);
}

function showBootError(title, message, opts) {
    opts = opts || {};
    var status = document.getElementById('cbt-splash-status');
    if (status) status.textContent = title;
    document.querySelectorAll('#cbt-splash-steps li').forEach(function (li) {
        li.classList.remove('cbt-step-active');
    });
    var box = document.getElementById('cbt-splash-error');
    document.getElementById('cbt-splash-error-title').textContent = title;
    document.getElementById('cbt-splash-error-message').textContent = message;
    var retryBtn = document.getElementById('cbt-splash-retry');
    retryBtn.classList.toggle('hidden', opts.retry === false);
    if (retryBtn._gbOnClick) retryBtn.removeEventListener('click', retryBtn._gbOnClick);
    retryBtn._gbOnClick = function () { window.location.reload(); };
    retryBtn.addEventListener('click', retryBtn._gbOnClick);
    var back = document.getElementById('cbt-splash-back');
    back.href = opts.backHref || document.getElementById('cbt-back-link').href || '../index.html';
    box.classList.remove('hidden');
}

function handleAuthChangeAfterBoot(user) {
    if (!cbtBootUid || cbtAuthLossHandled) return;
    if (user && user.uid === cbtBootUid) return;
    cbtAuthLossHandled = true;
    var prevUid = cbtBootUid;
    try { stopTakeTimers(); } catch (e) {  }
    cbtUser = null;
    cbtProfile = null;
    cbtClasses = [];
    cbtExams = [];
    cbtMyAttempts = [];
    cbtEditor = null;
    cbtGrading = null;
    cbtAnalysis = null;
    cbtTaking = null;
    ['cbt-teacher-list', 'cbt-editor', 'cbt-grading', 'cbt-analysis',
        'cbt-student-list', 'cbt-prestart', 'cbt-take', 'cbt-result'].forEach(function (id) {
        var node = document.getElementById(id);
        if (node) node.innerHTML = '';
    });
    var main = document.getElementById('cbt-main');
    if (main) main.classList.add('hidden');
    var roleLabel = document.getElementById('cbt-role-label');
    if (roleLabel) roleLabel.textContent = '';
    removeLocalDraftsOf(prevUid);
    if (window.FieldCrypto) window.FieldCrypto.clearKeys();
    if (!user) window.location.replace('../login.html');
    else window.location.reload();
}

function bootStillCurrent(user) {
    return cbtBootUid === user.uid && !cbtAuthLossHandled
        && auth.currentUser && auth.currentUser.uid === user.uid;
}

window.__firebaseReady.then(function () {
    setBootStep('auth');
    auth.onAuthStateChanged(async function (user) {
        if (cbtBootUid) { handleAuthChangeAfterBoot(user); return; }
        if (!user) { window.location.href = '../login.html'; return; }
        cbtBootUid = user.uid;
        cbtUser = user;
        sweepLegacyPlaintextDrafts();
        try {
            var doc = await db.collection('users').doc(user.uid).get();
            if (!doc.exists) {
                showBootError('プロフィールが見つかりませんでした',
                    'アカウント情報が見つかりませんでした。学校の管理者に連絡してください。',
                    { backHref: '../login.html' });
                return;
            }
            cbtProfile = doc.data();
            cbtProfile.uid = user.uid;
            if (typeof checkProfileAccess === 'function') {
                var blockReason = checkProfileAccess(cbtProfile);
                if (blockReason) {
                    showBootError('利用できません', blockReason, { backHref: '../login.html' });
                    return;
                }
            }
            var backMap = {
                teacher: '../teacher-dashboard.html',
                student: '../student-dashboard.html',
                school_admin: '../school-admin.html',
                super_admin: '../super-admin.html',
                tenant_admin: '../tenant-admin.html'
            };
            document.getElementById('cbt-back-link').href = backMap[cbtProfile.role] || '../index.html';

            if (['school_admin', 'tenant_admin', 'super_admin'].indexOf(cbtProfile.role) !== -1
                && typeof ensureAdminMfa === 'function') {
                var mfaOk = await ensureAdminMfa(user, cbtProfile);
                if (!mfaOk) {
                    showBootError('管理者ログイン確認をキャンセルしました',
                        '管理者として利用するにはログイン確認が必要です。再試行するか、GakuBoardに戻ってください。');
                    return;
                }
            }
            await ensureCryptoKey(user);
            if (!bootStillCurrent(user)) return;

            setBootStep('availability');
            var avail = await CbtApi.getAvailability(cbtProfile);
            if (!avail.enabled) {

                showBootError('GakuCabinetは利用できません',
                    avail.message + '\nCBTは学校ごとに有効化するオプション機能です。有効化の依頼は学校管理者・組織の管理者へお願いしてください。');
                return;
            }
            var roleLabels = {
                teacher: '先生', school_admin: '学校管理者', tenant_admin: 'テナント管理者',
                super_admin: 'super_admin', student: '生徒'
            };
            document.getElementById('cbt-role-label').textContent =
                (cbtProfile.name || '') + '（' + (labelOf(roleLabels, cbtProfile.role) || '利用者') + '）';
            setBootStep('list');
            cbtClasses = await CbtApi.listClasses(cbtProfile);
            if (isStaff()) {
                document.getElementById('cbt-teacher-area').classList.remove('hidden');
                await loadTeacherList();
            } else {
                document.getElementById('cbt-student-area').classList.remove('hidden');
                await loadStudentList();
            }
            if (!bootStillCurrent(user)) return;
            document.getElementById('cbt-main').classList.remove('hidden');
            cbtBootDone = true;
            await finishBoot();
        } catch (e) {
            console.error('CBT起動に失敗しました', e);
            showBootError('読み込みに失敗しました',
                genericErrorText('読み込み', e)
                + '\n通信環境を確認して再試行してください。');
        }
    });
}).catch(function (e) {
    console.error(e);
    showBootError('読み込みに失敗しました',
        'GakuBoardとの接続に失敗しました。通信環境を確認して再試行してください。');
});

async function ensureCryptoKey(user) {
    if (!window.FieldCrypto) {
        throw new Error('データを安全に扱う仕組みを読み込めないため表示できません。ページを再読み込みしてください。');
    }
    window.FieldCrypto.bindUser(user.uid);
    var tid = cbtProfile.tenantId
        || ((Array.isArray(cbtProfile.affiliations) && cbtProfile.affiliations[0]) || {}).tenantId;
    if (tid) window.FieldCrypto.setCurrentTenant(tid);
    if (cbtProfile.role === 'super_admin') {
        var allRes = await window.FieldCrypto.ensureAllKeys(user);
        if (!allRes || !allRes.ok || !window.FieldCrypto.hasAnyKey(user.uid)) {
            throw new Error('暗号化キーを取得できないため表示できません。時間をおいて再度ログインしてください。');
        }
        if ((allRes.missing && allRes.missing.length)
            || (allRes.corrupt && allRes.corrupt.length)) {

            console.warn('FieldCrypto: some tenant keys unavailable:',
                allRes.missing, allRes.corrupt);
            toast('一部の組織のデータを表示できない場合があります');
        }
    } else {
        if (!tid) {
            throw new Error('所属が設定されていないため表示できません。学校の管理者に連絡してください。');
        }
        var hadKey = window.FieldCrypto.hasKey(tid, user.uid);
        var got = hadKey || await window.FieldCrypto.ensureKey(user, tid);
        if (!got || !window.FieldCrypto.hasKey(tid, user.uid)) {
            throw new Error('暗号化キーを取得できないため表示できません。時間をおいて再度ログインしてください。解決しない場合は学校の管理者に連絡してください。');
        }
        if (!hadKey && window.FieldCrypto.isEncryptedValue(cbtProfile.name)) {

            var doc = await db.collection('users').doc(user.uid).get();
            if (doc.exists) {
                var fresh = doc.data();
                fresh.uid = user.uid;
                cbtProfile = fresh;
            }
        }
    }
    if (window.FieldCrypto.isEncryptedValue(cbtProfile.name)) {
        throw new Error('暗号化キーを取得できないため表示できません。時間をおいて再度ログインしてください。');
    }
}

async function serverNowEstimate() {
    try {
        var result = await cbtUser.getIdTokenResult(true);
        var issued = Date.parse(result.issuedAtTime);
        if (!isNaN(issued)) return issued;
    } catch (e) {  }
    return Date.now();
}

document.getElementById('cbt-reload-btn').addEventListener('click', function () { loadTeacherList(); });
document.getElementById('cbt-new-btn').addEventListener('click', function () { openEditor(null); });
document.getElementById('cbt-migrate-btn').addEventListener('click', function (event) {
    teacherMigrateLegacy(event.currentTarget);
});

async function teacherMigrateLegacy(button) {
    if (!beginBusy('migrate-legacy', button)) return;
    try {
        if (!await showConfirm('旧形式の試験を新形式へ移行しますか？問題文・正解の内容は変わりません。移行すると生徒の一覧に表示されるようになります。',
            { okText: '移行する' })) return;
        var result = await CbtApi.migrateLegacyExams(cbtProfile);
        await loadTeacherList();
        var total = (result && typeof result.total === 'number') ? result.total : 0;
        var migrated = (result && typeof result.migrated === 'number') ? result.migrated : 0;
        var failed = (result && Array.isArray(result.failed)) ? result.failed : [];
        var notes = [];
        if (result && result.truncated) {
            notes.push('試験一覧の上限に達しているため、表示外に旧形式の試験が残っている可能性があります。');
        }
        if (result && Array.isArray(result.pointsConflict) && result.pointsConflict.length) {
            notes.push('配点内訳の不整合が残っている試験が' + result.pointsConflict.length
                + '件あります。学校の管理者に連絡してください。');
        }
        if (result && Array.isArray(result.auditFailed) && result.auditFailed.length) {
            notes.push('移行は完了しましたが、監査ログに記録できなかった試験が'
                + result.auditFailed.length + '件あります。');
        }
        var noteText = notes.length ? '\n' + notes.join('\n') : '';
        if (!total) {
            await showDialog('移行が必要な旧形式の試験はありませんでした。' + noteText);
        } else if (!failed.length) {
            toast('旧形式試験を' + migrated + '件移行しました');
            await showDialog('旧形式試験 ' + total + '件中 ' + migrated + '件を移行しました。' + noteText);
        } else {
            var lines = failed.slice(0, 10).map(function (f) {
                return '・試験ID ' + ((f && f.id) || '不明');
            });
            await showDialog('旧形式試験 ' + total + '件中 ' + migrated + '件を移行しましたが、'
                + failed.length + '件は移行できませんでした。\n' + lines.join('\n')
                + (failed.length > 10 ? '\n（ほか' + (failed.length - 10) + '件）' : '')
                + '\n時間をおいてもう一度実行するか、学校の管理者に連絡してください。' + noteText);
        }
    } catch (e) {
        await showError('旧形式試験の移行', e);
    } finally {
        endBusy('migrate-legacy', button);
    }
}

async function loadTeacherList() {
    var wrap = document.getElementById('cbt-teacher-list');
    try {
        cbtExams = await CbtApi.listExams(cbtProfile);
    } catch (e) {
        wrap.innerHTML = '';
        var p = el('p', 'text-red-500 text-sm', loadErrorText('試験一覧の読み込み', e));
        wrap.appendChild(p);
        wrap.appendChild(btn('再読み込み', 'gb-btn gb-btn-sm', loadTeacherList));
        return;
    }
    renderTeacherList();
}

function renderTeacherList() {
    var wrap = document.getElementById('cbt-teacher-list');
    wrap.innerHTML = '';
    if (!cbtExams.length) {
        wrap.appendChild(el('p', 'text-gray-400 text-sm',
            '試験はまだありません。「新しい試験を作る」から下書きを作成できます（公開するまで生徒には見えません）。'));
        return;
    }
    cbtExams.forEach(function (exam) {
        var card = el('div', 'border border-gray-200 rounded-lg p-3 flex flex-wrap items-center gap-2');
        card.appendChild(el('span', 'font-bold text-gray-800', exam.title || '(タイトルなし)'));
        card.appendChild(statusBadge(exam.status));
        card.appendChild(el('span', 'cbt-badge cbt-badge-info', labelOf(MODE_LABELS, exam.mode)));
        var meta = el('span', 'text-xs text-gray-500');
        meta.textContent = '配信範囲: ' + examScopeText(exam)
            + ' ・ ' + (exam.questionCount || 0) + '問 ' + (exam.totalPoints || 0) + '点'
            + ' ・ ' + fmtDateTime(tsMs(exam.startsAt)) + ' 〜 ' + fmtDateTime(tsMs(exam.endsAt))
            + (exam.durationMin ? ' ・ 制限' + exam.durationMin + '分' : ' ・ 制限なし')
            + ' ・ 結果公開: ' + (labelOf(PUBLISH_LABELS, exam.publishMode));
        card.appendChild(meta);
        card.appendChild(el('span', 'flex-grow'));
        if (exam.status === 'draft') {
            card.appendChild(btn('編集', 'gb-btn gb-btn-sm', function () { openEditor(exam); },
                '下書きの内容・問題・正解を編集します'));
        } else {
            card.appendChild(btn('内容・延長', 'gb-btn gb-btn-sm', function () { openEditor(exam); },
                '公開後の内容確認と終了日時の延長を行います'));
        }
        card.appendChild(btn('採点・受験者', 'gb-btn gb-btn-sm', function () { openGrading(exam); },
            '受験者一覧、自動採点、記述の手採点、無効化を行います'));
        card.appendChild(btn('分析', 'gb-btn gb-btn-sm', function () { openAnalysis(exam); },
            '平均・分布・設問別正答率とCSV出力を行います'));
        card.appendChild(teacherRowMenu(exam));
        wrap.appendChild(card);
    });
}

function closeRowMenus(except) {
    document.querySelectorAll('.cbt-row-menu-list').forEach(function (list) {
        if (list === except) return;
        list.classList.add('hidden');
        var b = list.parentElement && list.parentElement.querySelector('.cbt-row-menu-btn');
        if (b) b.setAttribute('aria-expanded', 'false');
    });
}
document.addEventListener('click', function (e) {
    if (!e.target.closest('.cbt-row-menu')) closeRowMenus(null);
});
document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeRowMenus(null);
});

function teacherRowMenu(exam) {
    var wrap = el('span', 'cbt-row-menu');
    var menuBtn = btn('…', 'cbt-row-menu-btn gb-btn gb-btn-sm', null, 'その他の操作');
    menuBtn.setAttribute('aria-label', 'その他の操作');
    menuBtn.setAttribute('aria-haspopup', 'menu');
    menuBtn.setAttribute('aria-expanded', 'false');
    wrap.appendChild(menuBtn);
    var list = el('span', 'cbt-row-menu-list hidden');
    list.setAttribute('role', 'menu');
    wrap.appendChild(list);

    function addItem(label, handler, opts) {
        opts = opts || {};
        var item = btn(label, opts.danger ? 'cbt-danger' : '', function () {
            closeRowMenus(null);
            handler(item);
        });
        item.setAttribute('role', 'menuitem');
        item.disabled = !!opts.disabled;
        if (opts.title) item.title = opts.title;
        list.appendChild(item);
        return item;
    }

    addItem('編集', function () { openEditor(exam); }, {
        disabled: exam.status !== 'draft',
        title: exam.status === 'draft' ? '下書きを編集します' : '公開後は編集できません（複製して新しい試験を作ってください）'
    });
    addItem('公開する（受験開始）', function (item) { teacherPublish(exam, item); }, {
        disabled: exam.status !== 'draft',
        title: '生徒が受験できるようになります。公開後は問題を変更できません'
    });
    addItem('締め切る', function (item) { teacherClose(exam, item); }, {
        disabled: exam.status !== 'open',
        title: '受付を終了します。受験中の生徒は提出できなくなります'
    });
    addItem('結果を公開する', function (item) { teacherPublishResults(exam, item); }, {
        disabled: exam.status !== 'closed',
        title: exam.status === 'closed'
            ? '生徒が点数（設定により正解・解説）を見られるようになります'
            : '締切後に公開できます'
    });
    addItem('採点・分析', function () { openGrading(exam); }, {
        title: '採点画面を開きます（分析は一覧の「分析」ボタンから）'
    });
    addItem('複製して新規作成', function (item) { teacherDuplicate(exam, item); }, {
        title: '同じ内容の下書きを新しく作ります'
    });
    addItem('削除', function (item) { teacherDelete(exam, item); }, {
        danger: true,
        title: '試験と受験記録・点数をすべて削除します'
    });

    menuBtn.addEventListener('click', function () {
        var opening = list.classList.contains('hidden');
        closeRowMenus(opening ? list : null);
        list.classList.toggle('hidden', !opening);
        menuBtn.setAttribute('aria-expanded', opening ? 'true' : 'false');
    });
    return wrap;
}

async function teacherPublish(exam, button) {
    if (!beginBusy('publish:' + exam.id, button)) return;
    try {
        if (!await showConfirm('「' + (exam.title || '') + '」を公開しますか？対象クラスの生徒が受験できるようになります。公開後は問題文・選択肢・配点・正解を変更できません。')) return;
        await CbtApi.publishExam(cbtProfile, exam);
        toast('公開しました');
        await loadTeacherList();
    } catch (e) {
        await showError('公開', e);
    } finally {
        endBusy('publish:' + exam.id, button);
    }
}

async function teacherClose(exam, button) {
    if (!beginBusy('close:' + exam.id, button)) return;
    try {
        var note = exam.publishMode === 'immediate'
            ? '採点済みの結果は締切と同時に自動公開されます。' : '';
        if (!await showConfirm('「' + (exam.title || '') + '」を受付締め切りにしますか？受験中の生徒も提出できなくなります。' + note)) return;
        var updated = await CbtApi.closeExam(cbtProfile, exam);
        toast(updated.status === 'published' ? '締め切り、結果を公開しました' : '締め切りました');
        await loadTeacherList();
    } catch (e) {
        await showError('締切', e);
    } finally {
        endBusy('close:' + exam.id, button);
    }
}

async function teacherPublishResults(exam, button) {
    if (!beginBusy('pubres:' + exam.id, button)) return;
    try {
        var msg = '「' + (exam.title || '') + '」の結果を公開しますか？生徒が自分の点数'
            + (exam.showAnswers ? 'と正解・解説' : '') + 'を見られるようになります。';
        if (!await showConfirm(msg)) return;
        await CbtApi.publishResults(cbtProfile, exam);
        toast('結果を公開しました');
        await loadTeacherList();
    } catch (e) {
        await showError('結果公開', e);
    } finally {
        endBusy('pubres:' + exam.id, button);
    }
}

async function auditExamDuplicate(sourceExam, copy) {
    if (typeof gbAuditStrict !== 'function') {
        throw new Error('監査ログを記録できませんでした（共通モジュール未読込）。');
    }
    await gbAuditStrict(
        'cbt_exam_duplicate',
        'cbt_exam',
        (copy && copy.id) || '',
        (copy && copy.title) || (sourceExam && sourceExam.title) || '',
        '試験を複製 (複製元: ' + ((sourceExam && sourceExam.id) || '') + ')',
        {
            schoolId: (copy && copy.schoolId) || (sourceExam && sourceExam.schoolId) || cbtProfile.schoolId || null,
            tenantId: (copy && copy.tenantId) || (sourceExam && sourceExam.tenantId) || cbtProfile.tenantId || null
        }
    );
}

async function teacherDuplicate(exam, button) {
    if (!beginBusy('dup:' + exam.id, button)) return;
    try {

        if (typeof exam.questionCount === 'number' && exam.questionCount > 100) {
            await showDialog('この試験は' + exam.questionCount + '問あり、複製の上限（100問）を超えているため複製できません。問題数を100問以下にしてから複製してください。');
            return;
        }
        var copy = await CbtApi.duplicateExam(cbtProfile, exam);
        try {
            await auditExamDuplicate(exam, copy);
        } catch (auditError) {
            console.error('複製の監査記録に失敗しました', auditError);
            await loadTeacherList();
            await showDialog('複製自体は完了しましたが、監査記録を残せませんでした。'
                + '複製した下書き（試験ID: ' + ((copy && copy.id) || '不明') + '）を確認し、学校の管理者に連絡してください。');
            openEditor(copy);
            return;
        }
        toast('複製しました（下書き）');
        await loadTeacherList();
        openEditor(copy);
    } catch (e) {
        await showError('複製', e);
    } finally {
        endBusy('dup:' + exam.id, button);
    }
}

async function teacherDelete(exam, button) {
    if (!beginBusy('del:' + exam.id, button)) return;
    try {
        var name = String(exam.title || 'この試験').slice(0, 30);
        if (!await showConfirm('試験「' + name + '」を削除しますか？受験記録と点数もすべて消えます。この操作は取り消せません。',
            { danger: true, okText: '「' + name + '」を削除' })) return;
        var deleteResult = await CbtApi.deleteExam(cbtProfile, exam);
        hideSections(['cbt-editor', 'cbt-grading', 'cbt-analysis']);
        await loadTeacherList();
        var remaining = deleteResult && typeof deleteResult.remaining === 'number'
            ? deleteResult.remaining : 0;
        if (deleteResult && (remaining > 0 || deleteResult.truncated || deleteResult.incomplete)) {
            await showDialog('受験記録が多いため、削除が最後まで完了していません'
                + (remaining > 0 ? '（残り約' + remaining + '件）' : '')
                + '。試験が一覧に残っている場合は、もう一度削除を実行してください。残らない場合も、学校の管理者に確認を依頼してください。');
        } else {
            toast('削除しました');
        }
    } catch (e) {
        await showError('削除', e);
    } finally {
        endBusy('del:' + exam.id, button);
    }
}

function editorDraftKey(examId) {
    return 'gtdraft:cbt-editor:' + cbtUser.uid + ':' + (examId || 'new');
}

var LOCAL_DRAFT_TTL_MS = 7 * 24 * 3600 * 1000;
function readLocal(key) {
    try {
        var raw = localStorage.getItem(key);
        if (!raw) return null;
        var v = JSON.parse(raw);
        if (!v || typeof v !== 'object') { localStorage.removeItem(key); return null; }
        if (v.v !== 2 || typeof v.enc !== 'string') {

            localStorage.removeItem(key);
            return null;
        }
        if (typeof v.savedAt !== 'number' || Date.now() - v.savedAt > LOCAL_DRAFT_TTL_MS) {
            localStorage.removeItem(key);
            return null;
        }
        if (!cbtUser || v.uid !== cbtUser.uid) return null;
        if (!window.FieldCrypto) return null;
        var value = window.FieldCrypto.decryptLocalDraft(cbtUser.uid, key, v.enc);
        if (!value) return null;
        if (typeof value.savedAt === 'number'
            && Date.now() - value.savedAt > LOCAL_DRAFT_TTL_MS) {
            localStorage.removeItem(key);
            return null;
        }
        return value;
    } catch (e) { return null; }
}
var localDraftKeyRefreshAt = 0;
function writeLocal(key, value) {
    if (!cbtUser || !window.FieldCrypto) return false;
    try {
        var savedAt = (value && typeof value.savedAt === 'number') ? value.savedAt : Date.now();
        var enc = window.FieldCrypto.encryptLocalDraft(cbtUser.uid, key, value);
        localStorage.setItem(key, JSON.stringify({
            v: 2, uid: cbtUser.uid, savedAt: savedAt, enc: enc
        }));
        return true;
    } catch (e) {

        var now = Date.now();
        if (cbtProfile && now - localDraftKeyRefreshAt > 60000) {
            localDraftKeyRefreshAt = now;
            var user = cbtUser;
            ensureCryptoKey(user).then(function () {
                if (cbtUser && cbtUser.uid === user.uid) writeLocal(key, value);
            }).catch(function () {  });
        }
        return false;
    }
}
function removeLocal(key) {
    try { localStorage.removeItem(key); } catch (e) {  }
}

function sweepLegacyPlaintextDrafts() {
    try {
        var remove = [];
        for (var i = 0; i < localStorage.length; i++) {
            var key = localStorage.key(i);
            if (!key || key.indexOf('gtdraft:') !== 0) continue;
            var raw = localStorage.getItem(key);
            var v = null;
            try { v = JSON.parse(raw); } catch (e) { v = null; }
            if (!v || v.v !== 2 || typeof v.enc !== 'string'
                || typeof v.savedAt !== 'number'
                || Date.now() - v.savedAt > LOCAL_DRAFT_TTL_MS) {
                remove.push(key);
            }
        }
        remove.forEach(function (key) { localStorage.removeItem(key); });
    } catch (e) {  }
}
function removeLocalDraftsOf(uid) {
    if (!uid) return;
    try {
        var remove = [];
        for (var i = 0; i < localStorage.length; i++) {
            var key = localStorage.key(i);
            if (key && key.indexOf('gtdraft:') === 0
                && key.indexOf(':' + uid + ':') !== -1) remove.push(key);
        }
        remove.forEach(function (key) { localStorage.removeItem(key); });
    } catch (e) {  }
}

function blankQuestion(type) {
    return {
        qid: 'q' + Date.now().toString(36) + Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join(''),
        type: type || 'single',
        text: '',
        choices: ['', '', '', ''],
        points: 1,
        tagsText: '',
        answer: null,
        explanation: ''
    };
}

function editorStateFromExam(exam, key) {
    return {
        examId: exam.id,
        status: exam.status,
        tenantId: exam.tenantId,
        schoolId: exam.schoolId,
        data: {
            title: exam.title || '',
            description: exam.description || '',
            mode: exam.mode || 'check',
            classIds: (exam.classIds || []).slice(),
            scopeType: normalizedScopeType(exam.scopeType),
            scopeGrade: (typeof exam.scopeGrade === 'number') ? exam.scopeGrade : null,
            scopeLabel: exam.scopeLabel || '',
            startsAt: tsMs(exam.startsAt),
            endsAt: tsMs(exam.endsAt),
            durationMin: exam.durationMin || 0,
            shuffleQuestions: !!exam.shuffleQuestions,
            shuffleChoices: !!exam.shuffleChoices,
            partialCreditMulti: !!exam.partialCreditMulti,
            maxAttempts: (typeof exam.maxAttempts === 'number') ? exam.maxAttempts : 1,
            publishMode: exam.publishMode || 'manual',
            publishAt: tsMs(exam.publishAt),
            showAnswers: exam.showAnswers !== false
        },
        questions: (Array.isArray(exam.questions) ? exam.questions : []).map(function (q) {
            return {
                qid: q.qid,
                type: q.type,
                text: q.text || '',
                choices: (q.choices || []).slice(),
                points: q.points || 1,
                tagsText: (q.tags || []).join('、'),
                answer: key && key.answers ? (key.answers[q.qid] === undefined ? null : key.answers[q.qid]) : null,
                explanation: key && key.explanations ? (key.explanations[q.qid] || '') : ''
            };
        })
    };
}

function blankEditorState() {
    var now = Date.now();
    return {
        examId: null,
        status: 'draft',
        tenantId: cbtProfile.tenantId || null,
        schoolId: cbtProfile.schoolId || null,
        data: {
            title: '', description: '', mode: 'check',
            classIds: cbtClasses.length === 1 ? [cbtClasses[0].id] : [],
            scopeType: cbtProfile.role === 'tenant_admin' ? 'tenant' : 'classes',
            scopeGrade: null, scopeLabel: '',
            startsAt: now, endsAt: now + 7 * 24 * 3600 * 1000,
            durationMin: 50, shuffleQuestions: false, shuffleChoices: false,
            partialCreditMulti: false, maxAttempts: 1,
            publishMode: 'manual', publishAt: null, showAnswers: true
        },
        questions: [blankQuestion('single')]
    };
}

async function openEditor(exam) {
    hideSections(['cbt-grading', 'cbt-analysis']);
    var section = document.getElementById('cbt-editor');
    section.innerHTML = '';
    section.appendChild(el('p', 'text-gray-400 text-sm', '読み込み中...'));
    showSection('cbt-editor');
    try {
        if (exam && exam.status !== 'draft') {
            renderReadOnlyEditor(exam);
            return;
        }
        var state;
        var restoredNote = '';
        if (exam) {
            var grading = await CbtApi.getGradingData(exam);
            state = editorStateFromExam(grading.exam, grading.key);
        } else {
            state = blankEditorState();
        }
        try {
            cbtScopeClasses = await CbtApi.listScopeClasses(cbtProfile);
        } catch (e) {
            cbtScopeClasses = cbtClasses;
        }
        var local = readLocal(editorDraftKey(state.examId));
        if (local && local.state && local.state.data) {
            state = local.state;
            restoredNote = 'この端末に自動保存されていた下書きを復元しました'
                + (local.savedAt ? '（' + fmtDateTime(local.savedAt) + ' 保存）' : '')
                + '。サーバーへ保存するまで他の端末では開けません。';
        }
        cbtEditor = state;

        if (!state.examId && !restoredNote && state.data.scopeType
            && state.data.scopeType !== 'classes') {
            applyScopeSelection();
        }
        renderEditor(restoredNote);
    } catch (e) {
        section.innerHTML = '';
        section.appendChild(el('p', 'text-red-500 text-sm', loadErrorText('読み込み', e)));
        await showError('編集画面の読み込み', e);
    }
}

function renderReadOnlyEditor(exam) {
    cbtEditor = null;
    var section = document.getElementById('cbt-editor');
    section.innerHTML = '';
    section.appendChild(sectionHead('試験の内容（公開後は変更できません）', function () {
        hideSections(['cbt-editor']);
    }));
    section.appendChild(el('p', 'font-bold text-gray-800 mb-1', exam.title || '(タイトルなし)'));
    var meta = el('p', 'text-sm text-gray-500 mb-4');
    meta.textContent = (labelOf(MODE_LABELS, exam.mode) || 'モード不明') + ' ・ 配信範囲: ' + examScopeText(exam)
        + ' ・ ' + (exam.questionCount || 0) + '問 ' + (exam.totalPoints || 0) + '点'
        + ' ・ ' + fmtDateTime(tsMs(exam.startsAt)) + ' 〜 ' + fmtDateTime(tsMs(exam.endsAt));
    section.appendChild(meta);
    section.appendChild(el('p', 'cbt-info-box',
        '公開後は問題文・選択肢・配点・正解・設定を変更できません。変更したい場合は一覧の「複製して新規作成」で新しい試験を作ってください。実施終了日時の延長だけここでできます。'));
    var field = el('div', 'cbt-field');
    field.appendChild(el('label', '', '実施終了日時（延長）'));
    var input = el('input', 'cbt-input');
    input.type = 'datetime-local';
    input.value = toLocalInputValue(tsMs(exam.endsAt));
    input.style.maxWidth = '20rem';
    field.appendChild(input);
    field.appendChild(el('p', 'cbt-help', '現在より後の日時だけ設定できます。受験中の生徒の制限時間（開始からの分数）は変わりません。'));
    section.appendChild(field);
    var extendBtn = btn('終了日時を延長する', 'bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700', async function () {
        if (!beginBusy('extend:' + exam.id, extendBtn)) return;
        try {
            var newEnds = fromLocalInputValue(input.value);
            if (!newEnds) { await showDialog('終了日時を入力してください'); return; }
            await CbtApi.updateExam(cbtProfile, exam.id, { endsAt: newEnds }, null);
            toast('延長しました');
            hideSections(['cbt-editor']);
            await loadTeacherList();
        } catch (e) {
            await showError('延長', e);
        } finally {
            endBusy('extend:' + exam.id, extendBtn);
        }
    }, '実施終了日時を延ばします');
    section.appendChild(extendBtn);
}

var editorDraftTimer = null;
function scheduleEditorDraftSave() {
    if (!cbtEditor) return;
    if (typeof updateEditorSummary === 'function') updateEditorSummary();
    if (editorDraftTimer) clearTimeout(editorDraftTimer);
    editorDraftTimer = setTimeout(function () {
        if (!cbtEditor) return;
        var ok = writeLocal(editorDraftKey(cbtEditor.examId), { state: cbtEditor, savedAt: Date.now() });
        var note = document.getElementById('cbt-editor-draft-note');
        if (note) {
            note.textContent = ok
                ? '下書きをこの端末に暗号化して自動保存しました（サーバー保存は「下書きを保存」ボタンです）。'
                : '下書きを自動保存できませんでした。この画面を離れると入力内容が消えます。';
        }
    }, 300);
}

function fieldWrap(labelText, input, helpText, required) {
    var wrap = el('div', 'cbt-field');
    var label = el('label', '', labelText);
    if (required) label.appendChild(el('span', 'cbt-required', '必須'));
    wrap.appendChild(label);
    wrap.appendChild(input);
    if (helpText) wrap.appendChild(el('p', 'cbt-help', helpText));
    return wrap;
}

function textInput(value, maxLength, onInput, placeholder) {
    var input = el('input', 'cbt-input');
    input.type = 'text';
    input.value = value || '';
    if (maxLength) input.maxLength = maxLength;
    if (placeholder) input.placeholder = placeholder;
    input.addEventListener('input', function () { onInput(input.value); scheduleEditorDraftSave(); });
    return input;
}

function numberInput(value, min, max, onInput) {
    var input = el('input', 'cbt-input');
    input.type = 'number';
    input.value = (value === null || value === undefined) ? '' : value;
    if (min !== undefined) input.min = min;
    if (max !== undefined) input.max = max;
    input.addEventListener('input', function () {
        var n = input.value === '' ? null : Number(input.value);
        onInput(isNaN(n) ? null : n);
        scheduleEditorDraftSave();
    });
    return input;
}

function selectInput(options, value, onChange) {
    var select = el('select', 'cbt-select');
    options.forEach(function (opt) {
        var o = el('option', '', opt.label);
        o.value = opt.value;
        select.appendChild(o);
    });
    select.value = value;
    select.addEventListener('change', function () { onChange(select.value); scheduleEditorDraftSave(); });
    return select;
}

function checkRow(labelText, checked, onChange, helpText) {
    var wrap = el('div', '');
    var label = el('label', 'cbt-check-row');
    var box = el('input', '');
    box.type = 'checkbox';
    box.checked = !!checked;
    box.addEventListener('change', function () { onChange(box.checked); scheduleEditorDraftSave(); });
    label.appendChild(box);
    label.appendChild(el('span', '', labelText));
    wrap.appendChild(label);
    if (helpText) wrap.appendChild(el('p', 'cbt-help', helpText));
    return wrap;
}

function scopeOptionsForRole() {
    var role = cbtProfile.role;
    var all = [
        { value: 'classes', label: 'クラス指定', desc: '対象クラスを1つずつ選びます' },
        { value: 'grade', label: '学年ごと', desc: '選んだ学年のクラス全部が対象です' },
        { value: 'school', label: '学校全体', desc: '自校の全クラスが対象です（部活動を除く）' },
        { value: 'tenant', label: 'テナント全体', desc: '組織内の全学校・全クラスが対象です（部活動を除く）' }
    ];
    var allowed = role === 'teacher' ? ['classes', 'grade']
        : role === 'school_admin' ? ['classes', 'grade', 'school']
        : role === 'tenant_admin' ? ['tenant']
        : ['classes', 'grade', 'school', 'tenant'];
    return all.filter(function (o) { return allowed.indexOf(o.value) !== -1; });
}

function editorAffiliationId(key) {
    if (cbtEditor && cbtEditor[key]) return cbtEditor[key];
    if (cbtProfile && cbtProfile[key]) return cbtProfile[key];
    var seen = {};
    cbtScopeClasses.forEach(function (c) { if (c[key]) seen[c[key]] = true; });
    var list = Object.keys(seen);
    return list.length === 1 ? list[0] : null;
}

function gradesAvailable() {
    var schoolId = cbtProfile.role === 'tenant_admin' ? null : editorAffiliationId('schoolId');
    var seen = {};
    cbtScopeClasses.forEach(function (c) {
        if (c.type === 'club') return;
        if (schoolId && c.schoolId !== schoolId) return;
        var g = CbtApi.gradeOfClassName(c.name);
        if (g !== null) seen[g] = true;
    });
    return Object.keys(seen).map(Number).sort(function (a, b) { return a - b; });
}

function applyScopeSelection() {
    var d = cbtEditor.data;
    if (d.scopeType === 'classes') {
        d.scopeLabel = '';
        return;
    }
    var opts = {
        schoolId: editorAffiliationId('schoolId'),
        tenantId: editorAffiliationId('tenantId')
    };
    if (cbtProfile.role === 'teacher') {

        opts.restrictToIds = cbtClasses.map(function (c) { return c.id; });
    }
    var expanded = CbtApi.expandScope(cbtScopeClasses, d.scopeType, d.scopeGrade, opts);
    d.classIds = expanded.classIds;
    d.scopeLabel = expanded.label;
}

function currentScopeSummary() {
    var d = cbtEditor.data;
    if (d.scopeType === 'classes') {
        if (!d.classIds.length) return '対象クラス未選択';
        return d.classIds.map(className).join('、') + '（' + d.classIds.length + 'クラス）';
    }
    var label = verifiedScopeLabel(d) || '配信範囲';
    return label + '（' + d.classIds.length + 'クラス）';
}

function editorSection(number, title, desc) {
    var section = el('div', 'cbt-editor-section');
    var head = el('div', 'cbt-editor-section-head');
    head.appendChild(el('span', 'cbt-editor-step', String(number)));
    var titles = el('div', '');
    titles.appendChild(el('h4', 'cbt-editor-section-title', title));
    if (desc) titles.appendChild(el('p', 'cbt-editor-section-desc', desc));
    head.appendChild(titles);
    section.appendChild(head);
    return section;
}

function updateEditorSummary() {
    var box = document.getElementById('cbt-editor-summary-body');
    if (!box || !cbtEditor) return;
    var d = cbtEditor.data;
    var total = cbtEditor.questions.reduce(function (s, q) { return s + (q.points || 0); }, 0);
    var rows = [
        ['タイトル', d.title || '（未入力）'],
        ['配信範囲', currentScopeSummary()],
        ['問題', cbtEditor.questions.length + '問 ・ 合計 ' + total + '点'],
        ['実施期間', fmtDateTime(d.startsAt) + ' 〜 ' + fmtDateTime(d.endsAt)],
        ['制限時間', d.durationMin ? d.durationMin + '分' : '制限なし'],
        ['結果公開', labelOf(PUBLISH_LABELS, d.publishMode)]
    ];
    box.innerHTML = '';
    rows.forEach(function (pair) {
        var row = el('div', 'cbt-summary-row');
        row.appendChild(el('span', 'cbt-summary-key', pair[0]));
        row.appendChild(el('span', 'cbt-summary-value', pair[1]));
        box.appendChild(row);
    });
    if (d.classIds.length > CbtApi.LIMITS.classIds) {
        box.appendChild(el('p', 'cbt-summary-warn',
            '対象が ' + d.classIds.length + ' クラスで上限（' + CbtApi.LIMITS.classIds
            + 'クラス）を超えています。このままでは保存できません。配信範囲を狭めてください。'));
    } else if (!d.classIds.length) {
        box.appendChild(el('p', 'cbt-summary-warn',
            '対象クラスが選ばれていません。公開するには配信範囲の設定が必要です。'));
    }
}

function renderEditor(restoredNote) {
    var section = document.getElementById('cbt-editor');
    section.innerHTML = '';
    var d = cbtEditor.data;

    var allowedScopeTypes = scopeOptionsForRole().map(function (o) { return o.value; });
    if (allowedScopeTypes.indexOf(d.scopeType) === -1) {
        d.scopeType = allowedScopeTypes.indexOf('classes') !== -1 ? 'classes' : allowedScopeTypes[0];
        d.scopeGrade = null;
        d.scopeLabel = '';
        if (d.scopeType === 'classes') {

            var ownIds = cbtClasses.map(function (c) { return c.id; });
            d.classIds = (d.classIds || []).filter(function (id) {
                return ownIds.indexOf(id) !== -1;
            });
        } else {
            applyScopeSelection();
        }
    }
    if (d.scopeType !== 'grade') d.scopeGrade = null;
    else if (!(typeof d.scopeGrade === 'number' && Number.isInteger(d.scopeGrade)
        && d.scopeGrade >= 1 && d.scopeGrade <= 12)) d.scopeGrade = null;
    section.appendChild(sectionHead(cbtEditor.examId ? '試験を編集（下書き）' : '新しい試験を作る', function () {
        scheduleEditorDraftSave();
        hideSections(['cbt-editor']);
    }));
    if (restoredNote) section.appendChild(el('p', 'cbt-info-box', restoredNote));
    var draftNote = el('p', 'text-xs text-gray-500 mb-3');
    draftNote.id = 'cbt-editor-draft-note';
    draftNote.textContent = '入力内容はこの端末に暗号化して自動保存されます。サーバーへ保存するには「下書きを保存」を押してください。';
    section.appendChild(draftNote);
    var errorBox = el('div', '');
    errorBox.id = 'cbt-editor-errors';
    section.appendChild(errorBox);

    var basic = editorSection(1, '基本情報', '生徒に見えるタイトルと試験の種類を決めます。');
    basic.appendChild(fieldWrap('タイトル（100字まで）',
        textInput(d.title, 100, function (v) { d.title = v; }, '例: 数学 確認テスト（第3章）'),
        null, true));
    var desc = el('textarea', 'cbt-textarea');
    desc.rows = 2;
    desc.maxLength = 2000;
    desc.value = d.description || '';
    desc.placeholder = '生徒への説明（任意）。開始前確認画面に表示されます';
    desc.addEventListener('input', function () { d.description = desc.value; scheduleEditorDraftSave(); });
    basic.appendChild(fieldWrap('説明', desc));
    basic.appendChild(fieldWrap('モード', selectInput([
        { value: 'quiz', label: '小テスト（日々の確認）' },
        { value: 'check', label: '確認テスト（単元末など）' },
        { value: 'exam', label: '定期考査相当（教室監督と併用）' }
    ], d.mode, function (v) {
        d.mode = v;
        applyModeDefaults(v);
        renderEditor('');
    }), 'モードで制限時間・再受験・結果公開の既定値が変わります。'));
    section.appendChild(basic);

    var scope = editorSection(2, '配信範囲', 'この試験を受けられる生徒の範囲を決めます。範囲は保存時に対象クラスへ展開されます。');
    var scopeGrid = el('div', 'cbt-scope-grid');
    scopeOptionsForRole().forEach(function (opt) {
        var card = el('label', 'cbt-scope-card' + (d.scopeType === opt.value ? ' cbt-scope-card-on' : ''));
        var radio = el('input', '');
        radio.type = 'radio';
        radio.name = 'cbt-scope-type';
        radio.value = opt.value;
        radio.checked = d.scopeType === opt.value;
        radio.addEventListener('change', function () {
            if (!radio.checked) return;
            d.scopeType = opt.value;
            if (d.scopeType === 'grade' && !d.scopeGrade) {
                var grades = gradesAvailable();
                d.scopeGrade = grades.length ? grades[0] : null;
            }
            applyScopeSelection();
            scheduleEditorDraftSave();
            renderEditor('');
        });
        card.appendChild(radio);
        var texts = el('span', '');
        texts.appendChild(el('span', 'cbt-scope-card-label', opt.label));
        texts.appendChild(el('span', 'cbt-scope-card-desc', opt.desc));
        card.appendChild(texts);
        scopeGrid.appendChild(card);
    });
    var scopeField = el('div', 'cbt-field');
    var scopeLabelEl = el('label', '', '配信のしかた');
    scopeLabelEl.appendChild(el('span', 'cbt-required', '必須'));
    scopeField.appendChild(scopeLabelEl);
    scopeField.appendChild(scopeGrid);
    if (cbtProfile.role === 'teacher') {
        scopeField.appendChild(el('p', 'cbt-help',
            '先生アカウントでは担当クラスだけが対象になります。学校全体・テナント全体への配信は学校管理者・テナント管理者に依頼してください。'));
    } else if (cbtProfile.role === 'tenant_admin') {
        scopeField.appendChild(el('p', 'cbt-help',
            'テナント管理者はテナント全体配信専用です。クラス単位・学校単位の試験は各校の先生・学校管理者が作ります。対象は最大' + CbtApi.LIMITS.classIds + 'クラスまでです。'));
    } else if (cbtProfile.role === 'school_admin' || cbtProfile.role === 'super_admin') {
        scopeField.appendChild(el('p', 'cbt-help',
            '管理者配信の対象は最大' + CbtApi.LIMITS.classIds + 'クラスまでです。超える場合は配信範囲を分けてください。'));
    }
    scope.appendChild(scopeField);

    if (d.scopeType === 'grade') {
        var grades = gradesAvailable();
        if (!grades.length) {
            scope.appendChild(el('p', 'cbt-warn-box',
                'クラス名から学年を判定できませんでした。学年配信はクラス名が「1年A組」のような形式のときに使えます。クラス指定で選んでください。'));
        } else {
            if (!d.scopeGrade || grades.indexOf(d.scopeGrade) === -1) d.scopeGrade = grades[0];
            scope.appendChild(fieldWrap('学年', selectInput(grades.map(function (g) {
                return { value: String(g), label: g + '学年' };
            }), String(d.scopeGrade), function (v) {
                d.scopeGrade = Number(v);
                applyScopeSelection();
                scheduleEditorDraftSave();
                renderEditor('');
            }), 'クラス名の先頭（例「1年A組」の1年）で判定しています。判定できないクラス名のクラスは含まれません。', true));
        }
    }

    if (d.scopeType === 'classes') {
        var classField = el('div', 'cbt-field');
        var classLabelEl = el('label', '', '対象クラス（複数可・最大' + CbtApi.LIMITS.classIds + '）');
        classLabelEl.appendChild(el('span', 'cbt-required', '必須'));
        classField.appendChild(classLabelEl);
        if (!cbtClasses.length) {
            classField.appendChild(el('p', 'text-sm text-red-500', '選べるクラスがありません。所属クラスが設定されているか学校管理者に確認してください。'));
        }
        var classGrid = el('div', 'cbt-class-grid');
        cbtClasses.forEach(function (c) {
            classGrid.appendChild(checkRow(c.name || '(名称未設定)', d.classIds.indexOf(c.id) !== -1, function (checked) {
                if (checked) {
                    if (d.classIds.length >= CbtApi.LIMITS.classIds) {
                        showDialog('対象クラスは' + CbtApi.LIMITS.classIds + 'クラスまでです');
                        renderEditor('');
                        return;
                    }
                    if (d.classIds.indexOf(c.id) === -1) d.classIds.push(c.id);
                } else {
                    d.classIds = d.classIds.filter(function (id) { return id !== c.id; });
                }
                updateEditorSummary();
            }));
        });
        classField.appendChild(classGrid);
        classField.appendChild(el('p', 'cbt-help', '選んだクラスの生徒だけがこの試験を見て受験できます。'));
        scope.appendChild(classField);
    } else {
        var derived = el('div', 'cbt-field');
        derived.appendChild(el('label', '', '対象クラス（自動で決まります）'));
        if (d.classIds.length) {
            var chips = el('div', 'cbt-chip-wrap');
            d.classIds.forEach(function (id) {
                chips.appendChild(el('span', 'cbt-chip', className(id)));
            });
            derived.appendChild(chips);
        } else {
            derived.appendChild(el('p', 'text-sm text-red-500',
                '対象クラスがありません。範囲の選び直しや、クラス構成の確認が必要です。'));
        }
        derived.appendChild(el('p', 'cbt-help',
            '合計 ' + d.classIds.length + ' クラスが対象です。クラス構成が変わった場合は「展開し直す」で最新の構成に合わせられます（保存済みの対象は自動では変わりません）。'));
        derived.appendChild(btn('現在のクラス構成で展開し直す', 'gb-btn gb-btn-sm', function () {
            applyScopeSelection();
            scheduleEditorDraftSave();
            renderEditor('');
        }, '今のクラス一覧から対象クラスを決め直します'));
        scope.appendChild(derived);
    }
    section.appendChild(scope);

    var settings = editorSection(3, '実施・公開設定', '実施期間、制限時間、結果の見せ方を決めます。');
    var grid = el('div', 'cbt-grid-2');
    var startsInput = el('input', 'cbt-input');
    startsInput.type = 'datetime-local';
    startsInput.value = toLocalInputValue(d.startsAt);
    startsInput.addEventListener('change', function () { d.startsAt = fromLocalInputValue(startsInput.value); scheduleEditorDraftSave(); });
    grid.appendChild(fieldWrap('実施開始日時', startsInput, 'この日時より前は受験できません。', true));
    var endsInput = el('input', 'cbt-input');
    endsInput.type = 'datetime-local';
    endsInput.value = toLocalInputValue(d.endsAt);
    endsInput.addEventListener('change', function () { d.endsAt = fromLocalInputValue(endsInput.value); scheduleEditorDraftSave(); });
    grid.appendChild(fieldWrap('実施終了日時', endsInput, 'この日時を過ぎると開始・提出できません。', true));
    settings.appendChild(grid);

    var grid2 = el('div', 'cbt-grid-3');
    grid2.appendChild(fieldWrap('制限時間（分）',
        numberInput(d.durationMin, 0, 600, function (v) { d.durationMin = v === null ? 0 : v; }),
        d.mode === 'quiz' ? '0で制限なしにできます。' : '確認テスト・定期考査相当では1分以上が必要です。時間切れで自動提出されます。'));
    grid2.appendChild(fieldWrap('再受験回数（受験できる回数）',
        selectInput([
            { value: '1', label: '1回だけ' }, { value: '2', label: '2回まで' },
            { value: '3', label: '3回まで' }, { value: '4', label: '4回まで' },
            { value: '5', label: '5回まで' }, { value: '0', label: '無制限（小テストのみ）' }
        ], String(d.maxAttempts), function (v) { d.maxAttempts = Number(v); }),
        '無効化された受験は回数に数えません。'));
    grid2.appendChild(fieldWrap('結果公開の方式', selectInput([
        { value: 'immediate', label: '採点完了次第（自動）' },
        { value: 'manual', label: '先生の操作後' },
        { value: 'scheduled', label: '日時指定' }
    ], d.publishMode, function (v) { d.publishMode = v; renderEditor(''); }),
        d.publishMode === 'immediate'
            ? '採点を保存した時点で、その生徒の点数が見えるようになります（正解の公開は締切後です）。'
            : d.publishMode === 'scheduled'
                ? '指定日時を過ぎると点数が見えるようになります（正解は結果公開操作の後です）。'
                : '「結果を公開する」操作をするまで点数・正解は見えません。'));
    settings.appendChild(grid2);

    if (d.publishMode === 'scheduled') {
        var publishInput = el('input', 'cbt-input');
        publishInput.type = 'datetime-local';
        publishInput.value = toLocalInputValue(d.publishAt);
        publishInput.style.maxWidth = '20rem';
        publishInput.addEventListener('change', function () { d.publishAt = fromLocalInputValue(publishInput.value); scheduleEditorDraftSave(); });
        settings.appendChild(fieldWrap('結果公開日時', publishInput, null, true));
    }

    var checks = el('div', 'cbt-grid-2');
    checks.appendChild(checkRow('問題順をシャッフルする', d.shuffleQuestions, function (v) { d.shuffleQuestions = v; },
        '生徒ごとに問題の並びが変わります。'));
    checks.appendChild(checkRow('選択肢順をシャッフルする', d.shuffleChoices, function (v) { d.shuffleChoices = v; },
        '生徒ごとに選択肢の並びが変わります。採点は元の選択肢で判定します。'));
    checks.appendChild(checkRow('複数選択に部分点を与える', d.partialCreditMulti, function (v) { d.partialCreditMulti = v; },
        '正解選択の割合から誤選択の割合を引いた分だけ得点します（下限0点）。'));
    checks.appendChild(checkRow('結果公開時に正解・解説も公開する', d.showAnswers, function (v) { d.showAnswers = v; },
        'オフにすると点数だけ公開し、正解・解説は出しません。'));
    settings.appendChild(checks);

    if (d.mode === 'exam') {
        settings.appendChild(el('p', 'cbt-warn-box',
            '定期考査相当モードの注意: ブラウザだけでは試験中の不正を完全には防げません。画面離脱の記録は残りますが、教室での監督と併用してください。'));
    }
    section.appendChild(settings);

    var questionsSection = editorSection(4, '問題', '正解は生徒からは見えない場所に別々に保存されます。記述問題は自動採点されず、先生が採点画面で手採点します。');
    var qHead = el('div', 'flex flex-wrap items-center gap-2 mb-2');
    var totalNote = el('span', 'text-sm text-gray-500');
    totalNote.id = 'cbt-editor-total';
    qHead.appendChild(totalNote);
    qHead.appendChild(el('span', 'flex-grow'));
    if (cbtProfile.role !== 'tenant_admin') {
        qHead.appendChild(btn('問題バンクから追加', 'gb-btn gb-btn-sm', openBankModal,
            '自校の問題バンクに保存した問題を選んで追加します'));
    }
    questionsSection.appendChild(qHead);
    var qWrap = el('div', '');
    qWrap.id = 'cbt-editor-questions';
    questionsSection.appendChild(qWrap);
    section.appendChild(questionsSection);
    renderEditorQuestions();

    var addRow = el('div', 'flex flex-wrap gap-2 mb-2');
    Object.keys(TYPE_LABELS).forEach(function (type) {
        addRow.appendChild(btn('＋ ' + TYPE_LABELS[type] + 'を追加', 'text-sm text-blue-600 hover:text-blue-800 px-2 py-1', function () {
            if (cbtEditor.questions.length >= 100) { showDialog('問題は100問までです'); return; }
            cbtEditor.questions.push(blankQuestion(type));
            renderEditorQuestions();
            scheduleEditorDraftSave();
        }, TYPE_LABELS[type] + 'の問題を末尾に追加します'));
    });
    questionsSection.appendChild(addRow);

    var summary = editorSection(5, '保存前の確認', 'この内容で保存・公開されます。');
    var summaryBody = el('div', 'cbt-summary');
    summaryBody.id = 'cbt-editor-summary-body';
    summary.appendChild(summaryBody);
    var actions = el('div', 'flex flex-wrap gap-2 pt-3 mt-1 border-t border-gray-200');
    var saveBtn = btn('下書きを保存', 'bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700', function () {
        saveEditor(false, saveBtn);
    }, 'サーバーに下書きとして保存します。生徒にはまだ見えません');
    actions.appendChild(saveBtn);
    var publishBtn = btn('保存して公開する', 'bg-green-600 text-white px-4 py-2 rounded text-sm hover:bg-green-700', function () {
        saveEditor(true, publishBtn);
    }, '保存したうえで公開し、生徒が受験できるようにします。公開後は問題を変更できません');
    actions.appendChild(publishBtn);
    actions.appendChild(btn('公開前チェック', 'gb-btn', function () { showPublishCheck(); },
        '公開できない箇所と注意点を一覧表示します'));
    actions.appendChild(btn('試験一覧に戻る', 'bg-gray-300 px-4 py-2 rounded text-sm', function () {
        scheduleEditorDraftSave();
        hideSections(['cbt-editor']);
    }, '入力内容はこの端末に自動保存されたまま一覧に戻ります'));
    actions.appendChild(btn('端末内の下書きを破棄', 'text-sm text-red-500 hover:text-red-700 px-2 py-2', async function () {
        if (!await showConfirm('この端末に自動保存された下書きを破棄しますか？入力内容は消えます（サーバー保存済みの内容は消えません）。',
            { danger: true, okText: '下書きを破棄' })) return;
        removeLocal(editorDraftKey(cbtEditor.examId));
        if (cbtEditor.examId) {
            var exam = cbtExams.find(function (e) { return e.id === cbtEditor.examId; });
            if (exam) { openEditor(exam); return; }
        }
        cbtEditor = blankEditorState();
        renderEditor('');
    }, '自動保存された入力内容を消します'));
    summary.appendChild(actions);
    section.appendChild(summary);
    updateEditorTotal();
    updateEditorSummary();
}

function applyModeDefaults(mode) {
    var d = cbtEditor.data;
    if (mode === 'quiz') {
        d.durationMin = 0; d.maxAttempts = 0; d.publishMode = 'immediate'; d.showAnswers = true;
    } else if (mode === 'exam') {
        d.durationMin = 50; d.maxAttempts = 1; d.publishMode = 'manual'; d.showAnswers = false;
        d.shuffleQuestions = true; d.shuffleChoices = true;
    } else {
        d.durationMin = 50; d.maxAttempts = 1; d.publishMode = 'manual'; d.showAnswers = true;
    }
}

function updateEditorTotal() {
    var note = document.getElementById('cbt-editor-total');
    if (!note || !cbtEditor) return;
    var total = cbtEditor.questions.reduce(function (s, q) { return s + (q.points || 0); }, 0);
    note.textContent = cbtEditor.questions.length + '問 ・ 合計 ' + total + '点';
}

function renderEditorQuestions() {
    var wrap = document.getElementById('cbt-editor-questions');
    if (!wrap) return;
    wrap.innerHTML = '';
    cbtEditor.questions.forEach(function (q, qi) {
        wrap.appendChild(editorQuestionCard(q, qi));
    });
    updateEditorTotal();
}

function editorQuestionCard(q, qi) {
    var card = el('div', 'cbt-question-card');
    var head = el('div', 'flex flex-wrap items-center gap-2 mb-2');
    head.appendChild(el('span', 'font-bold text-sm text-gray-700', '問題 ' + (qi + 1)));
    var typeSelect = selectInput(Object.keys(TYPE_LABELS).map(function (t) {
        return { value: t, label: TYPE_LABELS[t] };
    }), q.type, function (v) {
        q.type = v;
        q.answer = null;
        if ((v === 'single' || v === 'multi') && (!q.choices || q.choices.length < 2)) {
            q.choices = ['', '', '', ''];
        }
        renderEditorQuestions();
    });
    typeSelect.style.width = 'auto';
    head.appendChild(typeSelect);
    var pointsInput = numberInput(q.points, 1, 100, function (v) {
        q.points = v === null ? 0 : v;
        updateEditorTotal();
    });
    pointsInput.style.width = '6rem';
    head.appendChild(el('span', 'text-sm text-gray-500', '配点'));
    head.appendChild(pointsInput);
    head.appendChild(el('span', 'text-sm text-gray-500', '点'));
    head.appendChild(el('span', 'flex-grow'));
    head.appendChild(btn('↑', 'gb-btn gb-btn-sm', function () { moveQuestion(qi, -1); }, 'この問題を1つ上へ移動します'));
    head.appendChild(btn('↓', 'gb-btn gb-btn-sm', function () { moveQuestion(qi, 1); }, 'この問題を1つ下へ移動します'));
    head.appendChild(btn('複製', 'gb-btn gb-btn-sm', function () {
        var copy = JSON.parse(JSON.stringify(q));
        copy.qid = blankQuestion(q.type).qid;
        cbtEditor.questions.splice(qi + 1, 0, copy);
        renderEditorQuestions();
        scheduleEditorDraftSave();
    }, 'この問題を複製して下に追加します'));
    head.appendChild(btn('バンクへ保存', 'gb-btn gb-btn-sm', function () { saveQuestionToBank(q); },
        'この問題を自校の問題バンクに保存して、他の試験でも使えるようにします'));
    head.appendChild(btn('削除', 'text-sm text-red-500 hover:text-red-700 px-1', function () {
        cbtEditor.questions.splice(qi, 1);
        renderEditorQuestions();
        scheduleEditorDraftSave();
    }, 'この問題を削除します'));
    card.appendChild(head);

    var textArea = el('textarea', 'cbt-textarea mb-2');
    textArea.rows = 2;
    textArea.maxLength = 2000;
    textArea.placeholder = '問題文（2000字まで）';
    textArea.value = q.text || '';
    textArea.addEventListener('input', function () { q.text = textArea.value; scheduleEditorDraftSave(); });
    card.appendChild(textArea);

    if (q.type === 'single' || q.type === 'multi') {
        card.appendChild(el('p', 'text-xs text-gray-500 mb-1',
            q.type === 'single' ? '正解の選択肢にチェックを入れてください。' : '正解の選択肢すべてにチェックを入れてください。'));
        var choicesWrap = el('div', 'space-y-2 mb-2');
        (q.choices || []).forEach(function (choice, ci) {
            var row = el('div', 'flex items-center gap-2');
            var mark = el('input', 'flex-none');
            mark.type = q.type === 'single' ? 'radio' : 'checkbox';
            mark.name = 'cbt-correct-' + q.qid;
            mark.checked = q.type === 'single'
                ? q.answer === ci
                : (Array.isArray(q.answer) && q.answer.indexOf(ci) !== -1);
            mark.setAttribute('aria-label', '選択肢' + (ci + 1) + 'を正解にする');
            mark.addEventListener('change', function () {
                if (q.type === 'single') {
                    q.answer = ci;
                } else {
                    var arr = Array.isArray(q.answer) ? q.answer.slice() : [];
                    if (mark.checked) { if (arr.indexOf(ci) === -1) arr.push(ci); }
                    else arr = arr.filter(function (v) { return v !== ci; });
                    arr.sort(function (a, b) { return a - b; });
                    q.answer = arr;
                }
                scheduleEditorDraftSave();
            });
            row.appendChild(mark);
            var input = textInput(choice, 500, function (v) { q.choices[ci] = v; }, '選択肢 ' + (ci + 1));
            row.appendChild(input);
            row.appendChild(btn('削除', 'text-red-500 hover:text-red-700 text-sm flex-none px-1', function () {
                if (q.choices.length <= 2) { showDialog('選択肢は2つ以上必要です'); return; }
                q.choices.splice(ci, 1);
                if (q.type === 'single') {
                    if (q.answer === ci) q.answer = null;
                    else if (typeof q.answer === 'number' && q.answer > ci) q.answer -= 1;
                } else if (Array.isArray(q.answer)) {
                    q.answer = q.answer.filter(function (v) { return v !== ci; })
                        .map(function (v) { return v > ci ? v - 1 : v; });
                }
                renderEditorQuestions();
                scheduleEditorDraftSave();
            }, 'この選択肢を削除します'));
            choicesWrap.appendChild(row);
        });
        card.appendChild(choicesWrap);
        card.appendChild(btn('＋ 選択肢を追加', 'text-sm text-blue-600 hover:text-blue-800', function () {
            if (q.choices.length >= 8) { showDialog('選択肢は8つまでです'); return; }
            q.choices.push('');
            renderEditorQuestions();
            scheduleEditorDraftSave();
        }, '選択肢を1つ追加します（最大8つ）'));
    } else if (q.type === 'short') {
        var acceptable = Array.isArray(q.answer) ? q.answer.join('\n') : (q.answer || '');
        var area = el('textarea', 'cbt-textarea');
        area.rows = 3;
        area.placeholder = '許容表記を1行に1つ入力（例: 東京 / とうきょう / Tokyo）';
        area.value = acceptable;
        area.addEventListener('input', function () {
            q.answer = area.value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
            scheduleEditorDraftSave();
        });
        card.appendChild(fieldWrap('正解（許容表記・複数可）', area,
            '前後の空白・全角半角・英字の大文字小文字・末尾の句点は自動でそろえて比較します。'));
    } else if (q.type === 'number') {
        var spec = (q.answer && typeof q.answer === 'object') ? q.answer : { value: null, tolerance: 0 };
        q.answer = spec;
        var grid = el('div', 'cbt-grid-2');
        grid.appendChild(fieldWrap('正解（数値）',
            numberInput(spec.value, undefined, undefined, function (v) { spec.value = v; })));
        grid.appendChild(fieldWrap('許容誤差（±）',
            numberInput(spec.tolerance, 0, undefined, function (v) { spec.tolerance = v === null ? 0 : v; }),
            'この範囲内の回答を正解にします。0なら完全一致だけです。'));
        card.appendChild(grid);
    } else if (q.type === 'essay') {
        var model = el('textarea', 'cbt-textarea');
        model.rows = 3;
        model.maxLength = 2000;
        model.placeholder = '模範解答・採点観点（任意）。結果公開時に正解として表示されます';
        model.value = typeof q.answer === 'string' ? q.answer : '';
        model.addEventListener('input', function () { q.answer = model.value; scheduleEditorDraftSave(); });
        card.appendChild(fieldWrap('模範解答・採点観点', model,
            '記述は自動採点されません。採点画面で先生が配点内で手採点します。'));
    }

    var bottom = el('div', 'cbt-grid-2 mt-2');
    bottom.appendChild(fieldWrap('タグ（教科・単元など）',
        textInput(q.tagsText, 200, function (v) { q.tagsText = v; }, '例: 数学、二次関数'),
        '「、」や「,」で区切って複数付けられます。'));
    var expl = el('textarea', 'cbt-textarea');
    expl.rows = 2;
    expl.maxLength = 2000;
    expl.placeholder = '結果公開後に表示される解説（任意）';
    expl.value = q.explanation || '';
    expl.addEventListener('input', function () { q.explanation = expl.value; scheduleEditorDraftSave(); });
    bottom.appendChild(fieldWrap('解説', expl));
    card.appendChild(bottom);
    return card;
}

function moveQuestion(index, delta) {
    var target = index + delta;
    if (target < 0 || target >= cbtEditor.questions.length) return;
    var tmp = cbtEditor.questions[index];
    cbtEditor.questions[index] = cbtEditor.questions[target];
    cbtEditor.questions[target] = tmp;
    renderEditorQuestions();
    scheduleEditorDraftSave();
}

function editorPayload() {
    var d = cbtEditor.data;
    var questions = cbtEditor.questions.map(function (q) {
        return {
            qid: q.qid,
            type: q.type,
            text: q.text,
            choices: (q.type === 'single' || q.type === 'multi') ? q.choices.slice() : [],
            points: q.points,
            tags: String(q.tagsText || '').split(/[、,]/).map(function (s) { return s.trim(); }).filter(Boolean)
        };
    });
    var answers = {};
    var explanations = {};
    cbtEditor.questions.forEach(function (q) {
        if (q.answer !== null && q.answer !== undefined && q.answer !== '') answers[q.qid] = q.answer;
        if (q.explanation) explanations[q.qid] = q.explanation;
    });

    var schoolIds = {};
    var tenantIds = {};
    var firstSchoolId = null;
    d.classIds.forEach(function (id) {
        var c = cbtClasses.find(function (x) { return x.id === id; })
            || cbtScopeClasses.find(function (x) { return x.id === id; });
        if (c) {
            if (c.schoolId) { schoolIds[c.schoolId] = true; if (!firstSchoolId) firstSchoolId = c.schoolId; }
            if (c.tenantId) tenantIds[c.tenantId] = true;
        }
    });
    var schoolList = Object.keys(schoolIds);
    var tenantList = Object.keys(tenantIds);
    var scopeType = normalizedScopeType(d.scopeType);
    return {
        data: {
            title: d.title, description: d.description, mode: d.mode,
            classIds: d.classIds.slice(),
            scopeType: scopeType,
            scopeGrade: scopeType === 'grade' ? d.scopeGrade : null,

            scopeLabel: verifiedScopeLabel(d),
            startsAt: d.startsAt, endsAt: d.endsAt,
            durationMin: d.durationMin,
            shuffleQuestions: d.shuffleQuestions, shuffleChoices: d.shuffleChoices,
            partialCreditMulti: d.partialCreditMulti, maxAttempts: d.maxAttempts,
            publishMode: d.publishMode, publishAt: d.publishAt,
            showAnswers: d.showAnswers,
            questions: questions,
            schoolId: schoolList.length === 1 ? schoolList[0]
                : (cbtEditor.schoolId || cbtProfile.schoolId || firstSchoolId || null),
            tenantId: tenantList.length === 1 ? tenantList[0] : (cbtEditor.tenantId || cbtProfile.tenantId || null),
            multiSchool: scopeType !== 'tenant' && schoolList.length > 1
        },
        keyData: { answers: answers, explanations: explanations }
    };
}

function publishCheckResult() {
    var payload = editorPayload();
    var examLike = Object.assign({}, payload.data, { status: 'draft' });
    var errors = CbtApi.publishErrors(examLike, payload.keyData.answers);
    if (cbtEditor.questions.length > 100) {
        errors.push('問題が' + cbtEditor.questions.length + '問あり、上限（100問）を超えています。100問以下にしてください');
    }
    if (payload.data.multiSchool) errors.push('対象クラスが複数の学校にまたがっています。1つの学校のクラスだけ選んでください');
    var warnings = [];
    var d = cbtEditor.data;
    var now = Date.now();
    if (d.startsAt && d.startsAt < now - 60000) warnings.push('実施開始日時が過去になっています（公開するとすぐ受験できます）');
    if (d.endsAt && d.endsAt < now) warnings.push('実施終了日時が過去になっています（公開しても受験できません）');
    if (d.publishMode === 'scheduled' && d.publishAt && d.publishAt < now) {
        warnings.push('結果公開日時が過去になっています（採点後すぐ点数が見えます）');
    }
    if (d.mode === 'quiz' && d.durationMin === 0) warnings.push('制限時間なしの設定です');
    if (d.scopeType === 'tenant') warnings.push('テナント全体配信です。組織内の全学校の生徒が受験できます');
    if (d.scopeType === 'school') warnings.push('学校全体配信です。自校の全クラスの生徒が受験できます');
    cbtEditor.questions.forEach(function (q, i) {
        if (q.type === 'essay' && !(typeof q.answer === 'string' && q.answer.trim())) {
            warnings.push('問題' + (i + 1) + '（記述）の模範解答・採点観点が未入力です');
        }
        if (!q.explanation) warnings.push('問題' + (i + 1) + 'の解説が未入力です');
    });
    return { errors: errors, warnings: warnings };
}

function showPublishCheck() {
    var result = publishCheckResult();
    var box = document.getElementById('cbt-editor-errors');
    box.innerHTML = '';
    if (!result.errors.length && !result.warnings.length) {
        box.appendChild(el('p', 'cbt-info-box', '公開前チェック: 問題は見つかりませんでした。このまま公開できます。'));
    }
    if (result.errors.length) {
        var errBox = el('div', 'cbt-error-box');
        errBox.appendChild(el('p', 'font-bold mb-1', '公開できない箇所が ' + result.errors.length + ' 件あります'));
        var ul = el('ul', 'list-disc pl-5 space-y-1');
        result.errors.forEach(function (msg) { ul.appendChild(el('li', '', msg)); });
        errBox.appendChild(ul);
        box.appendChild(errBox);
    }
    if (result.warnings.length) {
        var warnBox = el('div', 'cbt-warn-box');
        warnBox.appendChild(el('p', 'font-bold mb-1', '注意点が ' + result.warnings.length + ' 件あります（公開はできます）'));
        var ul2 = el('ul', 'list-disc pl-5 space-y-1');
        result.warnings.forEach(function (msg) { ul2.appendChild(el('li', '', msg)); });
        warnBox.appendChild(ul2);
        box.appendChild(warnBox);
    }
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return result;
}

async function saveEditor(andPublish, button) {
    if (!beginBusy('editor-save', button)) return;
    try {
        if (cbtEditor.questions.length > 100) {
            await showDialog('問題が' + cbtEditor.questions.length + '問あり、上限（100問）を超えています。保存時に切り捨てられないよう、100問以下にしてから保存してください。');
            return;
        }
        var payload = editorPayload();
        if (payload.data.multiSchool) {
            await showDialog('対象クラスが複数の学校にまたがっています。1つの学校のクラスだけ選んでください。');
            return;
        }
        if (andPublish) {
            var check = showPublishCheck();
            if (check.errors.length) return;
            if (check.warnings.length
                && !await showConfirm('注意点が ' + check.warnings.length + ' 件あります。このまま公開しますか？')) return;
            if (!await showConfirm('保存して公開しますか？対象クラスの生徒が受験できるようになり、公開後は問題を変更できません。')) return;
        }
        var saved;
        if (cbtEditor.examId) {
            saved = await CbtApi.updateExam(cbtProfile, cbtEditor.examId, payload.data, payload.keyData);
            saved.id = cbtEditor.examId;
        } else {
            saved = await CbtApi.createExam(cbtProfile, payload.data, payload.keyData);
            cbtEditor.examId = saved.id;
            cbtEditor.schoolId = saved.schoolId;
            cbtEditor.tenantId = saved.tenantId;
        }
        removeLocal(editorDraftKey(null));
        removeLocal(editorDraftKey(cbtEditor.examId));
        if (andPublish) {
            await CbtApi.publishExam(cbtProfile, saved);
            toast('公開しました');
            hideSections(['cbt-editor']);
        } else {
            toast('下書きを保存しました（生徒にはまだ見えません）');
            renderEditor('サーバーに下書きを保存しました。');
        }
        await loadTeacherList();
    } catch (e) {
        scheduleEditorDraftSave();
        await showError(andPublish ? '公開' : '保存', e);
    } finally {
        endBusy('editor-save', button);
    }
}

async function saveQuestionToBank(q) {
    try {
        var tags = String(q.tagsText || '').split(/[、,]/).map(function (s) { return s.trim(); }).filter(Boolean);
        var subject = await showInputDialog('問題バンクに保存します。教科を入力してください。', {
            title: 'バンクへ保存', inputLabel: '教科', defaultValue: tags[0] || '', okText: '次へ'
        });
        if (subject === null) return;
        var unit = await showInputDialog('単元を入力してください（任意）。', {
            title: 'バンクへ保存', inputLabel: '単元', defaultValue: tags[1] || '', okText: '保存する'
        });
        if (unit === null) return;
        await CbtApi.saveBankQuestion(cbtProfile, {
            subject: subject.trim(),
            unit: unit.trim(),
            type: q.type,
            text: q.text,
            choices: q.choices,
            answer: q.answer,
            explanation: q.explanation,
            schoolId: cbtEditor ? cbtEditor.schoolId : cbtProfile.schoolId,
            tenantId: cbtEditor ? cbtEditor.tenantId : cbtProfile.tenantId
        });
        toast('問題バンクに保存しました');
    } catch (e) {
        await showError('バンクへの保存', e);
    }
}

async function openBankModal() {
    var overlay = el('div', 'cbt-modal-overlay');
    var modal = el('div', 'cbt-modal');
    overlay.appendChild(modal);
    modal.appendChild(el('h3', 'font-bold text-lg text-gray-700 mb-2', '問題バンクから追加'));
    modal.appendChild(el('p', 'text-xs text-gray-400 mb-3',
        '自校の先生が保存した問題です。「追加」で編集中の試験の末尾に入ります（配点は1点で追加されるので、必要に応じて変更してください）。'));
    var search = el('input', 'cbt-input mb-3');
    search.type = 'search';
    search.placeholder = '教科・単元・問題文で絞り込み';
    modal.appendChild(search);
    var listWrap = el('div', 'space-y-2');
    listWrap.appendChild(el('p', 'text-gray-400 text-sm', '読み込み中...'));
    modal.appendChild(listWrap);
    var closeRow = el('div', 'flex justify-end mt-4');
    closeRow.appendChild(btn('閉じる', 'gb-btn', function () { overlay.remove(); }));
    modal.appendChild(closeRow);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) overlay.remove(); });
    document.body.appendChild(overlay);

    var items = [];
    try {
        var profileForBank = Object.assign({}, cbtProfile);
        if (cbtEditor && cbtEditor.schoolId) profileForBank.schoolId = cbtEditor.schoolId;
        items = await CbtApi.listBank(profileForBank);
    } catch (e) {
        listWrap.innerHTML = '';
        listWrap.appendChild(el('p', 'text-red-500 text-sm', loadErrorText('問題バンクの読み込み', e)));
        return;
    }
    function renderBankList() {
        var keyword = search.value.trim().toLowerCase();
        listWrap.innerHTML = '';
        var filtered = items.filter(function (item) {
            if (!keyword) return true;
            var hay = [item.subject, item.unit, item.text, TYPE_LABELS[item.type] || '']
                .join(' ').toLowerCase();
            return hay.indexOf(keyword) !== -1;
        });
        if (!filtered.length) {
            listWrap.appendChild(el('p', 'text-gray-400 text-sm',
                items.length ? '条件に合う問題がありません。' : '問題バンクはまだ空です。問題カードの「バンクへ保存」から登録できます。'));
            return;
        }
        filtered.forEach(function (item) {
            var row = el('div', 'border border-gray-200 rounded-lg p-3');
            var head = el('div', 'flex flex-wrap items-center gap-2 mb-1');
            head.appendChild(el('span', 'cbt-badge cbt-badge-info', labelOf(TYPE_LABELS, item.type) || '形式不明'));
            if (item.subject) head.appendChild(el('span', 'text-xs text-gray-500', item.subject));
            if (item.unit) head.appendChild(el('span', 'text-xs text-gray-500', item.unit));
            head.appendChild(el('span', 'text-xs text-gray-400', '使用 ' + (item.useCount || 0) + '回'));
            head.appendChild(el('span', 'flex-grow'));
            head.appendChild(btn('追加', 'bg-blue-600 text-white px-3 py-1 rounded text-sm hover:bg-blue-700', function () {
                if (cbtEditor.questions.length >= 100) { showDialog('問題は100問までです'); return; }
                var q = blankQuestion(item.type);
                q.text = item.text || '';
                q.choices = (item.choices || []).slice();
                if ((q.type === 'single' || q.type === 'multi') && q.choices.length < 2) q.choices = ['', ''];
                q.answer = item.answer === undefined ? null : item.answer;
                q.explanation = item.explanation || '';
                q.tagsText = [item.subject, item.unit].filter(Boolean).join('、');
                cbtEditor.questions.push(q);
                renderEditorQuestions();
                scheduleEditorDraftSave();
                CbtApi.saveBankQuestion(cbtProfile, { id: item.id, incrementUse: true })
                    .catch(function () {  });
                toast('問題を追加しました');
            }, 'この問題を編集中の試験に追加します'));
            head.appendChild(btn('削除', 'text-sm text-red-500 hover:text-red-700 px-1', async function () {
                if (!await showConfirm('この問題をバンクから削除しますか？すでに試験に入れた問題には影響しません。',
                    { danger: true, okText: 'バンクから削除' })) return;
                try {
                    await CbtApi.deleteBankQuestion(item.id);
                    items = items.filter(function (x) { return x.id !== item.id; });
                    renderBankList();
                } catch (e) {
                    await showError('バンクからの削除', e);
                }
            }, 'この問題をバンクから削除します'));
            row.appendChild(head);
            row.appendChild(el('p', 'text-sm text-gray-700', String(item.text || '').slice(0, 200)));
            listWrap.appendChild(row);
        });
    }
    search.addEventListener('input', renderBankList);
    renderBankList();
}

function formatAnswerValue(q, value) {
    if (value === null || value === undefined || value === ''
        || (Array.isArray(value) && !value.length)) return '（未回答）';
    if (q.type === 'single') {
        var c = (q.choices || [])[value];
        return (typeof value === 'number' ? (value + 1) + '. ' : '') + (c === undefined ? String(value) : c);
    }
    if (q.type === 'multi') {
        return (Array.isArray(value) ? value : [value]).map(function (i) {
            var ch = (q.choices || [])[i];
            return (typeof i === 'number' ? (i + 1) + '. ' : '') + (ch === undefined ? String(i) : ch);
        }).join('、');
    }
    if (q.type === 'number' && value && typeof value === 'object') {
        return String(value.value) + (value.tolerance ? '（±' + value.tolerance + '）' : '');
    }
    if (Array.isArray(value)) return value.join(' / ');
    return String(value);
}

async function openGrading(exam) {
    hideSections(['cbt-editor', 'cbt-analysis']);
    var section = document.getElementById('cbt-grading');
    section.innerHTML = '';
    section.appendChild(el('p', 'text-gray-400 text-sm', '読み込み中...'));
    showSection('cbt-grading');
    try {
        var data = await CbtApi.getGradingData(exam);
        var roster = [];
        var rosterFailed = false;
        try {
            roster = await CbtApi.listRoster(data.exam.classIds || [], data.exam, cbtProfile);
        } catch (e) {
            rosterFailed = true;
            console.warn('名簿の読み込みに失敗しました', e);
        }
        cbtGrading = {
            exam: data.exam, key: data.key, attempts: data.attempts,
            scores: data.scores, roster: roster, rosterFailed: rosterFailed,
            rosterTruncated: !!roster.truncated,
            rosterCountCheckFailed: !!roster.countCheckFailed,
            truncated: !!data.truncated,
            loadErrors: data.loadErrors || [],
            manual: {}, comments: {}
        };

        Object.keys(data.scores).forEach(function (uid) {
            var s = data.scores[uid];
            cbtGrading.comments[uid] = Object.assign({}, s.comments || {});
            cbtGrading.manual[uid] = {};
            (data.exam.questions || []).forEach(function (q) {
                if (q.type === 'essay' && s.perQuestion && typeof s.perQuestion[q.qid] === 'number'
                    && (s.status !== 'manual_pending' || s.perQuestion[q.qid] > 0)) {
                    cbtGrading.manual[uid][q.qid] = s.perQuestion[q.qid];
                }
            });
        });
        renderGrading();
    } catch (e) {
        section.innerHTML = '';
        section.appendChild(el('p', 'text-red-500 text-sm', loadErrorText('読み込み', e)));
        await showError('採点画面の読み込み', e);
    }
}

function latestGradableAttempts() {
    var byUid = {};
    cbtGrading.attempts.forEach(function (a) {
        if (a.status !== 'submitted' && a.status !== 'expired') return;
        if (!byUid[a.studentUid] || (a.attemptNo || 0) > (byUid[a.studentUid].attemptNo || 0)) {
            byUid[a.studentUid] = a;
        }
    });
    return byUid;
}

function computeStudentScore(attempt) {
    var exam = cbtGrading.exam;
    var result = CbtApi.gradeAttempt(exam, cbtGrading.key, attempt.answers || {});
    var manual = cbtGrading.manual[attempt.studentUid] || {};
    var perQuestion = Object.assign({}, result.perQuestion);
    var score = result.score;
    var pending = [];
    (exam.questions || []).forEach(function (q) {
        if (q.type !== 'essay') return;
        var answered = attempt.answers && String(attempt.answers[q.qid] || '').trim() !== '';
        if (!answered) { perQuestion[q.qid] = 0; return; }
        if (typeof manual[q.qid] === 'number') {
            var v = Math.max(0, Math.min(q.points || 0, manual[q.qid]));
            perQuestion[q.qid] = v;
            score += v;
        } else {
            pending.push(q.qid);
        }
    });
    var hasEssay = (exam.questions || []).some(function (q) { return q.type === 'essay'; });
    return {
        score: Math.round(score * 100) / 100,
        maxScore: result.maxScore,
        perQuestion: perQuestion,
        details: result.details,
        pendingQids: pending,
        status: pending.length ? 'manual_pending' : (hasEssay ? 'final' : 'auto')
    };
}


function scoreVerificationWarning(scores) {
    var bad = Object.keys(scores || {}).filter(function (uid) {
        return scores[uid] && scores[uid].verification === 'mismatch';
    }).length;
    if (!bad) return null;
    return el('p', 'cbt-warn-box',
        '点数の照合に失敗した記録が' + bad + '件あります。表示されている点数が採点記録と一致しない可能性があります。再採点して保存し直してください。');
}

function renderGrading() {
    var section = document.getElementById('cbt-grading');
    section.innerHTML = '';
    var exam = cbtGrading.exam;
    section.appendChild(sectionHead('採点・受験者: ' + (exam.title || ''), function () {
        hideSections(['cbt-grading']);
    }));
    section.appendChild(el('p', 'text-sm text-gray-500 mb-3', '配信範囲: ' + examScopeText(exam)));
    if (cbtGrading.truncated) {
        section.appendChild(el('p', 'text-red-500 text-sm mb-3',
            '受験記録または点数が上限を超えたため、一部が表示されていません。管理者に連絡してください。'));
    }
    if (cbtGrading.rosterTruncated) {
        section.appendChild(el('p', 'text-red-500 text-sm mb-3',
            '名簿が上限（1クラス60人）を超えたため、未受験者の一部が表示されていません。管理者に連絡してください。'));
    }
    if (cbtGrading.rosterCountCheckFailed) {
        section.appendChild(el('p', 'text-red-500 text-sm mb-3',
            '名簿の件数確認に失敗したため、名簿が欠けていないか確認できません。再読み込みしてください。'));
    }
    if (cbtGrading.loadErrors && cbtGrading.loadErrors.length) {
        section.appendChild(el('p', 'text-red-500 text-sm mb-3',
            '一部のデータを読み込めませんでした（' + cbtGrading.loadErrors.join('、') +
            '）。表示が欠けている可能性があります。再読み込みしてください。'));
    }
    var gradingVerifyWarn = scoreVerificationWarning(cbtGrading.scores);
    if (gradingVerifyWarn) section.appendChild(gradingVerifyWarn);
    if (cbtGrading.rosterFailed) {
        section.appendChild(el('p', 'text-red-500 text-sm mb-3',
            '名簿を読み込めなかったため、未受験者が表示されていません。再読み込みしてください。'));
    }
    var byUid = latestGradableAttempts();
    var gradableCount = Object.keys(byUid).length;
    var savedCount = Object.keys(cbtGrading.scores).length;
    var pendingStudents = Object.keys(byUid).filter(function (uid) {
        return computeStudentScore(byUid[uid]).status === 'manual_pending';
    }).length;

    var summary = el('div', 'flex flex-wrap items-center gap-2 mb-3');
    summary.appendChild(statusBadge(exam.status));
    summary.appendChild(el('span', 'text-sm text-gray-600',
        '提出済み ' + gradableCount + '人 ・ 採点保存済み ' + savedCount + '件'
        + (pendingStudents ? ' ・ 記述採点待ち ' + pendingStudents + '人' : '')
        + ' ・ 全' + (exam.questionCount || 0) + '問 ' + (exam.totalPoints || 0) + '点'));
    summary.appendChild(el('span', 'flex-grow'));
    summary.appendChild(btn('再読み込み', 'gb-btn gb-btn-sm', function () { openGrading(exam); },
        '受験記録と点数を読み込み直します'));
    summary.appendChild(btn('分析へ', 'gb-btn gb-btn-sm', function () { openAnalysis(exam); },
        '平均・分布・設問別正答率とCSV出力の画面を開きます'));
    section.appendChild(summary);

    if (exam.publishMode === 'immediate') {
        section.appendChild(el('p', 'cbt-info-box',
            '結果公開方式が「採点完了次第（自動）」のため、採点結果を保存した時点でその生徒の点数が見えるようになります。正解・解説の公開は受付締切後です。'));
    } else if (exam.publishMode === 'scheduled') {
        section.appendChild(el('p', 'cbt-info-box',
            '結果公開方式が「日時指定」のため、' + fmtDateTimeFull(tsMs(exam.publishAt))
            + ' を過ぎると点数が見えるようになります。正解・解説は結果公開操作の後です。'));
    }
    if (exam.status === 'draft') {
        section.appendChild(el('p', 'cbt-warn-box', 'この試験は下書きです。公開するまで生徒は受験できません。'));
    }

    var actions = el('div', 'flex flex-wrap gap-2 mb-4');
    var autoBtn = btn('自動採点を実行', 'gb-btn', async function () {
        if (!await showConfirm('提出済み全員の自動採点を計算し直しますか？記述の手採点とコメントは保持されます。保存するまで点数は確定しません。')) return;
        renderGrading();
        toast('自動採点を計算しました。「採点結果を保存」で確定してください');
    }, '選択・短答・数値の得点を計算し直します（記述の手採点は保持）');
    autoBtn.disabled = gradableCount === 0;
    actions.appendChild(autoBtn);
    var saveBtn = btn('採点結果を保存', 'bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700', function () {
        saveGrading(false, saveBtn);
    }, '表示中の点数・手採点・コメントを保存します');
    saveBtn.disabled = gradableCount === 0 || cbtGrading.truncated;
    actions.appendChild(saveBtn);
    var regradeBtn = btn('再採点して保存', 'gb-btn', async function () {
        if (!await showConfirm('全員分を再採点して保存しますか？結果公開済みの点数が変わる場合、生徒画面に更新が表示されます。再採点は監査ログに記録されます。')) return;
        saveGrading(true, regradeBtn);
    }, '正解の誤りが見つかった場合などに全員分を計算し直して保存します（監査ログ記録）');
    regradeBtn.disabled = gradableCount === 0 || cbtGrading.truncated;
    actions.appendChild(regradeBtn);
    if (exam.status === 'closed') {
        var pubBtn = btn('結果を公開する', 'bg-indigo-600 text-white px-4 py-2 rounded text-sm hover:bg-indigo-700', function () {
            teacherPublishResults(exam, pubBtn).then(function () { openGrading(exam); });
        }, '生徒が点数（設定により正解・解説）を見られるようにします');
        pubBtn.disabled = cbtGrading.truncated;
        actions.appendChild(pubBtn);
    }
    section.appendChild(actions);
    section.appendChild(el('p', 'text-xs text-gray-400 mb-4',
        '記述問題は各生徒の「回答・採点」を開いて得点とコメントを入力し、「採点結果を保存」で確定してください。未採点の記述がある生徒は「記述採点待ち」と表示されます。'));

    var tableWrap = el('div', 'cbt-table-wrap');
    var table = el('table', 'cbt-table');
    var thead = el('thead', '');
    var headRow = el('tr', '');
    ['氏名', 'クラス', '状態', '提出時刻', '所要', '離脱', '点数', '操作'].forEach(function (h) {
        headRow.appendChild(el('th', '', h));
    });
    thead.appendChild(headRow);
    table.appendChild(thead);
    var tbody = el('tbody', '');
    var rosterById = {};
    cbtGrading.roster.forEach(function (s) { if (s && s.id) rosterById[s.id] = s; });
    var attemptUids = {};
    cbtGrading.attempts.forEach(function (a) { attemptUids[a.studentUid] = true; });

    var rows = [];
    cbtGrading.roster.forEach(function (student) {
        var myAttempts = cbtGrading.attempts.filter(function (a) { return a.studentUid === student.id; });
        rows.push({ student: student, attempts: myAttempts });
    });
    Object.keys(attemptUids).forEach(function (uid) {
        if (!rosterById[uid]) {
            var myAttempts = cbtGrading.attempts.filter(function (a) { return a && a.studentUid === uid; });
            rows.push({
                student: { id: uid, name: (myAttempts[0] && myAttempts[0].studentName) || '(名簿外)' },
                attempts: myAttempts
            });
        }
    });

    if (!rows.length) {
        var tr = el('tr', '');
        var td = el('td', 'text-gray-400', '名簿・受験記録がありません。');
        td.colSpan = 8;
        tr.appendChild(td);
        tbody.appendChild(tr);
    }
    rows.forEach(function (row) {
        tbody.appendChild(gradingRow(row.student, row.attempts));
    });
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    section.appendChild(tableWrap);
}

function attemptStateLabel(attempts) {
    if (!attempts.length) return { label: '未受験', cls: 'cbt-badge cbt-badge-draft' };
    var latest = attempts.slice().sort(function (a, b) { return (b.attemptNo || 0) - (a.attemptNo || 0); })[0];
    if (latest.status === 'in_progress') return { label: '受験中', cls: 'cbt-badge cbt-badge-warn' };
    if (latest.status === 'voided') return { label: '無効化済み（再受験可）', cls: 'cbt-badge cbt-badge-warn' };
    if (latest.status === 'expired') return { label: '提出済み（時間切れ）', cls: 'cbt-badge cbt-badge-done' };
    return { label: '提出済み', cls: 'cbt-badge cbt-badge-done' };
}

function gradingRow(student, attempts) {
    var exam = cbtGrading.exam;
    var byUid = latestGradableAttempts();
    var gradable = byUid[student.id] || null;
    var latest = attempts.length
        ? attempts.slice().sort(function (a, b) { return (b.attemptNo || 0) - (a.attemptNo || 0); })[0]
        : null;
    var tr = el('tr', '');
    var nameTd = el('td', '');
    nameTd.appendChild(el('span', 'font-bold text-gray-800',
        (student.attendanceNumber ? student.attendanceNumber + '番 ' : '') + (student.name || '(名前なし)')));
    if (attempts.length > 1) {
        nameTd.appendChild(el('div', 'text-xs text-gray-400', '受験 ' + attempts.length + '回'));
    }
    tr.appendChild(nameTd);
    tr.appendChild(el('td', '', className(student.rosterClassId || (latest && latest.classId) || '')));
    var state = attemptStateLabel(attempts);
    var stateTd = el('td', '');
    stateTd.appendChild(el('span', state.cls, state.label));
    tr.appendChild(stateTd);
    tr.appendChild(el('td', '', gradable ? fmtDateTime(tsMs(gradable.submittedAt)) : ''));
    var durationText = '';
    if (gradable && tsMs(gradable.startedAt) && tsMs(gradable.submittedAt)) {
        durationText = Math.round((tsMs(gradable.submittedAt) - tsMs(gradable.startedAt)) / 60000) + '分';
    }
    tr.appendChild(el('td', '', durationText));
    tr.appendChild(el('td', '', latest ? String((latest.leaveEvents || []).length) + '回' : ''));
    var scoreTd = el('td', '');
    if (gradable) {
        var computed = computeStudentScore(gradable);
        var saved = cbtGrading.scores[student.id];
        scoreTd.appendChild(el('span', 'font-bold text-indigo-700',
            computed.score + ' / ' + computed.maxScore + '点'));
        if (computed.status === 'manual_pending') {
            scoreTd.appendChild(el('div', 'text-xs text-amber-700', '記述採点待ち'));
        }
        if (!saved) {
            scoreTd.appendChild(el('div', 'text-xs text-gray-400', '未保存'));
        } else if (saved.score !== computed.score) {
            scoreTd.appendChild(el('div', 'text-xs text-amber-700', '保存済み ' + saved.score + '点から変更あり'));
        }
    }
    tr.appendChild(scoreTd);

    var actionTd = el('td', '');
    var detailRow = null;
    if (attempts.length) {
        var toggleBtn = btn('回答・採点', 'gb-btn gb-btn-sm', function () {
            if (detailRow) {
                detailRow.remove();
                detailRow = null;
                toggleBtn.textContent = '回答・採点';
                return;
            }
            detailRow = el('tr', '');
            var td = el('td', '');
            td.colSpan = 8;
            attempts.slice().sort(function (a, b) { return (a.attemptNo || 0) - (b.attemptNo || 0); })
                .forEach(function (attempt) {
                    td.appendChild(gradingAttemptDetail(student, attempt, gradable && attempt.id === gradable.id));
                });
            detailRow.appendChild(td);
            tr.parentNode.insertBefore(detailRow, tr.nextSibling);
            toggleBtn.textContent = '閉じる';
        }, '回答の確認、記述の手採点、無効化を行います');
        actionTd.appendChild(toggleBtn);
    }
    tr.appendChild(actionTd);
    return tr;
}

function gradingAttemptDetail(student, attempt, isGradable) {
    var exam = cbtGrading.exam;
    var wrap = el('div', 'border border-gray-100 rounded-lg p-3 bg-gray-50 mb-2');
    var head = el('div', 'flex flex-wrap items-center gap-2 mb-2');
    head.appendChild(el('span', 'font-bold text-sm text-gray-700',
        attempt.attemptNo + '回目の受験（' + attemptStateLabel([attempt]).label + '）'));
    head.appendChild(el('span', 'text-xs text-gray-500',
        '開始 ' + fmtDateTime(tsMs(attempt.startedAt))
        + (attempt.submittedAt ? ' ・ 提出 ' + fmtDateTime(tsMs(attempt.submittedAt)) : '')
        + ' ・ 離脱 ' + (attempt.leaveEvents || []).length + '回'));
    head.appendChild(el('span', 'flex-grow'));
    if (attempt.status !== 'voided') {
        head.appendChild(btn('この受験を無効化', 'text-sm text-red-500 hover:text-red-700 px-1', async function () {
            var reason = await showInputDialog(
                '受験を無効化すると採点・集計から外れ、生徒は再受験できます。理由を入力してください（監査ログに記録されます）。',
                { title: '受験の無効化', inputLabel: '理由（必須）', okText: '無効化する', danger: true });
            if (reason === null) return;
            if (!reason.trim()) { await showDialog('理由を入力してください'); return; }
            try {
                await CbtApi.voidAttempt(cbtProfile, attempt, reason.trim());
                toast('無効化しました');
                openGrading(exam);
            } catch (e) {
                await showError('無効化', e);
            }
        }, '端末故障・体調不良などでこの受験を無効にし、再受験できるようにします'));
    }
    wrap.appendChild(head);
    if ((attempt.leaveEvents || []).length) {
        var leaveText = attempt.leaveEvents.map(function (e) {
            return fmtDateTime(e.at) + '（' + (e.type === 'hidden' ? 'タブ切替・最小化' : e.type) + '）';
        }).join('、');
        wrap.appendChild(el('p', 'text-xs text-gray-500 mb-2', '画面離脱: ' + leaveText));
    }
    var computed = isGradable ? computeStudentScore(attempt) : null;
    (exam.questions || []).forEach(function (q, qi) {
        var block = el('div', 'border border-gray-100 rounded-lg p-3 bg-white mb-2');
        var title = el('p', 'font-bold text-sm text-gray-800 mb-1');
        var mark = '';
        if (computed && computed.details[q.qid]) {
            var det = computed.details[q.qid];
            mark = det.pending ? ' （記述採点待ち）' : det.correct ? ' （○）' : ' （×）';
        }
        title.textContent = '問題 ' + (qi + 1) + '（' + (labelOf(TYPE_LABELS, q.type) || '形式不明') + '・' + q.points + '点）: '
            + (q.text || '') + mark;
        block.appendChild(title);
        block.appendChild(el('p', 'text-sm text-gray-700',
            '回答: ' + formatAnswerValue(q, attempt.answers ? attempt.answers[q.qid] : null)));
        block.appendChild(el('p', 'text-sm text-green-700',
            '正解: ' + formatAnswerValue(q, cbtGrading.key.answers[q.qid])));
        if (computed) {
            block.appendChild(el('p', 'text-sm text-indigo-700',
                '得点: ' + computed.perQuestion[q.qid] + ' / ' + q.points + '点'));
        }
        if (q.type === 'essay' && isGradable) {
            if (!cbtGrading.manual[student.id]) cbtGrading.manual[student.id] = {};
            if (!cbtGrading.comments[student.id]) cbtGrading.comments[student.id] = {};
            var grid = el('div', 'cbt-grid-2 mt-2');
            var manualInput = numberInput(
                typeof cbtGrading.manual[student.id][q.qid] === 'number'
                    ? cbtGrading.manual[student.id][q.qid] : null,
                0, q.points, function (v) {
                    if (v === null) delete cbtGrading.manual[student.id][q.qid];
                    else cbtGrading.manual[student.id][q.qid] = Math.max(0, Math.min(q.points, v));
                });
            manualInput.step = '0.5';
            grid.appendChild(fieldWrap('手採点（0〜' + q.points + '点）', manualInput,
                '入力後に「採点結果を保存」で確定します。'));
            var commentInput = textInput(cbtGrading.comments[student.id][q.qid] || '', 500, function (v) {
                cbtGrading.comments[student.id][q.qid] = v;
            }, '生徒へのコメント（結果公開後に表示）');
            grid.appendChild(fieldWrap('コメント', commentInput));
            block.appendChild(grid);
        }
        wrap.appendChild(block);
    });
    return wrap;
}

async function saveGrading(regrade, button) {
    if (cbtGrading && cbtGrading.truncated) {
        await showDialog('受験記録または点数が上限を超え一部が欠けているため、採点結果を保存できません。管理者に連絡してください。');
        return;
    }
    if (!beginBusy('grading-save', button)) return;
    try {
        var byUid = latestGradableAttempts();
        var scoresArray = Object.keys(byUid).map(function (uid) {
            var attempt = byUid[uid];
            var computed = computeStudentScore(attempt);
            return {
                studentUid: uid,
                attemptNo: attempt.attemptNo,
                score: computed.score,
                maxScore: computed.maxScore,
                perQuestion: computed.perQuestion,
                comments: cbtGrading.comments[uid] || {},
                studentName: attempt.studentName || '',
                status: computed.status
            };
        });
        if (!scoresArray.length) { await showDialog('採点できる提出がありません'); return; }
        var result = await CbtApi.saveScores(cbtProfile, cbtGrading.exam, scoresArray, { regrade: regrade });
        var msg = '採点結果を保存しました（' + result.saved + '件）';
        if (result.published && cbtGrading.exam.status !== 'published') msg += '。結果も公開しました';
        if (result.publishDeferredReason) msg += '。' + result.publishDeferredReason;
        await showDialog(msg);
        await openGrading(cbtGrading.exam);
        await loadTeacherList();
    } catch (e) {
        await showError('採点結果の保存', e);
    } finally {
        endBusy('grading-save', button);
    }
}

async function openAnalysis(exam) {
    hideSections(['cbt-editor', 'cbt-grading']);
    var section = document.getElementById('cbt-analysis');
    section.innerHTML = '';
    section.appendChild(el('p', 'text-gray-400 text-sm', '読み込み中...'));
    showSection('cbt-analysis');
    try {
        cbtAnalysis = await CbtApi.getAnalysisData(exam, cbtProfile);
        renderAnalysis();
    } catch (e) {
        section.innerHTML = '';
        section.appendChild(el('p', 'text-red-500 text-sm', loadErrorText('読み込み', e)));
        await showError('分析画面の読み込み', e);
    }
}

function analysisStats() {
    var data = cbtAnalysis;
    var exam = data.exam;
    var byUid = {};
    data.attempts.forEach(function (a) {
        if (a.status !== 'submitted' && a.status !== 'expired') return;
        if (!byUid[a.studentUid] || (a.attemptNo || 0) > (byUid[a.studentUid].attemptNo || 0)) {
            byUid[a.studentUid] = a;
        }
    });
    var scoreList = Object.keys(data.scores)
        .filter(function (uid) { return byUid[uid]; })
        .map(function (uid) { return data.scores[uid]; });
    var values = scoreList.map(function (s) {
        return (s && typeof s.score === 'number' && isFinite(s.score)) ? s.score : 0;
    });
    var avg = values.length ? values.reduce(function (a, b) { return a + b; }, 0) / values.length : null;
    var maxScore = (typeof exam.totalPoints === 'number' && isFinite(exam.totalPoints)) ? exam.totalPoints : 0;
    var maxValue = null;
    var minValue = null;
    values.forEach(function (v) {
        if (maxValue === null || v > maxValue) maxValue = v;
        if (minValue === null || v < minValue) minValue = v;
    });

    var buckets = [];
    for (var i = 0; i < 10; i++) buckets.push(0);
    values.forEach(function (v) {
        var idx = maxScore > 0 ? Math.floor(v / maxScore * 10) : 0;
        if (!isFinite(idx)) idx = 0;
        idx = Math.max(0, Math.min(9, idx));
        buckets[idx]++;
    });
    var perQuestion = (Array.isArray(exam.questions) ? exam.questions.slice(0, 1000) : []).map(function (q) {
        q = q || {};
        var answered = 0;
        var fullMarks = 0;
        var scoreSum = 0;
        var choiceCounts = (Array.isArray(q.choices) ? q.choices.slice(0, 100) : []).map(function () { return 0; });
        Object.keys(byUid).forEach(function (uid) {
            var attempt = byUid[uid];
            var answer = attempt.answers ? attempt.answers[q.qid] : null;
            var hasAnswer = !(answer === null || answer === undefined || answer === ''
                || (Array.isArray(answer) && !answer.length));
            if (hasAnswer) answered++;
            var s = data.scores[uid];
            if (s && s.perQuestion && typeof s.perQuestion[q.qid] === 'number' && isFinite(s.perQuestion[q.qid])) {
                scoreSum += s.perQuestion[q.qid];
                if (s.perQuestion[q.qid] >= q.points) fullMarks++;
            }
            if (q.type === 'single' && typeof answer === 'number' && choiceCounts[answer] !== undefined) {
                choiceCounts[answer]++;
            }
            if (q.type === 'multi' && Array.isArray(answer)) {
                answer.forEach(function (ci) {
                    if (choiceCounts[ci] !== undefined) choiceCounts[ci]++;
                });
            }
        });
        var gradedCount = scoreList.length;
        return {
            question: q,
            answered: answered,
            fullMarks: fullMarks,
            correctRate: gradedCount ? fullMarks / gradedCount : null,
            avgScore: gradedCount ? scoreSum / gradedCount : null,
            choiceCounts: choiceCounts
        };
    });
    var attemptedUids = {};
    Object.keys(byUid).forEach(function (uid) { attemptedUids[uid] = true; });
    var unattempted = data.roster.filter(function (s) { return !attemptedUids[s.id]; });
    return {
        byUid: byUid,
        scoreList: scoreList,
        count: values.length,
        avg: avg,
        max: maxValue,
        min: minValue,
        buckets: buckets,
        perQuestion: perQuestion,
        unattempted: unattempted
    };
}

function renderAnalysis() {
    var section = document.getElementById('cbt-analysis');
    section.innerHTML = '';
    var exam = cbtAnalysis.exam;
    var stats = analysisStats();
    section.appendChild(sectionHead('分析: ' + (exam.title || ''), function () {
        hideSections(['cbt-analysis']);
    }));
    section.appendChild(el('p', 'text-sm text-gray-500 mb-3', '配信範囲: ' + examScopeText(exam)));
    if (cbtAnalysis.truncated) {
        section.appendChild(el('p', 'text-red-500 text-sm mb-3',
            '受験記録・点数または名簿が上限を超えたため、分析に一部が含まれていません。CSV出力は停止しています。管理者に連絡してください。'));
    }
    if (cbtAnalysis.loadErrors && cbtAnalysis.loadErrors.length) {
        section.appendChild(el('p', 'text-red-500 text-sm mb-3',
            '一部のデータを読み込めませんでした（' + cbtAnalysis.loadErrors.join('、') +
            '）。表示が欠けている可能性があります。再読み込みしてください。'));
    }
    var analysisVerifyWarn = scoreVerificationWarning(cbtAnalysis.scores);
    if (analysisVerifyWarn) section.appendChild(analysisVerifyWarn);
    if (cbtAnalysis.rosterCountCheckFailed) {
        section.appendChild(el('p', 'text-red-500 text-sm mb-3',
            '名簿の件数確認に失敗したため、名簿が欠けていないか確認できません。再読み込みしてください。'));
    }
    var actions = el('div', 'flex flex-wrap gap-2 mb-4');
    actions.appendChild(btn('再読み込み', 'gb-btn gb-btn-sm', function () { openAnalysis(exam); },
        '受験記録と点数を読み込み直します'));
    actions.appendChild(btn('採点画面へ', 'gb-btn gb-btn-sm', function () { openGrading(exam); },
        '受験者一覧と採点の画面を開きます'));
    var studentCsvBtn = btn('生徒別CSVをダウンロード', 'gb-btn gb-btn-sm', function () { downloadStudentCsv(stats); },
        '氏名・クラス・点数・提出時刻・所要時間・離脱回数をCSVで保存します（Excel対応）');
    var questionCsvBtn = btn('設問別CSVをダウンロード', 'gb-btn gb-btn-sm', function () { downloadQuestionCsv(stats); },
        '設問ごとの正答率と選択肢分布をCSVで保存します（Excel対応）');
    if (cbtAnalysis.truncated) {
        [studentCsvBtn, questionCsvBtn].forEach(function (b) {
            b.setAttribute('aria-disabled', 'true');
            b.style.opacity = '0.5';
            b.title = 'データが上限を超え一部が欠けているため、CSVを出力できません';
        });
    }
    actions.appendChild(studentCsvBtn);
    actions.appendChild(questionCsvBtn);
    section.appendChild(actions);

    if (!stats.count) {
        section.appendChild(el('p', 'cbt-warn-box',
            '採点済みの点数がまだありません。採点画面で「採点結果を保存」してから分析してください。'));
    }
    var summaryGrid = el('div', 'cbt-grid-3 mb-4');
    [
        ['採点済み', stats.count + '人（名簿 ' + cbtAnalysis.roster.length + '人）'],
        ['平均点', stats.avg === null ? '―' : (Math.round(stats.avg * 10) / 10) + ' / ' + (exam.totalPoints || 0) + '点'],
        ['最高点 / 最低点', stats.max === null ? '―' : stats.max + '点 / ' + stats.min + '点']
    ].forEach(function (pair) {
        var card = el('div', 'border border-gray-200 rounded-lg p-3');
        card.appendChild(el('p', 'text-xs text-gray-500', pair[0]));
        card.appendChild(el('p', 'text-lg font-bold text-gray-800', pair[1]));
        summaryGrid.appendChild(card);
    });
    section.appendChild(summaryGrid);

    section.appendChild(el('h4', 'font-bold text-gray-700 mb-2', '得点分布（満点の10%刻み）'));
    var distWrap = el('div', 'space-y-1 mb-6');
    var maxBucket = stats.buckets.reduce(function (m, c) { return c > m ? c : m; }, 1);
    stats.buckets.forEach(function (count, i) {
        var row = el('div', 'flex items-center gap-2 text-sm');
        row.appendChild(el('span', 'text-gray-500', (i * 10) + '〜' + ((i + 1) * 10) + '%'));
        var track = el('div', 'cbt-bar-track flex-grow');
        var fill = el('div', 'cbt-bar-fill');
        fill.style.width = Math.round(count / maxBucket * 100) + '%';
        track.appendChild(fill);
        row.appendChild(track);
        row.appendChild(el('span', 'text-gray-700', count + '人'));
        distWrap.appendChild(row);
    });
    section.appendChild(distWrap);

    section.appendChild(el('h4', 'font-bold text-gray-700 mb-2', '設問別正答率・選択肢分布'));
    var tableWrap = el('div', 'cbt-table-wrap mb-6');
    var table = el('table', 'cbt-table');
    var headRow = el('tr', '');
    ['問題', '形式', '配点', '回答者', '正答率（満点）', '平均得点', '選択肢分布'].forEach(function (h) {
        headRow.appendChild(el('th', '', h));
    });
    var thead = el('thead', '');
    thead.appendChild(headRow);
    table.appendChild(thead);
    var tbody = el('tbody', '');
    stats.perQuestion.forEach(function (pq, qi) {
        var tr = el('tr', '');
        tr.appendChild(el('td', '', (qi + 1) + '. ' + String(pq.question.text || '').slice(0, 60)));
        tr.appendChild(el('td', '', labelOf(TYPE_LABELS, pq.question.type) || '形式不明'));
        tr.appendChild(el('td', '', String(pq.question.points)));
        tr.appendChild(el('td', '', pq.answered + '人'));
        tr.appendChild(el('td', '', pq.correctRate === null ? '―' : Math.round(pq.correctRate * 100) + '%'));
        tr.appendChild(el('td', '', pq.avgScore === null ? '―' : String(Math.round(pq.avgScore * 100) / 100)));
        var distText = '';
        if (pq.question.type === 'single' || pq.question.type === 'multi') {
            var correct = cbtAnalysis.key.answers[pq.question.qid];
            distText = pq.choiceCounts.map(function (count, ci) {
                var isCorrect = pq.question.type === 'single'
                    ? correct === ci
                    : (Array.isArray(correct) && correct.indexOf(ci) !== -1);
                return (ci + 1) + '.' + String((pq.question.choices || [])[ci] || '').slice(0, 20)
                    + ': ' + count + '人' + (isCorrect ? '（正解）' : '');
            }).join(' / ');
        }
        tr.appendChild(el('td', '', distText));
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    section.appendChild(tableWrap);

    section.appendChild(el('h4', 'font-bold text-gray-700 mb-2',
        '未受験者（' + stats.unattempted.length + '人）'));
    if (!stats.unattempted.length) {
        section.appendChild(el('p', 'text-sm text-gray-500', '名簿の全員が提出済みです。'));
    } else {
        var list = el('ul', 'list-disc pl-5 text-sm text-gray-700 space-y-1');
        stats.unattempted.forEach(function (s) {
            list.appendChild(el('li', '',
                (s.attendanceNumber ? s.attendanceNumber + '番 ' : '') + (s.name || '(名前なし)')
                + '（' + className(s.rosterClassId || '') + '）'));
        });
        section.appendChild(list);
    }
}

function wellFormedText(str) {
    var t = String(str);
    if (typeof t.toWellFormed === 'function') return t.toWellFormed();
    var out = '';
    for (var i = 0; i < t.length; i++) {
        var c = t.charCodeAt(i);
        if (c >= 0xD800 && c <= 0xDBFF) {
            var n = (i + 1 < t.length) ? t.charCodeAt(i + 1) : 0;
            if (n >= 0xDC00 && n <= 0xDFFF) { out += t[i] + t[i + 1]; i++; }
            else out += '\uFFFD';
        } else if (c >= 0xDC00 && c <= 0xDFFF) {
            out += '\uFFFD';
        } else {
            out += t[i];
        }
    }
    return out;
}
function csvErrorDialog(label, e) {
    var name = (e && e.name) ? String(e.name) : 'Error';
    var message = (e && e.message) ? String(e.message) : String(e);
    var stack = (e && e.stack) ? String(e.stack).split('\n').slice(0, 4).join(' / ') : '';
    console.error('CSV download failed [' + label + ']', e);
    showDialog('CSVのダウンロードを開始できませんでした。\n発生箇所: ' + label
        + '\n例外: ' + name + ': ' + message
        + (stack ? '\n詳細: ' + stack : '')
        + '\nこの画面の内容を管理者に伝えてください。');
}
function csvText(v, depth) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') return isFinite(v) ? v : '';
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') return v.indexOf('enc:') === 0 ? '' : wellFormedText(v.slice(0, 32767));
    if (v instanceof Date) {
        var t = v.getTime();
        return (isFinite(t) && Math.abs(t) <= 8640000000000000) ? v.toISOString() : '';
    }
    if (typeof v.toMillis === 'function') {
        try {
            var ms = v.toMillis();
            return (typeof ms === 'number' && isFinite(ms) && Math.abs(ms) <= 8640000000000000)
                ? new Date(ms).toISOString() : '';
        } catch (e) { return ''; }
    }
    if (Array.isArray(v)) {
        if ((depth || 0) >= 5) return '';
        return wellFormedText(v.slice(0, 1000).map(function (item) { return csvText(item, (depth || 0) + 1); })
            .join(' ').slice(0, 32767));
    }
    return '';
}
function csvCell(v) {
    v = csvText(v);
    if (typeof window.gbCsvCell === 'function') return window.gbCsvCell(v);
    var s = (v === null || v === undefined) ? '' : String(v);

    if (/^\s*[=+\-@|%\t\r]/.test(s)
        && !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s.trim())) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function sanitizeDownloadFilename(filename) {
    var name = wellFormedText(String(filename || 'download.csv'));
    if (name.length > 500) {
        var tail = name.slice(-11);
        var extMatch = tail.match(/\.[A-Za-z0-9]{1,10}$/);
        name = name.slice(0, 500) + (extMatch ? extMatch[0] : '');
    }
    var ext = '';
    var dot = name.lastIndexOf('.');
    if (dot > 0 && /^[A-Za-z0-9]{1,10}$/.test(name.slice(dot + 1))) {
        ext = '.' + name.slice(dot + 1).toLowerCase();
        name = name.slice(0, dot);
    }
    name = name.replace(/[\\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
        .replace(/\s+/g, ' ')
        .replace(/^[. ]+/, '')
        .replace(/[. ]+$/, '')
        .trim();
    if (!name) name = 'download';
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name = '_' + name;

    var maxBytes = Math.max(1, 200 - ext.length);
    while (new TextEncoder().encode(name).length > maxBytes) {
        name = name.slice(0, -1).replace(/[. ]+$/, '');
        if (!name) { name = 'download'; break; }
    }
    return wellFormedText(name) + ext;
}

function csvRowsText(rows) {
    var safeRows = Array.isArray(rows) ? rows.slice(0, 20000) : [];
    return '\uFEFF' + safeRows.map(function (row) {
        return (Array.isArray(row) ? row.slice(0, 100) : [row]).map(csvCell).join(',');
    }).join('\r\n');
}

function downloadCsv(filename, rows) {
    var url = null;
    var a = null;
    var stage = 'csvRowsText';
    try {
        var text = csvRowsText(rows);
        stage = 'Blob';
        var blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
        stage = 'createObjectURL';
        url = URL.createObjectURL(blob);
        stage = 'anchor';
        a = document.createElement('a');
        a.href = url;
        a.download = sanitizeDownloadFilename(filename);
        a.rel = 'noopener';
        a.style.display = 'none';
        document.body.appendChild(a);
        stage = 'click';
        a.click();
    } catch (e) {
        var firstStage = stage;
        if (a) a.remove();
        if (url) URL.revokeObjectURL(url);
        console.error('CSV download failed [' + firstStage + ']', e);
        try {
            stage = 'fallback:csvRowsText';
            var text2 = wellFormedText(csvRowsText(rows));
            stage = 'fallback:encodeURIComponent';
            var encoded = encodeURIComponent(text2);
            stage = 'fallback:anchor';
            var a2 = document.createElement('a');
            a2.href = 'data:text/csv;charset=utf-8,' + encoded;
            a2.download = sanitizeDownloadFilename(filename);
            document.body.appendChild(a2);
            stage = 'fallback:click';
            a2.click();
            a2.remove();
            return true;
        } catch (e2) {
            csvErrorDialog(stage + '（初回失敗: ' + firstStage + ' / '
                + ((e && e.name) || 'Error') + ': ' + ((e && e.message) || e) + '）', e2);
            return false;
        }
    }
    setTimeout(function () {
        if (a) a.remove();
        if (url) URL.revokeObjectURL(url);
    }, 60000);
    return true;
}

function downloadStudentCsv(stats) {
    try { downloadStudentCsvInner(stats || {}); } catch (e) {
        csvErrorDialog('downloadStudentCsvInner（生徒別CSV行生成）', e);
    }
}

function downloadStudentCsvInner(stats) {
    if (!cbtAnalysis || cbtAnalysis.truncated) { showDialog('データが上限を超え一部が欠けているため、CSVを出力できません。管理者に連絡してください。'); return; }
    var exam = cbtAnalysis.exam || {};
    var rows = [['氏名', 'クラス', '出席番号', '状態', '点数', '満点', '提出時刻', '所要時間（分）', '離脱回数', '受験回数']];
    var roster = Array.isArray(cbtAnalysis.roster) ? cbtAnalysis.roster : [];
    var attempts = Array.isArray(cbtAnalysis.attempts) ? cbtAnalysis.attempts : [];
    var scores = cbtAnalysis.scores || {};
    var rosterById = {};
    roster.forEach(function (s) { if (s && s.id) rosterById[s.id] = s; });
    var uids = {};
    roster.forEach(function (s) { if (s && s.id) uids[s.id] = true; });
    var attemptsByUid = {};
    attempts.forEach(function (a) {
        if (a && a.studentUid) {
            uids[a.studentUid] = true;
            (attemptsByUid[a.studentUid] = attemptsByUid[a.studentUid] || []).push(a);
        }
    });
    Object.keys(uids).forEach(function (uid) {
        var student = rosterById[uid] || {};
        var attempt = (stats.byUid || {})[uid] || null;
        var myAttempts = attemptsByUid[uid] || [];
        var score = scores[uid];
        var duration = '';
        if (attempt && tsMs(attempt.startedAt) && tsMs(attempt.submittedAt)) {
            duration = Math.round((tsMs(attempt.submittedAt) - tsMs(attempt.startedAt)) / 60000);
        }
        rows.push([
            student.name || (attempt && attempt.studentName) || '',
            className(student.rosterClassId || (attempt && attempt.classId) || ''),
            student.attendanceNumber || '',
            attemptStateLabel(myAttempts).label,
            score ? score.score : '',
            exam.totalPoints || '',
            attempt ? fmtDateTimeFull(tsMs(attempt.submittedAt)) : '',
            duration,
            attempt ? (Array.isArray(attempt.leaveEvents) ? attempt.leaveEvents.length : 0) : '',
            myAttempts.length
        ]);
    });
    downloadCsv('cbt-students-' + (exam.title || 'exam') + '.csv', rows);
}

function downloadQuestionCsv(stats) {
    try { downloadQuestionCsvInner(stats || {}); } catch (e) {
        csvErrorDialog('downloadQuestionCsvInner（設問別CSV行生成）', e);
    }
}

function downloadQuestionCsvInner(stats) {
    if (!cbtAnalysis || cbtAnalysis.truncated) { showDialog('データが上限を超え一部が欠けているため、CSVを出力できません。管理者に連絡してください。'); return; }
    var exam = cbtAnalysis.exam || {};
    var rows = [['問題番号', '問題文', '形式', '配点', '回答者数', '正答率（満点・%）', '平均得点', '選択肢分布']];
    (Array.isArray(stats.perQuestion) ? stats.perQuestion : []).forEach(function (pq, qi) {
        pq = pq || {};
        pq.question = pq.question || {};
        pq.choiceCounts = Array.isArray(pq.choiceCounts) ? pq.choiceCounts : [];
        var distText = '';
        if (pq.question.type === 'single' || pq.question.type === 'multi') {
            var correct = ((cbtAnalysis.key || {}).answers || {})[pq.question.qid];
            distText = pq.choiceCounts.map(function (count, ci) {
                var isCorrect = pq.question.type === 'single'
                    ? correct === ci
                    : (Array.isArray(correct) && correct.indexOf(ci) !== -1);
                return (ci + 1) + '.' + ((pq.question.choices || [])[ci] || '')
                    + ': ' + count + '人' + (isCorrect ? '（正解）' : '');
            }).join(' / ');
        }
        rows.push([
            qi + 1,
            pq.question.text || '',
            labelOf(TYPE_LABELS, pq.question.type) || '形式不明',
            pq.question.points,
            pq.answered,
            pq.correctRate === null ? '' : Math.round(pq.correctRate * 100),
            pq.avgScore === null ? '' : Math.round(pq.avgScore * 100) / 100,
            distText
        ]);
    });
    downloadCsv('cbt-questions-' + (exam.title || 'exam') + '.csv', rows);
}

document.getElementById('cbt-student-reload-btn').addEventListener('click', function () { loadStudentList(); });

async function loadStudentList() {
    var wrap = document.getElementById('cbt-student-list');
    try {
        var results = await Promise.all([
            CbtApi.listExams(cbtProfile),
            CbtApi.getMyAttempts(cbtProfile, null)
        ]);
        cbtExams = results[0];
        cbtMyAttempts = results[1];
    } catch (e) {
        wrap.innerHTML = '';
        wrap.appendChild(el('p', 'text-red-500 text-sm', loadErrorText('試験一覧の読み込み', e)));
        wrap.appendChild(btn('再読み込み', 'gb-btn gb-btn-sm', loadStudentList));
        return;
    }
    renderStudentList();
}

function myAttemptsFor(examId) {
    return cbtMyAttempts.filter(function (a) { return a.examId === examId; });
}

function studentExamState(exam) {
    var mine = myAttemptsFor(exam.id);
    var inProgress = mine.filter(function (a) { return a.status === 'in_progress'; })[0];
    var finished = mine.filter(function (a) {
        return a.status === 'submitted' || a.status === 'expired';
    });
    var now = Date.now();
    var starts = tsMs(exam.startsAt);
    var ends = tsMs(exam.endsAt);
    var visible = CbtApi.isResultsVisible(exam, now);
    if (inProgress) return { kind: 'in_progress', label: '受験中', attempt: inProgress, finished: finished, visible: visible };
    if (exam.status === 'open' && (starts === null || now >= starts) && (ends === null || now <= ends)
        && (exam.maxAttempts === 0 || finished.length < exam.maxAttempts)) {
        return { kind: finished.length ? 'retake' : 'available', label: finished.length ? '再受験できます' : '受験できます', finished: finished, visible: visible };
    }
    if (finished.length && visible) return { kind: 'result', label: '結果公開済み', finished: finished };
    if (finished.length) return { kind: 'done', label: '受験済み（結果は公開後）', finished: finished };
    if (exam.status === 'open' && starts !== null && now < starts) {
        return { kind: 'upcoming', label: '開始前', finished: finished };
    }
    return { kind: 'closed', label: '受付終了（未受験）', finished: finished };
}

function renderStudentList() {
    var wrap = document.getElementById('cbt-student-list');
    wrap.innerHTML = '';
    if (!cbtExams.length) {
        wrap.appendChild(el('p', 'text-gray-400 text-sm', '試験はまだありません。'));
        return;
    }
    var order = { in_progress: 0, available: 1, retake: 1, upcoming: 2, result: 3, done: 4, closed: 5 };
    var sorted = cbtExams.slice().sort(function (a, b) {
        var ka = order[studentExamState(a).kind];
        var kb = order[studentExamState(b).kind];
        if (ka !== kb) return ka - kb;
        return (tsMs(a.startsAt) || 0) - (tsMs(b.startsAt) || 0);
    });
    sorted.forEach(function (exam) {
        var state = studentExamState(exam);
        var card = el('div', 'border border-gray-200 rounded-lg p-3 flex flex-wrap items-center gap-2');
        card.appendChild(el('span', 'font-bold text-gray-800', exam.title || '(タイトルなし)'));
        card.appendChild(el('span', 'cbt-badge cbt-badge-info', labelOf(MODE_LABELS, exam.mode)));
        var badgeCls = state.kind === 'available' || state.kind === 'retake' ? 'cbt-badge cbt-badge-open'
            : state.kind === 'in_progress' ? 'cbt-badge cbt-badge-warn'
            : state.kind === 'result' ? 'cbt-badge cbt-badge-published'
            : state.kind === 'done' ? 'cbt-badge cbt-badge-done'
            : 'cbt-badge cbt-badge-draft';
        card.appendChild(el('span', badgeCls, state.label));
        var meta = el('span', 'text-xs text-gray-500');
        meta.textContent = (exam.questionCount || 0) + '問 ' + (exam.totalPoints || 0) + '点'
            + ' ・ ' + fmtDateTime(tsMs(exam.startsAt)) + ' 〜 ' + fmtDateTime(tsMs(exam.endsAt))
            + (exam.durationMin ? ' ・ 制限' + exam.durationMin + '分' : ' ・ 制限なし');
        card.appendChild(meta);
        card.appendChild(el('span', 'flex-grow'));
        if (state.kind === 'in_progress') {
            card.appendChild(btn('続きから受験する', 'bg-amber-500 text-white px-4 py-2 rounded text-sm hover:bg-amber-600',
                function () { openPrestart(exam); }, '受験中の試験に戻ります。残り時間は開始時刻から計算されます'));
        } else if (state.kind === 'available' || state.kind === 'retake') {
            card.appendChild(btn('受験する', 'bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700',
                function () { openPrestart(exam); }, '開始前の確認画面を開きます（まだ開始されません）'));
            if (state.kind === 'retake' && state.visible) {
                card.appendChild(btn('結果・振り返り', 'gb-btn gb-btn-sm', function () { openResult(exam); },
                    '前回までの点数と自分の回答を見ます'));
            }
        } else if (state.kind === 'result') {
            card.appendChild(btn('結果・振り返り', 'gb-btn gb-btn-sm', function () { openResult(exam); },
                '点数と自分の回答（設定により正解・解説）を見ます'));
        } else if (state.kind === 'done') {
            card.appendChild(el('span', 'text-xs text-gray-400',
                exam.publishMode === 'scheduled'
                    ? fmtDateTimeFull(tsMs(exam.publishAt)) + ' に結果が公開されます'
                    : '結果は先生の公開後に見られます'));
        } else if (state.kind === 'upcoming') {
            card.appendChild(el('span', 'text-xs text-gray-400', fmtDateTimeFull(tsMs(exam.startsAt)) + ' から受験できます'));
        }
        wrap.appendChild(card);
    });
}

function openPrestart(exam) {
    hideSections(['cbt-take', 'cbt-result']);
    document.getElementById('cbt-student-list-section').classList.add('hidden');
    var section = document.getElementById('cbt-prestart');
    section.innerHTML = '';
    var state = studentExamState(exam);
    section.appendChild(sectionHead('受験の確認', function () {
        hideSections(['cbt-prestart']);
        document.getElementById('cbt-student-list-section').classList.remove('hidden');
        renderStudentList();
    }));
    section.appendChild(el('p', 'text-xl font-bold text-gray-800 mb-1', exam.title || '(タイトルなし)'));
    if (exam.description) section.appendChild(el('p', 'text-sm text-gray-600 mb-3', exam.description));
    var table = el('table', 'cbt-table mb-4');
    var tbody = el('tbody', '');
    (verifiedScopeLabel(exam) ? [['配信範囲', verifiedScopeLabel(exam)]] : []).concat([
        ['モード', labelOf(MODE_LABELS, exam.mode) || 'モード不明'],
        ['問題数・配点', (exam.questionCount || 0) + '問 ・ ' + (exam.totalPoints || 0) + '点'],
        ['実施期間', fmtDateTimeFull(tsMs(exam.startsAt)) + ' 〜 ' + fmtDateTimeFull(tsMs(exam.endsAt))],
        ['制限時間', exam.durationMin ? exam.durationMin + '分（時間切れで自動提出されます）' : '制限なし'],
        ['受験回数', exam.maxAttempts === 0
            ? '無制限（受験済み ' + state.finished.length + '回）'
            : exam.maxAttempts + '回まで（受験済み ' + state.finished.length + '回）'],
        ['結果公開', labelOf(PUBLISH_LABELS, exam.publishMode) || '不明']
    ]).forEach(function (pair) {
        var tr = el('tr', '');
        tr.appendChild(el('th', '', pair[0]));
        tr.appendChild(el('td', '', pair[1]));
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    section.appendChild(table);
    section.appendChild(el('p', 'cbt-warn-box',
        '開始すると制限時間のカウントが始まります。受験中にタブを切り替えたり画面を離れたりすると、その回数と時刻が記録され先生に表示されます。回答は自動保存されるので、再読み込みしても続きから受験できます。'));
    if (state.kind === 'in_progress') {
        section.appendChild(el('p', 'cbt-info-box', 'この試験は受験中です。「続きから受験する」で戻れます。残り時間は最初の開始時刻から計算されます。'));
    }
    var actions = el('div', 'flex flex-wrap gap-2');
    var startBtn = btn(state.kind === 'in_progress' ? '続きから受験する' : '受験を開始する',
        'bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700', function () {
            startTaking(exam, startBtn);
        }, '受験を開始します。制限時間のカウントが始まります');
    actions.appendChild(startBtn);
    actions.appendChild(btn('試験一覧に戻る', 'bg-gray-300 px-4 py-2 rounded text-sm', function () {
        hideSections(['cbt-prestart']);
        document.getElementById('cbt-student-list-section').classList.remove('hidden');
        renderStudentList();
    }));
    section.appendChild(actions);
    showSection('cbt-prestart');
}

function answerDraftKey(attemptId) {
    return 'gtdraft:cbt-answer:' + cbtUser.uid + ':' + attemptId;
}

async function startTaking(exam, button) {
    if (!beginBusy('start:' + exam.id, button)) return;
    try {
        var attempt = await CbtApi.startAttempt(cbtProfile, exam);
        var freshExam = attempt.exam || exam;
        var serverNow = await serverNowEstimate();
        var local = readLocal(answerDraftKey(attempt.id));
        var answers = Object.assign({}, attempt.answers || {});
        var marked = [];
        var leaveEvents = (attempt.leaveEvents || []).slice();
        if (local) {
            if (local.answers) Object.assign(answers, local.answers);
            if (Array.isArray(local.marked)) marked = local.marked;
            if (Array.isArray(local.leaveEvents) && local.leaveEvents.length > leaveEvents.length) {
                leaveEvents = local.leaveEvents;
            }
        }
        cbtTaking = {
            exam: freshExam,
            attempt: attempt,
            answers: answers,
            marked: marked,
            leaveEvents: leaveEvents,
            index: 0,
            serverOffset: serverNow - Date.now(),
            dirty: false,
            submitting: false,
            lastBlurAt: 0,
            timerId: null,
            saveTimerId: null
        };
        hideSections(['cbt-prestart', 'cbt-result']);
        document.getElementById('cbt-student-list-section').classList.add('hidden');
        renderTake();
        showSection('cbt-take');
        startTakeTimers();

        if (remainingMs() !== null && remainingMs() <= 0) {
            await showDialog('制限時間が過ぎているため、保存されていた回答で自動提出します。');
            submitTaking(true);
        }
    } catch (e) {
        await showError('受験開始', e);
        await loadStudentList();
    } finally {
        endBusy('start:' + exam.id, button);
    }
}

function orderedQuestions() {
    var exam = cbtTaking.exam;
    var byQid = {};
    (exam.questions || []).forEach(function (q) { byQid[q.qid] = q; });
    var order = (cbtTaking.attempt.questionOrder && cbtTaking.attempt.questionOrder.length)
        ? cbtTaking.attempt.questionOrder
        : (exam.questions || []).map(function (q) { return q.qid; });
    return order.map(function (qid) { return byQid[qid]; }).filter(Boolean);
}

function isAnswered(q) {
    var v = cbtTaking.answers[q.qid];
    if (v === null || v === undefined || v === '') return false;
    if (Array.isArray(v)) return v.length > 0;
    return true;
}

function remainingMs() {
    if (!cbtTaking) return null;
    var deadline = tsMs(cbtTaking.attempt.deadlineAt);
    if (deadline === null) return null;
    return deadline - (Date.now() + cbtTaking.serverOffset);
}

function renderTake() {
    var section = document.getElementById('cbt-take');
    section.innerHTML = '';
    var exam = cbtTaking.exam;
    var head = el('div', 'flex flex-wrap items-center gap-3 mb-2');
    head.appendChild(el('h3', 'font-bold text-lg text-gray-700', exam.title || ''));
    head.appendChild(el('span', 'flex-grow'));
    var timer = el('span', 'cbt-timer');
    timer.id = 'cbt-take-timer';
    head.appendChild(timer);
    section.appendChild(head);
    var progress = el('p', 'text-sm text-gray-600 mb-1');
    progress.id = 'cbt-take-progress';
    section.appendChild(progress);
    var saveNote = el('p', 'text-xs text-gray-400 mb-3');
    saveNote.id = 'cbt-take-savenote';
    saveNote.textContent = '回答はこの端末に暗号化して自動保存され、2分ごとと画面を離れる時にサーバーへも保存されます。';
    section.appendChild(saveNote);

    var nav = el('div', 'cbt-nav-grid mb-4');
    nav.id = 'cbt-take-nav';
    section.appendChild(nav);
    section.appendChild(el('p', 'text-xs text-gray-400 mb-4',
        '番号ボタンで問題を移動できます。青い番号は回答済み、下に黄色い線がある番号は見直しマーク付きです。'));

    var body = el('div', '');
    body.id = 'cbt-take-body';
    section.appendChild(body);

    var actions = el('div', 'flex flex-wrap gap-2 mt-6');
    actions.appendChild(btn('前へ', 'gb-btn', function () { moveTake(-1); }, '前の問題へ移動します'));
    actions.appendChild(btn('次へ', 'gb-btn', function () { moveTake(1); }, '次の問題へ移動します'));
    var markBtn = btn('', 'gb-btn', function () { toggleMark(); }, 'この問題に見直しマークを付け外しします');
    markBtn.id = 'cbt-take-mark-btn';
    actions.appendChild(markBtn);
    actions.appendChild(el('span', 'flex-grow'));
    var submitBtn = btn('提出する', 'bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700', function () {
        confirmSubmit(submitBtn);
    }, '回答を提出します。提出後は変更できません');
    actions.appendChild(submitBtn);
    section.appendChild(actions);
    section.appendChild(el('p', 'text-xs text-gray-400 mt-3',
        '提出は1回だけです（再受験が許可された試験では、提出後に新しい受験を開始できます）。'));
    renderTakeQuestion();
    updateTakeTimer();
}

function renderTakeQuestion() {
    var questions = orderedQuestions();
    var q = questions[cbtTaking.index];
    var body = document.getElementById('cbt-take-body');
    var nav = document.getElementById('cbt-take-nav');
    if (!body || !q) return;

    nav.innerHTML = '';
    questions.forEach(function (qq, i) {
        var label = String(i + 1) + (isAnswered(qq) ? ' ✓' : '');
        var b = btn(label, 'cbt-nav-btn', function () {
            cbtTaking.index = i;
            renderTakeQuestion();
        }, '問題' + (i + 1) + 'へ移動' + (isAnswered(qq) ? '（回答済み）' : '（未回答）')
            + (cbtTaking.marked.indexOf(qq.qid) !== -1 ? '（見直しマーク）' : ''));
        if (isAnswered(qq)) b.classList.add('cbt-nav-answered');
        if (cbtTaking.marked.indexOf(qq.qid) !== -1) b.classList.add('cbt-nav-marked');
        if (i === cbtTaking.index) b.classList.add('cbt-nav-current');
        nav.appendChild(b);
    });
    var answeredCount = questions.filter(isAnswered).length;
    var progress = document.getElementById('cbt-take-progress');
    if (progress) {
        progress.textContent = '回答済み ' + answeredCount + ' / ' + questions.length + '問'
            + (answeredCount < questions.length ? '（未回答 ' + (questions.length - answeredCount) + '問）' : '（全問回答済み）');
    }
    var markBtn = document.getElementById('cbt-take-mark-btn');
    if (markBtn) {
        markBtn.textContent = cbtTaking.marked.indexOf(q.qid) !== -1
            ? '見直しマークを外す' : '見直しマークを付ける';
    }

    body.innerHTML = '';
    var card = el('div', 'border border-gray-200 rounded-lg p-4 bg-gray-50');
    card.appendChild(el('p', 'font-bold text-gray-800 mb-3',
        '問題 ' + (cbtTaking.index + 1) + ' / ' + questions.length
        + '（' + (labelOf(TYPE_LABELS, q.type) || '形式不明') + '・' + q.points + '点）'));
    var text = el('p', 'text-gray-800 mb-4');
    text.style.whiteSpace = 'pre-wrap';
    text.textContent = q.text || '';
    card.appendChild(text);

    if (q.type === 'single' || q.type === 'multi') {
        var order = (cbtTaking.attempt.choiceOrder && cbtTaking.attempt.choiceOrder[q.qid])
            || (q.choices || []).map(function (_, i) { return i; });
        order.forEach(function (choiceIndex, displayIndex) {
            var label = el('label', 'cbt-choice-row');
            var input = el('input', '');
            input.type = q.type === 'single' ? 'radio' : 'checkbox';
            input.name = 'cbt-take-' + q.qid;
            input.value = String(choiceIndex);
            input.checked = q.type === 'single'
                ? cbtTaking.answers[q.qid] === choiceIndex
                : (Array.isArray(cbtTaking.answers[q.qid])
                    && cbtTaking.answers[q.qid].indexOf(choiceIndex) !== -1);
            input.addEventListener('change', function () {
                if (q.type === 'single') {
                    cbtTaking.answers[q.qid] = choiceIndex;
                } else {
                    var arr = Array.isArray(cbtTaking.answers[q.qid])
                        ? cbtTaking.answers[q.qid].slice() : [];
                    if (input.checked) { if (arr.indexOf(choiceIndex) === -1) arr.push(choiceIndex); }
                    else arr = arr.filter(function (v) { return v !== choiceIndex; });
                    arr.sort(function (a, b) { return a - b; });
                    cbtTaking.answers[q.qid] = arr;
                }
                onAnswerChanged();
            });
            label.appendChild(input);
            label.appendChild(el('span', '', (displayIndex + 1) + '. ' + ((q.choices || [])[choiceIndex] || '')));
            card.appendChild(label);
        });
        if (q.type === 'multi') {
            card.appendChild(el('p', 'text-xs text-gray-400 mt-2', '当てはまるものをすべて選んでください。'));
        }
    } else if (q.type === 'short') {
        var input2 = el('input', 'cbt-input');
        input2.type = 'text';
        input2.maxLength = 500;
        input2.placeholder = '答えを入力';
        input2.value = cbtTaking.answers[q.qid] || '';
        input2.addEventListener('input', function () {
            cbtTaking.answers[q.qid] = input2.value;
            onAnswerChanged(false);
        });
        card.appendChild(input2);
    } else if (q.type === 'number') {
        var input3 = el('input', 'cbt-input');
        input3.type = 'text';
        input3.inputMode = 'decimal';
        input3.maxLength = 50;
        input3.placeholder = '数値を入力（例: 3.14）';
        input3.value = (cbtTaking.answers[q.qid] === undefined || cbtTaking.answers[q.qid] === null)
            ? '' : String(cbtTaking.answers[q.qid]);
        input3.style.maxWidth = '16rem';
        input3.addEventListener('input', function () {
            cbtTaking.answers[q.qid] = input3.value;
            onAnswerChanged(false);
        });
        card.appendChild(input3);
    } else if (q.type === 'essay') {
        var area = el('textarea', 'cbt-textarea');
        area.rows = 8;
        area.maxLength = 5000;
        area.placeholder = '考えを文章で入力してください';
        area.value = cbtTaking.answers[q.qid] || '';
        area.addEventListener('input', function () {
            cbtTaking.answers[q.qid] = area.value;
            onAnswerChanged(false);
        });
        card.appendChild(area);
        var count = el('p', 'text-xs text-gray-400 mt-1', (area.value.length) + ' / 5000字');
        area.addEventListener('input', function () { count.textContent = area.value.length + ' / 5000字'; });
        card.appendChild(count);
    }
    body.appendChild(card);
}

function onAnswerChanged(rerender) {
    cbtTaking.dirty = true;
    writeLocal(answerDraftKey(cbtTaking.attempt.id), {
        answers: cbtTaking.answers,
        marked: cbtTaking.marked,
        leaveEvents: cbtTaking.leaveEvents,
        savedAt: Date.now()
    });
    if (rerender !== false) renderTakeQuestion();
    else {

        var questions = orderedQuestions();
        var answeredCount = questions.filter(isAnswered).length;
        var progress = document.getElementById('cbt-take-progress');
        if (progress) {
            progress.textContent = '回答済み ' + answeredCount + ' / ' + questions.length + '問'
                + (answeredCount < questions.length ? '（未回答 ' + (questions.length - answeredCount) + '問）' : '（全問回答済み）');
        }
    }
}

function moveTake(delta) {
    var questions = orderedQuestions();
    var next = cbtTaking.index + delta;
    if (next < 0 || next >= questions.length) return;
    cbtTaking.index = next;
    renderTakeQuestion();
}

function toggleMark() {
    var q = orderedQuestions()[cbtTaking.index];
    if (!q) return;
    var idx = cbtTaking.marked.indexOf(q.qid);
    if (idx === -1) cbtTaking.marked.push(q.qid);
    else cbtTaking.marked.splice(idx, 1);
    onAnswerChanged();
}

function updateTakeTimer() {
    var timer = document.getElementById('cbt-take-timer');
    if (!timer || !cbtTaking) return;
    var remain = remainingMs();
    if (remain === null) {
        timer.textContent = '制限時間なし';
        return;
    }
    if (remain < 0) remain = 0;
    var totalSec = Math.floor(remain / 1000);
    var h = Math.floor(totalSec / 3600);
    var m = Math.floor((totalSec % 3600) / 60);
    var s = totalSec % 60;
    var pad = function (n) { return String(n).padStart(2, '0'); };
    timer.textContent = '残り ' + (h > 0 ? h + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s));
    timer.classList.toggle('cbt-timer-danger', remain < 60000);
    timer.classList.toggle('cbt-timer-warn', remain >= 60000 && remain < 300000);
}

function startTakeTimers() {
    stopTakeTimers();
    cbtTaking.timerId = setInterval(function () {
        if (!cbtTaking || cbtTaking.submitting) return;
        updateTakeTimer();
        var remain = remainingMs();
        if (remain !== null && remain <= 0 && !cbtTaking.autoSubmitFailed) {
            submitTaking(true);
        }
    }, 1000);

    cbtTaking.saveTimerId = setInterval(function () {
        if (!cbtTaking || cbtTaking.submitting || !cbtTaking.dirty) return;
        saveDraftToServer();
    }, 120000);
}

function stopTakeTimers() {
    if (!cbtTaking) return;
    if (cbtTaking.timerId) clearInterval(cbtTaking.timerId);
    if (cbtTaking.saveTimerId) clearInterval(cbtTaking.saveTimerId);
    cbtTaking.timerId = null;
    cbtTaking.saveTimerId = null;
}

async function saveDraftToServer() {
    if (!cbtTaking) return;
    var attemptId = cbtTaking.attempt.id;
    try {
        await CbtApi.saveAttemptDraft(attemptId, cbtTaking.answers, cbtTaking.leaveEvents);
        if (cbtTaking && cbtTaking.attempt.id === attemptId) {
            cbtTaking.dirty = false;
            var note = document.getElementById('cbt-take-savenote');
            if (note) note.textContent = '回答をサーバーに保存しました（' + fmtDateTime(Date.now()) + '）。';
        }
    } catch (e) {
        console.warn('下書き保存に失敗しました', e);
        var note2 = document.getElementById('cbt-take-savenote');
        if (note2) note2.textContent = 'サーバーへの保存に失敗しました。回答はこの端末に保持されています。通信を確認してください。';
    }
}

function recordLeave(type) {
    if (!cbtTaking || cbtTaking.submitting) return;
    var now = Date.now() + cbtTaking.serverOffset;
    var last = cbtTaking.leaveEvents[cbtTaking.leaveEvents.length - 1];
    if (last && now - last.at < 3000) return;
    if (cbtTaking.leaveEvents.length >= 50) return;
    cbtTaking.leaveEvents.push({ type: type, at: now });
    cbtTaking.dirty = true;
    writeLocal(answerDraftKey(cbtTaking.attempt.id), {
        answers: cbtTaking.answers,
        marked: cbtTaking.marked,
        leaveEvents: cbtTaking.leaveEvents,
        savedAt: Date.now()
    });
}
document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden' && cbtTaking && !cbtTaking.submitting) {
        recordLeave('hidden');
        saveDraftToServer();
    }
});
window.addEventListener('blur', function () {
    if (!cbtTaking || cbtTaking.submitting) return;
    if (document.visibilityState === 'hidden') return;
    var now = Date.now();
    if (now - cbtTaking.lastBlurAt < 5000) return;
    cbtTaking.lastBlurAt = now;
    recordLeave('blur');
});
window.addEventListener('beforeunload', function (e) {
    if (cbtTaking && !cbtTaking.submitting) {
        e.preventDefault();
        e.returnValue = '';
    }
});

async function confirmSubmit(button) {
    if (!cbtTaking) return;
    var questions = orderedQuestions();
    var unanswered = questions
        .map(function (q, i) { return isAnswered(q) ? null : i + 1; })
        .filter(Boolean);
    var markedCount = cbtTaking.marked.length;
    var msg = '回答を提出しますか？提出後は変更できません。';
    if (unanswered.length) msg += '\n未回答の問題: ' + unanswered.join('、') + '（未回答のまま提出できます）';
    if (markedCount) msg += '\n見直しマークが ' + markedCount + '問 付いています。';
    if (!await showConfirm(msg)) return;
    submitTaking(false, button);
}

async function submitTaking(expired, button) {
    if (!cbtTaking || cbtTaking.submitting) return;
    cbtTaking.submitting = true;
    if (button) button.disabled = true;
    var exam = cbtTaking.exam;
    var attemptId = cbtTaking.attempt.id;
    try {
        await CbtApi.submitAttempt(attemptId, cbtTaking.answers, cbtTaking.leaveEvents, expired);
        stopTakeTimers();
        removeLocal(answerDraftKey(attemptId));
        cbtTaking = null;
        hideSections(['cbt-take', 'cbt-prestart']);
        document.getElementById('cbt-student-list-section').classList.remove('hidden');
        await loadStudentList();
        await showDialog(expired
            ? '制限時間が過ぎたため、自動提出しました。'
            : '回答を提出しました。おつかれさまでした。');
        if (CbtApi.isResultsVisible(exam)) {
            openResult(exam);
        }
    } catch (e) {
        if (cbtTaking) {
            cbtTaking.submitting = false;
            if (expired) cbtTaking.autoSubmitFailed = true;
        }
        if (button) button.disabled = false;
        await showDialog('提出できませんでした。回答はこの端末に暗号化して保持されています。通信環境を確認して、もう一度「提出する」を押してください。締切を過ぎている場合は先生に相談してください。');
    }
}

async function openResult(exam) {
    hideSections(['cbt-prestart', 'cbt-take']);
    document.getElementById('cbt-student-list-section').classList.add('hidden');
    var section = document.getElementById('cbt-result');
    section.innerHTML = '';
    section.appendChild(el('p', 'text-gray-400 text-sm', '読み込み中...'));
    showSection('cbt-result');
    try {
        var result = await CbtApi.getResult(cbtProfile, exam);
        renderResult(result);
    } catch (e) {
        section.innerHTML = '';
        section.appendChild(el('p', 'text-red-500 text-sm', loadErrorText('読み込み', e)));
        await showError('結果の読み込み', e);
    }
}

function renderResult(result) {
    var section = document.getElementById('cbt-result');
    section.innerHTML = '';
    var exam = result.exam;
    section.appendChild(sectionHead('結果・振り返り: ' + (exam.title || ''), function () {
        hideSections(['cbt-result']);
        document.getElementById('cbt-student-list-section').classList.remove('hidden');
        loadStudentList();
    }));
    if (!result.attempt) {
        section.appendChild(el('p', 'text-sm text-gray-500', 'この試験の受験記録がありません。'));
        return;
    }
    if (!result.visible) {
        section.appendChild(el('p', 'cbt-info-box',
            exam.publishMode === 'scheduled'
                ? fmtDateTimeFull(tsMs(exam.publishAt)) + ' に結果が公開されます。'
                : '結果はまだ公開されていません。先生が公開すると点数を見られます。'));
        return;
    }
    if (!result.score) {
        section.appendChild(el('p', 'cbt-info-box',
            '結果は公開されていますが、あなたの採点がまだ終わっていません。先生の採点後に点数が表示されます。'));
    } else {
        var score = result.score;

        var seenKey = 'gtdraft:cbt-seen-score:' + cbtUser.uid + ':' + exam.id;
        var seen = readLocal(seenKey);
        var gradedMs = tsMs(score.updatedAt) || tsMs(score.gradedAt);
        if (seen && seen.gradedMs && gradedMs && gradedMs > seen.gradedMs && seen.score !== score.score) {
            section.appendChild(el('p', 'cbt-warn-box', '点数が更新されました（再採点が行われました）。'));
        }
        writeLocal(seenKey, { gradedMs: gradedMs, score: score.score });
        var scoreLine = el('p', 'text-lg font-bold text-indigo-700 mb-1',
            'あなたの点数: ' + score.score + ' / ' + score.maxScore + '点');
        section.appendChild(scoreLine);
        if (result.scoreVerification === 'verified') {
            section.appendChild(el('p', 'text-xs text-gray-400 mb-1',
                '点数は採点記録と照合済みです。'));
        } else if (result.scoreVerification === 'mismatch') {
            section.appendChild(el('p', 'cbt-warn-box',
                '点数の照合に失敗しました。表示されている点数が採点記録と一致しない可能性があります。先生に連絡してください。'));
        }
        if (score.status === 'manual_pending') {
            section.appendChild(el('p', 'text-sm text-amber-700 mb-3',
                '記述問題の採点がまだ終わっていません。点数は暫定です。'));
        }
    }
    var showAnswers = !!result.publishedAnswers;
    if (exam.showAnswers && !showAnswers) {
        section.appendChild(el('p', 'text-sm text-gray-400 mb-3',
            '正解・解説はまだ公開されていません（点数だけ表示しています）。'));
    }
    var questions = Array.isArray(exam.questions) ? exam.questions : [];
    var order = (result.attempt.questionOrder && result.attempt.questionOrder.length)
        ? result.attempt.questionOrder : questions.map(function (q) { return q.qid; });
    var byQid = {};
    questions.forEach(function (q) { byQid[q.qid] = q; });
    order.forEach(function (qid, i) {
        var q = byQid[qid];
        if (!q) return;
        var block = el('div', 'border border-gray-200 rounded-lg p-3 bg-gray-50 mb-3');
        var myAnswer = result.attempt.answers ? result.attempt.answers[qid] : null;
        var correctAnswer = showAnswers ? result.publishedAnswers[qid] : undefined;
        var perQ = result.score && result.score.perQuestion
            ? result.score.perQuestion[qid] : undefined;
        var mark = '';
        if (typeof perQ === 'number') {
            mark = perQ >= q.points ? ' （○）' : perQ > 0 ? ' （△ 部分点）' : ' （×）';
        }
        var title = el('p', 'font-bold text-sm text-gray-800 mb-2');
        title.style.whiteSpace = 'pre-wrap';
        title.textContent = '問題 ' + (i + 1) + '（' + (labelOf(TYPE_LABELS, q.type) || '形式不明') + '・' + q.points + '点）: '
            + (q.text || '') + mark
            + (typeof perQ === 'number' ? ' — ' + perQ + '点' : '');
        block.appendChild(title);
        if (q.type === 'single' || q.type === 'multi') {
            var choiceOrder = (result.attempt.choiceOrder && result.attempt.choiceOrder[qid])
                || (q.choices || []).map(function (_, ci) { return ci; });
            choiceOrder.forEach(function (choiceIndex, displayIndex) {
                var line = el('div', 'text-sm px-2 py-1 rounded');
                var suffix = '';
                var isCorrectChoice = showAnswers && (q.type === 'single'
                    ? correctAnswer === choiceIndex
                    : (Array.isArray(correctAnswer) && correctAnswer.indexOf(choiceIndex) !== -1));
                var isMine = q.type === 'single'
                    ? myAnswer === choiceIndex
                    : (Array.isArray(myAnswer) && myAnswer.indexOf(choiceIndex) !== -1);
                if (isCorrectChoice) { line.classList.add('cbt-choice-correct'); suffix += ' ← 正解'; }
                if (isMine) {
                    if (showAnswers && !isCorrectChoice) line.classList.add('cbt-choice-mine-wrong');
                    suffix += ' ← あなたの回答';
                }
                line.textContent = (displayIndex + 1) + '. ' + ((q.choices || [])[choiceIndex] || '') + suffix;
                block.appendChild(line);
            });
            if (myAnswer === null || myAnswer === undefined
                || (Array.isArray(myAnswer) && !myAnswer.length)) {
                block.appendChild(el('p', 'text-xs text-gray-400 mt-1', '（未回答）'));
            }
        } else {
            block.appendChild(el('p', 'text-sm text-gray-700',
                'あなたの回答: ' + formatAnswerValue(q, myAnswer)));
            if (showAnswers) {
                block.appendChild(el('p', 'text-sm text-green-700',
                    '正解: ' + formatAnswerValue(q, correctAnswer)));
            }
        }
        var comment = result.score && result.score.comments
            ? result.score.comments[qid] : null;
        if (comment) {
            block.appendChild(el('p', 'text-sm text-indigo-700 mt-2', '先生のコメント: ' + comment));
        }
        var explanation = result.publishedExplanations
            ? result.publishedExplanations[qid] : null;
        if (explanation) {
            var expl = el('p', 'text-sm text-gray-600 mt-2');
            expl.style.whiteSpace = 'pre-wrap';
            expl.textContent = '解説: ' + explanation;
            block.appendChild(expl);
        }
        section.appendChild(block);
    });
}
