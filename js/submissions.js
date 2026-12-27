// 提出状況一覧ページ (第2波-b)
// 先生が課題を1つ選んだときだけ、その課題の提出分 (assignments/{id}/submissions) と
// クラス名簿 (自校の生徒) を読み、名簿と突き合わせて提出済み／未提出を一覧表示する。
// ページを開いただけでは課題一覧 (classId + schoolId で絞った分) しか読まない。
// 購読・定期取得はしない。

let subUser = null;
let subProfile = null;
let subClasses = [];        // { id, name, schoolId, tenantId, ... }
let subClassId = null;
let subAssignments = [];    // { id, title, dueDate, createdAt }
let subRows = [];           // 表示用に組み立てた行 { number, name, submitted, submittedAt, late, extra }
let subCurrentAssignment = null;


// 最後に選択したクラス (先生ダッシュボードと共通キー。本人分のみ・
// ログアウト時に js/auth.js が gb-last-class: を消去する)。
// 採用時は必ず読み込み済みクラス一覧に含まれるか確認する。
function subSavedClassId() {
    if (!subUser || !subUser.uid) return null;
    try { return localStorage.getItem('gb-last-class:' + subUser.uid); } catch (e) { return null; }
}
function subSaveClassId(classId) {
    if (!subUser || !subUser.uid || !classId) return;
    try { localStorage.setItem('gb-last-class:' + subUser.uid, classId); } catch (e) { /* 保存できなくても表示は続ける */ }
}

window.__firebaseReady.then(() => {
    auth.onAuthStateChanged(async user => {
        if (!user) { window.location.href = 'login.html'; return; }
        subUser = user;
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
        subProfile = doc.data();
        if (subProfile.role !== 'teacher') {
            const backMap = { student: 'student-dashboard.html', school_admin: 'school-admin.html', tenant_admin: 'tenant-admin.html', super_admin: 'super-admin.html' };
            await showDialog('提出状況一覧は先生用です。あなたの画面に戻ります。');
            window.location.href = backMap[subProfile.role] || 'login.html';
            return;
        }
        let classLoadFailed = false;
        try {
            await subLoadClasses();
        } catch (e) {
            console.error(e);
            classLoadFailed = true;
            await showDialog('クラスの読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。');
        }
        document.getElementById('loading').classList.add('hidden');
        if (!subClasses.length) {
            const emptyEl = document.getElementById('empty');
            if (classLoadFailed) emptyEl.textContent = 'クラスの読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。';
            emptyEl.classList.remove('hidden');
            return;
        }
        document.getElementById('main').classList.remove('hidden');

        const select = document.getElementById('sub-class-select');
        select.innerHTML = '';
        subClasses.forEach(c => {
            const opt = document.createElement('option');
            opt.value = c.id;
            opt.textContent = c.name || '(名称未設定)';
            select.appendChild(opt);
        });
        select.classList.toggle('hidden', subClasses.length <= 1);
        select.onchange = e => subSelectClass(e.target.value);
        document.getElementById('sub-assignment-select').onchange = e => subSelectAssignment(e.target.value);
        document.getElementById('sub-filter-unsubmitted').onchange = () => subRender();

        const paramClassId = new URLSearchParams(window.location.search).get('classId');
        const savedClassId = subSavedClassId();
        const initial = (paramClassId && subClasses.some(c => c.id === paramClassId)) ? paramClassId
            : (savedClassId && subClasses.some(c => c.id === savedClassId)) ? savedClassId
            : subClasses[0].id;
        select.value = initial;
        await subSelectClass(initial);
        const paramAssignId = new URLSearchParams(window.location.search).get('assignmentId');
        if (paramAssignId && subAssignments.some(a => a.id === paramAssignId)) {
            document.getElementById('sub-assignment-select').value = paramAssignId;
            await subSelectAssignment(paramAssignId);
        }
    });
});

// 先生の所属クラス (timetable.js と同じ取得方法: 本人の classId + affiliations)
async function subLoadClasses() {
    subClasses = [];
    const ids = new Set();
    if (subProfile.classId) ids.add(subProfile.classId);
    if (Array.isArray(subProfile.affiliations)) subProfile.affiliations.forEach(a => { if (a && a.classId) ids.add(a.classId); });
    const arr = Array.from(ids);
    for (let i = 0; i < arr.length; i += 10) {
        const chunk = arr.slice(i, i + 10);
        const snap = await db.collection('classes').where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get();
        snap.forEach(d => subClasses.push({ id: d.id, ...d.data() }));
    }
    subClasses.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ja'));
}

function subCurrentClass() {
    return subClasses.find(c => c.id === subClassId) || null;
}

async function subSelectClass(classId) {
    subClassId = classId;
    subSaveClassId(classId);
    subAssignments = [];
    subRows = [];
    subCurrentAssignment = null;
    document.getElementById('sub-result').classList.add('hidden');
    document.getElementById('sub-placeholder').classList.remove('hidden');
    document.getElementById('sub-placeholder').textContent = '課題を選ぶと、提出状況が表示されます。';
    const select = document.getElementById('sub-assignment-select');
    select.innerHTML = '<option value="">読み込み中...</option>';
    const cls = subCurrentClass();
    const schoolId = (cls && cls.schoolId) || subProfile.schoolId;
    try {
        // ダッシュボードの課題一覧と同じ絞り込み (ルールの証明可能性のため schoolId も付ける)
        const snap = await db.collection('assignments').where('classId', '==', classId).where('schoolId', '==', schoolId).get();
        snap.forEach(d => subAssignments.push({ id: d.id, ...d.data() }));
        subAssignments.sort((a, b) => ((b.createdAt ? b.createdAt.toMillis() : 0) - (a.createdAt ? a.createdAt.toMillis() : 0)));
    } catch (e) {
        console.error(e);
        select.innerHTML = '<option value="">読み込みに失敗しました</option>';
        const ph = document.getElementById('sub-placeholder');
        ph.classList.remove('hidden');
        ph.textContent = '課題一覧の読み込みに失敗しました。通信環境を確認して、クラスを選び直すか、ページを再読み込みしてください。';
        return;
    }
    select.innerHTML = '';
    const head = document.createElement('option');
    head.value = '';
    head.textContent = subAssignments.length ? '課題を選んでください' : 'このクラスには課題がありません';
    select.appendChild(head);
    subAssignments.forEach(a => {
        const opt = document.createElement('option');
        opt.value = a.id;
        opt.textContent = a.title || '(無題)';
        select.appendChild(opt);
    });
}

// クラス名簿 (ダッシュボードの生徒一覧と同じ取得方法)
// ルール v3.22: 先生は担当クラスの生徒しか読めないため、対象クラスが
// トップ classId の生徒を主クエリにし、classIds array-contains 分を
// try/catch で併合する (証明失敗でも主クエリ分で表示を続行)。
// 先生以外 (将来の拡張用) は従来どおり自校の生徒全員から所属で絞る。
async function subLoadRoster(classId) {
    const byId = new Map();
    const addDoc = doc => {
        const d = doc.data();
        if (d.classId === classId || (d.affiliations && d.affiliations.some(a => a.classId === classId))
            || (Array.isArray(d.classIds) && d.classIds.includes(classId))) {
            if (!byId.has(doc.id)) byId.set(doc.id, { id: doc.id, ...d });
        }
    };
    if (subProfile.role === 'teacher') {
        const snap = await db.collection('users')
            .where('classId', '==', classId)
            .where('schoolId', '==', subProfile.schoolId)
            .where('tenantId', '==', subProfile.tenantId)
            .where('role', '==', 'student').get();
        snap.forEach(addDoc);
        try {
            const mergeSnap = await db.collection('users')
                .where('classIds', 'array-contains', classId)
                .where('schoolId', '==', subProfile.schoolId)
                .where('tenantId', '==', subProfile.tenantId)
                .where('role', '==', 'student').get();
            mergeSnap.forEach(addDoc);
        } catch (e) {
            console.warn('classIds 名簿マージに失敗しました (主クエリ分で続行):', e);
        }
    } else {
        const snap = await db.collection('users')
            .where('schoolId', '==', subProfile.schoolId)
            .where('tenantId', '==', subProfile.tenantId)
            .where('role', '==', 'student').get();
        snap.forEach(addDoc);
    }
    const students = Array.from(byId.values());
    students.sort((a, b) => { const na = parseInt(a.attendanceNumber, 10), nb = parseInt(b.attendanceNumber, 10); if (isNaN(na) && isNaN(nb)) return String(a.name || '').localeCompare(String(b.name || ''), 'ja'); if (isNaN(na)) return 1; if (isNaN(nb)) return -1; return na - nb; });
    return students;
}

async function subSelectAssignment(assignId) {
    subRows = [];
    subCurrentAssignment = null;
    const result = document.getElementById('sub-result');
    const placeholder = document.getElementById('sub-placeholder');
    if (!assignId) {
        result.classList.add('hidden');
        placeholder.classList.remove('hidden');
        placeholder.textContent = '課題を選ぶと、提出状況が表示されます。';
        return;
    }
    const assignment = subAssignments.find(a => a.id === assignId);
    if (!assignment) return;
    subCurrentAssignment = assignment;
    placeholder.classList.remove('hidden');
    placeholder.textContent = '読み込み中...';
    result.classList.add('hidden');
    document.getElementById('sub-csv-btn').disabled = true;

    let roster, subSnap;
    try {
        // 選んだ課題の提出分と名簿だけを読む (他の課題の提出分は読まない)
        [roster, subSnap] = await Promise.all([
            subLoadRoster(subClassId),
            db.collection('assignments').doc(assignId).collection('submissions').get()
        ]);
    } catch (e) {
        console.error(e);
        placeholder.textContent = '読み込みに失敗しました。通信環境を確認して、課題を選び直してください。';
        return;
    }

    const due = assignment.dueDate ? new Date(assignment.dueDate) : null;
    const dueValid = due && !isNaN(due.getTime());
    if (assignment.dueDate && !dueValid) console.warn('課題の期限が不正な形式のため「遅れ」判定をしません:', assignment.dueDate);
    const byStudent = new Map();
    subSnap.forEach(doc => {
        const d = doc.data();
        const key = d.studentId || ('name:' + (d.studentName || ''));
        // 同じ生徒が複数回提出していたら最初の提出を採用する
        if (!byStudent.has(key)) byStudent.set(key, { id: doc.id, ...d });
    });

    const usedKeys = new Set();
    subRows = roster.map(s => {
        const key = byStudent.has(s.id) ? s.id : ('name:' + (s.name || s.displayName || ''));
        const sub = byStudent.get(key);
        if (sub) usedKeys.add(key);
        return subRowFor(s.attendanceNumber, s.name || s.displayName || '', sub, dueValid ? due : null, false);
    });
    // 名簿に無い提出 (転校・名簿外) も落とさず末尾に表示する
    byStudent.forEach((sub, key) => {
        if (usedKeys.has(key)) return;
        subRows.push(subRowFor(null, sub.studentName || '不明', sub, dueValid ? due : null, true));
    });

    placeholder.classList.add('hidden');
    result.classList.remove('hidden');
    document.getElementById('sub-csv-btn').disabled = false;
    subRender();
}

function subRowFor(number, name, sub, due, extra) {
    if (!sub) return { number: number, name: name, submitted: false, submittedAt: null, late: null, extra: extra };
    const at = sub.createdAt ? sub.createdAt.toDate() : null;
    return {
        number: number, name: name, submitted: true, submittedAt: at,
        late: (due && at) ? (at.getTime() > due.getTime()) : null,
        extra: extra
    };
}

function subRender() {
    const onlyUnsubmitted = document.getElementById('sub-filter-unsubmitted').checked;
    const tbody = document.getElementById('sub-list-body');
    tbody.innerHTML = '';
    const submittedCount = subRows.filter(r => r.submitted).length;
    document.getElementById('sub-summary').textContent =
        `提出 ${submittedCount} / ${subRows.length} 人（未提出 ${subRows.length - submittedCount} 人）`;
    const rows = onlyUnsubmitted ? subRows.filter(r => !r.submitted) : subRows;
    if (!rows.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 5;
        td.className = 'p-4 text-center text-gray-400';
        td.textContent = onlyUnsubmitted ? '未提出の生徒はいません' : '表示する生徒がいません';
        tr.appendChild(td);
        tbody.appendChild(tr);
        return;
    }
    rows.forEach(r => {
        const tr = document.createElement('tr');
        if (!r.submitted) tr.className = 'bg-red-50';
        const numTd = document.createElement('td');
        numTd.className = 'p-2 text-center';
        numTd.textContent = (r.number != null && r.number !== '') ? String(r.number) : '-';
        const nameTd = document.createElement('td');
        nameTd.className = 'p-2 font-bold';
        nameTd.textContent = r.name + (r.extra ? '（名簿外）' : '');
        const stateTd = document.createElement('td');
        stateTd.className = 'p-2';
        const badge = document.createElement('span');
        badge.className = 'text-xs px-2 py-1 rounded-full font-bold ' + (r.submitted ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-600');
        badge.textContent = r.submitted ? '提出済み' : '未提出';
        stateTd.appendChild(badge);
        const dateTd = document.createElement('td');
        dateTd.className = 'p-2 text-gray-600';
        dateTd.textContent = r.submittedAt ? r.submittedAt.toLocaleString('ja-JP') : '-';
        const lateTd = document.createElement('td');
        lateTd.className = 'p-2';
        if (r.late === true) {
            const lateBadge = document.createElement('span');
            lateBadge.className = 'text-xs px-2 py-1 rounded-full font-bold bg-yellow-100 text-yellow-700';
            lateBadge.textContent = '遅れ';
            lateTd.appendChild(lateBadge);
        } else {
            lateTd.textContent = r.late === false ? '-' : '';
        }
        tr.appendChild(numTd);
        tr.appendChild(nameTd);
        tr.appendChild(stateTd);
        tr.appendChild(dateTd);
        tr.appendChild(lateTd);
        tbody.appendChild(tr);
    });
}

// --- CSV 出力 (クライアント側生成。追加の読み取りはしない) ---

function subCsvCell(v) {
    // 数式インジェクション対策込みの共通実装 (js/escape.js)。未読込時は同じ判定で代替する。
    if (typeof window !== 'undefined' && typeof window.gbCsvCell === 'function') return window.gbCsvCell(v);
    let s = (v === null || v === undefined) ? '' : String(v);
    const dangerous = /^\s*[=+\-@|%]/.test(s);
    const pureNumber = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(s.trim());
    if (dangerous && !pureNumber) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function subDownloadCsv() {
    if (!subCurrentAssignment) return;
    // 画面の「未提出のみ表示」フィルターと出力範囲を一致させる
    const onlyUnsubmitted = document.getElementById('sub-filter-unsubmitted').checked;
    const exportRows = onlyUnsubmitted ? subRows.filter(r => !r.submitted) : subRows;
    const rows = [['番号', '氏名', '状態', '提出日時', '遅れ']];
    exportRows.forEach(r => {
        rows.push([
            (r.number != null && r.number !== '') ? r.number : '',
            r.name + (r.extra ? '（名簿外）' : ''),
            r.submitted ? '提出済み' : '未提出',
            r.submittedAt ? r.submittedAt.toLocaleString('ja-JP') : '',
            r.late === true ? '遅れ' : ''
        ]);
    });
    const csv = '\uFEFF' + rows.map(r => r.map(subCsvCell).join(',')).join('\r\n'); // 先頭は UTF-8 BOM (Excel 文字化け防止)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const className = (subCurrentClass() && subCurrentClass().name) || '';
    a.download = `提出状況_${className}_${subCurrentAssignment.title || '課題'}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
