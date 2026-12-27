// 時間割ページ (第2波-a)
// 2層構造: 標準の時間割 = classes 文書の schedule フィールド (曜日ごとの事前設定)、
// その日だけの変更 = classes/{classId}/scheduleOverrides/{YYYY-MM-DD}。
// 期間指定の変更も同じ override を対象日分まとめて書く (新しいコレクションは作らない)。
// その日の表示は override があればそれを、無ければ標準を使う。
// 読み取りは表示時の取得のみ (購読・定期取得はしない)。

let ttUser = null;
let ttProfile = null;
let ttClasses = [];          // { id, name, schedule, schoolId, tenantId, type }
let ttClassId = null;
let ttWeekOffset = 0;        // 表示中の週 (0 = 今週)
let ttSelectedDate = null;   // 日表示で選択中の日付 (YYYY-MM-DD)
let ttOverrideCache = {};    // dateStr -> { periods, note } | null (クラス切替でリセット)
let ttOverrideLoadFailed = new Set(); // 読み込み失敗日 (「変更なし」と誤認させないため表示で警告する)

const TT_DAY_LABELS = ['日', '月', '火', '水', '木', '金', '土'];

// 期間指定の上限は365日 (2026-12-27 ユーザー決定)。書込みは400件バッチ分割。
const TT_RANGE_MAX_DAYS = 365;
let ttSaving = false;        // 保存の二重実行防止

// ローカル日付 (JST) の YYYY-MM-DD。toISOString() は UTC 基準で日付がずれるため使わない。
function ttLocalDateStr(d) {
    const x = d || new Date();
    const m = String(x.getMonth() + 1).padStart(2, '0');
    const day = String(x.getDate()).padStart(2, '0');
    return `${x.getFullYear()}-${m}-${day}`;
}

function ttParseDateStr(str) {
    const p = (str || '').split('-').map(Number);
    if (p.length !== 3 || p.some(isNaN)) return new Date();
    return new Date(p[0], p[1] - 1, p[2]);
}

// 1日分のエントリを { period, subject } に正規化する (ダッシュボードと同じ寛容な解釈)
function ttNormalizeDayEntries(entries) {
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

// 標準の時間割から、曜日番号 (0=日..6=土) の分を取り出す
function ttStandardEntries(classData, day) {
    const s = classData && classData.schedule;
    if (!s) return null;
    let entries = null;
    if (Array.isArray(s)) {
        entries = s[day];
    } else if (typeof s === 'object') {
        const keys = [String(day),
            ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][day],
            TT_DAY_LABELS[day]];
        for (const k of keys) { if (Array.isArray(s[k])) { entries = s[k]; break; } }
    }
    return ttNormalizeDayEntries(entries);
}

// 表示用: 空き時限も含めて 1限から最後の時限まで並べる (subject が空 = 空き)
function ttEntriesWithGaps(entries) {
    if (!entries || !entries.length) return entries;
    const byPeriod = {};
    let max = 0;
    entries.forEach(e => { byPeriod[e.period] = e.subject; if (e.period > max) max = e.period; });
    const out = [];
    for (let p = 1; p <= max; p++) out.push({ period: p, subject: byPeriod[p] || '' });
    return out;
}

function ttCurrentClass() {
    return ttClasses.find(c => c.id === ttClassId) || null;
}

// その日の実効エントリ (override 優先) と、override の有無・メモを返す
function ttEffectiveFor(dateStr) {
    const cls = ttCurrentClass();
    const ov = ttOverrideCache[dateStr];
    if (ov) return { entries: ttNormalizeDayEntries(ov.periods), overridden: true, note: ov.note || '' };
    return { entries: ttStandardEntries(cls, ttParseDateStr(dateStr).getDay()), overridden: false, note: '' };
}

// 編集できるのは担当の先生と学校管理者だけ (生徒・テナント管理者は閲覧のみ)
function ttCanEdit() {
    return ttProfile && (ttProfile.role === 'teacher' || ttProfile.role === 'school_admin');
}


// 最後に選択したクラス (先生ダッシュボードと共通キー。本人分のみ・
// ログアウト時に js/auth.js が gb-last-class: を消去する)。
// 採用時は必ず読み込み済みクラス一覧に含まれるか確認する。
function ttSavedClassId() {
    if (!ttUser || !ttUser.uid) return null;
    try { return localStorage.getItem('gb-last-class:' + ttUser.uid); } catch (e) { return null; }
}
function ttSaveClassId(classId) {
    if (!ttUser || !ttUser.uid || !classId) return;
    try { localStorage.setItem('gb-last-class:' + ttUser.uid, classId); } catch (e) { /* 保存できなくても表示は続ける */ }
}
function ttShortName(name, fallback) {
    const s = String(name || '').trim() || fallback || '';
    return s.length > 30 ? s.slice(0, 30) + '…' : s;
}

window.__firebaseReady.then(() => {
    auth.onAuthStateChanged(async user => {
        if (!user) { window.location.href = 'login.html'; return; }
        ttUser = user;
        let doc;
        try {
            doc = await db.collection('users').doc(user.uid).get();
        } catch (e) {
            console.error(e);
            await showDialog('プロフィールの読み込みに失敗しました。ログイン画面に戻ります。');
            window.location.href = 'login.html';
            return;
        }
        if (!doc.exists) {
            await showDialog('プロフィールが見つかりませんでした。ログイン画面に戻ります。');
            window.location.href = 'login.html';
            return;
        }
        ttProfile = doc.data();
        const role = ttProfile.role;
        if (!['student', 'teacher', 'school_admin', 'tenant_admin', 'super_admin'].includes(role)) {
            await showDialog('このアカウントでは時間割を表示できません。ログイン画面に戻ります。');
            window.location.href = 'login.html';
            return;
        }
        const backMap = {
            teacher: 'teacher-dashboard.html', student: 'student-dashboard.html',
            school_admin: 'school-admin.html', tenant_admin: 'tenant-admin.html', super_admin: 'super-admin.html'
        };
        document.getElementById('tt-back-link').href = backMap[role] || 'index.html';

        let classLoadFailed = false;
        try {
            await ttLoadClasses();
        } catch (e) {
            console.error(e);
            classLoadFailed = true;
            await showDialog('クラスの読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。');
        }
        document.getElementById('loading').classList.add('hidden');
        if (!ttClasses.length) {
            const emptyEl = document.getElementById('empty');
            if (classLoadFailed) emptyEl.textContent = 'クラスの読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。';
            else if (role === 'super_admin') emptyEl.textContent = '表示するクラスが指定されていません。管理画面でクラスを選んでから開き直してください。';
            else if (role === 'school_admin' || role === 'tenant_admin') emptyEl.textContent = '表示できるクラスがありません。学校・テナントにクラスが登録されているか、管理画面で確認してください。';
            emptyEl.classList.remove('hidden');
            return;
        }
        document.getElementById('main').classList.remove('hidden');

        const select = document.getElementById('tt-class-select');
        select.innerHTML = '';
        ttClasses.forEach(c => {
            const opt = document.createElement('option');
            opt.value = c.id;
            opt.textContent = c.name || '(名称未設定)';
            select.appendChild(opt);
        });
        select.classList.toggle('hidden', ttClasses.length <= 1);
        select.onchange = e => ttSelectClass(e.target.value);

        const paramClassId = new URLSearchParams(window.location.search).get('classId');
        // 初期表示は本人の主クラス (yearType:'current' の所属 → profile.classId) に合わせる。
        // 名前順の先頭 (部活・別クラス) を出すと、ダッシュボードの対象クラスと
        // 食い違い「時間割未設定」に見えるため。
        const affs = Array.isArray(ttProfile.affiliations) ? ttProfile.affiliations.filter(a => a && a.classId) : [];
        const primaryAff = affs.find(a => a.yearType === 'current');
        const preferred = [paramClassId, ttSavedClassId(), primaryAff && primaryAff.classId, ttProfile.classId, affs[0] && affs[0].classId]
            .find(id => id && ttClasses.some(c => c.id === id));
        const initial = preferred || ttClasses[0].id;
        select.value = initial;
        ttSelectedDate = ttLocalDateStr();
        document.getElementById('tt-date').value = ttSelectedDate;
        await ttSelectClass(initial);
    });
});

async function ttLoadClasses() {
    ttClasses = [];
    const role = ttProfile.role;
    const push = d => ttClasses.push({ id: d.id, ...d.data() });
    if (role === 'student' || role === 'teacher') {
        const ids = new Set();
        if (ttProfile.classId) ids.add(ttProfile.classId);
        if (Array.isArray(ttProfile.affiliations)) ttProfile.affiliations.forEach(a => { if (a && a.classId) ids.add(a.classId); });
        const arr = Array.from(ids);
        for (let i = 0; i < arr.length; i += 10) {
            const chunk = arr.slice(i, i + 10);
            const snap = await db.collection('classes').where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get();
            snap.forEach(push);
        }
    } else if (role === 'school_admin' && ttProfile.schoolId) {
        const snap = await db.collection('classes').where('schoolId', '==', ttProfile.schoolId).get();
        snap.forEach(push);
    } else if (role === 'tenant_admin' && ttProfile.tenantId) {
        const snap = await db.collection('classes').where('tenantId', '==', ttProfile.tenantId).get();
        snap.forEach(push);
    } else if (role === 'super_admin') {
        const paramClassId = new URLSearchParams(window.location.search).get('classId');
        if (paramClassId) {
            const d = await db.collection('classes').doc(paramClassId).get();
            if (d.exists) push(d);
        }
    }
    ttClasses.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ja'));
}

async function ttSelectClass(classId) {
    ttClassId = classId;
    ttSaveClassId(classId);
    ttWeekOffset = 0;
    ttOverrideCache = {};
    ttOverrideLoadFailed = new Set();
    ttCloseEditor();
    await ttLoadWeek();
    await ttLoadDay();
}

// 表示中の週 (月〜土) の日付リスト。土曜授業のある学校に対応する
function ttWeekDates() {
    const base = new Date();
    base.setDate(base.getDate() + ttWeekOffset * 7);
    const monday = new Date(base.getFullYear(), base.getMonth(), base.getDate() - ((base.getDay() + 6) % 7));
    const dates = [];
    for (let i = 0; i < 6; i++) {
        const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
        dates.push({ dateStr: ttLocalDateStr(d), date: d });
    }
    return dates;
}

async function ttLoadWeek() {
    const classId = ttClassId;
    const dates = ttWeekDates();
    const missing = dates.map(x => x.dateStr).filter(s => !(s in ttOverrideCache));
    if (missing.length && classId) {
        try {
            const snap = await db.collection('classes').doc(classId).collection('scheduleOverrides')
                .where(firebase.firestore.FieldPath.documentId(), 'in', missing).get();
            if (classId !== ttClassId) return; // 取得中にクラスが切り替わっていたら破棄する
            const found = {};
            snap.forEach(d => { found[d.id] = d.data(); });
            missing.forEach(s => { ttOverrideCache[s] = found[s] || null; ttOverrideLoadFailed.delete(s); });
        } catch (e) {
            // 失敗を「変更なし」としてキャッシュしない (既存の変更を上書きする事故防止)。
            // 標準の時間割で表示しつつ、警告と再試行を出す。
            console.warn('scheduleOverrides の読み込みに失敗しました', e);
            if (classId !== ttClassId) return;
            missing.forEach(s => ttOverrideLoadFailed.add(s));
        }
    }
    ttRenderWeek(dates);
}

// その日だけ変更の読み込み失敗警告 (週表示・日表示で共用)
function ttOverrideWarningEl() {
    const p = document.createElement('p');
    p.className = 'text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2 mb-3';
    p.textContent = '「その日だけの変更」を読み込めなかったため、標準の時間割で表示しています。変更が登録されている日も標準の内容に見える場合があります。通信環境を確認して再試行してください。編集・保存する前に必ず読み込み直してください。 ';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gb-btn gb-btn-sm';
    btn.textContent = '再試行';
    btn.addEventListener('click', () => { ttLoadWeek(); ttLoadDay(); });
    p.appendChild(btn);
    return p;
}

function ttMoveWeek(delta) {
    ttWeekOffset = (delta === 0) ? 0 : ttWeekOffset + delta;
    ttLoadWeek();
}

function ttRenderWeek(dates) {
    const wrap = document.getElementById('tt-week');
    wrap.innerHTML = '';
    const todayStr = ttLocalDateStr();
    document.getElementById('tt-week-range').textContent =
        dates.length ? `${dates[0].date.getFullYear()}年${dates[0].date.getMonth() + 1}/${dates[0].date.getDate()} 〜 ${dates[dates.length - 1].date.getFullYear()}年${dates[dates.length - 1].date.getMonth() + 1}/${dates[dates.length - 1].date.getDate()}` : '';
    if (dates.some(x => ttOverrideLoadFailed.has(x.dateStr))) wrap.appendChild(ttOverrideWarningEl());
    let anyEntries = false;
    dates.forEach(({ dateStr, date }) => {
        const eff = ttEffectiveFor(dateStr);
        if (eff.entries && eff.entries.length) anyEntries = true;
        const col = document.createElement('div');
        col.className = 'border rounded-lg p-3 ' + (dateStr === todayStr ? 'border-indigo-400 bg-indigo-50' : 'border-gray-200 bg-gray-50');
        const head = document.createElement('div');
        head.className = 'font-bold text-gray-700 mb-2 flex items-center gap-2';
        const title = document.createElement('span');
        title.textContent = `${date.getMonth() + 1}/${date.getDate()} (${TT_DAY_LABELS[date.getDay()]})`;
        head.appendChild(title);
        if (dateStr === todayStr) {
            const badge = document.createElement('span');
            badge.className = 'text-xs bg-indigo-500 text-white px-2 py-0.5 rounded-full';
            badge.textContent = '今日';
            head.appendChild(badge);
        }
        if (eff.overridden) {
            const badge = document.createElement('span');
            badge.className = 'text-xs bg-amber-500 text-white px-2 py-0.5 rounded-full';
            badge.textContent = '変更あり';
            head.appendChild(badge);
        }
        col.appendChild(head);
        if (eff.entries && eff.entries.length) {
            ttEntriesWithGaps(eff.entries).forEach(e => {
                const line = document.createElement('div');
                line.className = 'text-sm py-0.5 ' + (e.subject ? 'text-gray-700' : 'text-gray-400');
                line.textContent = `${e.period}限 ${e.subject || '（空き）'}`;
                col.appendChild(line);
            });
        } else {
            const none = document.createElement('div');
            none.className = 'text-sm text-gray-400';
            none.textContent = '設定なし';
            col.appendChild(none);
        }
        if (eff.overridden && eff.note) {
            const note = document.createElement('div');
            note.className = 'text-xs text-amber-600 mt-2';
            note.textContent = 'メモ: ' + eff.note;
            col.appendChild(note);
        }
        // その日を日表示で開く導線
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'mt-2 text-xs text-blue-600 hover:text-blue-800';
        openBtn.textContent = 'この日を開く';
        openBtn.addEventListener('click', () => ttSelectDate(dateStr));
        col.appendChild(openBtn);
        wrap.appendChild(col);
    });
    const emptyEl = document.getElementById('tt-week-empty');
    if (emptyEl) emptyEl.classList.toggle('hidden', anyEntries);
}

async function ttSelectDate(dateStr) {
    if (!dateStr) return;
    ttSelectedDate = dateStr;
    document.getElementById('tt-date').value = dateStr;
    ttCloseEditor();
    await ttLoadDay();
    document.getElementById('tt-day').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function ttLoadDay() {
    const dateStr = ttSelectedDate;
    const classId = ttClassId;
    if (!dateStr || !classId) return;
    if (!(dateStr in ttOverrideCache)) {
        try {
            const doc = await db.collection('classes').doc(classId).collection('scheduleOverrides').doc(dateStr).get();
            if (classId !== ttClassId) return; // 取得中にクラスが切り替わっていたら破棄する
            ttOverrideCache[dateStr] = doc.exists ? doc.data() : null;
            ttOverrideLoadFailed.delete(dateStr);
        } catch (e) {
            console.warn('scheduleOverrides の読み込みに失敗しました', e);
            if (classId !== ttClassId) return;
            ttOverrideLoadFailed.add(dateStr); // 「変更なし」として確定させない
        }
    }
    if (dateStr !== ttSelectedDate || classId !== ttClassId) return;
    ttRenderDay();
}

function ttRenderDay() {
    const wrap = document.getElementById('tt-day');
    wrap.innerHTML = '';
    const dateStr = ttSelectedDate;
    const date = ttParseDateStr(dateStr);
    const eff = ttEffectiveFor(dateStr);

    if (ttOverrideLoadFailed.has(dateStr)) wrap.appendChild(ttOverrideWarningEl());
    const head = document.createElement('div');
    head.className = 'flex flex-wrap items-center gap-2 mb-3';
    const title = document.createElement('span');
    title.className = 'font-bold text-gray-800';
    title.textContent = `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 (${TT_DAY_LABELS[date.getDay()]})`;
    head.appendChild(title);
    const source = document.createElement('span');
    source.className = 'text-xs px-2 py-0.5 rounded-full ' + (eff.overridden ? 'bg-amber-100 text-amber-700' : 'bg-gray-100 text-gray-500');
    source.textContent = eff.overridden ? 'その日だけの変更' : '標準の時間割';
    head.appendChild(source);
    wrap.appendChild(head);

    if (eff.entries && eff.entries.length) {
        const list = document.createElement('div');
        list.className = 'space-y-1 max-w-xl';
        ttEntriesWithGaps(eff.entries).forEach(e => {
            const line = document.createElement('div');
            line.className = 'flex items-center gap-3 bg-gray-50 border border-gray-200 rounded px-3 py-2';
            const period = document.createElement('span');
            period.className = 'text-sm text-gray-500 w-10 flex-none';
            period.textContent = e.period + '限';
            const subject = document.createElement('span');
            subject.className = e.subject ? 'text-gray-800' : 'text-gray-400';
            subject.textContent = e.subject || '（空き）';
            line.appendChild(period);
            line.appendChild(subject);
            list.appendChild(line);
        });
        wrap.appendChild(list);
    } else {
        const none = document.createElement('p');
        none.className = 'text-gray-400 text-sm';
        none.textContent = 'この日の時間割は設定されていません。';
        wrap.appendChild(none);
    }

    if (eff.overridden && eff.note) {
        const note = document.createElement('p');
        note.className = 'text-sm text-amber-600 mt-3';
        note.textContent = 'メモ: ' + eff.note;
        wrap.appendChild(note);
    }

    if (ttCanEdit()) {
        const btns = document.createElement('div');
        btns.className = 'flex flex-wrap gap-2 mt-4';
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700';
        editBtn.textContent = eff.overridden ? 'その日だけ変更を編集' : 'その日だけ変更';
        editBtn.addEventListener('click', ttOpenEditor);
        btns.appendChild(editBtn);
        if (eff.overridden) {
            const revertBtn = document.createElement('button');
            revertBtn.type = 'button';
            revertBtn.className = 'bg-white border border-red-300 text-red-600 px-4 py-2 rounded text-sm hover:bg-red-50';
            revertBtn.textContent = '変更を取り消して標準に戻す';
            revertBtn.addEventListener('click', ttRevertOverride);
            btns.appendChild(revertBtn);
        }
        wrap.appendChild(btns);
    }
}

// --- その日だけ変更の編集 ---

// 科目候補: よく使う科目 + このクラスの時間割で既に使われている科目
const TT_COMMON_SUBJECTS = ['国語', '算数', '数学', '理科', '社会', '英語', '外国語', '音楽', '図工', '美術', '体育', '保健体育', '技術', '家庭', '情報', '道徳', '総合', '学活', 'ホームルーム', '書写', '生活', '給食', '清掃'];
function ttRefreshSubjectList() {
    const list = document.getElementById('tt-subject-list');
    if (!list) return;
    const seen = new Set();
    const add = s => { s = String(s || '').trim(); if (s) seen.add(s); };
    const cls = ttCurrentClass();
    for (let d = 0; d <= 6; d++) (ttStandardEntries(cls, d) || []).forEach(e => add(e.subject));
    Object.values(ttOverrideCache).forEach(ov => {
        if (ov) (ttNormalizeDayEntries(ov.periods) || []).forEach(e => add(e.subject));
    });
    TT_COMMON_SUBJECTS.forEach(add);
    list.innerHTML = '';
    Array.from(seen).sort((a, b) => a.localeCompare(b, 'ja')).forEach(s => {
        const opt = document.createElement('option');
        opt.value = s;
        list.appendChild(opt);
    });
}

// エントリを行に展開する。空欄の時限 (例: 2限が空き) も行として出し、
// 後ろの時限が繰り上がらないようにする。
function ttFillEditorRows(entries) {
    const rows = document.getElementById('tt-editor-rows');
    rows.innerHTML = '';
    const byPeriod = {};
    let max = 0;
    (entries || []).forEach(e => { byPeriod[e.period] = e.subject; if (e.period > max) max = e.period; });
    for (let p = 1; p <= max; p++) ttAddEditorRow(byPeriod[p] || '');
    if (!max) ttAddEditorRow('');
}

function ttOpenEditor() {
    const eff = ttEffectiveFor(ttSelectedDate);
    ttRefreshSubjectList();
    ttFillEditorRows(eff.entries);
    document.getElementById('tt-editor-note').value = eff.overridden ? (eff.note || '') : '';
    // 期間指定は開くたびにOFFに戻す (前回の期間が残って誤って一括適用しないため)。
    // 開始日・終了日の初期値は選択中の日、対象曜日は月〜土 (週表示と同じ範囲)。
    const rangeEnabled = document.getElementById('tt-range-enabled');
    if (rangeEnabled) rangeEnabled.checked = false;
    const rangePanel = document.getElementById('tt-range-panel');
    if (rangePanel) rangePanel.classList.add('hidden');
    const rangeStart = document.getElementById('tt-range-start');
    if (rangeStart) rangeStart.value = ttSelectedDate || '';
    const rangeEnd = document.getElementById('tt-range-end');
    if (rangeEnd) rangeEnd.value = ttSelectedDate || '';
    document.querySelectorAll('.tt-range-weekday').forEach(cb => { cb.checked = cb.value !== '0'; });
    document.getElementById('tt-editor').classList.remove('hidden');
}

function ttToggleRangePanel() {
    const enabled = document.getElementById('tt-range-enabled');
    const panel = document.getElementById('tt-range-panel');
    if (panel) panel.classList.toggle('hidden', !(enabled && enabled.checked));
}

// 前週の同じ曜日の内容 (その日だけ変更があればそれ、無ければ標準) を編集欄にコピーする。
// 保存はしないので、コピー後に直してから保存できる。
async function ttCopyPrevWeek() {
    const prev = ttParseDateStr(ttSelectedDate);
    prev.setDate(prev.getDate() - 7);
    const prevStr = ttLocalDateStr(prev);
    if (!(prevStr in ttOverrideCache)) {
        try {
            const doc = await db.collection('classes').doc(ttClassId).collection('scheduleOverrides').doc(prevStr).get();
            ttOverrideCache[prevStr] = doc.exists ? doc.data() : null;
            ttOverrideLoadFailed.delete(prevStr);
        } catch (e) {
            console.warn('scheduleOverrides の読み込みに失敗しました', e);
            ttOverrideLoadFailed.add(prevStr);
            await showDialog('前週の同じ曜日（' + prevStr + '）の読み込みに失敗しました。通信環境を確認して、もう一度お試しください。');
            return;
        }
    }
    const eff = ttEffectiveFor(prevStr);
    if (!eff.entries || !eff.entries.length) {
        await showDialog('前週の同じ曜日（' + prevStr + '）に時間割が設定されていないため、コピーできませんでした。');
        return;
    }
    const hasInput = Array.from(document.querySelectorAll('#tt-editor-rows .tt-subject')).some(inp => inp.value.trim());
    if (hasInput && !await showConfirm('前週の同じ曜日（' + prevStr + '）の内容で、今の入力を置き換えますか？', { okText: '置き換える' })) return;
    ttFillEditorRows(eff.entries);
}

function ttCloseEditor() {
    const ed = document.getElementById('tt-editor');
    if (ed) ed.classList.add('hidden');
}

function ttAddEditorRow(subject) {
    const wrap = document.getElementById('tt-editor-rows');
    const row = document.createElement('div');
    row.className = 'flex items-center gap-2';
    const label = document.createElement('span');
    label.className = 'tt-period text-sm text-gray-500 w-10 flex-none';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'tt-subject flex-grow border p-2 rounded text-sm';
    input.placeholder = '科目 (例: 国語)';
    input.setAttribute('list', 'tt-subject-list');
    input.maxLength = 100;
    input.value = subject || '';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'text-red-500 hover:text-red-700 text-sm flex-none px-1';
    del.textContent = '削除';
    del.title = 'この時限を空欄にします（後ろの時限は繰り上がりません）';
    del.addEventListener('click', () => {
        // 空欄にしても後ろの時限が繰り上がらないよう、行自体は残す。
        // 末尾の空欄行だけは行ごと取り除く。
        input.value = '';
        const rows = Array.from(document.querySelectorAll('#tt-editor-rows > div'));
        for (let i = rows.length - 1; i > 0; i--) {
            const inp = rows[i].querySelector('.tt-subject');
            if (inp && !inp.value.trim()) rows[i].remove(); else break;
        }
        ttRenumberEditorRows();
    });
    row.appendChild(label);
    row.appendChild(input);
    row.appendChild(del);
    wrap.appendChild(row);
    ttRenumberEditorRows();
}

function ttRenumberEditorRows() {
    document.querySelectorAll('#tt-editor-rows .tt-period').forEach((el, i) => { el.textContent = (i + 1) + '限'; });
}

// 編集欄の内容を periods にする。空欄の時限は subject:'' のまま時限番号を
// 保持する (後ろが繰り上がらない)。末尾の空欄行は落とす。
function ttEditorPeriods() {
    const subjects = Array.from(document.querySelectorAll('#tt-editor-rows .tt-subject'))
        .map(inp => inp.value.trim());
    while (subjects.length && !subjects[subjects.length - 1]) subjects.pop();
    return subjects.map((s, i) => ({ period: i + 1, subject: s }));
}

// 監査ログ (js/admin-utils.js の gbAudit)。記録に失敗しても保存自体は止めない。
async function ttAudit(action, detail) {
    if (typeof gbAudit !== 'function') return;
    const cls = ttCurrentClass();
    await gbAudit(action, 'class', ttClassId, ttShortName(cls && cls.name, 'このクラス'), detail,
        { schoolId: cls && cls.schoolId, tenantId: cls && cls.tenantId });
}

// YYYY-MM-DD として実在する日付だけを Date にする (2026-02-30 等は null)
function ttParseDateStrStrict(str) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str || '')) return null;
    const d = ttParseDateStr(str);
    return ttLocalDateStr(d) === str ? d : null;
}

async function ttSaveOverride() {
    if (ttSaving) return;
    const rangeEnabled = document.getElementById('tt-range-enabled');
    if (rangeEnabled && rangeEnabled.checked) { await ttSaveRangeOverride(); return; }
    const dateStr = ttSelectedDate;
    const periods = ttEditorPeriods();
    const note = document.getElementById('tt-editor-note').value.trim();
    if (note.length > 200) { await showDialog('メモは200文字以内で入力してください'); return; }
    if (!periods.some(p => p.subject)) {
        if (!await showConfirm(dateStr + ' の時間割が空欄のため、この日は「設定なし」になります。保存しますか？', { danger: true, okText: '空欄のまま保存する' })) return;
    }
    ttSaving = true;
    try {
        await db.collection('classes').doc(ttClassId).collection('scheduleOverrides').doc(dateStr).set({
            periods: periods,
            note: note,
            updatedBy: ttUser.uid,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        ttOverrideCache[dateStr] = { periods: periods, note: note };
        ttOverrideLoadFailed.delete(dateStr);
        await ttAudit('timetable_override_save', dateStr + ' の時間割を変更');
        ttCloseEditor();
        ttRenderDay();
        await ttLoadWeek();
        await showDialog('その日だけの変更を保存しました');
    } catch (e) {
        console.error(e);
        await showDialog('保存に失敗しました。入力は残っています。通信環境を確認して、もう一度お試しください。' + (e && e.code ? ' (code: ' + e.code + ')' : (e && e.message && /日まで適用済み/.test(e.message) ? '\n' + e.message : '')));
    } finally {
        ttSaving = false;
    }
}

// 期間指定: 開始日〜終了日の対象曜日すべてに、編集欄の時間割を override として書く。
// 既存 override の確認は範囲クエリ1回 (文書ID=日付文字列なので範囲指定できる)。
// 書込みは400件ずつバッチ分割 (最大365件)。途中失敗時は適用済み件数を伝える。
async function ttSaveRangeOverride() {
    const startStr = document.getElementById('tt-range-start').value;
    const endStr = document.getElementById('tt-range-end').value;
    const start = ttParseDateStrStrict(startStr);
    const end = ttParseDateStrStrict(endStr);
    if (!start || !end) {
        await showDialog('開始日と終了日を入力してください。');
        return;
    }
    if (end < start) {
        await showDialog('終了日は開始日以降の日付にしてください。');
        return;
    }
    const spanDays = Math.round((end - start) / 86400000) + 1;
    if (spanDays > TT_RANGE_MAX_DAYS) {
        await showDialog('期間は最大' + TT_RANGE_MAX_DAYS + '日間までです（指定は' + spanDays + '日間）。期間を分けて適用してください。');
        return;
    }
    const weekdays = new Set(Array.from(document.querySelectorAll('.tt-range-weekday'))
        .filter(cb => cb.checked).map(cb => Number(cb.value)));
    if (!weekdays.size) {
        await showDialog('対象曜日を1つ以上選んでください。');
        return;
    }
    const targetDates = [];
    for (let i = 0; i < spanDays; i++) {
        const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
        if (weekdays.has(d.getDay())) targetDates.push(ttLocalDateStr(d));
    }
    if (!targetDates.length) {
        await showDialog('この期間に対象曜日の日がありません。期間か対象曜日を見直してください。');
        return;
    }
    const periods = ttEditorPeriods();
    const note = document.getElementById('tt-editor-note').value.trim();
    if (note.length > 200) { await showDialog('メモは200文字以内で入力してください'); return; }
    const cls = ttCurrentClass();
    const className = ttShortName(cls && cls.name, 'このクラス');
    const weekdayLabel = [1, 2, 3, 4, 5, 6, 0].filter(d => weekdays.has(d))
        .map(d => TT_DAY_LABELS[d]).join('・');

    ttSaving = true;
    try {
        // 上書き件数の確認 (対象日のうち既に override がある日)。範囲クエリ1回のみ。
        const existing = new Set();
        const snap = await db.collection('classes').doc(ttClassId).collection('scheduleOverrides')
            .where(firebase.firestore.FieldPath.documentId(), '>=', startStr)
            .where(firebase.firestore.FieldPath.documentId(), '<=', endStr)
            .get();
        const targetSet = new Set(targetDates);
        snap.forEach(d => { if (targetSet.has(d.id)) existing.add(d.id); });

        const lines = [
            '「' + className + '」に期間指定で時間割を適用します。',
            '',
            '期間: ' + startStr + ' 〜 ' + endStr + '（' + spanDays + '日間）',
            '対象曜日: ' + weekdayLabel,
            '対象日数: ' + targetDates.length + '日',
            'うち既存の変更を上書き: ' + existing.size + '件',
            '新規に変更を設定: ' + (targetDates.length - existing.size) + '件'
        ];
        if (!periods.some(p => p.subject)) {
            lines.push('', '※ 時間割が空欄のため、対象日はすべて「設定なし」になります。');
        }
        if (existing.size) {
            lines.push('', '上書きする日の今の変更は元に戻せません。');
        }
        if (!await showConfirm(lines.join('\n'), {
            danger: existing.size > 0,
            okText: targetDates.length + '日に適用する'
        })) return;

        const col = db.collection('classes').doc(ttClassId).collection('scheduleOverrides');
        let applied = 0;
        for (let i = 0; i < targetDates.length; i += 400) {
            const batch = db.batch();
            targetDates.slice(i, i + 400).forEach(dateStr => {
                batch.set(col.doc(dateStr), {
                    periods: periods.map(p => ({ period: p.period, subject: p.subject })),
                    note: note,
                    updatedBy: ttUser.uid,
                    updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                });
            });
            try { await batch.commit(); } catch (e) {
                throw new Error(applied + '日まで適用済みで失敗しました。再度適用してください。(' + (e && e.message ? e.message : e) + ')');
            }
            applied += Math.min(400, targetDates.length - i);
        }
        targetDates.forEach(dateStr => { ttOverrideCache[dateStr] = { periods: periods, note: note }; ttOverrideLoadFailed.delete(dateStr); });
        await ttAudit('timetable_override_range_save',
            startStr + '〜' + endStr + '（対象曜日: ' + weekdayLabel + '）の' + targetDates.length
            + '日に時間割を適用（上書き' + existing.size + '件）');
        ttCloseEditor();
        ttRenderDay();
        await ttLoadWeek();
        await showDialog(targetDates.length + '日に時間割を適用しました');
    } catch (e) {
        console.error(e);
        await showDialog('保存に失敗しました。入力は残っています。通信環境を確認して、もう一度お試しください。' + (e && e.code ? ' (code: ' + e.code + ')' : (e && e.message && /日まで適用済み/.test(e.message) ? '\n' + e.message : '')));
    } finally {
        ttSaving = false;
    }
}

async function ttRevertOverride() {
    const dateStr = ttSelectedDate;
    const ttCls = ttCurrentClass();
    const ttName = ttShortName(ttCls && ttCls.name, 'このクラス');
    if (!await showConfirm('「' + ttName + '」の ' + dateStr + ' の変更を取り消して、標準の時間割に戻しますか？\n元に戻せません。', { danger: true, okText: dateStr + ' の変更を取り消す' })) return;
    try {
        await db.collection('classes').doc(ttClassId).collection('scheduleOverrides').doc(dateStr).delete();
        ttOverrideCache[dateStr] = null;
        ttOverrideLoadFailed.delete(dateStr);
        await ttAudit('timetable_override_revert', dateStr + ' の時間割変更を取り消して標準に戻した');
        ttCloseEditor();
        ttRenderDay();
        await ttLoadWeek();
        await showDialog('標準の時間割に戻しました');
    } catch (e) {
        console.error(e);
        await showDialog('取り消しに失敗しました。通信環境を確認して、もう一度お試しください。' + (e && e.code ? ' (code: ' + e.code + ')' : ''));
    }
}
