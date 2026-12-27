// 学校行事カレンダー (第3波-a)
// データ: schoolEvents/{eventId} { title, date: 'YYYY-MM-DD', schoolId, tenantId,
//   classId (無い場合 = 学校全体), note, createdBy, createdAt }
// 読み取りは表示時・月移動時の取得のみ (購読・定期取得はしない)。
// 表示範囲: 学校全体の行事 + 自分のクラスの行事 (管理者は学校の全行事)。

let evUser = null;
let evProfile = null;
let evSchoolId = null;
let evClasses = [];        // 学校のクラス { id, name }
let evMyClassIds = new Set();
let evMonthDate = null;    // 表示中の月 (その月の1日)
let evEvents = [];         // 表示中の月の行事 (全件。表示可否は描画時に絞る)
let evSelectedDate = null; // 日パネルで選択中の日付 (YYYY-MM-DD)
let evEditingId = null;    // 編集中の行事ID (新規時は null)

// ローカル日付 (JST) の YYYY-MM-DD。toISOString() は UTC 基準でずれるため使わない。
function evLocalDateStr(d) {
    const x = d || new Date();
    const m = String(x.getMonth() + 1).padStart(2, '0');
    const day = String(x.getDate()).padStart(2, '0');
    return `${x.getFullYear()}-${m}-${day}`;
}

function evParseDateStr(str) {
    const p = (str || '').split('-').map(Number);
    if (p.length !== 3 || p.some(isNaN)) return new Date();
    return new Date(p[0], p[1] - 1, p[2]);
}

function evCanCreate() {
    return evProfile && (evProfile.role === 'teacher' || evProfile.role === 'school_admin');
}

// 編集・削除できる行事か (ルールの update / delete 分岐と揃える)
function evCanEdit(ev) {
    if (!evProfile) return false;
    if (evProfile.role === 'school_admin') return true;
    if (evProfile.role === 'teacher') {
        return ev.createdBy === evUser.uid || (ev.classId && evMyClassIds.has(ev.classId));
    }
    return false;
}

// その行事が自分に表示されるか (学校全体 or 自分のクラス。管理者は全件)
function evVisible(ev) {
    if (!evProfile) return false;
    if (evProfile.role === 'school_admin' || evProfile.role === 'tenant_admin' || evProfile.role === 'super_admin') return true;
    return !ev.classId || evMyClassIds.has(ev.classId);
}

function evClassName(classId) {
    const c = evClasses.find(x => x.id === classId);
    return c ? (c.name || '(名称未設定)') : '';
}

window.__firebaseReady.then(() => {
    auth.onAuthStateChanged(async user => {
        if (!user) { window.location.href = 'login.html'; return; }
        evUser = user;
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
        evProfile = doc.data();
        if (!evProfile.name && evProfile.displayName) evProfile.name = evProfile.displayName;
        const role = evProfile.role;
        if (!['student', 'teacher', 'school_admin', 'tenant_admin', 'super_admin'].includes(role)) {
            await showDialog('このアカウントでは学校行事を表示できません。ログイン画面に戻ります。');
            window.location.href = 'login.html';
            return;
        }
        const backMap = {
            teacher: 'teacher-dashboard.html', student: 'student-dashboard.html',
            school_admin: 'school-admin.html', tenant_admin: 'tenant-admin.html', super_admin: 'super-admin.html'
        };
        document.getElementById('ev-back-link').href = backMap[role] || 'index.html';

        // 自分の所属クラス (表示範囲と対象選択に使う)
        if (evProfile.classId) evMyClassIds.add(evProfile.classId);
        if (Array.isArray(evProfile.affiliations)) evProfile.affiliations.forEach(a => { if (a && a.classId) evMyClassIds.add(a.classId); });

        // 学校の解決: 通常はプロフィールの schoolId。テナント管理者・スーパー管理者は ?schoolId= 指定時だけ閲覧可。
        const paramSchoolId = new URLSearchParams(window.location.search).get('schoolId');
        evSchoolId = evProfile.schoolId || ((role === 'tenant_admin' || role === 'super_admin') ? paramSchoolId : null);
        document.getElementById('loading').classList.add('hidden');
        if (!evSchoolId) {
            const empty = document.getElementById('empty');
            empty.textContent = (role === 'tenant_admin' || role === 'super_admin')
                ? '学校が指定されていないため、行事を表示できません。管理画面で学校を選んでから開き直してください。'
                : '所属学校が設定されていないため、行事を表示できません。学校管理者に所属学校の設定を確認してください。';
            empty.classList.remove('hidden');
            return;
        }

        try {
            const snap = await db.collection('classes').where('schoolId', '==', evSchoolId).get();
            snap.forEach(d => evClasses.push({ id: d.id, name: d.data().name || '' }));
            evClasses.sort((a, b) => String(a.name).localeCompare(String(b.name), 'ja'));
        } catch (e) {
            // クラス名が引けなくても行事自体は表示する (対象名は「クラス」と出す)
            console.warn('Classes load failed (event class names unavailable):', e);
        }
        try {
            const schoolDoc = await db.collection('schools').doc(evSchoolId).get();
            if (schoolDoc.exists) document.getElementById('ev-school-name').textContent = schoolDoc.data().name || '';
        } catch (e) { /* 学校名は表示だけなので失敗しても続行 */ }

        document.getElementById('main').classList.remove('hidden');
        document.getElementById('ev-add-btn').classList.toggle('hidden', !evCanCreate());
        const now = new Date();
        evMonthDate = new Date(now.getFullYear(), now.getMonth(), 1);
        evSelectedDate = evLocalDateStr();
        await evLoadMonth();
    });
});

async function evLoadMonth() {
    const y = evMonthDate.getFullYear();
    const m = evMonthDate.getMonth();
    document.getElementById('ev-month-label').textContent = `${y}年${m + 1}月`;
    const first = evLocalDateStr(new Date(y, m, 1));
    const last = evLocalDateStr(new Date(y, m + 1, 0));
    evEvents = [];
    try {
        const snap = await db.collection('schoolEvents')
            .where('schoolId', '==', evSchoolId)
            .where('date', '>=', first).where('date', '<=', last)
            .get();
        snap.forEach(d => evEvents.push({ id: d.id, ...d.data() }));
        evEvents.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    } catch (e) {
        console.error(e);
        const code = (e && e.code) ? e.code : String((e && e.message) || e || '').slice(0, 40);
        await showDialog('行事の読み込みに失敗しました。通信環境を確認して、「前の月」「今月」「次の月」のいずれかを押して読み込み直してください。(code: ' + code + ')');
    }
    evRenderGrid();
    evRenderDay();
}

function evMoveMonth(delta) {
    if (delta === 0) {
        const now = new Date();
        evMonthDate = new Date(now.getFullYear(), now.getMonth(), 1);
        evSelectedDate = evLocalDateStr();
    } else {
        evMonthDate = new Date(evMonthDate.getFullYear(), evMonthDate.getMonth() + delta, 1);
        // 選択日も表示月に合わせる (前月の選択日のまま日パネルが空になる防止)
        const now = new Date();
        evSelectedDate = (evMonthDate.getFullYear() === now.getFullYear() &&
            evMonthDate.getMonth() === now.getMonth())
            ? evLocalDateStr()
            : evLocalDateStr(evMonthDate);
    }
    evLoadMonth();
}

function evRenderGrid() {
    const grid = document.getElementById('ev-grid');
    grid.innerHTML = '';
    const y = evMonthDate.getFullYear();
    const m = evMonthDate.getMonth();
    const firstDow = new Date(y, m, 1).getDay();
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const todayStr = evLocalDateStr();

    const byDate = {};
    evEvents.filter(evVisible).forEach(ev => {
        if (!byDate[ev.date]) byDate[ev.date] = [];
        byDate[ev.date].push(ev);
    });

    for (let i = 0; i < firstDow; i++) {
        const blank = document.createElement('div');
        blank.className = 'min-h-[5.5rem] rounded-lg bg-gray-50';
        grid.appendChild(blank);
    }
    for (let d = 1; d <= daysInMonth; d++) {
        const dateStr = evLocalDateStr(new Date(y, m, d));
        const cell = document.createElement('button');
        cell.type = 'button';
        cell.className = 'min-h-[5.5rem] rounded-lg border p-1 text-left align-top bg-white hover:bg-indigo-50 transition '
            + (dateStr === todayStr ? 'border-indigo-400 ring-1 ring-indigo-300 ' : 'border-gray-200 ')
            + (dateStr === evSelectedDate ? 'bg-indigo-50' : '');
        const head = document.createElement('div');
        head.className = 'text-xs font-bold ' + (dateStr === todayStr ? 'text-indigo-600' : 'text-gray-500');
        head.textContent = String(d) + (dateStr === todayStr ? ' (今日)' : '');
        cell.appendChild(head);
        (byDate[dateStr] || []).slice(0, 3).forEach(ev => {
            const chip = document.createElement('div');
            chip.className = 'mt-0.5 text-[11px] leading-tight px-1 py-0.5 rounded truncate '
                + (ev.classId ? 'bg-green-100 text-green-800' : 'bg-indigo-100 text-indigo-800');
            chip.textContent = ev.title || '';
            cell.appendChild(chip);
        });
        if ((byDate[dateStr] || []).length > 3) {
            const more = document.createElement('div');
            more.className = 'text-[11px] text-gray-400 px-1';
            more.textContent = `他 ${(byDate[dateStr]).length - 3} 件`;
            cell.appendChild(more);
        }
        cell.addEventListener('click', () => { evSelectedDate = dateStr; evRenderGrid(); evRenderDay(); });
        grid.appendChild(cell);
    }
}

function evRenderDay() {
    const title = document.getElementById('ev-day-title');
    const list = document.getElementById('ev-day-list');
    if (!evSelectedDate) { title.textContent = ''; list.innerHTML = ''; return; }
    const d = evParseDateStr(evSelectedDate);
    const dow = ['日', '月', '火', '水', '木', '金', '土'][d.getDay()];
    title.textContent = `${d.getMonth() + 1}月${d.getDate()}日 (${dow}) の行事`;
    list.innerHTML = '';
    const items = evEvents.filter(ev => ev.date === evSelectedDate && evVisible(ev));
    if (!items.length) {
        list.innerHTML = '<p class="text-gray-400 text-sm">この日の行事はありません' + (evCanCreate() ? '。「＋ 行事を追加」から登録できます。' : '。') + '</p>';
        return;
    }
    items.forEach(ev => {
        const card = document.createElement('div');
        card.className = 'border rounded-xl p-4 bg-gray-50';
        const headRow = document.createElement('div');
        headRow.className = 'flex flex-wrap items-center gap-2 mb-1';
        const badge = document.createElement('span');
        badge.className = 'text-xs px-2 py-0.5 rounded-full font-bold ' + (ev.classId ? 'bg-green-100 text-green-800' : 'bg-indigo-100 text-indigo-800');
        badge.textContent = ev.classId ? (evClassName(ev.classId) || 'クラス') : '学校全体';
        headRow.appendChild(badge);
        const t = document.createElement('span');
        t.className = 'font-bold text-gray-800';
        t.textContent = ev.title || '';
        headRow.appendChild(t);
        if (evCanEdit(ev)) {
            const spacer = document.createElement('span');
            spacer.className = 'flex-grow';
            headRow.appendChild(spacer);
            const editBtn = document.createElement('button');
            editBtn.type = 'button';
            editBtn.className = 'gb-btn gb-btn-sm';
            editBtn.textContent = '編集';
            editBtn.addEventListener('click', () => evOpenModal(ev));
            headRow.appendChild(editBtn);
        }
        card.appendChild(headRow);
        if (ev.note) {
            const note = document.createElement('p');
            note.className = 'text-sm text-gray-600 whitespace-pre-wrap';
            note.textContent = ev.note;
            card.appendChild(note);
        }
        list.appendChild(card);
    });
}

// --- 追加・編集モーダル ---

function evTargetOptions() {
    // 対象の選択肢: 学校全体 + (学校管理者は学校の全クラス / 先生は自分の担当クラス)
    const opts = [{ value: '', label: '学校全体' }];
    const classes = evProfile.role === 'school_admin'
        ? evClasses
        : evClasses.filter(c => evMyClassIds.has(c.id));
    classes.forEach(c => opts.push({ value: c.id, label: c.name || '(名称未設定)' }));
    return opts;
}

function evOpenModal(ev) {
    if (!evCanCreate() && !ev) return;
    evEditingId = ev ? ev.id : null;
    document.getElementById('ev-modal-title').textContent = ev ? '行事を編集' : '行事を追加';
    document.getElementById('ev-f-title').value = ev ? (ev.title || '') : '';
    document.getElementById('ev-f-date').value = ev ? ev.date : evSelectedDate;
    document.getElementById('ev-f-note').value = ev ? (ev.note || '') : '';
    const sel = document.getElementById('ev-f-class');
    sel.innerHTML = '';
    evTargetOptions().forEach(o => {
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.label;
        sel.appendChild(opt);
    });
    // 編集中の行事のクラスが選択肢に無い場合 (担当外クラスの行事を自分の作成分として編集等) は追加する
    if (ev && ev.classId && !Array.from(sel.options).some(o => o.value === ev.classId)) {
        const opt = document.createElement('option');
        opt.value = ev.classId;
        opt.textContent = evClassName(ev.classId) || 'クラス';
        sel.appendChild(opt);
    }
    sel.value = ev ? (ev.classId || '') : '';
    document.getElementById('ev-f-delete').classList.toggle('hidden', !(ev && evCanEdit(ev)));
    document.getElementById('ev-modal').classList.remove('hidden');
}

function evCloseModal() {
    document.getElementById('ev-modal').classList.add('hidden');
    evEditingId = null;
}

async function evSaveEvent() {
    const title = document.getElementById('ev-f-title').value.trim();
    const date = document.getElementById('ev-f-date').value;
    const classId = document.getElementById('ev-f-class').value;
    const note = document.getElementById('ev-f-note').value.trim();
    if (!title) { if (window.gbFieldError) gbFieldError('ev-f-title', 'タイトルを入力してください'); else showDialog('タイトルを入力してください'); return; }
    if (title.length > 200) { await showDialog('タイトルは200文字以内で入力してください'); return; }
    if (note.length > 2000) { await showDialog('メモは2000文字以内で入力してください'); return; }
    const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? evParseDateStr(date) : null;
    if (!parsedDate || evLocalDateStr(parsedDate) !== date) { if (window.gbFieldError) gbFieldError('ev-f-date', '日付を選んでください'); else showDialog('日付を選んでください'); return; }
    const btn = document.getElementById('ev-f-save');
    btn.disabled = true;
    try {
        if (evEditingId) {
            const data = { title, date, note };
            data.classId = classId ? classId : firebase.firestore.FieldValue.delete();
            await db.collection('schoolEvents').doc(evEditingId).update(data);
        } else {
            const data = {
                title, date, note,
                schoolId: evSchoolId,
                createdBy: evUser.uid,
                createdAt: firebase.firestore.FieldValue.serverTimestamp()
            };
            if (evProfile.tenantId) data.tenantId = evProfile.tenantId;
            if (classId) data.classId = classId;
            await db.collection('schoolEvents').add(data);
        }
        evCloseModal();
        // 保存した行事の月へ移動して再表示する
        const saved = evParseDateStr(date);
        evMonthDate = new Date(saved.getFullYear(), saved.getMonth(), 1);
        evSelectedDate = date;
        await evLoadMonth();
        await showDialog('保存しました');
    } catch (e) {
        console.error(e);
        await showDialog('保存に失敗しました。入力は残っています。通信環境を確認して、もう一度「保存」を押してください。繰り返し失敗する場合は、行事を登録できる権限があるか学校管理者に確認してください。');
    } finally {
        btn.disabled = false;
    }
}

let evDeleting = false;
async function evDeleteEvent() {
    if (!evEditingId || evDeleting) return;
    const evTitleEl = document.getElementById('ev-f-title');
    const evNameRaw = evTitleEl ? evTitleEl.value.trim() : '';
    const evName = evNameRaw.length > 30 ? evNameRaw.slice(0, 30) + '…' : (evNameRaw || 'この行事');
    if (!(await showConfirm(`行事「${evName}」を削除しますか？\n元に戻せません。`, { danger: true, okText: `「${evName}」を削除` }))) return;
    evDeleting = true;
    try {
        await db.collection('schoolEvents').doc(evEditingId).delete();
        evCloseModal();
        await evLoadMonth();
        await showDialog('削除しました');
    } catch (e) {
        console.error(e);
        await showDialog('削除に失敗しました。通信環境を確認して、もう一度お試しください。繰り返し失敗する場合は、削除できる権限があるか学校管理者に確認してください。');
    } finally {
        evDeleting = false;
    }
}
