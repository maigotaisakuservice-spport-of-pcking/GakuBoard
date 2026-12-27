// 出欠カレンダー登録 (学校管理画面の「学校情報」内の折りたたみ欄)
// 祝日・学校行事・土曜授業などの指定日を、授業日として「カウントする /
// しない」で登録する。集計ページ (js/stats.js) の授業日数計算に反映される。
//
// 保存先: schools/{schoolId}/calendarDays/{YYYY-MM-DD}
//   { date, countsAsSchoolDay: bool, title, schoolId, tenantId, updatedBy, updatedAt }
// title は field-crypto の自動暗号化対象 (calendarDays)。登録・削除は
// 学校管理者 (自校) とスーパー管理者のみ (firestore.rules で強制)。
// 一覧は折りたたみを開いたときだけ、選んだ年度分 (4/1〜翌3/31) を読む。

let calLoadedSchoolId = null; // 一覧を読み込み済みの学校ID (開き直しで再読込しない)
let calBusy = false;

function calSchoolId() {
    return (typeof currentSchoolId !== 'undefined' && currentSchoolId) ? currentSchoolId : null;
}
function calTenantId() {
    return (typeof currentTenantId !== 'undefined' && currentTenantId) ? currentTenantId : null;
}
function calRole() {
    return (typeof currentAdminProfile !== 'undefined' && currentAdminProfile)
        ? currentAdminProfile.role : null;
}
function calCanEdit() {
    const role = calRole();
    return role === 'school_admin' || role === 'super_admin';
}

function calLocalDateStr(d) {
    const x = d || new Date();
    const m = String(x.getMonth() + 1).padStart(2, '0');
    const day = String(x.getDate()).padStart(2, '0');
    return `${x.getFullYear()}-${m}-${day}`;
}

// 日付文字列から年度 (4月始まり) を求める
function calSchoolYearOf(dateStr) {
    const p = (dateStr || '').split('-').map(Number);
    if (p.length !== 3 || p.some(isNaN)) return null;
    return p[1] >= 4 ? p[0] : p[0] - 1;
}

function calWeekdayLabel(dateStr) {
    const p = dateStr.split('-').map(Number);
    const d = new Date(p[0], p[1] - 1, p[2]);
    return '日月火水木金土'[d.getDay()];
}

function calSetStatus(text) {
    const el = document.getElementById('cal-status');
    if (el) el.textContent = text;
}

function calInitYearInput() {
    const el = document.getElementById('cal-year');
    if (el && !el.value) el.value = calSchoolYearOf(calLocalDateStr());
}

// 折りたたみを開いたときに初めて一覧を読む (開かなければ読み取りなし)
function calOnToggle(detailsEl) {
    if (!detailsEl.open) return;
    calInitYearInput();
    if (!calCanEdit()) {
        calSetStatus('出欠カレンダーの登録・表示は学校管理者用です。テナント管理者の場合は、学校管理者に登録を依頼してください。');
        calSetFormEnabled(false);
        return;
    }
    calSetFormEnabled(true); // 前回開いた時に無効化されていた場合に備えて戻す
    if (!calSchoolId()) {
        calSetStatus('学校情報の読み込みが終わっていません。少し待ってから開き直してください。');
        return;
    }
    if (calLoadedSchoolId !== calSchoolId()) calLoadList();
}

function calSetFormEnabled(enabled) {
    ['cal-date', 'cal-counts', 'cal-title', 'cal-save-btn', 'cal-year', 'cal-load-btn'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.disabled = !enabled;
    });
}

async function calLoadList() {
    const schoolId = calSchoolId();
    if (!schoolId || calBusy) return;
    calInitYearInput();
    const year = parseInt(document.getElementById('cal-year').value, 10);
    if (!year || year < 2000 || year > 2100) { await showDialog('年度を2000〜2100の範囲で入力してください（例: 2026）'); return; }
    const startStr = year + '-04-01';
    const endStr = (year + 1) + '-03-31';
    const list = document.getElementById('cal-list');
    list.innerHTML = '';
    calSetStatus('読み込み中...');
    calBusy = true;
    try {
        // 日付が文書IDなので範囲指定でその年度分だけ読む (最大366件+超過検出1件)
        const snap = await db.collection('schools').doc(schoolId).collection('calendarDays')
            .where(firebase.firestore.FieldPath.documentId(), '>=', startStr)
            .where(firebase.firestore.FieldPath.documentId(), '<=', endStr)
            .limit(367)
            .get();
        const rows = [];
        snap.forEach(doc => rows.push({ date: doc.id, ...doc.data() }));
        rows.sort((a, b) => a.date < b.date ? -1 : 1);
        calRenderList(rows, year);
        calLoadedSchoolId = schoolId;
        calSetStatus(year + '年度の登録: ' + rows.length + ' 件（' + startStr + ' 〜 ' + endStr + '）');
    } catch (e) {
        console.error('calendarDays load error:', e);
        calLoadedSchoolId = null;
        calSetStatus('一覧の読み込みに失敗しました。通信環境を確認して、「この年度を表示」を押し直してください。'
            + (e && e.code ? ' (code: ' + e.code + ')' : ''));
    } finally {
        calBusy = false;
    }
}

function calRenderList(rows, year) {
    const list = document.getElementById('cal-list');
    list.innerHTML = '';
    if (!rows.length) {
        const li = document.createElement('li');
        li.className = 'py-2 text-sm text-gray-400';
        li.textContent = year + '年度の登録はまだありません。祝日や土曜授業の日を上の欄から登録してください（登録がない日は、平日を授業日として数えます）。';
        list.appendChild(li);
        return;
    }
    rows.forEach(r => {
        const li = document.createElement('li');
        li.className = 'py-2 flex flex-wrap items-center gap-2 text-sm';
        const dateSpan = document.createElement('span');
        dateSpan.className = 'font-bold text-gray-800';
        dateSpan.textContent = r.date + '（' + calWeekdayLabel(r.date) + '）';
        li.appendChild(dateSpan);
        const badge = document.createElement('span');
        const counts = r.countsAsSchoolDay === true;
        badge.className = counts
            ? 'bg-green-100 text-green-800 text-xs px-2 py-0.5 rounded-full font-bold'
            : 'bg-gray-200 text-gray-700 text-xs px-2 py-0.5 rounded-full font-bold';
        badge.textContent = counts ? 'カウントする' : 'カウントしない';
        li.appendChild(badge);
        if (r.title) {
            const titleSpan = document.createElement('span');
            titleSpan.className = 'text-gray-600';
            titleSpan.textContent = r.title;
            li.appendChild(titleSpan);
        }
        const spacer = document.createElement('span');
        spacer.className = 'flex-grow';
        li.appendChild(spacer);
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'text-xs bg-gray-100 text-gray-500 border border-gray-200 px-2 py-1 rounded hover:bg-red-50 hover:text-red-600';
        delBtn.textContent = '削除';
        delBtn.title = 'この日の登録を消し、平日かどうかで数える通常の扱いに戻します';
        delBtn.addEventListener('click', () => calDelete(r.date, r.title || ''));
        li.appendChild(delBtn);
        list.appendChild(li);
    });
}

function calSchoolName() {
    const h2 = document.querySelector('#school-info h2');
    return ((h2 && h2.textContent) || '').replace(/^学校:\s*/, '') || 'この学校';
}

async function calSave() {
    const schoolId = calSchoolId();
    if (!schoolId || calBusy) {
        if (!schoolId) await showDialog('学校情報の読み込みが終わっていません。少し待ってから再度お試しください');
        return;
    }
    if (!calCanEdit()) { await showDialog('出欠カレンダーの登録は学校管理者用です'); return; }
    const dateStr = document.getElementById('cal-date').value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) { await showDialog('日付を選んでください'); return; }
    const counts = document.getElementById('cal-counts').value === 'include';
    const title = document.getElementById('cal-title').value.trim().slice(0, 100);
    const label = counts ? 'カウントする' : 'カウントしない';
    const effect = counts
        ? '土日でも授業日として数え、その日の欠席・遅刻・健康提出も集計に入ります。'
        : '平日でも授業日として数えず、その日の欠席・遅刻・健康提出も集計に入りません。';
    if (!await showConfirm(
        calSchoolName() + ' の ' + dateStr + '（' + calWeekdayLabel(dateStr) + '）'
        + (title ? '「' + title + '」' : '') + 'を「' + label + '」で登録します。\n'
        + effect + '\n同じ日に登録済みの場合は上書きされます。',
        { title: '出欠カレンダーの登録', okText: dateStr + ' を「' + label + '」で登録する' })) return;
    calBusy = true;
    calSetFormEnabled(false);
    let calSaveOk = false;
    try {
        await db.collection('schools').doc(schoolId).collection('calendarDays').doc(dateStr).set({
            date: dateStr,
            countsAsSchoolDay: counts,
            title: title,
            schoolId: schoolId,
            tenantId: calTenantId(),
            updatedBy: auth.currentUser.uid,
            updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        await gbAudit('attendance_calendar_change', 'school', schoolId, calSchoolName(),
            dateStr + ' を「' + label + '」で登録' + (title ? '（' + title + '）' : ''),
            { schoolId: schoolId, tenantId: calTenantId() });
        // 登録した日の年度を表示し直す (別の年度に登録した場合も見えるように)
        const yearEl = document.getElementById('cal-year');
        if (yearEl) yearEl.value = calSchoolYearOf(dateStr);
        calLoadedSchoolId = null;
        calSaveOk = true;
    } catch (e) {
        console.error('calendarDays save error:', e);
        await showDialog('登録に失敗しました。入力は残っています。通信環境を確認して、もう一度登録してください。' + (e && e.code ? ' (code: ' + e.code + ')' : ''));
    } finally {
        calBusy = false;
        calSetFormEnabled(true);
    }
    if (calSaveOk && calLoadedSchoolId === null) await calLoadList();
}

async function calDelete(dateStr, title) {
    const schoolId = calSchoolId();
    if (!schoolId || calBusy) return;
    if (!await showConfirm(
        calSchoolName() + ' の ' + dateStr + '（' + calWeekdayLabel(dateStr) + '）'
        + (title ? '「' + title + '」' : '') + 'の登録を削除します。\n'
        + '削除すると、その日は平日かどうかで数える通常の扱いに戻ります。元に戻せません。',
        { danger: true, title: '出欠カレンダーの削除', okText: dateStr + ' の登録を削除する' })) return;
    calBusy = true;
    let calDeleteOk = false;
    try {
        await db.collection('schools').doc(schoolId).collection('calendarDays').doc(dateStr).delete();
        await gbAudit('attendance_calendar_change', 'school', schoolId, calSchoolName(),
            dateStr + ' の登録を削除' + (title ? '（' + title + '）' : ''),
            { schoolId: schoolId, tenantId: calTenantId() });
        calLoadedSchoolId = null;
        calDeleteOk = true;
    } catch (e) {
        console.error('calendarDays delete error:', e);
        await showDialog('削除に失敗しました。通信環境を確認して、もう一度お試しください。' + (e && e.code ? ' (code: ' + e.code + ')' : ''));
    } finally {
        calBusy = false;
    }
    if (calDeleteOk && calLoadedSchoolId === null) await calLoadList();
}
