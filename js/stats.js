// 出欠・健康の集計ページ (第2波-b)
// クラスと期間 (最大3か月) を選んで「集計する」を押したときだけ、その範囲の
// attendance と daily_records と名簿を読む。ページを開いただけでは集計用データを
// 読まない。購読・定期取得はしない。
//
// 集計の定義:
// - 授業日数 = 期間内の平日 (月〜金) の日数。終了日が未来の場合は今日までで数える。
// - 出席 = 授業日数 − 欠席 − 出席停止 (遅刻は出席に含む)
// - 健康提出日数 = 期間内に daily_records を提出した日数 (1日1件までで数える)
// - 健康未提出日数 = 授業日数 − 健康提出日数 (マイナスにはしない)
// - 注意フラグ = 体温 37.5℃ 超 または気分 'bad' の記録の回数 (ダッシュボードの要対応判定と同じ)

let statsUser = null;
let statsProfile = null;
let statsClasses = [];      // { id, name, schoolId, tenantId, ... }
let statsClassId = null;
let statsRows = [];         // 集計結果 { number, name, present, absent, late, suspend, healthDays, healthMissing, flags }
let statsMeta = null;       // { startStr, endStr, schoolDays, className }

const STATS_MAX_DAYS = 92;  // 3か月の上限 (読み取り範囲の上限)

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
    return new Date(p[0], p[1] - 1, p[2]);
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
            await showDialog('出欠・健康の集計は先生と学校管理者用です');
            window.location.href = 'login.html';
            return;
        }
        // 先生は記録セクション (#daily) に戻す。teacher-dashboard.js の初期
        // セクション解釈は #daily を記録として開く (stats.html の初期値と一致)。
        const backLink = document.getElementById('stats-back-link');
        if (backLink) backLink.href =
            role === 'school_admin' ? 'school-admin.html' : 'teacher-dashboard.html#daily';
        try {
            await statsLoadClasses();
        } catch (e) {
            console.error(e);
            await showDialog('クラスの読み込みに失敗しました。');
        }
        document.getElementById('loading').classList.add('hidden');
        if (!statsClasses.length) {
            document.getElementById('empty').classList.remove('hidden');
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

async function statsRun() {
    const cls = statsCurrentClass();
    if (!cls) return;
    const startStr = document.getElementById('stats-start').value;
    const endStr = document.getElementById('stats-end').value;
    const start = statsParseDateStr(startStr);
    const end = statsParseDateStr(endStr);
    if (!start || !end) { await showDialog('期間の開始日と終了日を選んでください'); return; }
    if (start.getTime() > end.getTime()) { await showDialog('開始日が終了日より後になっています'); return; }
    const spanDays = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
    if (spanDays > STATS_MAX_DAYS) { await showDialog('期間は3か月（92日）までにしてください'); return; }

    // 終了日が未来なら今日までで集計する (未来の記録は存在しないため)
    const todayStr = statsLocalDateStr();
    const effEndStr = endStr > todayStr ? todayStr : endStr;
    const effEnd = statsParseDateStr(effEndStr);
    if (effEnd.getTime() < start.getTime()) { await showDialog('期間が未来だけになっています'); return; }

    // 授業日数 (平日) を数える
    let schoolDays = 0;
    for (let d = new Date(start); d.getTime() <= effEnd.getTime(); d.setDate(d.getDate() + 1)) {
        const dow = d.getDay();
        if (dow >= 1 && dow <= 5) schoolDays++;
    }

    const status = document.getElementById('stats-status');
    const btn = document.getElementById('stats-run-btn');
    status.textContent = '集計中...';
    document.getElementById('stats-result').classList.add('hidden');
    btn.disabled = true;
    try {
        const schoolId = cls.schoolId || statsProfile.schoolId;
        const rangeStart = new Date(start.getFullYear(), start.getMonth(), start.getDate());
        const rangeEndExcl = new Date(effEnd.getFullYear(), effEnd.getMonth(), effEnd.getDate() + 1);
        const [roster, attendSnap, recordsSnap] = await Promise.all([
            statsLoadRoster(statsClassId),
            // attendance は date (YYYY-MM-DD 文字列) の範囲で絞る。対象期間外は読まない
            db.collection('attendance').where('classId', '==', statsClassId).where('schoolId', '==', schoolId)
                .where('date', '>=', startStr).where('date', '<=', effEndStr).get(),
            // daily_records は createdAt の範囲で絞る (ダッシュボードの毎日の記録と同じ形)
            db.collection('daily_records').where('classId', '==', statsClassId).where('schoolId', '==', schoolId)
                .where('createdAt', '>=', rangeStart).where('createdAt', '<', rangeEndExcl).get()
        ]);

        const byStudent = new Map();
        roster.forEach(s => byStudent.set(s.id, {
            number: s.attendanceNumber, name: s.name || s.displayName || '',
            absent: 0, late: 0, suspend: 0, healthDates: new Set(), flags: 0
        }));
        attendSnap.forEach(doc => {
            const d = doc.data();
            const row = byStudent.get(d.studentId);
            if (!row) return; // 名簿外の記録は集計に入れない
            if (d.type === 'absent') row.absent++;
            else if (d.type === 'late') row.late++;
            else if (d.type === 'suspend') row.suspend++;
        });
        recordsSnap.forEach(doc => {
            const d = doc.data();
            const row = byStudent.get(d.studentId);
            if (!row) return;
            // 旧SOS記録 (sos: true) は健康観察の提出ではないため提出日数に数えない (要対応件数には数える)
            if (d.createdAt && !d.sos) row.healthDates.add(statsLocalDateStr(d.createdAt.toDate()));
            if ((typeof d.temperature === 'number' && d.temperature > 37.5) || d.mood === 'bad') row.flags++;
        });

        statsRows = roster.map(s => {
            const r = byStudent.get(s.id);
            const healthDays = r.healthDates.size;
            return {
                number: r.number, name: r.name,
                present: Math.max(0, schoolDays - r.absent - r.suspend),
                absent: r.absent, late: r.late, suspend: r.suspend,
                healthDays: healthDays,
                healthMissing: Math.max(0, schoolDays - healthDays),
                flags: r.flags
            };
        });
        statsMeta = { startStr: startStr, endStr: effEndStr, schoolDays: schoolDays, className: cls.name || '' };
        statsRender();
        status.textContent = '';
    } catch (e) {
        console.error(e);
        const code = (e && e.code) ? e.code : String((e && e.message) || e || '').slice(0, 40);
        status.textContent = '集計に失敗しました。通信環境を確認して、もう一度お試しください。(code: ' + code + ')';
    } finally {
        btn.disabled = false;
    }
}

function statsRender() {
    const tbody = document.getElementById('stats-list-body');
    tbody.innerHTML = '';
    document.getElementById('stats-summary').textContent =
        `${statsMeta.startStr} 〜 ${statsMeta.endStr}（授業日数 ${statsMeta.schoolDays} 日・生徒 ${statsRows.length} 人）`;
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
    const dangerous = /^[=+\-@\t\r|%]/.test(s) || /^ +[=+\-@|%]/.test(s);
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
    a.download = `出欠健康集計_${statsMeta.className}_${statsMeta.startStr}_${statsMeta.endStr}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
