if (typeof window !== 'undefined' && typeof window.escapeHtml !== 'function') {
    window.escapeHtml = function (v) { if (v === null || v === undefined) return ''; return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\//g, '&#x2F;'); };
    window.sanitizeUrl = function (v) { if (v === null || v === undefined) return '#'; var u = String(v).replace(/[\u0000-\u0020\u007f]/g, ''); if (/^[\/\\]{2}/.test(u)) return '#'; return /^(https:\/\/|\/(?![\/\\])|\.\/|\.\.\/|#)/i.test(u) ? window.escapeHtml(u) : '#'; };
}

let currentUser = null;
let userData = null;
let currentAffiliations = [];
let primaryClassId = null;
let selectedMood = null;

async function withBusy(btn, busyText, fn) {
    const run = async () => {
        try { await fn(); return true; }
        catch (e) {
            console.error(e);
            await showDialog('送信に失敗しました。通信環境を確認して、もう一度お試しください。\n(' + (e && e.message ? e.message : e) + ')');
            return false;
        }
    };
    if (typeof window.gbWithBusy === 'function') return window.gbWithBusy(btn, busyText, run);
    if (!btn) return run();
    if (btn.dataset.gbBusy) return false;
    btn.dataset.gbBusy = '1';
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.innerHTML = '';
    const sp = document.createElement('span'); sp.className = 'gb-spinner'; btn.appendChild(sp);
    btn.appendChild(document.createTextNode(' ' + busyText));
    try { return await run(); } finally { delete btn.dataset.gbBusy; btn.disabled = false; btn.removeAttribute('aria-busy'); btn.innerHTML = orig; }
}

function showListError(list, msg, retryFn) {
    if (!list) return;
    list.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'text-red-500 text-sm';
    p.textContent = msg || (typeof retryFn === 'function'
        ? '読み込みに失敗しました。通信環境を確認してください。'
        : '読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。');
    list.appendChild(p);
    if (typeof retryFn === 'function') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'gb-btn gb-btn-sm';
        btn.style.marginTop = '0.5rem';
        btn.textContent = '再試行';
        btn.addEventListener('click', () => {
            list.innerHTML = '<p class="text-gray-400 text-sm">読み込み中...</p>';
            retryFn();
        });
        list.appendChild(btn);
    }
}

const todayState = { schedule: null, health: null, assign: null, talk: null, announce: null, events: null, quiz: null, survey: null, cbt: null };
let dailyRecordEnabled = null;
let currentStudentSection = 'home';
let currentLearnTab = 'apps';
let currentAnnounceTab = 'announce';
let todayAssignClassId = null;
let todayQuizClassId = null;
let todaySurveyClassId = null;
let todayCbtClassId = null;
let cbtAvailabilityPromise = null;
let cbtAvailabilityError = false;
let classDataById = {};
let gakuTalkEnabled = null;

function gbTodayScheduleEntries(classData) {
    const s = classData && classData.schedule;
    if (!s) return null;
    const day = new Date().getDay();
    let entries = null;
    if (Array.isArray(s)) {
        entries = s[day];
    } else if (typeof s === 'object') {
        const keys = [String(day),
            ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][day],
            ['日', '月', '火', '水', '木', '金', '土'][day]];
        for (const k of keys) { if (Array.isArray(s[k])) { entries = s[k]; break; } }
    }
    if (!Array.isArray(entries)) return null;
    return gbNormalizeDayEntries(entries);
}

function gbNormalizeDayEntries(entries) {
    if (!Array.isArray(entries)) return null;
    const norm = [];
    entries.forEach((e, i) => {
        if (typeof e === 'string') { if (e) norm.push({ period: i + 1, subject: e }); return; }
        if (e && typeof e === 'object') {
            const subject = e.subject || e.name || e.title || '';
            if (subject) norm.push({ period: (e.period != null ? e.period : (e.nth != null ? e.nth : i + 1)), subject: subject });
        }
    });
    norm.sort((a, b) => a.period - b.period);
    return norm.length ? norm : null;
}

function gbLocalDateStr(d) {
    const x = d || new Date();
    const m = String(x.getMonth() + 1).padStart(2, '0');
    const day = String(x.getDate()).padStart(2, '0');
    return `${x.getFullYear()}-${m}-${day}`;
}

function gbFormatDueDate(dueDate) {
    if (!dueDate) return 'なし';
    const d = new Date(dueDate);
    if (isNaN(d.getTime())) return '表示できません（先生に確認してください）';
    return d.toLocaleString('ja-JP');
}

function buildTodayRow(iconClass, opts) {
    const row = document.createElement('div');
    row.className = 'flex items-start gap-3 py-1.5 px-2 -mx-2 rounded-lg' + (opts.onClick ? ' cursor-pointer hover:bg-indigo-50' : '');
    const icon = document.createElement('span');
    icon.className = 'text-indigo-400 mt-0.5 w-5 text-center flex-none';
    icon.innerHTML = '<i class="fa-solid ' + iconClass + '"></i>';
    row.appendChild(icon);
    const body = document.createElement('div');
    body.className = 'flex-grow min-w-0';
    const main = document.createElement('div');
    main.className = opts.error ? 'text-gray-500' : 'text-gray-700';
    main.textContent = opts.text;
    body.appendChild(main);
    if (opts.subText) {
        const sub = document.createElement('div');
        sub.className = 'text-xs text-gray-400 truncate';
        sub.textContent = opts.subText;
        body.appendChild(sub);
    }
    row.appendChild(body);
    if (opts.error && opts.onRetry) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'gb-btn gb-btn-sm flex-none';
        btn.textContent = '再試行';
        btn.addEventListener('click', (ev) => { ev.stopPropagation(); opts.onRetry(); });
        row.appendChild(btn);
    }
    if (opts.onClick) {
        row.addEventListener('click', opts.onClick);
        const chev = document.createElement('span');
        chev.className = 'text-gray-300 mt-0.5 flex-none';
        chev.innerHTML = '<i class="fa-solid fa-chevron-right"></i>';
        row.appendChild(chev);
    }
    return row;
}

function renderTodayCard() {
    const card = document.getElementById('today-card');
    const rowsEl = document.getElementById('today-rows');
    if (!card || !rowsEl) return;
    const dateEl = document.getElementById('today-date');
    if (dateEl) dateEl.textContent = new Date().toLocaleDateString('ja-JP', { month: 'long', day: 'numeric', weekday: 'short' });
    rowsEl.innerHTML = '';
    let shown = 0;
    const st = todayState;

    if (st.schedule && !st.schedule.skip) {
        const text = st.schedule.entries.map(e => e.period + '限 ' + e.subject).join(' ・ ');
        rowsEl.appendChild(buildTodayRow('fa-clock', {
            text: (st.schedule.overridden ? '今日の時間割 (変更あり): ' : '今日の時間割: ') + text,
            subText: st.schedule.overridden && st.schedule.note ? 'メモ: ' + st.schedule.note : '',
            onClick: () => window.location.href='timetable.html'
        }));
        shown++;
    }
    if (dailyRecordEnabled === true && st.health && !st.health.skip) {
        if (st.health.error) {
            rowsEl.appendChild(buildTodayRow('fa-temperature-half', { text: '健康観察の提出状況を読み込めませんでした', error: true, onRetry: () => checkDailySubmission() }));
        } else if (st.health.submitted) {
            rowsEl.appendChild(buildTodayRow('fa-temperature-half', { text: '今日の健康観察は提出済みです（出せたよ）' }));
        } else {
            rowsEl.appendChild(buildTodayRow('fa-temperature-half', {
                text: '今日の健康観察がまだ出せていません（未提出）',
                subText: 'タップして、からだのようすを先生に伝えよう',
                onClick: () => { showStudentSection('attendance'); switchAttendTab('daily'); }
            }));
        }
        shown++;
    }
    if (st.assign && !st.assign.skip) {
        if (st.assign.error) {
            rowsEl.appendChild(buildTodayRow('fa-file-lines', { text: '課題の読み込みができませんでした', error: true, onRetry: () => loadTodayAssignments(true) }));
        } else if (st.assign.total > 0) {
            const sub = st.assign.items.map(i => i.title + (i.dueDate ? ' (期限: ' + gbFormatDueDate(i.dueDate) + ')' : '')).join('、') + (st.assign.more ? ' ほか' : '')
                + (st.assign.limited ? '（新しい順に ' + st.assign.checked + ' 件を確認。全 ' + st.assign.totalAssignments + ' 件）' : '');
            rowsEl.appendChild(buildTodayRow('fa-file-lines', {
                text: st.assign.limited
                    ? 'まだ出してない課題（未提出）が少なくとも ' + st.assign.total + ' 件あります'
                    : 'まだ出してない課題（未提出）が ' + st.assign.total + ' 件あります',
                subText: sub, onClick: () => showStudentSection('assignments') }));
        } else if (st.assign.limited) {
            rowsEl.appendChild(buildTodayRow('fa-file-lines', {
                text: '新しい順に ' + st.assign.checked + ' 件の課題は、全部出せています',
                subText: '課題は全 ' + st.assign.totalAssignments + ' 件あります。古い課題は課題画面で確認してください',
                onClick: () => showStudentSection('assignments') }));
        } else {
            rowsEl.appendChild(buildTodayRow('fa-file-lines', { text: 'まだ出してない課題はありません（全部出せたよ）' }));
        }
        shown++;
    }
    if (st.talk && !st.talk.skip) {
        if (st.talk.count > 0) {
            rowsEl.appendChild(buildTodayRow('fa-comments', { text: 'GAKU-Talk に未読が ' + st.talk.count + ' 件あります', onClick: () => window.open('gakutalk.html', '_blank', 'noopener,noreferrer') }));
        } else {
            rowsEl.appendChild(buildTodayRow('fa-comments', { text: 'GAKU-Talk の未読はありません' }));
        }
        shown++;
    }
    const quizCount = (st.quiz && !st.quiz.skip && !st.quiz.error) ? st.quiz.count : 0;
    const cbtCount = (st.cbt && !st.cbt.skip && !st.cbt.error) ? st.cbt.count : 0;
    const cbtError = !!(st.cbt && !st.cbt.skip && st.cbt.error);
    const cbtCountLabel = (st.cbt && st.cbt.truncated ? '少なくとも ' : '') + cbtCount;
    const cbtApproxNote = (st.cbt && st.cbt.approximate)
        ? 'インデックス作成中のため概数表示です。' : '';
    if ((st.quiz && !st.quiz.skip && st.quiz.error) || cbtError || quizCount > 0 || cbtCount > 0) {
        if (st.quiz && !st.quiz.skip && st.quiz.error) {
            rowsEl.appendChild(buildTodayRow('fa-list-check', {
                text: '小テストの読み込みができませんでした', error: true,
                subText: cbtCount > 0 ? 'GakuCabinetの未受験が ' + cbtCountLabel + ' 件あります（左のメニューの「GakuCabinet」から受けられます）'
                    : cbtError ? 'GakuCabinetの未受験件数も読み込めませんでした' : '',
                onRetry: () => { loadTodayQuiz(true); if (cbtError) loadTodayCbt(true); } }));
        } else if (cbtError && quizCount === 0) {
            rowsEl.appendChild(buildTodayRow('fa-list-check', {
                text: 'GakuCabinetの未受験件数を読み込めませんでした', error: true,
                subText: (st.cbt.indexBuilding
                    ? 'インデックス作成中のため件数を表示できません。'
                    : '通信環境を確認してください。')
                    + 'タップするとGakuCabinetを開いて直接確認できます',
                onRetry: () => loadTodayCbt(true),
                onClick: () => window.open('cbt/', '_blank', 'noopener,noreferrer') }));
        } else if (quizCount > 0 && cbtCount > 0) {
            const titles = st.quiz.items.concat(st.cbt.items).slice(0, 3);
            rowsEl.appendChild(buildTodayRow('fa-list-check', {
                text: 'まだ答えてないテストが ' + (quizCount + cbtCount) + ' 件あります（小テスト ' + quizCount + ' 件・CBT ' + cbtCountLabel + ' 件）',
                subText: cbtApproxNote + titles.join('、') + ((st.quiz.more || st.cbt.more || titles.length < quizCount + cbtCount) ? ' ほか' : '')
                    + '。タップすると小テストを開きます。CBTは左のメニューの「GakuCabinet」から受けられます',
                onClick: () => { window.location.href = 'quiz.html'; } }));
        } else if (cbtCount > 0) {
            rowsEl.appendChild(buildTodayRow('fa-list-check', {
                text: 'まだ受けてないCBT（未受験）が ' + cbtCountLabel + ' 件あります',
                subText: cbtApproxNote + st.cbt.items.join('、') + (st.cbt.more ? ' ほか' : ''),
                onClick: () => window.open('cbt/', '_blank', 'noopener,noreferrer') }));
        } else {
            rowsEl.appendChild(buildTodayRow('fa-list-check', {
                text: 'まだ答えてない小テスト（未回答）が ' + quizCount + ' 件あります',
                subText: st.quiz.items.join('、') + (st.quiz.more ? ' ほか' : '')
                    + (cbtError ? '。GakuCabinetの未受験件数は読み込めませんでした（左のメニューから直接確認できます）' : ''),
                onClick: () => { window.location.href = 'quiz.html'; } }));
        }
        shown++;
    }
    if (st.survey && !st.survey.skip && (st.survey.error || st.survey.count > 0)) {
        if (st.survey.error) {
            rowsEl.appendChild(buildTodayRow('fa-square-poll-vertical', { text: 'アンケートの読み込みができませんでした', error: true, onRetry: () => loadTodaySurvey(true) }));
        } else {
            const sub = st.survey.items.join('、') + (st.survey.more ? ' ほか' : '')
                + (st.survey.limited ? '（新しい順に ' + st.survey.checked + ' 件を確認）' : '');
            rowsEl.appendChild(buildTodayRow('fa-square-poll-vertical', {
                text: st.survey.limited
                    ? 'まだ答えてないアンケート（未回答）が少なくとも ' + st.survey.count + ' 件あります'
                    : 'まだ答えてないアンケート（未回答）が ' + st.survey.count + ' 件あります',
                subText: sub, onClick: () => showStudentSection('surveys') }));
        }
        shown++;
    }
    if (st.announce && !st.announce.skip) {
        if (st.announce.error) {
            rowsEl.appendChild(buildTodayRow('fa-bullhorn', { text: 'お知らせの読み込みができませんでした', error: true, onRetry: () => loadHomeAnnouncements() }));
        } else if (st.announce.count > 0) {
            rowsEl.appendChild(buildTodayRow('fa-bullhorn', {
                text: st.announce.firstTime
                    ? 'お知らせが ' + st.announce.count + ' 件あります'
                    : '新しいお知らせが ' + st.announce.count + ' 件あります',
                subText: st.announce.latestTitle || '', onClick: () => showStudentSection('announce') }));
        } else {
            rowsEl.appendChild(buildTodayRow('fa-bullhorn', { text: '新しいお知らせはありません' }));
        }
        shown++;
    }
    if (st.events && !st.events.skip && st.events.items.length) {
        const text = st.events.items.map(it => (it.date === gbLocalDateStr() ? '今日' : it.date.slice(5).replace('-', '/')) + ' ' + it.title).join(' ・ ');
        rowsEl.appendChild(buildTodayRow('fa-calendar-check', {
            text: '学校行事: ' + text,
            onClick: () => window.location.href='events.html'
        }));
        shown++;
    }

    card.classList.toggle('hidden', shown === 0);
}

function computeTodayTalk() {
    if (!currentUser || gakuTalkEnabled === false) { todayState.talk = { skip: true }; renderTodayCard(); return; }
    try {
        const raw = sessionStorage.getItem('gakutalk:unread:' + currentUser.uid);
        if (!raw) { todayState.talk = { skip: true }; renderTodayCard(); return; }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed.savedAt !== 'number' || !isFinite(parsed.savedAt)
            || (Date.now() - parsed.savedAt > GT_PREFETCH_TTL_MS)
            || typeof parsed.enc !== 'string' || !parsed.enc
            || !window.FieldCrypto || !window.FieldCrypto.decryptLocalDraft) { todayState.talk = { skip: true }; renderTodayCard(); return; }
        const counts = window.FieldCrypto.decryptLocalDraft(
            currentUser.uid, 'gakutalk:unread:' + currentUser.uid, parsed.enc);
        if (!counts || typeof counts !== 'object' || Array.isArray(counts)) { todayState.talk = { skip: true }; renderTodayCard(); return; }
        const muted = (userData && userData.gakutalkMuted) || {};
        let total = 0;
        Object.keys(counts).forEach(id => { const n = counts[id]; if (!muted[id] && /^[A-Za-z0-9_-]{1,200}$/.test(id) && typeof n === 'number' && isFinite(n) && n > 0) total += Math.floor(n); });
        todayState.talk = { count: total };
    } catch (e) { todayState.talk = { skip: true }; }
    renderTodayCard();
}

function refreshTodaySchedule() {
    const entries = gbTodayScheduleEntries(classDataById[primaryClassId]);
    todayState.schedule = entries ? { entries: entries } : { skip: true };
    renderTodayCard();
    if (!isPreview && primaryClassId) loadTodayScheduleOverride(primaryClassId);
}

const todayOverrideCache = {};
async function loadTodayScheduleOverride(classId) {
    const key = classId + '|' + gbLocalDateStr();
    if (key in todayOverrideCache) { applyTodayScheduleOverride(classId); return; }
    try {
        const doc = await db.collection('classes').doc(classId).collection('scheduleOverrides').doc(gbLocalDateStr()).get();
        todayOverrideCache[key] = (doc.exists && Array.isArray(doc.data().periods))
            ? { entries: gbNormalizeDayEntries(doc.data().periods), note: doc.data().note || '' }
            : null;
    } catch (e) {
        todayOverrideCache[key] = null;
    }
    applyTodayScheduleOverride(classId);
}

function applyTodayScheduleOverride(classId) {
    if (classId !== primaryClassId) return;
    const ov = todayOverrideCache[classId + '|' + gbLocalDateStr()];
    if (ov && ov.entries) {
        todayState.schedule = { entries: ov.entries, overridden: true, note: ov.note };
        renderTodayCard();
    }
}

async function loadTodayAssignments(force) {
    if (isPreview || !currentUser || !primaryClassId || !userData) { todayState.assign = { skip: true }; renderTodayCard(); return; }
    if (!force && todayAssignClassId === primaryClassId && todayState.assign && !todayState.assign.error) return;
    const classId = primaryClassId;
    todayAssignClassId = classId;
    try {
        const snap = await db.collection('assignments').where('classId', '==', classId).where('schoolId', '==', userData.schoolId).limit(100).get();
        const docs = []; snap.forEach(d => docs.push(d));
        docs.sort((a, b) => ((b.data().createdAt ? b.data().createdAt.toMillis() : 0) - (a.data().createdAt ? a.data().createdAt.toMillis() : 0)));
        const checkedDocs = docs.slice(0, 30);
        const subSnaps = await Promise.all(checkedDocs.map(doc =>
            db.collection('assignments').doc(doc.id).collection('submissions').where('studentId', '==', currentUser.uid).limit(1).get()));
        const unsubmitted = [];
        checkedDocs.forEach((doc, i) => {
            if (subSnaps[i].empty) unsubmitted.push({ title: doc.data().title || '', dueDate: doc.data().dueDate || '' });
        });
        if (classId !== primaryClassId) return;
        todayState.assign = {
            total: unsubmitted.length, items: unsubmitted.slice(0, 2), more: unsubmitted.length > 2,
            checked: checkedDocs.length, totalAssignments: docs.length, limited: docs.length > checkedDocs.length
        };
    } catch (e) {
        console.error(e);
        if (classId !== primaryClassId) return;
        todayState.assign = { error: true };
    }
    renderTodayCard();
}

async function loadTodayQuiz(force) {
    if (isPreview || !currentUser || !primaryClassId || !userData) { todayState.quiz = { skip: true }; renderTodayCard(); return; }
    if (!force && todayQuizClassId === primaryClassId && todayState.quiz && !todayState.quiz.error) return;
    const classId = primaryClassId;
    todayQuizClassId = classId;
    try {
        const [quizSnap, ansSnap] = await Promise.all([
            db.collection('quizzes').where('classId', '==', classId).limit(100).get(),
            db.collection('quizAnswers').where('studentId', '==', currentUser.uid).where('classId', '==', classId).get()
        ]);
        if (classId !== primaryClassId) return;
        const answeredIds = new Set();
        ansSnap.forEach(d => { if (d.data().quizId) answeredIds.add(d.data().quizId); });
        const open = [];
        quizSnap.forEach(d => {
            const q = d.data();
            if (q.status === 'open' && !q.resultsPublished && !answeredIds.has(d.id)) open.push(q);
        });
        open.sort((a, b) => ((b.createdAt && b.createdAt.toMillis ? b.createdAt.toMillis() : 0) - (a.createdAt && a.createdAt.toMillis ? a.createdAt.toMillis() : 0)));
        todayState.quiz = { count: open.length, items: open.slice(0, 2).map(q => q.title || '(タイトルなし)'), more: open.length > 2 };
    } catch (e) {
        console.error(e);
        if (classId !== primaryClassId) return;
        todayState.quiz = { error: true };
    }
    renderTodayCard();
}


function cbtProfile() {
    if (!currentUser || !userData) return null;
    return Object.assign({}, userData, { uid: currentUser.uid, classId: primaryClassId || userData.classId || null });
}

function setCbtNavVisible(visible) {
    const nav = document.getElementById('nav-cbt');
    if (!nav) return;
    nav.classList.toggle('hidden', !visible);
    nav.classList.toggle('flex', !!visible);
}

async function checkCbtAvailability(force) {
    if (typeof CbtApi === 'undefined' || !CbtApi || typeof CbtApi.getAvailability !== 'function') {
        setCbtNavVisible(false);
        return false;
    }
    if (force) { cbtAvailabilityPromise = null; cbtAvailabilityError = false; }
    if (!cbtAvailabilityPromise) {
        const profile = cbtProfile();
        cbtAvailabilityPromise = (async () => {
            try {
                const a = await CbtApi.getAvailability(profile);
                return !!(a && (a.available === true || a.enabled === true));
            } catch (e) {
                console.warn('CBT availability check failed:', e);
                cbtAvailabilityError = true;
                return false;
            }
        })();
    }
    const available = await cbtAvailabilityPromise;
    setCbtNavVisible(available);
    return available;
}

async function loadTodayCbt(force) {
    if (isPreview || !currentUser || !primaryClassId || !userData) { todayState.cbt = { skip: true }; renderTodayCard(); return; }
    if (!force && todayCbtClassId === primaryClassId && todayState.cbt && !todayState.cbt.error) return;
    const classId = primaryClassId;
    todayCbtClassId = classId;
    try {
        const available = await checkCbtAvailability(force);
        if (classId !== primaryClassId) return;
        if (!available || typeof CbtApi.getTodaySummary !== 'function') {
            todayState.cbt = cbtAvailabilityError ? { error: true } : { skip: true };
            renderTodayCard();
            return;
        }
        const summary = (typeof CbtApi.getTodayCount === 'function')
            ? await CbtApi.getTodayCount(cbtProfile())
            : await CbtApi.getTodaySummary(cbtProfile(), { countOnly: true, maxItems: 2 });
        if (classId !== primaryClassId) return;
        const items = (summary && Array.isArray(summary.items)) ? summary.items : [];
        const count = (typeof summary === 'number' && isFinite(summary))
            ? Math.max(0, Math.floor(summary))
            : (summary && typeof summary.count === 'number' && isFinite(summary.count))
                ? Math.max(0, Math.floor(summary.count)) : items.length;
        todayState.cbt = {
            count: count,
            items: items.slice(0, 2).map(it => (typeof it === 'string' ? it : (it && it.title)) || '(タイトルなし)'),
            more: count > 2,
            approximate: !!(summary && summary.approximate),
            truncated: !!(summary && summary.truncated),
            indexBuilding: !!(summary && summary.indexBuilding)
        };
    } catch (e) {
        console.warn('CBT today summary failed:', e);
        if (classId !== primaryClassId) return;
        todayState.cbt = {
            error: true,
            indexBuilding: !!(e && (String(e.code || '').indexOf('failed-precondition') !== -1
                || /requires an index|FAILED_PRECONDITION/i.test(String(e.message || e))))
        };
    }
    renderTodayCard();
}

async function loadTodaySurvey(force) {
    if (isPreview || !currentUser || !primaryClassId || !userData) { todayState.survey = { skip: true }; renderTodayCard(); return; }
    if (!force && todaySurveyClassId === primaryClassId && todayState.survey && !todayState.survey.error) return;
    const classId = primaryClassId;
    todaySurveyClassId = classId;
    try {
        const snap = await db.collection('surveys').where('classId', '==', classId).where('schoolId', '==', userData.schoolId).limit(100).get();
        const docs = []; snap.forEach(d => docs.push(d));
        docs.sort((a, b) => ((b.data().createdAt && b.data().createdAt.toMillis ? b.data().createdAt.toMillis() : 0) - (a.data().createdAt && a.data().createdAt.toMillis ? a.data().createdAt.toMillis() : 0)));
        const checkedDocs = docs.slice(0, 10);
        const respSnaps = await Promise.all(checkedDocs.map(doc =>
            db.collection('surveys').doc(doc.id).collection('responses').where('studentId', '==', currentUser.uid).limit(1).get()));
        if (classId !== primaryClassId) return;
        const unanswered = [];
        checkedDocs.forEach((doc, i) => { if (respSnaps[i].empty) unanswered.push(doc.data().title || '(タイトルなし)'); });
        todayState.survey = {
            count: unanswered.length, items: unanswered.slice(0, 2), more: unanswered.length > 2,
            checked: checkedDocs.length, limited: docs.length > checkedDocs.length
        };
    } catch (e) {
        console.error(e);
        if (classId !== primaryClassId) return;
        todayState.survey = { error: true };
    }
    renderTodayCard();
}

function gbAnnounceSeenKey(classId) {
    return (currentUser && currentUser.uid && classId) ? 'gb-announce-seen:' + currentUser.uid + ':' + classId : null;
}
function gbAnnounceSeenAt(classId) {
    const key = gbAnnounceSeenKey(classId);
    if (!key) return null;
    try {
        const v = Number(localStorage.getItem(key));
        return (isFinite(v) && v > 0) ? v : null;
    } catch (e) { return null; }
}
function gbMarkAnnouncementsSeen(classId) {
    const key = gbAnnounceSeenKey(classId);
    if (!key || isPreview) return;
    try { localStorage.setItem(key, String(Date.now())); } catch (e) { }
    if (classId === primaryClassId && todayState.announce && !todayState.announce.error) {
        todayState.announce = { count: 0, latestTitle: '', firstTime: false };
        renderTodayCard();
    }
}
function gbCountNewAnnouncements(docs, classId) {
    const seenAt = gbAnnounceSeenAt(classId);
    if (seenAt === null) {
        return { count: docs.length, latestTitle: docs.length ? (docs[0].data().title || '') : '', firstTime: true };
    }
    const fresh = docs.filter(d => studentAnnounceTsMs(d) > seenAt);
    return { count: fresh.length, latestTitle: fresh.length ? (fresh[0].data().title || '') : '', firstTime: false };
}

const GT_PREFETCH_TTL_MS = 60 * 60 * 1000;
const GT_PREFETCH_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const GT_PREFETCH_ROLES = { super_admin: true, tenant_admin: true, school_admin: true, teacher: true, student: true };
function gtPrefetchSanitize(kind, value) {
    if (kind === 'groups') {
        if (!Array.isArray(value)) return null;
        const out = [];
        value.slice(0, 500).forEach(g => {
            if (!g || typeof g !== 'object' || typeof g.id !== 'string' || !GT_PREFETCH_ID_RE.test(g.id)) return;
            if (typeof g.name !== 'string' || g.name.length > 200) return;
            const item = { id: g.id, name: g.name };
            if (g.type === 'class' || g.type === 'club') item.type = g.type;
            out.push(item);
        });
        return out;
    }
    if (kind === 'profile') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        const name = (typeof value.name === 'string' && value.name) ? value.name
            : (typeof value.displayName === 'string' ? value.displayName : '');
        const out = { name: name.slice(0, 100) };
        if (typeof value.role === 'string' && GT_PREFETCH_ROLES[value.role]) out.role = value.role;
        ['tenantId', 'schoolId', 'classId'].forEach(k => {
            out[k] = (typeof value[k] === 'string' && GT_PREFETCH_ID_RE.test(value[k])) ? value[k] : null;
        });
        if (Array.isArray(value.affiliations)) {
            out.affiliations = value.affiliations.slice(0, 10)
                .filter(a => a && typeof a === 'object' && !Array.isArray(a))
                .map(a => ({
                    schoolId: (typeof a.schoolId === 'string' && GT_PREFETCH_ID_RE.test(a.schoolId)) ? a.schoolId : null,
                    classId: (typeof a.classId === 'string' && GT_PREFETCH_ID_RE.test(a.classId)) ? a.classId : null,
                    role: (typeof a.role === 'string' && GT_PREFETCH_ROLES[a.role]) ? a.role : null,
                    yearType: (a.yearType === 'current' || a.yearType === 'club') ? a.yearType : null
                }));
        }
        return out;
    }
    return null;
}
function gtPrefetchIsFresh(uid, kind) {
    const key = 'gakutalk:' + kind + ':' + uid;
    const sources = [];
    try { sources.push(localStorage); } catch (e) { }
    try { sources.push(sessionStorage); } catch (e) { }
    for (const storage of sources) {
        let raw = null;
        try { raw = storage.getItem(key); } catch (e) { }
        if (!raw) continue;
        try {
            const parsed = JSON.parse(raw);
            // 旧形式の平文キャッシュは使わず削除し、暗号化形式で作り直す。
            if (!parsed || typeof parsed.enc !== 'string' || !parsed.enc) {
                try { storage.removeItem(key); } catch (e) { }
                continue;
            }
            if (typeof parsed.savedAt === 'number' && isFinite(parsed.savedAt)
                && (Date.now() - parsed.savedAt >= -60 * 1000)
                && (Date.now() - parsed.savedAt <= GT_PREFETCH_TTL_MS)) return true;
        } catch (e) { }
    }
    return false;
}
function gtPrefetchWrite(uid, kind, value) {
    if (typeof uid !== 'string' || !GT_PREFETCH_ID_RE.test(uid)) return;
    const minimal = gtPrefetchSanitize(kind, value);
    if (minimal === null) return;
    const key = 'gakutalk:' + kind + ':' + uid;
    // 氏名・グループ名を含むため暗号化して保存する。鍵が取れない場合は
    // 平文で保存せず、事前取得自体を行わない（GAKU-Talk側で通常取得になる）。
    let enc = null;
    try {
        if (window.FieldCrypto && window.FieldCrypto.encryptLocalDraft) {
            enc = window.FieldCrypto.encryptLocalDraft(uid, key, minimal);
        }
    } catch (e) { enc = null; }
    if (!enc) return;
    const payload = JSON.stringify({ savedAt: Date.now(), enc: enc });
    try { localStorage.setItem(key, payload); } catch (e) { }
    try { sessionStorage.setItem(key, payload); } catch (e) { }
}
function prefetchGakuTalkGroups(profile) {
    const uid = currentUser && currentUser.uid;
    if (!uid || !profile) return;
    if (gtPrefetchIsFresh(uid, 'groups') && gtPrefetchIsFresh(uid, 'profile')) return;
    (async () => {
        try {
            if (profile.tenantId) {
                const tenantDoc = await db.collection('tenants').doc(profile.tenantId).get();
                if (!tenantDoc.exists || tenantDoc.data().gakutalkEnabled !== true) return;
            }
            if (!auth.currentUser || auth.currentUser.uid !== uid) return;
            const normalizedProfile = { ...profile };
            if (!normalizedProfile.name && normalizedProfile.displayName) normalizedProfile.name = normalizedProfile.displayName;
            gtPrefetchWrite(uid, 'profile', normalizedProfile);
            if (gtPrefetchIsFresh(uid, 'groups')) return;

            const groups = [];
            if (profile.role === 'tenant_admin') {
                if (profile.tenantId != null) {
                    const snap = await db.collection('classes').where('tenantId', '==', profile.tenantId).get();
                    snap.forEach(d => groups.push({ id: d.id, ...d.data() }));
                }
            } else if (profile.role === 'school_admin') {
                if (profile.schoolId != null) {
                    const snap = await db.collection('classes').where('schoolId', '==', profile.schoolId).get();
                    snap.forEach(d => groups.push({ id: d.id, ...d.data() }));
                }
            } else if (profile.role === 'super_admin') {
                const snap = await db.collection('classes').get();
                snap.forEach(d => groups.push({ id: d.id, ...d.data() }));
            } else {
                const ids = [];
                if (profile.classId) ids.push(profile.classId);
                if (profile.affiliations) profile.affiliations.forEach(a => { if (a && typeof a.classId === 'string' && a.classId) ids.push(a.classId); });
                if (ids.length > 0) {
                    const chunks = [];
                    for (let i = 0; i < ids.length; i += 10) chunks.push(ids.slice(i, i + 10));
                    const snaps = await Promise.all(chunks.map(chunk =>
                        db.collection('classes').where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get()
                    ));
                    snaps.forEach(snap => snap.forEach(d => groups.push({ id: d.id, ...d.data() })));
                }
            }
            if (!auth.currentUser || auth.currentUser.uid !== uid) return;
            gtPrefetchWrite(uid, 'groups', groups);
        } catch (e) { }
    })();
}

const urlParams = new URLSearchParams(window.location.search);
const isPreview = urlParams.get('preview') === 'true';
const previewClassId = urlParams.get('classId');
const previewSchoolId = urlParams.get('schoolId');

function hidePreviewLogoutButtons() {
    document.querySelectorAll('.logout-btn, button[data-gb-click="handleLogout"]').forEach(btn => {
        btn.disabled = true;
        btn.style.display = 'none';
        btn.removeAttribute('data-gb-click');
    });
}
if (isPreview) hidePreviewLogoutButtons();

async function verifyPreviewAccess() {
    const user = await new Promise(resolve => {
        const unsub = auth.onAuthStateChanged(u => { unsub(); resolve(u); });
    });
    if (!user) return null;
    if (!previewClassId && !previewSchoolId) return null;

    const profileDoc = await db.collection('users').doc(user.uid).get();
    if (!profileDoc.exists) return null;
    const profile = profileDoc.data();
    if (typeof checkProfileAccess === 'function' && checkProfileAccess(profile)) return null;
    if (!['teacher', 'school_admin', 'tenant_admin', 'super_admin'].includes(profile.role)) return null;

    let classData = null;
    if (previewClassId) {
        const classDoc = await db.collection('classes').doc(previewClassId).get();
        if (!classDoc.exists) return null;
        classData = classDoc.data();
        if (previewSchoolId && classData.schoolId !== previewSchoolId) return null;
    }
    const targetSchoolId = (classData && classData.schoolId) || previewSchoolId || null;
    if (!targetSchoolId) return null;

    let schoolData = null;
    const targetTenantId = async () => {
        if (classData && classData.tenantId) return classData.tenantId;
        if (!schoolData) {
            const schoolDoc = await db.collection('schools').doc(targetSchoolId).get();
            schoolData = schoolDoc.exists ? schoolDoc.data() : {};
        }
        return schoolData.tenantId || null;
    };

    let inScope = false;
    if (profile.role === 'super_admin') {
        inScope = true;
    } else if (profile.role === 'teacher') {
        const ownClassIds = new Set();
        if (profile.classId) ownClassIds.add(profile.classId);
        (profile.affiliations || []).forEach(a => { if (a && a.classId) ownClassIds.add(a.classId); });
        inScope = previewClassId
            ? ownClassIds.has(previewClassId)
            : (profile.schoolId === targetSchoolId);
    } else if (profile.role === 'school_admin') {
        inScope = !!profile.schoolId && profile.schoolId === targetSchoolId;
    } else if (profile.role === 'tenant_admin') {
        const tenantId = await targetTenantId();
        inScope = !!profile.tenantId && !!tenantId && profile.tenantId === tenantId;
    }
    if (!inScope) return null;

    return {
        schoolId: targetSchoolId,
        tenantId: (classData && classData.tenantId) || (schoolData && schoolData.tenantId) || profile.tenantId || null
    };
}

function previewWriteBlocked() {
    if (!isPreview) return false;
    showDialog("プレビューモードでは操作できません");
    return true;
}

window.__firebaseReady.then(() => {
if (isPreview) {
    verifyPreviewAccess().then(scope => {
        if (!scope) {
            showDialog('プレビューを表示する権限がありません。先生・管理者アカウントでログインし、自分の担当クラス・学校のプレビューを開いてください。')
                .then(() => { window.location.href = 'login.html'; });
            return;
        }
        currentUser = { uid: 'preview_user', email: 'preview@student.com' };
        const mockData = {
            name: 'プレビュー生徒',
            role: 'student',
            schoolId: scope.schoolId,
            tenantId: scope.tenantId,
            affiliations: []
        };
        if (previewClassId) mockData.affiliations.push({ classId: previewClassId, yearType: 'current' });
        initDashboard(mockData);
    }).catch(e => {
        console.error('Preview verification failed:', e);
        const msg = (e && e.code === 'permission-denied')
            ? 'プレビュー対象のクラス・学校が見つからないか、表示する権限がありません。先生・管理者アカウントで、自分の担当クラス・学校のプレビューを開いてください。'
            : 'プレビューの確認に失敗しました。通信環境を確認して、もう一度お試しください。';
        showDialog(msg).then(() => { window.location.href = 'login.html'; });
    });
} else {
    auth.onAuthStateChanged(async user => {
        if (user) {
            currentUser = user;
            let doc;
            try {
                doc = await db.collection('users').doc(user.uid).get();
            } catch (e) {
                console.error(e);
                await showDialog('プロフィールの読み込みに失敗しました。ログイン画面に戻ります。\n(' + (e && e.message ? e.message : e) + ')');
                window.location.href = 'login.html';
                return;
            }
            if (doc.exists) {
                userData = doc.data();
                if (!userData.name && userData.displayName) userData.name = userData.displayName;
                if (userData.role !== 'student') {
                    const backMap = { teacher: 'teacher-dashboard.html', school_admin: 'school-admin.html', tenant_admin: 'tenant-admin.html', super_admin: 'super-admin.html' };
                    await showDialog('生徒用アカウントではありません。あなたの画面に戻ります。');
                    window.location.href = backMap[userData.role] || 'login.html';
                    return;
                }
                if (affiliationConfirmPendingYearOf(userData) !== null) {
                    await showAffiliationConfirm(user, userData);
                }
                if (typeof checkAndShowProfileSetup === 'function') await checkAndShowProfileSetup(user, db);
                initDashboard(userData).catch(e => console.error('Dashboard init failed:', e));
            } else {
                await showDialog('プロフィールが見つかりませんでした。ログイン画面に戻ります。');
                window.location.href = 'login.html';
                return;
            }
        } else {
            window.location.href = 'login.html';
        }
    });
}
});

function affiliationConfirmPendingYearOf(data) {
    if (!data || data.role !== 'student' || data.graduated === true) return null;
    const pending = data.affiliationConfirmPendingYear;
    if (!Number.isInteger(pending)) return null;
    if (data.affiliationConfirmedYear === pending) return null;
    return pending;
}

async function gbStudentAuditAffiliationConfirm(detail) {
    try {
        const uid = currentUser && currentUser.uid;
        if (!uid || !userData) return;
        const counterRef = db.collection('auditCounters').doc(uid);
        const snap = await counterRef.get();
        const d = snap.exists ? (snap.data() || {}) : null;
        if (!d || d.count === undefined || d.gen === undefined || d.windowStart === undefined) {
            try {
                await counterRef.set({
                    count: 0, gen: 0,
                    windowStart: firebase.firestore.FieldValue.serverTimestamp(),
                    updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                });
            } catch (e) { }
        }
        const data = {
            actorUid: uid,
            actorName: userData.name || userData.displayName || '',
            actorRole: 'student',
            action: 'affiliation_confirm',
            targetType: 'user',
            targetId: uid,
            targetName: userData.name || userData.displayName || '',
            detail: String(detail || '').slice(0, 500),
            schoolId: userData.schoolId || null,
            tenantId: userData.tenantId || null,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        };
        await db.runTransaction(async tx => {
            const csnap = await tx.get(counterRef);
            if (!csnap.exists) throw new Error('audit counter missing');
            const counter = csnap.data() || {};
            const winMs = counter.windowStart && typeof counter.windowStart.toMillis === 'function'
                ? counter.windowStart.toMillis() : null;
            const expired = winMs === null || winMs <= Date.now() - 6 * 3600e3 - 30000;
            const seq = expired ? 1 : (counter.count || 0) + 1;
            const gen = expired ? (counter.gen || 0) + 1 : (counter.gen || 0);
            if (seq > 10) throw new Error('audit cap');
            const ref = db.collection('auditLogs').doc(uid + '.' + seq + '.' + gen);
            const existing = await tx.get(ref);
            if (existing.exists) throw new Error('audit conflict');
            tx.update(counterRef, {
                count: seq, gen: gen,
                windowStart: expired ? firebase.firestore.FieldValue.serverTimestamp() : counter.windowStart,
                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
            tx.set(ref, data);
        });
    } catch (e) {
        console.warn('所属確認の監査ログ記録に失敗しました (保存自体は完了しています):', e);
    }
}

function showAffiliationConfirm(user, data) {
    const pendingYear = affiliationConfirmPendingYearOf(data);
    if (pendingYear === null) return Promise.resolve();
    return new Promise(resolve => {
        const modal = document.createElement('div');
        modal.id = 'affiliation-confirm-modal';
        modal.className = 'fixed inset-0 bg-gray-900 bg-opacity-75 flex items-center justify-center z-50 overflow-y-auto';
        const box = document.createElement('div');
        box.className = 'bg-white rounded-lg shadow-xl w-full max-w-2xl m-4 p-6 space-y-4';
        modal.appendChild(box);

        const title = document.createElement('h2');
        title.className = 'text-2xl font-bold text-blue-800';
        title.textContent = '新しい年度の所属を確認してください';
        box.appendChild(title);

        const desc = document.createElement('p');
        desc.className = 'text-gray-600 text-sm';
        desc.textContent = '年度更新で登録されたあなたのクラスと部活です。間違っている場合は直してから保存してください。'
            + '保存後は、この年度内は自分では変更できません（変更が必要な場合は学校の管理者に連絡してください）。';
        box.appendChild(desc);

        const body = document.createElement('div');
        body.className = 'space-y-4';
        body.textContent = '読み込み中...';
        box.appendChild(body);

        const errorEl = document.createElement('p');
        errorEl.className = 'text-red-500 text-sm hidden';
        box.appendChild(errorEl);

        const footer = document.createElement('div');
        footer.className = 'flex flex-wrap justify-end gap-2 pt-4 border-t';
        const laterBtn = document.createElement('button');
        laterBtn.type = 'button';
        laterBtn.className = 'bg-gray-200 text-gray-700 font-bold py-2 px-6 rounded hover:bg-gray-300';
        laterBtn.textContent = 'あとで確認する';
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'bg-blue-600 text-white font-bold py-2 px-6 rounded hover:bg-blue-700';
        saveBtn.textContent = 'この所属で保存する';
        saveBtn.disabled = true;
        footer.appendChild(laterBtn);
        footer.appendChild(saveBtn);
        box.appendChild(footer);

        const caption = document.createElement('p');
        caption.className = 'text-xs text-gray-500';
        caption.textContent = '「この所属で保存する」は、選んだクラス・部活をあなたの所属として登録するボタンです。'
            + '「あとで確認する」は保存せずに閉じるボタンで、次回ログイン時にまたこの画面が表示されます。';
        box.appendChild(caption);

        document.body.appendChild(modal);
        const close = () => { modal.remove(); resolve(); };
        laterBtn.addEventListener('click', close);

        let classSelect = null;
        let clubChecks = [];
        let classNameById = {};

        const load = async () => {
            body.textContent = '読み込み中...';
            errorEl.classList.add('hidden');
            saveBtn.disabled = true;
            try {
                if (!data.schoolId) throw new Error('学校情報がありません');
                const snap = await db.collection('classes').where('schoolId', '==', data.schoolId).get();
                const classes = [];
                const clubs = [];
                classNameById = {};
                snap.forEach(doc => {
                    const d = doc.data() || {};
                    const entry = { id: doc.id, name: d.name || '(名称未設定)' };
                    classNameById[doc.id] = entry.name;
                    if (d.type === 'club') clubs.push(entry); else classes.push(entry);
                });
                const byName = (a, b) => String(a.name).localeCompare(String(b.name), 'ja');
                classes.sort(byName);
                clubs.sort(byName);

                const affs = Array.isArray(data.affiliations) ? data.affiliations.filter(a => a && a.classId) : [];
                const currentAff = affs.find(a => a.yearType === 'current');
                const currentClassId = (currentAff && currentAff.classId) || data.classId || '';
                const clubIds = new Set(affs.filter(a => a.yearType === 'club').map(a => a.classId));
                affs.forEach(a => { if (clubs.some(c => c.id === a.classId)) clubIds.add(a.classId); });

                body.innerHTML = '';
                const classLabel = document.createElement('label');
                classLabel.className = 'block text-gray-700 text-sm font-bold mb-1';
                classLabel.textContent = 'クラス';
                classSelect = document.createElement('select');
                classSelect.className = 'w-full border p-2 rounded bg-white';
                const ph = document.createElement('option');
                ph.value = '';
                ph.textContent = 'クラスを選択してください';
                classSelect.appendChild(ph);
                classes.forEach(c => {
                    const opt = document.createElement('option');
                    opt.value = c.id;
                    opt.textContent = c.name;
                    classSelect.appendChild(opt);
                });
                if (currentClassId && !classes.some(c => c.id === currentClassId)) {
                    const opt = document.createElement('option');
                    opt.value = currentClassId;
                    opt.textContent = '現在のクラス（名称不明・選び直してください）';
                    opt.disabled = true;
                    classSelect.appendChild(opt);
                }
                classSelect.value = currentClassId || '';
                const classWrap = document.createElement('div');
                classWrap.appendChild(classLabel);
                classWrap.appendChild(classSelect);
                body.appendChild(classWrap);

                const clubLabel = document.createElement('p');
                clubLabel.className = 'block text-gray-700 text-sm font-bold mb-1';
                clubLabel.textContent = '部活（入っているものすべてにチェック）';
                const clubWrap = document.createElement('div');
                clubWrap.appendChild(clubLabel);
                clubChecks = [];
                if (!clubs.length) {
                    const p = document.createElement('p');
                    p.className = 'text-sm text-gray-500';
                    p.textContent = 'この学校には部活が登録されていません。';
                    clubWrap.appendChild(p);
                }
                clubs.forEach(c => {
                    const row = document.createElement('label');
                    row.className = 'flex items-center gap-2 py-1 text-sm';
                    const chk = document.createElement('input');
                    chk.type = 'checkbox';
                    chk.value = c.id;
                    chk.checked = clubIds.has(c.id);
                    chk.className = 'form-checkbox h-4 w-4 text-blue-600';
                    const span = document.createElement('span');
                    span.textContent = c.name;
                    row.appendChild(chk);
                    row.appendChild(span);
                    clubWrap.appendChild(row);
                    clubChecks.push(chk);
                });
                body.appendChild(clubWrap);
                saveBtn.disabled = false;
            } catch (e) {
                console.error('Affiliation confirm load failed:', e);
                body.innerHTML = '';
                const p = document.createElement('p');
                p.className = 'text-red-500 text-sm';
                p.textContent = 'クラス・部活の一覧を読み込めませんでした。通信環境を確認してください。';
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.className = 'bg-gray-200 text-gray-700 font-bold py-2 px-4 rounded hover:bg-gray-300 mt-2';
                retry.textContent = 'もう一度読み込む';
                retry.addEventListener('click', load);
                body.appendChild(p);
                body.appendChild(retry);
            }
        };

        saveBtn.addEventListener('click', async () => {
            errorEl.classList.add('hidden');
            const classId = classSelect ? classSelect.value : '';
            if (!classId) {
                errorEl.textContent = 'クラスを選択してください。';
                errorEl.classList.remove('hidden');
                return;
            }
            const selectedClubs = clubChecks.filter(c => c.checked).map(c => c.value);
            if (1 + selectedClubs.length > 10) {
                errorEl.textContent = '所属はクラスと部活を合わせて10件までです。部活のチェックを減らしてください。';
                errorEl.classList.remove('hidden');
                return;
            }
            saveBtn.disabled = true;
            laterBtn.disabled = true;
            try {
                const freshDoc = await db.collection('users').doc(user.uid).get();
                if (!freshDoc.exists) throw new Error('プロフィールが見つかりませんでした');
                const fresh = freshDoc.data();
                if (affiliationConfirmPendingYearOf(fresh) !== pendingYear) {
                    Object.assign(data, fresh);
                    close();
                    await showDialog('所属はすでに確認済みでした。最新の所属で表示します。');
                    return;
                }
                const freshAffs = Array.isArray(fresh.affiliations) ? fresh.affiliations : [];
                const freshCurrent = freshAffs.find(a => a && a.yearType === 'current');
                const attendanceNumber = freshCurrent && freshCurrent.attendanceNumber !== undefined
                    ? freshCurrent.attendanceNumber
                    : (fresh.attendanceNumber !== undefined ? fresh.attendanceNumber : null);
                const affiliations = [{
                    schoolId: fresh.schoolId || data.schoolId,
                    classId: classId,
                    role: 'student',
                    yearType: 'current',
                    attendanceNumber: attendanceNumber
                }].concat(selectedClubs.map(id => ({
                    schoolId: fresh.schoolId || data.schoolId,
                    classId: id,
                    role: 'student',
                    yearType: 'club'
                })));
                const update = {
                    classId: classId,
                    affiliations: affiliations,
                    classIds: [classId].concat(selectedClubs),
                    affiliationConfirmedYear: pendingYear
                };
                await db.collection('users').doc(user.uid).update(update);
                Object.assign(data, update);
                const detail = `${pendingYear}年度: クラス「${classNameById[classId] || classId}」`
                    + (selectedClubs.length
                        ? ` / 部活 ${selectedClubs.map(id => '「' + (classNameById[id] || id) + '」').join('、')}`
                        : ' / 部活なし');
                await gbStudentAuditAffiliationConfirm(detail);
                close();
                await showDialog('所属を保存しました。\nこの年度内は自分では変更できません。変更が必要な場合は学校の管理者に連絡してください。');
            } catch (e) {
                console.error('Affiliation confirm save failed:', e);
                errorEl.textContent = '保存に失敗しました。通信環境を確認して、もう一度お試しください。';
                errorEl.classList.remove('hidden');
                saveBtn.disabled = false;
                laterBtn.disabled = false;
            }
        });

        load();
    });
}

async function initDashboard(data) {
    userData = data;
    const navNameEl = document.getElementById('nav-student-name');
    if(navNameEl) navNameEl.textContent = userData.name || currentUser.email;
    document.querySelectorAll('.header-student-name').forEach(el => el.textContent = userData.name || currentUser.email);

    if (isPreview && previewClassId) {
        currentAffiliations = [{ classId: previewClassId, yearType: 'current' }];
        primaryClassId = previewClassId;
    } else {
        try {
            await resolveAffiliations(userData);
        } catch (e) {
            console.error('Affiliation resolution failed:', e);
        }
    }

    checkGakuTalkSettings();

    if (!isPreview) prefetchGakuTalkGroups(userData);

    if(!isPreview) checkDailyRecordFeature().then(enabled => { if (enabled) checkDailySubmission(); });
    loadUnifiedPortal(userData.schoolId);
    loadHomeAnnouncements();
    loadTodayQuiz();
    loadTodayCbt();
    loadTodaySurvey();
    loadTodayEvents();
    loadUnifiedActivities();
    showStudentSection('home');

    if (isPreview) {
        hidePreviewLogoutButtons();
        document.querySelectorAll('button, input, select').forEach(el => {
            if(el.id === 'student-context-select' || el.classList.contains('nav-item') || el.classList.contains('subtab-btn')) return;
            if (el.getAttribute('data-gb-click') === 'toggleNameMenu') return;
            el.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); showDialog("プレビューモードでは操作できません"); }, true);
        });
    }
}

async function checkGakuTalkSettings() {
    const nav = document.getElementById('nav-gakutalk');
    if(!nav) return;
    if (!userData.tenantId) { nav.style.display = 'none'; gakuTalkEnabled = false; computeTodayTalk(); return; }
    try {
        const tenantDoc = await db.collection('tenants').doc(userData.tenantId).get();
        if(!tenantDoc.exists || tenantDoc.data().gakutalkEnabled !== true) {
            nav.style.display = 'none';
            gakuTalkEnabled = false;
        } else {
            gakuTalkEnabled = true;
        }
    } catch(e) { nav.style.display = 'none'; gakuTalkEnabled = false; }
    computeTodayTalk();
}

async function resolveAffiliations(userData) {
    currentAffiliations = (userData.affiliations || []).filter(a => a && typeof a.classId === 'string' && a.classId);
    if (currentAffiliations.length === 0 && userData.classId) {
        currentAffiliations.push({ classId: userData.classId, yearType: 'current' });
    }
    const primary = currentAffiliations.find(a => a.yearType === 'current');
    primaryClassId = primary ? primary.classId : (currentAffiliations[0]?.classId || null);
    classDataById = {};

    const contextSelect = document.getElementById('student-context-select');
    if(contextSelect) {
        contextSelect.innerHTML = '';
        const classGroup = document.createElement('optgroup'); classGroup.label = "クラス";
        const clubGroup = document.createElement('optgroup'); clubGroup.label = "部活";
        const existingAffiliations = [];
        for (const aff of currentAffiliations) {
            let clsDoc;
            try {
                clsDoc = await db.collection('classes').doc(aff.classId).get();
            } catch (e) {
                console.warn('所属クラスの読み込みに失敗しました (除外して続行):', aff.classId, e);
                continue;
            }
            if (clsDoc.exists) {
                existingAffiliations.push(aff);
                const d = clsDoc.data();
                classDataById[aff.classId] = d;
                const opt = document.createElement('option');
                opt.value = aff.classId;
                opt.textContent = d.name || '(名称未設定)';
                if (aff.classId === primaryClassId) opt.selected = true;
                if (d.type === 'club') clubGroup.appendChild(opt);
                else classGroup.appendChild(opt);
            }
        }
        currentAffiliations = existingAffiliations;
        if (!existingAffiliations.some(a => a.classId === primaryClassId)) {
            const primaryAff = existingAffiliations.find(a => a.yearType === 'current');
            primaryClassId = primaryAff ? primaryAff.classId : (existingAffiliations[0] ? existingAffiliations[0].classId : null);
            if (primaryClassId) contextSelect.value = primaryClassId;
        }
        if(classGroup.children.length > 0) contextSelect.appendChild(classGroup);
        if(clubGroup.children.length > 0) contextSelect.appendChild(clubGroup);
        if (!existingAffiliations.length) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '所属クラスがありません（先生に確認してください）';
            contextSelect.appendChild(opt);
        }
    }
}

function toggleSidebar() {
    const sb = document.getElementById('dashboard-sidebar');
    if (sb) sb.classList.toggle('gb-sidebar-open');
}

window.editProfile = function() {
    if (isPreview) return showDialog("プレビューモードでは操作できません");
    if (!currentUser || typeof checkAndShowProfileSetup !== 'function') return;
    const sb = document.getElementById('dashboard-sidebar');
    if (sb) sb.classList.remove('gb-sidebar-open');
    checkAndShowProfileSetup(currentUser, db, true);
};

window.toggleNameMenu = function(btn) {
    const menu = btn && btn.parentElement ? btn.parentElement.querySelector('.name-menu') : null;
    if (!menu) return;
    const wasHidden = menu.classList.contains('hidden');
    document.querySelectorAll('.name-menu').forEach(m => m.classList.add('hidden'));
    if (wasHidden) menu.classList.remove('hidden');
};
document.addEventListener('click', (e) => {
    if (!e.target.closest('.name-menu') && !e.target.closest('[data-gb-click="toggleNameMenu"]')) {
        document.querySelectorAll('.name-menu').forEach(m => m.classList.add('hidden'));
    }
});

window.switchLearnTab = function(tab) {
    const appsEl = document.getElementById('sec-apps');
    const assignEl = document.getElementById('sec-assignments');
    if (!appsEl || !assignEl) return;
    currentLearnTab = tab;
    appsEl.classList.toggle('hidden', tab !== 'apps');
    assignEl.classList.toggle('hidden', tab !== 'assignments');
    ['apps', 'assignments'].forEach(t => {
        const b = document.getElementById('learn-tab-' + t);
        if (b) { b.classList.toggle('border-blue-500', t === tab); b.classList.toggle('text-blue-600', t === tab); b.classList.toggle('border-transparent', t !== tab); b.classList.toggle('text-gray-400', t !== tab); }
    });
    loadStudentSectionData(tab);
};

window.switchAnnounceTab = function(tab) {
    const announceEl = document.getElementById('panel-announce');
    const surveysEl = document.getElementById('sec-surveys');
    if (!announceEl || !surveysEl) return;
    currentAnnounceTab = tab;
    announceEl.classList.toggle('hidden', tab !== 'announce');
    surveysEl.classList.toggle('hidden', tab !== 'surveys');
    ['announce', 'surveys'].forEach(t => {
        const b = document.getElementById('announce-tab-' + t);
        if (b) { b.classList.toggle('border-blue-500', t === tab); b.classList.toggle('text-blue-600', t === tab); b.classList.toggle('border-transparent', t !== tab); b.classList.toggle('text-gray-400', t !== tab); }
    });
    loadStudentSectionData(tab);
};

window.showStudentSection = function(id) {
    const sb = document.getElementById('dashboard-sidebar');
    if (sb) sb.classList.remove('gb-sidebar-open');
    document.querySelectorAll('.name-menu').forEach(m => m.classList.add('hidden'));
    const sub = { apps: 'apps', assignments: 'assignments', surveys: 'surveys' }[id];
    const top = (id === 'apps' || id === 'assignments') ? 'learn' : (id === 'surveys' ? 'announce' : id);
    const target = document.getElementById(`sec-${top}`);
    if (!target) return;
    currentStudentSection = top;
    document.querySelectorAll('main section').forEach(s => s.classList.add('hidden'));
    document.querySelectorAll('.nav-item').forEach(btn => btn.classList.remove('nav-active', 'bg-blue-50', 'text-blue-700', 'font-bold'));

    target.classList.remove('hidden');
    const navBtn = document.getElementById(`nav-${top}`);
    if(navBtn) navBtn.classList.add('nav-active', 'bg-blue-50', 'text-blue-700', 'font-bold');
    if (top === 'learn') switchLearnTab(sub || 'apps');
    else if (top === 'announce') switchAnnounceTab(sub || 'announce');
    else loadStudentSectionData(top);
}

function loadStudentSectionData(id) {
    if (id === 'learn') id = currentLearnTab;
    if (id === 'announce' && currentAnnounceTab === 'surveys') id = 'surveys';
    if (id === 'apps') { loadUnifiedPortal(userData.schoolId); loadMaterials(); }
    if (id === 'assignments') loadAssignments();
    if (id === 'surveys') loadSurveys();
    if (id === 'announce') loadAnnouncementsList();
    if (id === 'home') { loadHomeAnnouncements(); computeTodayTalk(); loadTodayAssignments(); loadTodayQuiz(); loadTodayCbt(); loadTodaySurvey(); refreshTodaySchedule(); loadTodayEvents(); }
}

function ownClassIdSet() {
    const ids = new Set();
    (currentAffiliations || []).forEach(a => { if (a && typeof a.classId === 'string' && a.classId) ids.add(a.classId); });
    if (userData && typeof userData.classId === 'string' && userData.classId) ids.add(userData.classId);
    if (isPreview && previewClassId) ids.add(previewClassId);
    return ids;
}

window.switchStudentContext = function(classId) {
    if (isPreview && classId !== previewClassId) return;
    if (!classId || !ownClassIdSet().has(classId)) {
        const sel = document.getElementById('student-context-select');
        if (sel && primaryClassId) sel.value = primaryClassId;
        showDialog('所属していないクラスには切り替えられません');
        return;
    }
    const prevClassId = primaryClassId;
    primaryClassId = classId;
    if (prevClassId && prevClassId !== classId) {
        todayState.assign = null;
        todayState.announce = null;
        todayState.events = null;
        todayState.quiz = null;
        todayState.survey = null;
        todayState.cbt = null;
        todayAssignClassId = null;
        todayQuizClassId = null;
        todaySurveyClassId = null;
        todayCbtClassId = null;
        todayEventsClassId = null;
        urgentQueue = [];
        renderUrgentBanner();
        ['material-list', 'assignment-list', 'survey-list', 'announce-list-full', 'app-grid-class'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.innerHTML = '';
        });
        renderTodayCard();
    }
    loadHomeAnnouncements();
    loadTodayAssignments();
    loadTodayQuiz();
    loadTodayCbt();
    loadTodaySurvey();
    loadTodayEvents();
    loadUnifiedActivities();
    refreshTodaySchedule();
    if (currentStudentSection === 'learn') loadStudentSectionData(currentLearnTab);
    else if (currentStudentSection === 'announce') loadStudentSectionData(currentAnnounceTab);
    else if (currentStudentSection !== 'home') loadStudentSectionData(currentStudentSection);
}

async function loadMaterials() {
    const classId = primaryClassId;
    const list = document.getElementById('material-list');
    if (!list) return;
    list.innerHTML = '<p class="text-gray-400 text-sm">読み込み中...</p>';
    try {
    const snap = await db.collection('materials').where('classId', '==', classId).where('schoolId', '==', userData.schoolId).limit(100).get();
    if (classId !== primaryClassId) return;
    list.innerHTML = '';
    if(snap.empty) {
        list.innerHTML = '<p class="text-gray-400 text-sm italic">教材はありません</p>';
        return;
    }
    snap.forEach(doc => {
        const d = doc.data();
        const safeUrl = sanitizeUrl(d.url);
        const div = document.createElement('div');
        div.className = "bg-white p-4 rounded-xl shadow-sm border border-blue-50 flex items-center justify-between group hover:shadow-md transition";
        div.innerHTML = `
            <div class="flex items-center gap-3">
                <span class="text-2xl"><i class="fa-solid fa-file"></i></span>
                <div>
                    <h4 class="font-bold text-gray-800">${escapeHtml(d.title)}</h4>
                    ${safeUrl !== '#' ? `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" class="text-xs text-blue-500 hover:underline">資料を開く（別タブ）</a>` : '<span class="text-xs text-gray-400">リンクが設定されていません（先生に確認してください）</span>'}
                </div>
            </div>
            <span class="text-blue-200 group-hover:text-blue-500 transition">→</span>
        `;
        list.appendChild(div);
    });
    if (snap.size >= 100) {
        const note = document.createElement('p');
        note.className = 'text-xs text-gray-400';
        note.textContent = '教材が多いため、新しいものから100件までを表示しています。見つからない場合は先生に確認してください。';
        list.appendChild(note);
    }
    } catch (e) { console.error(e); if (classId === primaryClassId) showListError(list, undefined, loadMaterials); }
}

async function loadAssignments() {
    const classId = primaryClassId;
    const list = document.getElementById('assignment-list');
    if (!list) return;
    list.innerHTML = '<p class="text-gray-400 text-sm">読み込み中...</p>';
    try {
    const snap = await db.collection('assignments').where('classId', '==', classId).where('schoolId', '==', userData.schoolId).limit(100).get();
    if (classId !== primaryClassId) return;
    const assignDocs = []; snap.forEach(d => assignDocs.push(d));
    assignDocs.sort((a, b) => ((b.data().createdAt ? b.data().createdAt.toMillis() : 0) - (a.data().createdAt ? a.data().createdAt.toMillis() : 0)));
    list.innerHTML = '';
    if(assignDocs.length === 0) {
        list.innerHTML = '<p class="text-gray-400 text-sm italic">出されている課題はありません</p>';
        return;
    }
    for (const doc of assignDocs) {
        const d = doc.data();
        const subSnap = await db.collection('assignments').doc(doc.id).collection('submissions').where('studentId', '==', currentUser.uid).get();
        if (classId !== primaryClassId) return;
        const isSubmitted = !subSnap.empty;
        const subDocs = subSnap.docs.slice().sort((a, b) => {
            const ta = a.data().updatedAt || a.data().createdAt;
            const tb = b.data().updatedAt || b.data().createdAt;
            return ((tb && tb.toMillis) ? tb.toMillis() : 0) - ((ta && ta.toMillis) ? ta.toMillis() : 0);
        });
        const mySubmission = isSubmitted ? subDocs[0].data() : null;
        const feedback = isSubmitted ? mySubmission.feedback : null;
        const submittedUrl = isSubmitted ? (mySubmission.url || '') : '';
        const submittedAt = isSubmitted ? (mySubmission.updatedAt || mySubmission.createdAt) : null;
        const dueAt = d.dueDate ? new Date(d.dueDate) : null;
        const withinDeadline = !dueAt || isNaN(dueAt.getTime()) || Date.now() <= dueAt.getTime();

        const div = document.createElement('div');
        div.dataset.assignmentId = doc.id;
        div.className = `bg-white p-6 rounded-2xl shadow-sm border-2 ${isSubmitted ? 'border-green-100' : 'border-blue-100'}`;
        div.innerHTML = `
            <div class="flex justify-between items-start mb-4">
                <div>
                    <h3 class="font-bold text-lg">${escapeHtml(d.title)}</h3>
                    <p class="text-sm text-gray-500">${escapeHtml(d.description || '')}</p>
                </div>
                <span data-submit-badge class="text-xs px-3 py-1 rounded-full font-bold ${isSubmitted ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-600'}">${isSubmitted ? '提出済み（出せたよ）' : '未提出（まだ出してない）'}</span>
            </div>
            <div class="text-xs text-gray-400 mb-4">期限（いつまでに出すか）: ${escapeHtml(gbFormatDueDate(d.dueDate))}</div>
            ${isSubmitted ?
                `<div class="bg-green-50 p-3 rounded-lg text-sm text-green-800 space-y-2">
                    <div><strong>提出したURL:</strong> ${submittedUrl ? `<a data-submitted-url href="${sanitizeUrl(submittedUrl)}" target="_blank" rel="noopener noreferrer" class="text-blue-600 underline break-all">${escapeHtml(submittedUrl)}</a>` : '（URLが記録されていません）'}</div>
                    ${submittedAt && submittedAt.toDate ? `<div class="text-xs text-green-700">提出日時: ${escapeHtml(submittedAt.toDate().toLocaleString('ja-JP'))}</div>` : ''}
                    <div><strong>先生からのコメント:</strong> ${escapeHtml(feedback || 'まだありません')}</div>
                </div>
                ${withinDeadline ?
                    `<button data-gb-action="openSubmitModal" data-gb-arg="${escapeHtml(doc.id)}" class="w-full mt-3 bg-white border-2 border-blue-600 text-blue-700 py-3 rounded-xl font-bold hover:bg-blue-50 transition">もう一度出す（再提出・期限内は変更できます）</button>` :
                    `<p class="text-xs text-gray-400 mt-3">期限を過ぎたため、再提出はできません。変更が必要な場合は先生に相談してください。</p>`
                }` :
                `<button data-gb-action="openSubmitModal" data-gb-arg="${escapeHtml(doc.id)}" class="w-full bg-blue-600 text-white py-3 rounded-xl font-bold shadow-lg hover:bg-blue-700 transition">出す（提出する）</button>`
            }
        `;
        list.appendChild(div);
    }
    if (assignDocs.length >= 100) {
        const note = document.createElement('p');
        note.className = 'text-xs text-gray-400';
        note.textContent = '課題が多いため、新しいものから100件までを表示しています。見つからない場合は先生に確認してください。';
        list.appendChild(note);
    }
    } catch (e) { console.error(e); if (classId === primaryClassId) showListError(list, undefined, loadAssignments); }
}

let activeAssignId = null;
let activeAssignTitle = '';
let activeAssignDueDate = '';
let activeSubmissionId = null;

function validateAssignmentUrl(raw) {
    const value = (raw == null ? '' : String(raw)).trim();
    if (!value) return { ok: false, message: 'URLを入力してください' };
    if (value.length > 2000) return { ok: false, message: 'URLが長すぎます（2000文字以内）' };
    if (/\s/.test(value)) return { ok: false, message: 'URLに空白が含まれています。リンク全体をコピーし直してください' };
    let parsed;
    try { parsed = new URL(value); } catch (e) {
        return { ok: false, message: 'URLの形式が正しくありません。https:// から始まるリンクを貼り付けてください' };
    }
    if (parsed.protocol !== 'https:') {
        return { ok: false, message: 'https:// から始まるURLを入力してください' };
    }
    if (!parsed.hostname || (parsed.hostname.indexOf('.') < 0 && parsed.hostname !== 'localhost')) {
        return { ok: false, message: 'URLの形式が正しくありません。リンク全体をコピーし直してください' };
    }
    return { ok: true, url: parsed.href };
}

window.validateSubmitUrlInput = function() {
    const input = document.getElementById('submit-url');
    const hint = document.getElementById('submit-url-hint');
    const checkBtn = document.getElementById('btn-check-submit-url');
    if (!input) return;
    const result = validateAssignmentUrl(input.value);
    if (checkBtn) checkBtn.disabled = !result.ok;
    if (!hint) return;
    if (!input.value.trim()) { hint.classList.add('hidden'); hint.textContent = ''; return; }
    hint.classList.remove('hidden');
    hint.textContent = result.ok ? 'URLの形式はOKです。提出前にリンクを開いて中身を確かめてください。' : result.message;
    hint.className = 'text-xs mt-2 ' + (result.ok ? 'text-green-600' : 'text-red-500');
};

window.checkSubmitUrlLink = function() {
    const input = document.getElementById('submit-url');
    const result = validateAssignmentUrl(input ? input.value : '');
    if (!result.ok) return showDialog(result.message);
    window.open(result.url, '_blank', 'noopener,noreferrer');
};

async function openSubmitModal(id) {
    if (previewWriteBlocked()) return;
    activeAssignId = id;
    activeAssignTitle = '';
    activeAssignDueDate = '';
    activeSubmissionId = null;
    let title = '', desc = '', existingUrl = '';
    try {
        const snap = await db.collection('assignments').doc(id).get();
        if (!snap.exists) {
            await showDialog('この課題は見つかりませんでした。削除された可能性があります。課題一覧を読み込み直します。');
            loadAssignments();
            return;
        }
        title = snap.data().title || ''; desc = snap.data().description || ''; activeAssignDueDate = snap.data().dueDate || '';
    } catch (e) {
        console.error(e);
        await showDialog('課題の読み込みに失敗しました。通信環境を確認して、もう一度お試しください。');
        return;
    }
    try {
        const subSnap = await db.collection('assignments').doc(id).collection('submissions').where('studentId', '==', currentUser.uid).get();
        if (!subSnap.empty) {
            const subDocs = subSnap.docs.slice().sort((a, b) => {
                const ta = a.data().updatedAt || a.data().createdAt;
                const tb = b.data().updatedAt || b.data().createdAt;
                return ((tb && tb.toMillis) ? tb.toMillis() : 0) - ((ta && ta.toMillis) ? ta.toMillis() : 0);
            });
            activeSubmissionId = subDocs[0].id;
            existingUrl = subDocs[0].data().url || '';
        }
    } catch (e) { console.warn('Existing submission lookup failed:', e); }
    activeAssignTitle = title;
    document.getElementById('modal-assign-title').textContent = title || '課題の提出';
    document.getElementById('modal-assign-desc').textContent =
        (activeSubmissionId ? '提出済みの課題です。期限内であれば、URLを変更して再提出できます。' + (desc ? '\n' + desc : '') : desc);
    const submitBtn = document.getElementById('btn-submit-assignment');
    if (submitBtn) submitBtn.textContent = activeSubmissionId ? '再提出する' : '提出する';
    document.getElementById('submit-url').value = existingUrl;
    document.getElementById('submit-modal').classList.remove('hidden');
    validateSubmitUrlInput();
}

async function performSubmitAssignment() {
    if (previewWriteBlocked()) return;
    const result = validateAssignmentUrl(document.getElementById('submit-url').value);
    if (!result.ok) return showDialog(result.message);
    const url = result.url;
    const dueAt = activeAssignDueDate ? new Date(activeAssignDueDate) : null;
    const overdue = !!(dueAt && !isNaN(dueAt.getTime()) && Date.now() > dueAt.getTime());
    if (activeSubmissionId && overdue) {
        return showDialog('期限を過ぎたため、再提出はできません。変更が必要な場合は先生に相談してください。');
    }
    const confirmMsg = [
        activeSubmissionId ? '次の内容で再提出しますか？（前のURLは上書きされます）' : '次の内容で提出しますか？',
        '',
        '課題: ' + (activeAssignTitle || document.getElementById('modal-assign-title').textContent || ''),
        '提出URL: ' + url,
        activeAssignDueDate ? '期限: ' + gbFormatDueDate(activeAssignDueDate) : '',
        (!activeSubmissionId && overdue) ? '※ 期限を過ぎています。' : ''
    ].filter(Boolean).join('\n');
    if (!await showConfirm(confirmMsg, { title: activeSubmissionId ? '再提出の確認' : '提出の確認', okText: activeSubmissionId ? '再提出する' : '提出する' })) return;
    const assignId = activeAssignId;
    const submissionId = activeSubmissionId;
    const ok = await withBusy(document.getElementById('btn-submit-assignment'), '提出中...', async () => {
        if (submissionId) {
            await db.collection('assignments').doc(assignId).collection('submissions').doc(submissionId).update({
                url: url,
                studentName: userData.name,
                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        } else {
            await db.collection('assignments').doc(assignId).collection('submissions').add({
                studentId: currentUser.uid,
                studentName: userData.name,
                url: url,
                createdAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        }
    });
    if (!ok) return;
    document.getElementById('submit-modal').classList.add('hidden');
    const cardEl = document.querySelector('#assignment-list [data-assignment-id="' + CSS.escape(String(assignId)) + '"]');
    if (cardEl) {
        cardEl.classList.remove('border-blue-100');
        cardEl.classList.add('border-green-100');
        const badge = cardEl.querySelector('[data-submit-badge]');
        if (badge) {
            badge.textContent = '提出済み（出せたよ）';
            badge.classList.remove('bg-red-100', 'text-red-600');
            badge.classList.add('bg-green-100', 'text-green-700');
        }
        const urlLink = cardEl.querySelector('[data-submitted-url]');
        if (urlLink) { urlLink.href = url; urlLink.textContent = url; }
        const submitBtn = cardEl.querySelector('[data-gb-action="openSubmitModal"]');
        if (submitBtn && !submissionId) submitBtn.textContent = 'もう一度出す（再提出・期限内は変更できます）';
    }
    showToast(submissionId ? '再提出しました（もう一度出せたよ）' : '提出しました（出せたよ）');
    await loadAssignments();
    loadTodayAssignments(true);
}

document.addEventListener('visibilitychange', () => {
    if (document.hidden || !currentUser || isPreview) return;
    computeTodayTalk();
    renderTodayCard();
});

async function loadSurveys() {
    const classId = primaryClassId;
    const list = document.getElementById('survey-list');
    if (!list) return;
    list.innerHTML = '<p class="text-gray-400 text-sm">読み込み中...</p>';
    try {
    const snap = await db.collection('surveys').where('classId', '==', classId).where('schoolId', '==', userData.schoolId).limit(100).get();
    if (classId !== primaryClassId) return;
    const surveyDocs = []; snap.forEach(d => surveyDocs.push(d));
    surveyDocs.sort((a, b) => ((b.data().createdAt ? b.data().createdAt.toMillis() : 0) - (a.data().createdAt ? a.data().createdAt.toMillis() : 0)));
    list.innerHTML = '';
    if(surveyDocs.length === 0) {
        list.innerHTML = '<p class="text-gray-400 text-sm italic">アンケートはありません</p>';
        return;
    }
    for (const doc of surveyDocs) {
        const d = doc.data();
        const respSnap = await db.collection('surveys').doc(doc.id).collection('responses').where('studentId', '==', currentUser.uid).get();
        if (classId !== primaryClassId) return;
        const isAnswered = !respSnap.empty;
        const myAnswer = isAnswered ? respSnap.docs[0].data() : null;
        const myChoice = myAnswer ? (myAnswer.choice || '') : '';
        const answeredAt = myAnswer ? myAnswer.createdAt : null;

        const div = document.createElement('div');
        div.className = "bg-white p-6 rounded-2xl shadow-sm border border-blue-100";
        div.innerHTML = `
            <div class="flex justify-between items-start mb-2">
                <h3 class="font-bold text-lg">${escapeHtml(d.title)}</h3>
                <span class="text-xs px-2 py-1 rounded font-bold ${isAnswered ? 'bg-gray-100 text-gray-500' : 'bg-blue-100 text-blue-600'}">${isAnswered ? '回答済み（答えたよ）' : '未回答（まだ答えてない）'}</span>
            </div>
            <p class="text-sm text-gray-500 mb-4">${escapeHtml(d.description || '')}</p>
            ${isAnswered ? `<div class="bg-blue-50 p-3 rounded-lg text-sm text-blue-900"><strong>あなたの回答:</strong> ${escapeHtml(myChoice || '（記録がありません）')}${answeredAt && answeredAt.toDate ? `<div class="text-xs text-blue-700 mt-1">回答日時: ${escapeHtml(answeredAt.toDate().toLocaleString('ja-JP'))}</div>` : ''}</div>`
                : `<button data-gb-action="openSurveyModal" data-gb-arg="${escapeHtml(doc.id)}" class="w-full bg-blue-50 text-blue-700 py-3 rounded-xl font-bold hover:bg-blue-100 transition">回答する</button>`}
        `;
        list.appendChild(div);
    }
    if (surveyDocs.length >= 100) {
        const note = document.createElement('p');
        note.className = 'text-xs text-gray-400';
        note.textContent = 'アンケートが多いため、新しいものから100件までを表示しています。見つからない場合は先生に確認してください。';
        list.appendChild(note);
    }
    } catch (e) { console.error(e); if (classId === primaryClassId) showListError(list, undefined, loadSurveys); }
}

let activeSurveyId = null;
let activeSurveyTitle = '';
async function openSurveyModal(id) {
    if (previewWriteBlocked()) return;
    activeSurveyId = id;
    activeSurveyTitle = '';
    let title = '', desc = '', options = [];
    try {
        const snap = await db.collection('surveys').doc(id).get();
        if (!snap.exists) {
            await showDialog('このアンケートは見つかりませんでした。削除された可能性があります。アンケート一覧を読み込み直します。');
            loadSurveys();
            return;
        }
        const sd = snap.data(); title = sd.title || ''; desc = sd.description || ''; options = Array.isArray(sd.options) ? sd.options.filter(o => o) : [];
    } catch (e) {
        console.error(e);
        await showDialog('アンケートの読み込みに失敗しました。通信環境を確認して、もう一度お試しください。');
        return;
    }
    if (!options.length) {
        await showDialog('このアンケートには選択肢が設定されていないため、回答できません。先生に確認してください。');
        return;
    }
    activeSurveyTitle = title;
    document.getElementById('modal-survey-title').textContent = title;
    document.getElementById('modal-survey-desc').textContent = desc;
    const container = document.getElementById('survey-options-container');
    container.innerHTML = '';
    options.forEach(opt => {
        const label = document.createElement('label');
        label.className = "flex items-center gap-3 p-3 border rounded-xl cursor-pointer hover:bg-blue-50 transition";
        label.innerHTML = `<input type="radio" name="survey-opt" value="${escapeHtml(opt)}" class="w-5 h-5 text-blue-600"> <span class="font-bold text-gray-700">${escapeHtml(opt)}</span>`;
        container.appendChild(label);
    });
    document.getElementById('survey-resp-modal').classList.remove('hidden');
}

async function performSubmitSurvey() {
    if (previewWriteBlocked()) return;
    const selected = document.querySelector('input[name="survey-opt"]:checked');
    if(!selected) return showDialog("回答を1つ選んでください");
    const confirmMsg = [
        '次の内容で回答を送信しますか？',
        '',
        'アンケート: ' + (activeSurveyTitle || document.getElementById('modal-survey-title').textContent || ''),
        'あなたの回答: ' + selected.value
    ].join('\n');
    if (!await showConfirm(confirmMsg, { title: '回答の確認', okText: '回答を送信する' })) return;
    const surveyId = activeSurveyId;
    const choice = selected.value;
    const ok = await withBusy(document.getElementById('btn-submit-survey'), '送信中...', async () => {
        await db.collection('surveys').doc(surveyId).collection('responses').add({
            studentId: currentUser.uid,
            choice: choice,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    });
    if (!ok) return;
    document.getElementById('survey-resp-modal').classList.add('hidden');
    showToast('回答を送信しました');
    loadSurveys();
    loadTodaySurvey(true);
}


function studentAnnounceTsMs(doc) {
    const v = doc && doc.data ? doc.data().createdAt : null;
    if (v == null) return Number.MAX_SAFE_INTEGER;
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'number') return v;
    if (typeof v.seconds === 'number') return v.seconds * 1000;
    const t = Date.parse(v);
    return isNaN(t) ? 0 : t;
}
function sortStudentAnnouncementsNewestFirst(docs) {
    docs.sort((a, b) => studentAnnounceTsMs(b) - studentAnnounceTsMs(a));
    return docs;
}

async function loadHomeAnnouncements() {
    const classId = primaryClassId;
    const list = document.getElementById('announce-list-home');
    if(!list) return;
    try {
    const [classSnap, schoolSnap] = await Promise.all([
        db.collection('announcements').where('classId', '==', classId).where('schoolId', '==', userData.schoolId).limit(100).get(),
        db.collection('announcements').where('classId', '==', null).where('schoolId', '==', userData.schoolId).limit(100).get()
    ]);
    if (classId !== primaryClassId) return;
    const homeAnnounceDocs = []; const homeSeenIds = new Set();
    [classSnap, schoolSnap].forEach(s => s.forEach(d => { if (!homeSeenIds.has(d.id)) { homeSeenIds.add(d.id); homeAnnounceDocs.push(d); } }));
    sortStudentAnnouncementsNewestFirst(homeAnnounceDocs);
    todayState.announce = gbCountNewAnnouncements(homeAnnounceDocs, classId);
    renderTodayCard();
    checkUrgentConfirmations(homeAnnounceDocs.filter(doc => doc.data().urgent === true));
    list.innerHTML = '';
    if(homeAnnounceDocs.length === 0) { list.innerHTML = '<p class="text-gray-400 text-sm">お知らせはありません</p>'; return; }
    homeAnnounceDocs.slice(0, 3).forEach(doc => {
        const d = doc.data();
        const date = (d.createdAt && d.createdAt.toDate) ? d.createdAt.toDate().toLocaleDateString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric' }) : '';
        const div = document.createElement('div');
        div.className = "bg-gray-50 p-4 rounded-xl border-l-4 border-blue-400";
        div.innerHTML = `<div class="flex justify-between mb-1"><span class="font-bold text-gray-800 text-sm">${escapeHtml(d.title)}</span><span class="text-xs text-gray-400">${escapeHtml(date)}</span></div><p class="text-xs text-gray-600 truncate">${escapeHtml(d.body)}</p>`;
        list.appendChild(div);
    });
    if (homeAnnounceDocs.length > 3) {
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'w-full bg-white border border-blue-100 rounded-xl py-3 text-sm font-bold text-blue-700 hover:bg-blue-50';
        moreBtn.textContent = 'お知らせをすべて見る（過去の分も）';
        moreBtn.addEventListener('click', () => showStudentSection('announce'));
        list.appendChild(moreBtn);
    }
    } catch (e) { console.error(e); if (classId === primaryClassId) { todayState.announce = { error: true }; renderTodayCard(); showListError(list, undefined, loadHomeAnnouncements); } }
}

async function loadAnnouncementsList() {
    const classId = primaryClassId;
    const list = document.getElementById('announce-list-full');
    if (!list) return;
    list.innerHTML = '<p class="text-gray-400 text-sm">読み込み中...</p>';
    try {
    const [classSnap, schoolSnap] = await Promise.all([
        db.collection('announcements').where('classId', '==', classId).where('schoolId', '==', userData.schoolId).limit(100).get(),
        db.collection('announcements').where('classId', '==', null).where('schoolId', '==', userData.schoolId).limit(100).get()
    ]);
    if (classId !== primaryClassId) return;
    const fullAnnounceDocs = []; const fullSeenIds = new Set();
    [classSnap, schoolSnap].forEach(s => s.forEach(d => { if (!fullSeenIds.has(d.id)) { fullSeenIds.add(d.id); fullAnnounceDocs.push(d); } }));
    sortStudentAnnouncementsNewestFirst(fullAnnounceDocs);
    gbMarkAnnouncementsSeen(classId);
    list.innerHTML = '';
    if(fullAnnounceDocs.length === 0) { list.innerHTML = '<p class="text-gray-400">お知らせはありません</p>'; return; }
    fullAnnounceDocs.forEach(doc => {
        const d = doc.data();
        const date = (d.createdAt && d.createdAt.toDate) ? d.createdAt.toDate().toLocaleDateString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric' }) : '';
        const div = document.createElement('div');
        div.className = "bg-white p-6 rounded-2xl shadow-sm border border-blue-50";
        div.innerHTML = `<div class="flex justify-between mb-2"><span class="font-bold text-lg">${escapeHtml(d.title)}</span><span class="text-xs text-gray-400">${escapeHtml(date)}</span></div><p class="text-sm text-gray-700 whitespace-pre-wrap leading-relaxed">${escapeHtml(d.body)}</p>`;
        list.appendChild(div);
    });
    } catch (e) { console.error(e); if (classId === primaryClassId) showListError(list, undefined, loadAnnouncementsList); }
}

let urgentQueue = [];

async function checkUrgentConfirmations(urgentDocs) {
    if (!currentUser || isPreview) { urgentQueue = []; renderUrgentBanner(); return; }
    const results = await Promise.all(urgentDocs.map(async doc => {
        try {
            const conf = await db.collection('announcements').doc(doc.id).collection('confirmations').doc(currentUser.uid).get();
            return conf.exists ? null : { id: doc.id, title: doc.data().title || '', body: doc.data().body || '', createdAt: doc.data().createdAt || null };
        } catch (e) {
            console.warn('Urgent confirmation check failed:', e);
            return null;
        }
    }));
    urgentQueue = results.filter(Boolean);
    renderUrgentBanner();
}

function renderUrgentBanner() {
    const banner = document.getElementById('urgent-banner');
    if (!banner) return;
    const item = urgentQueue[0];
    const sig = item ? (item.id + ':' + urgentQueue.length + ':' + (item.title || '') + ':' + (item.body || '')) : '';
    if (item && banner.dataset.urgentSig === sig && !banner.classList.contains('hidden')) return;
    banner.innerHTML = '';
    if (!urgentQueue.length) { banner.dataset.urgentSig = ''; banner.classList.add('hidden'); return; }
    banner.dataset.urgentSig = sig;
    banner.setAttribute('role', 'alert');
    banner.setAttribute('aria-live', 'assertive');
    banner.setAttribute('aria-atomic', 'true');
    banner.classList.remove('hidden');
    const box = document.createElement('div');
    box.className = 'bg-red-50 border-l-8 border-red-500 rounded-2xl p-5 shadow-sm';
    const head = document.createElement('div');
    head.className = 'flex flex-wrap items-center gap-2 mb-2';
    const badge = document.createElement('span');
    badge.className = 'bg-red-600 text-white text-xs px-2 py-1 rounded-full font-bold';
    badge.textContent = '緊急連絡';
    head.appendChild(badge);
    if (urgentQueue.length > 1) {
        const count = document.createElement('span');
        count.className = 'text-xs font-bold text-red-700';
        count.textContent = `未確認 ${urgentQueue.length} 件`;
        head.appendChild(count);
    }
    const date = document.createElement('span');
    date.className = 'text-xs text-gray-500 ml-auto';
    date.textContent = (item.createdAt && item.createdAt.toDate) ? item.createdAt.toDate().toLocaleString('ja-JP') : '';
    head.appendChild(date);
    box.appendChild(head);
    const title = document.createElement('h2');
    title.className = 'font-bold text-lg text-red-800 mb-1';
    title.textContent = item.title;
    box.appendChild(title);
    const body = document.createElement('p');
    body.id = 'urgent-banner-body';
    body.className = 'text-sm text-gray-700 whitespace-pre-wrap mb-3';
    body.textContent = item.body;
    box.appendChild(body);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bg-red-600 text-white px-5 py-2 rounded-xl font-bold hover:bg-red-700 transition';
    btn.textContent = '確認しました';
    btn.setAttribute('aria-label', '緊急連絡「' + (item.title || '') + '」を確認しました');
    btn.setAttribute('aria-describedby', 'urgent-banner-body');
    btn.setAttribute('aria-label', '緊急連絡「' + (item.title || '') + '」を確認しました');
    btn.setAttribute('aria-describedby', 'urgent-banner-body');
    btn.addEventListener('click', () => confirmUrgent(item.id));
    box.appendChild(btn);
    banner.appendChild(box);
}

async function confirmUrgent(announceId) {
    if (previewWriteBlocked()) return;
    try {
        await db.collection('announcements').doc(announceId).collection('confirmations').doc(currentUser.uid)
            .set({ confirmedAt: firebase.firestore.FieldValue.serverTimestamp() });
        urgentQueue = urgentQueue.filter(a => a.id !== announceId);
        renderUrgentBanner();
    } catch (e) {
        console.error(e);
        await showDialog('確認の記録に失敗しました。通信環境を確認して、もう一度お試しください。');
    }
}

let todayEventsClassId = null;
async function loadTodayEvents(force) {
    if (isPreview || !currentUser || !primaryClassId || !userData) { todayState.events = { skip: true }; renderTodayCard(); return; }
    if (!force && todayEventsClassId === primaryClassId && todayState.events && !todayState.events.skip) return;
    const classId = primaryClassId;
    todayEventsClassId = classId;
    try {
        const start = gbLocalDateStr();
        const endDate = new Date();
        endDate.setDate(endDate.getDate() + 7);
        const snap = await db.collection('schoolEvents')
            .where('schoolId', '==', userData.schoolId)
            .where('date', '>=', start).where('date', '<=', gbLocalDateStr(endDate))
            .get();
        if (classId !== primaryClassId) return;
        const items = [];
        snap.forEach(d => {
            const data = d.data();
            if (!data.classId || data.classId === classId) items.push({ date: data.date || '', title: data.title || '' });
        });
        items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        todayState.events = { items: items.slice(0, 2) };
    } catch (e) {
        console.warn('Today events load failed:', e);
        if (classId !== primaryClassId) return;
        todayState.events = { skip: true };
    }
    renderTodayCard();
}

async function loadUnifiedPortal(schoolId) {
    const classId = primaryClassId;
    const gridClass = document.getElementById('app-grid-class');
    const gridSchool = document.getElementById('app-grid-school');
    if(!gridClass || !gridSchool) return;
    gridClass.innerHTML = ''; gridSchool.innerHTML = '';

    let portalLoadFailed = false;
    try {
        const snapTenant = await db.collection('portal_links').where('tenantId', '==', userData.tenantId).where('isTenantWide', '==', true).get();
        if (classId !== primaryClassId) return;
        snapTenant.forEach(doc => renderPortalLink(doc.data(), gridSchool));
    } catch (e) { console.warn('Tenant-wide portal links unavailable:', e); portalLoadFailed = true; }

    try {
        const snapSchool = await db.collection('portal_links').where('schoolId', '==', schoolId).where('isSchoolWide', '==', true).get();
        if (classId !== primaryClassId) return;
        snapSchool.forEach(doc => renderPortalLink(doc.data(), gridSchool));
    } catch (e) { console.warn('School-wide portal links unavailable:', e); portalLoadFailed = true; }

    if (classId !== primaryClassId) return;
    try {
        const snapClass = await db.collection('portal_links').where('classId', '==', classId).where('schoolId', '==', userData.schoolId).get();
        if (classId !== primaryClassId) return;
        snapClass.forEach(doc => renderPortalLink(doc.data(), gridClass));
    } catch (e) { console.warn('Class portal links unavailable:', e); portalLoadFailed = true; }
    if (classId !== primaryClassId) return;
    const portalEmptyText = portalLoadFailed
        ? 'アプリ一覧を読み込めませんでした。通信環境を確認して、ページを再読み込みしてください。'
        : '登録されたアプリはありません';
    if (!gridClass.children.length) gridClass.innerHTML = '<p class="gb-empty gb-grid-span-all">' + portalEmptyText + '</p>';
    if (!gridSchool.children.length) gridSchool.innerHTML = '<p class="gb-empty gb-grid-span-all">' + portalEmptyText + '</p>';
}

function renderPortalLink(d, container) {
    const url = (function(){ try { var u = new URL(d.url, window.location.href); return (u.protocol === 'https:') ? u.href : null; } catch (e) { return null; } })();
    const a = document.createElement(url && !isPreview ? 'a' : 'div');
    if (url && !isPreview) { a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; }
    a.className = "bg-white p-4 rounded-2xl shadow-sm border border-blue-50 flex flex-col items-center hover:shadow-md transition transform hover:-translate-y-1";
    const iconUrl = d.iconUrl ? sanitizeUrl(d.iconUrl) : '#';
    const iconHtml = iconUrl !== '#'
        ? `<img src="${iconUrl}" alt="" class="w-12 h-12 mb-2 rounded-xl object-cover shadow-sm">`
        : '<span class="w-12 h-12 mb-2 rounded-xl bg-blue-100 text-blue-600 flex items-center justify-center text-xl"><i class="fa-solid fa-globe"></i></span>';
    const ruby = typeof d.titleRuby === 'string' ? d.titleRuby.trim() : '';
    const titleHtml = (ruby && ruby !== d.title) ? `<ruby class="gb-ruby">${escapeHtml(d.title)}<rt>${escapeHtml(ruby)}</rt></ruby>` : escapeHtml(d.title);
    a.innerHTML = iconHtml + `<span class="text-[10px] font-bold text-center leading-tight text-gray-700">${titleHtml}</span>`
        + (url ? '' : '<span class="text-[10px] text-gray-400 text-center">リンク未設定</span>');
    container.appendChild(a);
}

let activitiesUnsubscribe = null;
let boardsUnsubscribe = null;
let boardsLoadTimer = null;
let boardsServerConfirmed = false;

function renderBoardsLoadError() {
    const list = document.getElementById('wb-list');
    if (!list) return;
    const wbCard = document.getElementById('wb-card');
    if (wbCard) wbCard.classList.remove('hidden');
    updateLiveToolsVisibility();
    list.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'text-red-500 text-sm text-center py-4';
    p.textContent = 'ボード一覧を読み込めませんでした';
    list.appendChild(p);
    const wrap = document.createElement('div');
    wrap.className = 'text-center pb-2';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gb-btn gb-btn-sm';
    btn.textContent = '再読み込み';
    btn.addEventListener('click', () => loadUnifiedActivities());
    wrap.appendChild(btn);
    list.appendChild(wrap);
}

function loadUnifiedActivities() {
    if (activitiesUnsubscribe) { activitiesUnsubscribe(); activitiesUnsubscribe = null; }
    if (boardsUnsubscribe) { boardsUnsubscribe(); boardsUnsubscribe = null; }
    if (boardsLoadTimer) { clearTimeout(boardsLoadTimer); boardsLoadTimer = null; }
    boardsServerConfirmed = false;
    if (!primaryClassId) {
        const txt0 = document.getElementById('ss-status-text');
        if (txt0) txt0.textContent = '共有されていません';
        const list0 = document.getElementById('wb-list');
        if (list0) list0.innerHTML = '<p class="text-gray-400 text-sm text-center py-4">クラスが選択されていません</p>';
        return;
    }
    activitiesUnsubscribe = db.collection('activities').doc(`screenshare_${primaryClassId}`).onSnapshot(doc => {
        updateScreenShareUI(doc.exists && doc.data().isPresenting, primaryClassId);
    }, err => {
        console.warn('Screen share status unavailable (treating as not sharing):', err);
        updateScreenShareUI(false, primaryClassId);
        const txt = document.getElementById('ss-status-text');
        if (txt) txt.textContent = '共有されていません';
    });
    boardsLoadTimer = setTimeout(() => {
        boardsLoadTimer = null;
        if (!boardsServerConfirmed) renderBoardsLoadError();
    }, 12000);
    boardsUnsubscribe = db.collection('classes').doc(primaryClassId).collection('active_boards').onSnapshot(snap => {
        if (!snap.empty || (snap.metadata && !snap.metadata.fromCache)) {
            boardsServerConfirmed = true;
            if (boardsLoadTimer) { clearTimeout(boardsLoadTimer); boardsLoadTimer = null; }
        }
        const list = document.getElementById('wb-list');
        list.innerHTML = '';
        const wbCard = document.getElementById('wb-card');
        if (wbCard) wbCard.classList.toggle('hidden', snap.empty && !(snap.metadata && snap.metadata.fromCache));
        updateLiveToolsVisibility();
        if (snap.empty) {
            if (snap.metadata && snap.metadata.fromCache) {
                list.innerHTML = '<p class="text-gray-400 text-sm text-center py-4">読み込み中...</p>';
            } else {
                list.innerHTML = '<p class="text-gray-400 text-sm text-center py-4">開催中のボードはありません</p>';
            }
            return;
        }
        snap.forEach(doc => {
            const b = doc.data();
            const div = document.createElement('div');
            div.className = "flex justify-between items-center bg-blue-50 p-3 rounded-xl border border-blue-100 mb-2";
            div.innerHTML = `<div><span class="font-bold text-blue-900 text-sm">${escapeHtml(b.name)}</span></div><button class="bg-blue-600 text-white px-4 py-1 rounded-lg text-xs font-bold shadow-sm">参加</button>`;
            const boardId = doc.id;
            const boardClassId = primaryClassId;
            div.querySelector('button').addEventListener('click', () => joinActivity('whiteboard', boardId, boardClassId));
            list.appendChild(div);
        });
    }, err => {
        console.error(err);
        boardsServerConfirmed = true;
        if (boardsLoadTimer) { clearTimeout(boardsLoadTimer); boardsLoadTimer = null; }
        renderBoardsLoadError();
    });
}

function updateLiveToolsVisibility() {
    const wrap = document.getElementById('live-tools');
    if (!wrap) return;
    const ss = document.getElementById('ss-card');
    const wb = document.getElementById('wb-card');
    const any = (ss && !ss.classList.contains('hidden')) || (wb && !wb.classList.contains('hidden'));
    wrap.classList.toggle('hidden', !any);
}

function updateScreenShareUI(isPresenting, cid) {
    const card = document.getElementById('ss-card');
    const btn = document.getElementById('btn-join-ss');
    const txt = document.getElementById('ss-status-text');
    card.classList.toggle('hidden', !isPresenting);
    updateLiveToolsVisibility();
    if(isPresenting) {
        card.classList.remove('opacity-50', 'border-gray-300'); card.classList.add('border-green-400', 'shadow-lg');
        btn.disabled = false; btn.classList.replace('bg-gray-400', 'bg-green-500'); btn.classList.remove('cursor-not-allowed');
        txt.textContent = "開催中"; txt.classList.replace('bg-gray-200', 'bg-green-100'); txt.classList.replace('text-gray-600', 'text-green-700');
        if (btn._gbOnClick) btn.removeEventListener('click', btn._gbOnClick);
        btn._gbOnClick = () => joinActivity('screenshare', null, cid);
        btn.addEventListener('click', btn._gbOnClick);
    } else {
        card.classList.add('opacity-50', 'border-gray-300'); card.classList.remove('border-green-400', 'shadow-lg');
        btn.disabled = true; btn.classList.replace('bg-green-500', 'bg-gray-400'); btn.classList.add('cursor-not-allowed');
        txt.textContent = "共有されていません"; txt.classList.replace('bg-green-100', 'bg-gray-200'); txt.classList.replace('text-green-700', 'text-gray-600');
    }
}

function joinActivity(type, boardId, cid) {
    if(isPreview) return;
    const targetClassId = cid || primaryClassId;
    if (!targetClassId || !ownClassIdSet().has(targetClassId)) return showDialog('所属していないクラスには参加できません');
    cid = targetClassId;
    if(type==='screenshare') window.location.href=`screenshare.html?classId=${encodeURIComponent(cid)}`;
    else window.location.href=`whiteboard.html?classId=${encodeURIComponent(cid)}&boardId=${encodeURIComponent(boardId)}`;
}

async function checkDailyRecordFeature() {
    if (!userData || !userData.schoolId) { dailyRecordEnabled = true; return true; }
    try {
        const schoolDoc = await db.collection('schools').doc(userData.schoolId).get();
        dailyRecordEnabled = !(schoolDoc.exists && schoolDoc.data().features && schoolDoc.data().features.dailyRecord === false);
    } catch (e) {
        console.warn('Daily record feature check failed:', e);
        dailyRecordEnabled = true;
    }
    if (!dailyRecordEnabled) {
        todayState.health = { skip: true };
        const tab = document.getElementById('tab-daily');
        const panel = document.getElementById('panel-daily');
        if (tab) tab.classList.add('hidden');
        if (panel) panel.classList.add('hidden');
        if (typeof switchAttendTab === 'function') switchAttendTab('absent');
    }
    renderTodayCard();
    return dailyRecordEnabled;
}

const MOOD_LABELS = { good: '😊 げんき', normal: '😐 ふつう', bad: '😫 つらい' };
function moodLabel(mood) { return MOOD_LABELS[mood] || String(mood || ''); }

function renderDailyDoneDetail(record) {
    const el = document.getElementById('daily-done-detail');
    if (!el) return;
    if (!record) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    const temp = record.temperature;
    const tempText = (temp == null || temp === '') ? '（記録なし）' : (Number(temp).toFixed(1) + ' ℃');
    el.innerHTML = '';
    const head = document.createElement('p');
    head.className = 'font-bold text-gray-700 mb-2';
    head.textContent = '送信した内容';
    el.appendChild(head);
    [['気分', moodLabel(record.mood)], ['体温', tempText], ['コメント', record.comment || '（なし）']].forEach(pair => {
        const row = document.createElement('p');
        const label = document.createElement('strong');
        label.textContent = pair[0] + ': ';
        row.appendChild(label);
        row.appendChild(document.createTextNode(String(pair[1])));
        el.appendChild(row);
    });
    el.classList.remove('hidden');
}

async function checkDailySubmission() {
    try {
    const snap = await db.collection('daily_records').where('studentId', '==', currentUser.uid).orderBy('createdAt', 'desc').limit(10).get();
    const dailyDoc = snap.docs.find(doc => !doc.data().sos);
    let submittedToday = false;
    if(dailyDoc) {
        const d = dailyDoc.data();
        const rDate = d.createdAt ? d.createdAt.toDate() : new Date(0);
        const today = new Date();
        if(rDate.toDateString() === today.toDateString()) {
            submittedToday = true;
            const formEl = document.getElementById('daily-form');
            const doneEl = document.getElementById('daily-done');
            if (formEl) formEl.classList.add('hidden');
            if (doneEl) doneEl.classList.remove('hidden');
            renderDailyDoneDetail(d);
        }
    }
    todayState.health = { submitted: submittedToday };
    renderTodayCard();
    } catch (e) {
        console.warn('checkDailySubmission failed:', e);
        const warn = document.getElementById('daily-check-warning');
        if (warn) warn.classList.remove('hidden');
        todayState.health = { error: true };
        renderTodayCard();
    }
}

async function submitDaily() {
    if (previewWriteBlocked()) return;
    if (dailyRecordEnabled === false) return showDialog("この学校では健康観察は行っていません");
    if(!selectedMood) return showDialog("気分を選択してね");
    const tempRaw = document.getElementById('temp').value;
    if(!tempRaw) return showDialog("体温を入力してね");
    const temp = Number(tempRaw);
    if (!Number.isFinite(temp) || temp < 30 || temp > 45) return showDialog("体温は30.0〜45.0℃の範囲で入力してね");
    if (Math.abs(temp * 10 - Math.round(temp * 10)) > 1e-9) return showDialog("体温は36.5のように、小数点以下1桁で入力してね");
    const comment = document.getElementById('daily-comment').value.trim();
    if (comment.length > 500) return showDialog("コメントは500文字以内で入力してね");
    const confirmMsg = [
        '次の内容で健康観察を送信しますか？',
        '',
        '気分: ' + moodLabel(selectedMood),
        '体温: ' + temp.toFixed(1) + ' ℃',
        'コメント: ' + (comment || '（なし）')
    ].join('\n');
    if (!await showConfirm(confirmMsg, { title: '送信の確認', okText: 'この内容で送信する' })) return;
    const mood = selectedMood;
    const ok = await withBusy(document.getElementById('btn-submit-daily'), '送信中...', async () => {
        await db.collection('daily_records').add({
        studentId: currentUser.uid, studentName: userData.name, classId: primaryClassId, schoolId: userData.schoolId,
        tenantId: userData.tenantId,
        mood: mood, temperature: temp, comment: comment,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    });
    if (!ok) return;
    document.getElementById('daily-form').classList.add('hidden');
    document.getElementById('daily-done').classList.remove('hidden');
    renderDailyDoneDetail({ mood: mood, temperature: temp, comment: comment });
    todayState.health = { submitted: true };
    renderTodayCard();
}

window.switchAttendTab = function(tab) {
    const dailyPanel = document.getElementById('panel-daily');
    const absentPanel = document.getElementById('panel-absent');
    const dailyTab = document.getElementById('tab-daily');
    const absentTab = document.getElementById('tab-absent');
    if (!dailyPanel || !absentPanel) return;
    dailyPanel.classList.toggle('hidden', tab!=='daily');
    absentPanel.classList.toggle('hidden', tab!=='absent');
    if (dailyTab) {
        dailyTab.classList.toggle('border-blue-500', tab==='daily');
        dailyTab.classList.toggle('text-blue-600', tab==='daily');
    }
    if (absentTab) {
        absentTab.classList.toggle('border-blue-500', tab==='absent');
        absentTab.classList.toggle('text-blue-600', tab==='absent');
    }
    if (tab === 'absent') {
        const dateEl = document.getElementById('attend-date');
        if (dateEl && !dateEl.value) dateEl.value = gbLocalDateStr();
        loadAttendanceHistory();
    }
}

window.toggleSuspendDate = function(show) {
    const container = document.getElementById('suspend-container');
    if (container) container.classList.toggle('hidden', !show);
};

const ATTEND_TYPE_LABELS = { absent: '欠席', late: '遅刻', suspend: '出席停止', early: '早退', present: '出席' };
function attendTypeLabel(type) { return ATTEND_TYPE_LABELS[type] || String(type || ''); }

function formatAttendDate(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr || '');
    if (!m) return String(dateStr || '');
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (isNaN(d.getTime())) return String(dateStr);
    return d.toLocaleDateString('ja-JP', { month: 'long', day: 'numeric', weekday: 'short' });
}

async function loadAttendanceHistory() {
    const list = document.getElementById('attendance-history');
    if (!list) return;
    if (isPreview) {
        list.innerHTML = '<p class="text-gray-400 text-sm">プレビューでは履歴は表示されません</p>';
        return;
    }
    if (!currentUser) return;
    list.innerHTML = '<p class="text-gray-400 text-sm">読み込み中...</p>';
    try {
        const snap = await db.collection('attendance').where('studentId', '==', currentUser.uid).get();
        const docs = snap.docs.slice().sort((a, b) => {
            const ta = a.data().createdAt, tb = b.data().createdAt;
            const byCreated = ((tb && tb.toMillis) ? tb.toMillis() : 0) - ((ta && ta.toMillis) ? ta.toMillis() : 0);
            if (byCreated !== 0) return byCreated;
            return String(b.data().date || '').localeCompare(String(a.data().date || ''));
        });
        list.innerHTML = '';
        if (!docs.length) {
            list.innerHTML = '<p class="text-gray-400 text-sm italic">送信した連絡はまだありません</p>';
            return;
        }
        const todayStr = gbLocalDateStr();
        docs.slice(0, 10).forEach(doc => {
            const d = doc.data();
            const cancellable = typeof d.date === 'string' && d.date >= todayStr;
            const div = document.createElement('div');
            div.className = 'border border-gray-100 rounded-xl p-4 bg-gray-50';
            const head = document.createElement('div');
            head.className = 'flex flex-wrap items-center gap-2 mb-1';
            const badge = document.createElement('span');
            badge.className = 'text-xs px-2 py-1 rounded-full font-bold bg-red-100 text-red-700';
            badge.textContent = attendTypeLabel(d.type);
            head.appendChild(badge);
            const dateEl = document.createElement('span');
            dateEl.className = 'font-bold text-gray-800 text-sm';
            dateEl.textContent = formatAttendDate(d.date) + (d.type === 'suspend' && d.suspendUntil ? ' 〜 ' + formatAttendDate(d.suspendUntil) : '');
            head.appendChild(dateEl);
            if (d.createdAt && d.createdAt.toDate) {
                const sentEl = document.createElement('span');
                sentEl.className = 'text-xs text-gray-400 ml-auto';
                sentEl.textContent = '送信: ' + d.createdAt.toDate().toLocaleString('ja-JP');
                head.appendChild(sentEl);
            }
            div.appendChild(head);
            const reasonEl = document.createElement('p');
            reasonEl.className = 'text-sm text-gray-600 whitespace-pre-wrap break-words';
            reasonEl.textContent = '理由: ' + (d.reason || '（記録なし）');
            div.appendChild(reasonEl);
            if (cancellable) {
                const cancelBtn = document.createElement('button');
                cancelBtn.type = 'button';
                cancelBtn.className = 'mt-3 text-sm font-bold text-red-600 border border-red-200 bg-white px-4 py-1.5 rounded-lg hover:bg-red-50 transition';
                cancelBtn.textContent = 'この連絡を取り消す';
                cancelBtn.addEventListener('click', () => cancelAttendance(doc.id, d));
                div.appendChild(cancelBtn);
            } else {
                const note = document.createElement('p');
                note.className = 'text-xs text-gray-400 mt-2';
                note.textContent = '日付を過ぎた連絡は取り消せません。変更が必要な場合は先生に相談してください。';
                div.appendChild(note);
            }
            list.appendChild(div);
        });
        if (docs.length > 10) {
            const more = document.createElement('p');
            more.className = 'text-xs text-gray-400';
            more.textContent = 'ほか ' + (docs.length - 10) + ' 件の連絡があります（直近10件を表示）';
            list.appendChild(more);
        }
    } catch (e) {
        console.error(e);
        showListError(list, '履歴の読み込みに失敗しました。通信環境を確認してください。', loadAttendanceHistory);
    }
}

async function cancelAttendance(attendId, record) {
    if (previewWriteBlocked()) return;
    const label = formatAttendDate(record.date) + 'の' + attendTypeLabel(record.type) + '連絡';
    const confirmMsg = [
        label + 'を取り消しますか？',
        '取り消すと先生の画面からもこの連絡が消えます。',
        '',
        '日付: ' + formatAttendDate(record.date) + (record.type === 'suspend' && record.suspendUntil ? ' 〜 ' + formatAttendDate(record.suspendUntil) : ''),
        '区分: ' + attendTypeLabel(record.type),
        '理由: ' + (record.reason || '（記録なし）')
    ].join('\n');
    if (!await showConfirm(confirmMsg, { title: '連絡の取り消し', danger: true, okText: label + 'を取り消す' })) return;
    try {
        await db.collection('attendance').doc(attendId).delete();
    } catch (e) {
        console.error(e);
        await showDialog('取り消しに失敗しました。学校側の設定で取り消せない場合があります。先生に直接連絡してください。\n(' + (e && e.message ? e.message : e) + ')');
        return;
    }
    showToast(label + 'を取り消しました');
    loadAttendanceHistory();
}

window.submitAttendance = async function() {
    if (previewWriteBlocked()) return;
    const date = document.getElementById('attend-date').value;
    const typeEl = document.querySelector('input[name="attend-type"]:checked');
    const type = typeEl ? typeEl.value : '';
    const reason = document.getElementById('attend-reason').value.trim();
    const suspendUntil = document.getElementById('suspend-until').value;
    const todayStr = gbLocalDateStr();
    if (!date) return showDialog('日付を選択してね');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || gbLocalDateStr(new Date(date + 'T00:00:00')) !== date) return showDialog('日付の形式が正しくありません。カレンダーから選び直してください。');
    if (date < todayStr) return showDialog('過去の日付は選べません。今日以降の日付を選んでください。\n過去の欠席・遅刻について連絡が必要な場合は先生に相談してください。');
    const maxDate = new Date(); maxDate.setFullYear(maxDate.getFullYear() + 1);
    if (date > gbLocalDateStr(maxDate)) return showDialog('日付が1年以上先になっています。入力ミスがないか確かめてください');
    if (!type) return showDialog('区分を選んでね');
    if (!reason) return showDialog('理由を入力してね（必須です）');
    if (reason.length > 1000) return showDialog('理由は1000文字以内で入力してね');
    if (type === 'suspend') {
        if (!suspendUntil) return showDialog('出席停止の終了日（いつまで休むか）を選んでね');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(suspendUntil) || gbLocalDateStr(new Date(suspendUntil + 'T00:00:00')) !== suspendUntil) return showDialog('終了日の形式が正しくありません。カレンダーから選び直してください。');
        if (suspendUntil < date) return showDialog('終了日が開始日より前になっています。日付を確かめてください');
        if (suspendUntil > gbLocalDateStr(maxDate)) return showDialog('終了日が1年以上先になっています。入力ミスがないか確かめてください');
    }
    const confirmMsg = [
        '次の内容で連絡を送信しますか？',
        '',
        '日付: ' + formatAttendDate(date) + (type === 'suspend' ? ' 〜 ' + formatAttendDate(suspendUntil) : ''),
        '区分: ' + attendTypeLabel(type),
        '理由: ' + reason
    ].join('\n');
    if (!await showConfirm(confirmMsg, { title: '連絡の確認', okText: 'この内容で送信する' })) return;
    try {
        const existingSnap = await db.collection('attendance').where('studentId', '==', currentUser.uid).where('date', '==', date).get();
        if (!existingSnap.empty) {
            const existingLabels = [];
            existingSnap.forEach(d => existingLabels.push(attendTypeLabel(d.data().type)));
            if (!await showConfirm(formatAttendDate(date) + ' には、すでに「' + existingLabels.join('・') + '」の連絡を送信しています。\n追加でもう1件送信しますか？（内容を直したい場合は、履歴から前の連絡を取り消してから送信してください）', { title: '送信済みの連絡があります', okText: '追加で送信する' })) return;
        }
    } catch (e) { console.warn('既存連絡の確認に失敗しました (送信は続行):', e); }
    const ok = await withBusy(document.getElementById('btn-submit-attendance'), '送信中...', async () => {
        await db.collection('attendance').add({
        studentId: currentUser.uid, studentName: userData.name, classId: primaryClassId, schoolId: userData.schoolId,
        tenantId: userData.tenantId,
        date, type, reason: reason,
        suspendUntil: type === 'suspend' ? suspendUntil : null,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    });
    if (!ok) return;
    document.getElementById('attend-reason').value = '';
    document.getElementById('suspend-until').value = '';
    showToast('連絡を送信しました（' + formatAttendDate(date) + '・' + attendTypeLabel(type) + '）');
    loadAttendanceHistory();
}

function selectMood(mood, btn) {
    selectedMood = mood;
    document.querySelectorAll('.mood-btn').forEach(b => b.classList.remove('selected', 'bg-yellow-100', 'bg-gray-100', 'bg-red-100'));
    const color = mood==='good' ? 'bg-yellow-100' : mood==='normal' ? 'bg-gray-100' : 'bg-red-100';
    btn.classList.add('selected', color);
    if (mood === 'bad') {
        const details = document.getElementById('daily-comment-details');
        if (details) details.open = true;
    }
}
