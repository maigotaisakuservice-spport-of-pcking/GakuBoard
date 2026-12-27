// 出欠・健康の集計ページ (第2波-b)
// クラスと期間 (最大1年度=366日) を選んで「集計する」を押したときだけ、その範囲の
// attendance と daily_records と名簿と出欠カレンダーを読む。ページを開いただけでは
// 集計用データを読まない。購読・定期取得はしない。
// 取得は月ごとに分割して順に行い (1回の取得範囲は最大31日)、各取得に件数上限を
// 付ける。上限を超えたら途中までの数字で集計せず、エラーにして期間を短く
// するよう案内する (黙って欠けた集計を出さない)。
// 「年度一括ダウンロード」は 4/1〜翌3/31 を対象にし、内部で月ごとに
// 分割取得して合算し、CSV は1ファイルで出す。
//
// 集計の定義:
// - 授業日数 = 期間内の平日 (月〜金) の日数。ただし学校管理者が登録した
//   出欠カレンダー (schools/{schoolId}/calendarDays/{YYYY-MM-DD}) で
//   「カウントしない」日は除外し、「カウントする」指定日 (土日等) は加算する。
//   終了日が未来の場合は今日までで数える。
// - 欠席・遅刻・出席停止・健康提出は、授業日として数える日の記録だけを数える
//   (祝日に付けられた欠席などで二重に引かないため)。注意フラグは健康上の
//   気づきのため、授業日かどうかによらず数える。
// - 出席 = 授業日数 − 欠席 − 出席停止 (遅刻は出席に含む)
// - 健康提出日数 = 期間内に daily_records を提出した授業日の日数 (1日1件まで)
// - 健康未提出日数 = 授業日数 − 健康提出日数 (マイナスにはしない)
// - 注意フラグ = 体温 37.5℃ 超 または気分 'bad' の記録の回数 (ダッシュボードの要対応判定と同じ)

let statsUser = null;
let statsProfile = null;
let statsClasses = [];      // { id, name, schoolId, tenantId, ... }
let statsClassId = null;
let statsRows = [];         // 集計結果 { number, name, present, absent, late, suspend, healthDays, healthMissing, flags }
let statsMeta = null;       // { startStr, endStr, schoolDays, className }

const STATS_MAX_DAYS = 366;  // 1年度の上限 (手動で選べる期間の上限、うるう年含む)
// 月ごとの分割取得1回あたりの記録件数上限 (attendance / daily_records 共通)。
// 通常のクラス (40人×31日=1,240件程度) には十分で、上限超過時は集計を止める。
const STATS_CHUNK_RECORD_LIMIT = 10000;
let statsBusy = false;

// ローカル日付 (JST) の YYYY-MM-DD。toISOString() は UTC 基準でずれるため使わない。
function statsLocalDateStr(d) {
    const x = d || new Date();
    const m = String(x.getMonth() + 1).padStart(2, '0');
    const day = String(x.getDate()).padStart(2, '0');
    return `${x.getFullYear()}-${m}-${day}`;
}

function statsParseDateStr(str) {
    const p = (str || '').split('-').map(Number);
    if (p.length !== 3 || p.some(isNaN)) return null;
    const d = new Date(p[0], p[1] - 1, p[2]);
    // 2026-02-31 のような存在しない日付の繰り上がりを弾く
    if (d.getFullYear() !== p[0] || d.getMonth() !== p[1] - 1 || d.getDate() !== p[2]) return null;
    return d;
}

function statsSpanDays(startStr, endStr) {
    const s = statsParseDateStr(startStr);
    const e = statsParseDateStr(endStr);
    if (!s || !e) return 0;
    return Math.round((e.getTime() - s.getTime()) / 86400000) + 1;
}

// 期間を月境界で分割する (取得を月ごとに分け、1回の読み取り範囲を小さく保つ)
function statsMonthChunks(startStr, endStr) {
    const chunks = [];
    let cur = statsParseDateStr(startStr);
    const end = statsParseDateStr(endStr);
    while (cur.getTime() <= end.getTime()) {
        const monthEnd = new Date(cur.getFullYear(), cur.getMonth() + 1, 0);
        const chunkEnd = monthEnd.getTime() <= end.getTime() ? monthEnd : end;
        chunks.push({ startStr: statsLocalDateStr(cur), endStr: statsLocalDateStr(chunkEnd) });
        cur = new Date(chunkEnd.getFullYear(), chunkEnd.getMonth(), chunkEnd.getDate() + 1);
    }
    return chunks;
}


// 最後に選択したクラス (先生ダッシュボードと共通キー。本人分のみ・
// ログアウト時に js/auth.js が gb-last-class: を消去する)。
// 採用時は必ず読み込み済みクラス一覧に含まれるか確認する。
function statsSavedClassId() {
    if (!statsUser || !statsUser.uid) return null;
    try { return localStorage.getItem('gb-last-class:' + statsUser.uid); } catch (e) { return null; }
}
function statsSaveClassId(classId) {
    if (!statsUser || !statsUser.uid || !classId) return;
    try { localStorage.setItem('gb-last-class:' + statsUser.uid, classId); } catch (e) { /* 保存できなくても表示は続ける */ }
}

window.__firebaseReady.then(() => {
    auth.onAuthStateChanged(async user => {
        if (!user) { window.location.href = 'login.html'; return; }
        statsUser = user;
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
        statsProfile = doc.data();
        const role = statsProfile.role;
        if (role !== 'teacher' && role !== 'school_admin') {
            const backMap = { student: 'student-dashboard.html', tenant_admin: 'tenant-admin.html', super_admin: 'super-admin.html' };
            await showDialog('出欠・健康の集計は先生と学校管理者用です。あなたの画面に戻ります。');
            window.location.href = backMap[role] || 'login.html';
            return;
        }
        // 先生は記録セクション (#daily) に戻す。teacher-dashboard.js の初期
        // セクション解釈は #daily を記録として開く (stats.html の初期値と一致)。
        const backLink = document.getElementById('stats-back-link');
        if (backLink) backLink.href =
            role === 'school_admin' ? 'school-admin.html' : 'teacher-dashboard.html#daily';
        let classLoadFailed = false;
        try {
            await statsLoadClasses();
        } catch (e) {
            console.error(e);
            classLoadFailed = true;
            await showDialog('クラスの読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。');
        }
        document.getElementById('loading').classList.add('hidden');
        if (!statsClasses.length) {
            const emptyEl = document.getElementById('empty');
            if (classLoadFailed) emptyEl.textContent = 'クラスの読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。';
            emptyEl.classList.remove('hidden');
            return;
        }
        document.getElementById('main').classList.remove('hidden');

        const select = document.getElementById('stats-class-select');
        select.innerHTML = '';
        statsClasses.forEach(c => {
            const opt = document.createElement('option');
            opt.value = c.id;
            opt.textContent = c.name || '(名称未設定)';
            select.appendChild(opt);
        });
        // クラスが1つだけの先生は選択欄を出さず、対象クラス名を表示する
        select.classList.toggle('hidden', statsClasses.length <= 1);
        const classNameEl = document.getElementById('stats-class-name');
        if (classNameEl) {
            classNameEl.textContent = statsClasses.length === 1 ? (statsClasses[0].name || '(名称未設定)') : '';
            classNameEl.classList.toggle('hidden', statsClasses.length !== 1);
        }
        document.getElementById('stats-status').textContent = statsClasses.length <= 1
            ? '期間を選んで「集計する」を押してください。'
            : 'クラスと期間を選んで「集計する」を押してください。';
        select.onchange = e => {
            statsClassId = e.target.value;
            statsSaveClassId(statsClassId);
            statsRows = [];
            statsMeta = null;
            document.getElementById('stats-result').classList.add('hidden');
            document.getElementById('stats-status').textContent = statsClasses.length <= 1
                ? '期間を選んで「集計する」を押してください。'
                : 'クラスと期間を選んで「集計する」を押してください。';
        };
        const paramClassId = new URLSearchParams(window.location.search).get('classId');
        const savedClassId = statsSavedClassId();
        statsClassId = (paramClassId && statsClasses.some(c => c.id === paramClassId)) ? paramClassId
            : (savedClassId && statsClasses.some(c => c.id === savedClassId)) ? savedClassId
            : statsClasses[0].id;
        statsSaveClassId(statsClassId);
        select.value = statsClassId;
        statsSetPreset('month');
        statsInitYearInput();
    });
});

// 先生は担当クラス、学校管理者は自校のクラス (timetable.js と同じ取得方法)
async function statsLoadClasses() {
    statsClasses = [];
    const role = statsProfile.role;
    if (role === 'teacher') {
        const ids = new Set();
        if (statsProfile.classId) ids.add(statsProfile.classId);
        if (Array.isArray(statsProfile.affiliations)) statsProfile.affiliations.forEach(a => { if (a && a.classId) ids.add(a.classId); });
        const arr = Array.from(ids);
        for (let i = 0; i < arr.length; i += 10) {
            const chunk = arr.slice(i, i + 10);
            const snap = await db.collection('classes').where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get();
            snap.forEach(d => statsClasses.push({ id: d.id, ...d.data() }));
        }
    } else if (role === 'school_admin' && statsProfile.schoolId) {
        const snap = await db.collection('classes').where('schoolId', '==', statsProfile.schoolId).get();
        snap.forEach(d => statsClasses.push({ id: d.id, ...d.data() }));
    }
    // 部活などのクラスも含まれるため、通常クラスを前にして名前順にする
    statsClasses.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ja'));
}

function statsCurrentClass() {
    return statsClasses.find(c => c.id === statsClassId) || null;
}

function statsSetPreset(kind) {
    const today = new Date();
    let start;
    if (kind === 'week') {
        start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7));
    } else {
        start = new Date(today.getFullYear(), today.getMonth(), 1);
    }
    document.getElementById('stats-start').value = statsLocalDateStr(start);
    document.getElementById('stats-end').value = statsLocalDateStr(today);
}

// クラス名簿 (ダッシュボードの生徒一覧と同じ取得方法)
// ルール v3.22: 先生は担当クラスの生徒しか読めないため、対象クラスが
// トップ classId の生徒を主クエリにし、classIds array-contains 分を
// try/catch で併合する (証明失敗でも主クエリ分で集計を続行)。
// 学校管理者は従来どおり自校の生徒全員から所属で絞る。
async function statsLoadRoster(classId) {
    const byId = new Map();
    const addDoc = doc => {
        const d = doc.data();
        if (d.classId === classId || (d.affiliations && d.affiliations.some(a => a.classId === classId))
            || (Array.isArray(d.classIds) && d.classIds.includes(classId))) {
            if (!byId.has(doc.id)) byId.set(doc.id, { id: doc.id, ...d });
        }
    };
    if (statsProfile.role === 'teacher') {
        const snap = await db.collection('users')
            .where('classId', '==', classId)
            .where('schoolId', '==', statsProfile.schoolId)
            .where('tenantId', '==', statsProfile.tenantId)
            .where('role', '==', 'student').get();
        snap.forEach(addDoc);
        try {
            const mergeSnap = await db.collection('users')
                .where('classIds', 'array-contains', classId)
                .where('schoolId', '==', statsProfile.schoolId)
                .where('tenantId', '==', statsProfile.tenantId)
                .where('role', '==', 'student').get();
            mergeSnap.forEach(addDoc);
        } catch (e) {
            console.warn('classIds 名簿マージに失敗しました (主クエリ分で続行):', e);
        }
    } else {
        const snap = await db.collection('users')
            .where('schoolId', '==', statsProfile.schoolId)
            .where('tenantId', '==', statsProfile.tenantId)
            .where('role', '==', 'student').get();
        snap.forEach(addDoc);
    }
    const students = Array.from(byId.values());
    students.sort((a, b) => { const na = parseInt(a.attendanceNumber, 10), nb = parseInt(b.attendanceNumber, 10); if (isNaN(na) && isNaN(nb)) return String(a.name || '').localeCompare(String(b.name || ''), 'ja'); if (isNaN(na)) return 1; if (isNaN(nb)) return -1; return na - nb; });
    return students;
}

// 出欠カレンダー (学校管理者が登録した祝日・指定日) を期間分だけ読む。
// 保存先: schools/{schoolId}/calendarDays/{YYYY-MM-DD}
//   { date, countsAsSchoolDay: bool, title, schoolId, tenantId, updatedBy, updatedAt }
// 日付が文書IDなので documentId の範囲指定で期間分だけ読める (複合インデックス不要)。
// 読めなかった場合は黙って平日だけで集計せず、呼び出し側で画面に警告を出す。
async function statsLoadCalendar(schoolId, startStr, endStr) {
    const map = new Map(); // dateStr -> countsAsSchoolDay (bool)
    if (!schoolId) return { map: map, error: true };
    try {
        const span = statsSpanDays(startStr, endStr);
        const snap = await db.collection('schools').doc(schoolId).collection('calendarDays')
            .where(firebase.firestore.FieldPath.documentId(), '>=', startStr)
            .where(firebase.firestore.FieldPath.documentId(), '<=', endStr)
            // 日付IDは1日1件のため通常は期間日数以下。+1 件で上限超過を検出する
            .limit(span + 1)
            .get();
        if (snap.size > span) throw new Error('calendarDays が期間日数を超えています');
        snap.forEach(doc => {
            const d = doc.data();
            if (typeof d.countsAsSchoolDay === 'boolean') map.set(doc.id, d.countsAsSchoolDay);
        });
        return { map: map, error: false };
    } catch (e) {
        console.warn('出欠カレンダーの読み込みに失敗しました (平日のみで集計し、画面に警告を出します):', e);
        return { map: map, error: true };
    }
}

// 授業日として数える日の集合を作る。平日が基本で、カレンダー登録が優先する。
function statsCountedDates(startStr, endStr, calendarMap) {
    const counted = new Set();
    let excludedDays = 0; // 平日だが「カウントしない」で除外した日数
    let addedDays = 0;    // 土日だが「カウントする」で加算した日数
    const end = statsParseDateStr(endStr);
    for (let d = statsParseDateStr(startStr); d.getTime() <= end.getTime(); d.setDate(d.getDate() + 1)) {
        const dateStr = statsLocalDateStr(d);
        const dow = d.getDay();
        const isWeekday = dow >= 1 && dow <= 5;
        const registered = calendarMap.has(dateStr) ? calendarMap.get(dateStr) : null;
        const counts = registered !== null ? registered : isWeekday;
        if (counts) {
            counted.add(dateStr);
            if (!isWeekday) addedDays++;
        } else if (isWeekday) {
            excludedDays++;
        }
    }
    return { counted: counted, schoolDays: counted.size, excludedDays: excludedDays, addedDays: addedDays };
}

function statsTooManyError() {
    const err = new Error('記録の件数が上限を超えました');
    err.code = 'stats/too-many-records';
    return err;
}

// 指定期間を集計する。取得は月ごとに分割して順に行い、各取得に件数上限を付ける。
// onProgress(0〜1) は進捗表示用 (目安)。
async function statsAggregate(cls, startStr, effEndStr, onProgress) {
    const schoolId = cls.schoolId || statsProfile.schoolId;
    const roster = await statsLoadRoster(statsClassId);
    const calendar = await statsLoadCalendar(schoolId, startStr, effEndStr);
    const cal = statsCountedDates(startStr, effEndStr, calendar.map);

    const byStudent = new Map();
    roster.forEach(s => byStudent.set(s.id, {
        number: s.attendanceNumber, name: s.name || s.displayName || '',
        absent: 0, late: 0, suspend: 0, healthDates: new Set(), flags: 0
    }));

    const chunks = statsMonthChunks(startStr, effEndStr);
    for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const rangeStart = statsParseDateStr(chunk.startStr);
        const chunkEnd = statsParseDateStr(chunk.endStr);
        const rangeEndExcl = new Date(chunkEnd.getFullYear(), chunkEnd.getMonth(), chunkEnd.getDate() + 1);
        // 上限+1 件まで読んで超過を検出する。超過したら欠けた数字を出さずに止める
        const [attendSnap, recordsSnap] = await Promise.all([
            db.collection('attendance').where('classId', '==', statsClassId).where('schoolId', '==', schoolId)
                .where('date', '>=', chunk.startStr).where('date', '<=', chunk.endStr)
                .limit(STATS_CHUNK_RECORD_LIMIT + 1).get(),
            db.collection('daily_records').where('classId', '==', statsClassId).where('schoolId', '==', schoolId)
                .where('createdAt', '>=', rangeStart).where('createdAt', '<', rangeEndExcl)
                .limit(STATS_CHUNK_RECORD_LIMIT + 1).get()
        ]);
        if (attendSnap.size > STATS_CHUNK_RECORD_LIMIT || recordsSnap.size > STATS_CHUNK_RECORD_LIMIT) {
            throw statsTooManyError();
        }
        attendSnap.forEach(doc => {
            const d = doc.data();
            const row = byStudent.get(d.studentId);
            if (!row) return; // 名簿外の記録は集計に入れない
            if (!cal.counted.has(d.date)) return; // 授業日でない日の出欠は数えない
            // 同じ生徒・同じ日・同じ区分の連絡が複数あっても1日分として数える
            // (二重送信で欠席日数が授業日数を超える表示にならないようにする)
            if (!row.attendSeen) row.attendSeen = new Set();
            const seenKey = d.date + '|' + d.type;
            if (row.attendSeen.has(seenKey)) return;
            row.attendSeen.add(seenKey);
            if (d.type === 'absent') row.absent++;
            else if (d.type === 'late') row.late++;
            else if (d.type === 'suspend') row.suspend++;
        });
        recordsSnap.forEach(doc => {
            const d = doc.data();
            const row = byStudent.get(d.studentId);
            if (!row) return;
            const dateStr = d.createdAt ? statsLocalDateStr(d.createdAt.toDate()) : null;
            // 旧SOS記録 (sos: true) は健康観察の提出ではないため提出日数に数えない (要対応件数には数える)
            // 健康提出は授業日の分だけ数える (注意フラグは授業日かどうかによらず数える)
            if (dateStr && !d.sos && cal.counted.has(dateStr)) row.healthDates.add(dateStr);
            if ((typeof d.temperature === 'number' && d.temperature > 37.5) || d.mood === 'bad') row.flags++;
        });
        if (onProgress) onProgress((i + 1) / chunks.length);
    }

    const rows = roster.map(s => {
        const r = byStudent.get(s.id);
        const healthDays = r.healthDates.size;
        return {
            number: r.number, name: r.name,
            present: Math.max(0, cal.schoolDays - r.absent - r.suspend),
            absent: r.absent, late: r.late, suspend: r.suspend,
            healthDays: healthDays,
            healthMissing: Math.max(0, cal.schoolDays - healthDays),
            flags: r.flags
        };
    });
    const meta = {
        startStr: startStr, endStr: effEndStr, schoolDays: cal.schoolDays,
        className: cls.name || '', excludedDays: cal.excludedDays, addedDays: cal.addedDays,
        calendarError: calendar.error, fileLabel: null
    };
    return { rows: rows, meta: meta };
}

function statsSetBusy(busy) {
    statsBusy = busy;
    ['stats-run-btn', 'stats-year-btn'].forEach(id => {
        const btn = document.getElementById(id);
        if (btn) btn.disabled = busy;
    });
}

function statsShowResult(result, statusEl) {
    statsRows = result.rows;
    statsMeta = result.meta;
    statsRender();
    statusEl.textContent = result.meta.calendarError
        ? '注意: 出欠カレンダーを読み込めなかったため、祝日・指定日を反映せず平日のみで集計しています。学校管理者に確認してください。'
        : '';
}

function statsErrorText(e) {
    if (e && e.code === 'stats/too-many-records') {
        return '記録の件数が多すぎるため集計を止めました。期間を短くして、もう一度お試しください。';
    }
    const code = (e && e.code) ? e.code : String((e && e.message) || e || '').slice(0, 40);
    return '集計に失敗しました。通信環境を確認して、もう一度お試しください。(code: ' + code + ')';
}

async function statsRun() {
    const cls = statsCurrentClass();
    if (!cls || statsBusy) return;
    const startStr = document.getElementById('stats-start').value;
    const endStr = document.getElementById('stats-end').value;
    const start = statsParseDateStr(startStr);
    const end = statsParseDateStr(endStr);
    if (!start || !end) { await showDialog('期間の開始日と終了日を選んでください'); return; }
    if (start.getTime() > end.getTime()) { await showDialog('開始日が終了日より後になっています。開始日と終了日を入れ替えるか、日付を選び直してください。'); return; }
    if (statsSpanDays(startStr, endStr) > STATS_MAX_DAYS) {
        await showDialog('期間は最大1年度（366日）までにしてください。');
        return;
    }
    // 終了日が未来なら今日までで集計する (未来の記録は存在しないため)
    const todayStr = statsLocalDateStr();
    const effEndStr = endStr > todayStr ? todayStr : endStr;
    if (effEndStr < startStr) { await showDialog('選んだ期間は未来だけのため、まだ集計できません。今日を含む期間を選んでください。'); return; }

    const status = document.getElementById('stats-status');
    status.textContent = '集計中... 0%（目安）';
    document.getElementById('stats-result').classList.add('hidden');
    statsSetBusy(true);
    try {
        const result = await statsAggregate(cls, startStr, effEndStr,
            frac => { status.textContent = '集計中... ' + Math.round(frac * 100) + '%（目安）'; });
        statsShowResult(result, status);
    } catch (e) {
        console.error(e);
        status.textContent = statsErrorText(e);
    } finally {
        statsSetBusy(false);
    }
}

// 年度一括ダウンロード: 4/1〜翌3/31 を内部で月ごとに分割取得して合算し、
// CSV は1ファイルで出す。
// 終了日が未来の年度は今日までで集計する。
async function statsDownloadYearCsv() {
    const cls = statsCurrentClass();
    if (!cls || statsBusy) return;
    const yearEl = document.getElementById('stats-year');
    const year = parseInt(yearEl && yearEl.value, 10);
    if (!year || year < 2000 || year > 2100) { await showDialog('年度を2000〜2100の範囲で入力してください（例: 2026）'); return; }
    const startStr = year + '-04-01';
    const endStr = (year + 1) + '-03-31';
    const todayStr = statsLocalDateStr();
    const effEndStr = endStr > todayStr ? todayStr : endStr;
    if (effEndStr < startStr) { await showDialog(year + '年度はまだ始まっていません'); return; }
    const partial = effEndStr < endStr;
    if (!await showConfirm(
        (cls.name || 'このクラス') + ' の ' + year + '年度（' + startStr + ' 〜 ' + effEndStr + '）を集計してCSVをダウンロードします。'
        + (partial ? '\n年度の途中までの集計です（今日まで）。' : '')
        + '\n1年分を月ごとに分けて読み込むため、少し時間がかかります。',
        { title: '年度一括ダウンロード', okText: year + '年度分をダウンロードする' })) return;

    const status = document.getElementById('stats-status');
    status.textContent = '集計中... 0%（目安）';
    document.getElementById('stats-result').classList.add('hidden');
    statsSetBusy(true);
    try {
        const result = await statsAggregate(cls, startStr, effEndStr,
            frac => { status.textContent = '集計中... ' + Math.round(frac * 100) + '%（目安）'; });
        result.meta.fileLabel = year + '年度_' + startStr + '_' + effEndStr;
        statsShowResult(result, status);
        statsDownloadCsv();
    } catch (e) {
        console.error(e);
        status.textContent = statsErrorText(e);
    } finally {
        statsSetBusy(false);
    }
}

function statsInitYearInput() {
    const el = document.getElementById('stats-year');
    if (!el) return;
    const today = new Date();
    // 4月始まりの年度 (1〜3月は前年度)
    el.value = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
}

function statsRender() {
    const tbody = document.getElementById('stats-list-body');
    tbody.innerHTML = '';
    let summary = `${statsMeta.startStr} 〜 ${statsMeta.endStr}（授業日数 ${statsMeta.schoolDays} 日・生徒 ${statsRows.length} 人）`;
    if (statsMeta.excludedDays || statsMeta.addedDays) {
        const parts = [];
        if (statsMeta.excludedDays) parts.push(`祝日・指定日で除外 ${statsMeta.excludedDays} 日`);
        if (statsMeta.addedDays) parts.push(`土日等の指定日で加算 ${statsMeta.addedDays} 日`);
        summary += '（' + parts.join('・') + '）';
    }
    document.getElementById('stats-summary').textContent = summary;
    if (!statsRows.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 9;
        td.className = 'p-4 text-center text-gray-400';
        td.textContent = '生徒がいません';
        tr.appendChild(td);
        tbody.appendChild(tr);
    }
    statsRows.forEach(r => {
        const tr = document.createElement('tr');
        if (r.flags > 0) tr.className = 'bg-red-50';
        const cells = [
            { v: (r.number != null && r.number !== '') ? String(r.number) : '-', cls: 'p-2 text-center' },
            { v: r.name, cls: 'p-2 font-bold' },
            { v: String(r.present), cls: 'p-2 text-center' },
            { v: String(r.absent), cls: 'p-2 text-center' + (r.absent > 0 ? ' font-bold text-red-600' : '') },
            { v: String(r.late), cls: 'p-2 text-center' + (r.late > 0 ? ' font-bold text-yellow-600' : '') },
            { v: String(r.suspend), cls: 'p-2 text-center' },
            { v: String(r.healthDays), cls: 'p-2 text-center' },
            { v: String(r.healthMissing), cls: 'p-2 text-center' + (r.healthMissing > 0 ? ' text-gray-500' : '') },
            { v: r.flags > 0 ? String(r.flags) : '-', cls: 'p-2 text-center' + (r.flags > 0 ? ' font-bold text-red-600' : '') }
        ];
        cells.forEach(c => {
            const td = document.createElement('td');
            td.className = c.cls;
            td.textContent = c.v;
            tr.appendChild(td);
        });
        tbody.appendChild(tr);
    });
    document.getElementById('stats-result').classList.remove('hidden');
}

// --- CSV 出力 (集計済みの内容だけを使う。追加の読み取りはしない) ---

function statsCsvCell(v) {
    // 数式インジェクション対策込みの共通実装 (js/escape.js)。未読込時は同じ判定で代替する。
    if (typeof window !== 'undefined' && typeof window.gbCsvCell === 'function') return window.gbCsvCell(v);
    let s = (v === null || v === undefined) ? '' : String(v);
    const dangerous = /^\s*[=+\-@|%]/.test(s);
    const pureNumber = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(s.trim());
    if (dangerous && !pureNumber) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function statsDownloadCsv() {
    if (!statsMeta) return;
    const rows = [['番号', '氏名', '出席', '欠席', '遅刻', '出席停止', '健康提出日数', '健康未提出日数', '注意フラグ']];
    statsRows.forEach(r => {
        rows.push([
            (r.number != null && r.number !== '') ? r.number : '',
            r.name, r.present, r.absent, r.late, r.suspend, r.healthDays, r.healthMissing, r.flags
        ]);
    });
    const csv = '\uFEFF' + rows.map(r => r.map(statsCsvCell).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `出欠健康集計_${statsMeta.className}_${statsMeta.fileLabel || (statsMeta.startStr + '_' + statsMeta.endStr)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
