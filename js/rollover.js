// 年度更新ページ (第3波-b): 進級・クラス替え・卒業
// クラスごとに進級先 (新しいクラス / 既存のクラス / 卒業 / 変更しない) を指定し、
// プレビューで対象人数を確認してから実行する。
// 対象は生徒のみ。先生の担当クラス付け替えと、部活動 (クラブ) の所属は扱わない。
// 卒業はアカウントを消さず、classId を外して graduated / graduationYear を記録する。
// 読み取りは画面表示時だけ。購読・定期取得はしない。

let roUser = null;
let roProfile = null;
let roSchoolName = '';
let roClasses = [];   // { id, name, termType } 部活動 (type: 'club') は含めない
let roStudents = [];  // { id, name, classId, affiliations, attendanceNumber }
let roPlan = null;    // プレビュー済みの実行計画 (設定が変わったら破棄する)

const RO_STUDENT_LIMIT = 2000;

// 日本の学校年度 (4月始まり)。12月なら今年度、3月なら前年度が「現在の年度」。
function rolloverDefaultFiscalYear() {
    const n = new Date();
    return (n.getMonth() + 1 >= 4) ? n.getFullYear() : n.getFullYear() - 1;
}

// 生徒がそのクラスの所属か (stats.js の名簿判定と同じ: classId 一致 or affiliations に含む)
function rolloverStudentInClass(student, classId) {
    if (student.classId === classId) return true;
    if (Array.isArray(student.affiliations)) {
        return student.affiliations.some(a => a && a.classId === classId && a.yearType !== 'club');
    }
    return false;
}

window.__firebaseReady.then(() => {
    auth.onAuthStateChanged(async user => {
        if (!user) { window.location.href = 'login.html'; return; }
        roUser = user;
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
        roProfile = doc.data();
        const role = roProfile.role;
        if (!['school_admin', 'tenant_admin', 'super_admin'].includes(role) || !roProfile.schoolId) {
            await showDialog('年度更新は学校管理者用です');
            window.location.href = 'login.html';
            return;
        }
        document.getElementById('ro-fiscal-year').value = rolloverDefaultFiscalYear();
        try {
            await rolloverLoad();
        } catch (e) {
            console.error(e);
            await showDialog('クラスと生徒の読み込みに失敗しました。');
        }
        document.getElementById('loading').classList.add('hidden');
        if (!roClasses.length) {
            document.getElementById('empty').classList.remove('hidden');
            return;
        }
        document.getElementById('main').classList.remove('hidden');
        rolloverRenderClassList();
    });
});

async function rolloverLoad() {
    const schoolDoc = await db.collection('schools').doc(roProfile.schoolId).get();
    roSchoolName = schoolDoc.exists ? (schoolDoc.data().name || '') : '';
    document.getElementById('ro-school-name').textContent = roSchoolName;

    const classSnap = await db.collection('classes').where('schoolId', '==', roProfile.schoolId).get();
    roClasses = [];
    classSnap.forEach(d => {
        const data = d.data();
        if (data.type === 'club') return; // 部活動は対象外
        roClasses.push({ id: d.id, name: data.name || '(名称未設定)', termType: data.termType || 'school_year' });
    });
    roClasses.sort((a, b) => String(a.name).localeCompare(String(b.name), 'ja'));

    const userSnap = await db.collection('users')
        .where('schoolId', '==', roProfile.schoolId)
        .where('tenantId', '==', roProfile.tenantId)
        .where('role', '==', 'student')
        .limit(RO_STUDENT_LIMIT)
        .get();
    roStudents = [];
    userSnap.forEach(d => {
        const data = d.data();
        if (data.graduated) return; // 卒業済みの生徒は対象にしない
        roStudents.push({
            id: d.id,
            name: data.name || data.displayName || '',
            classId: data.classId || null,
            affiliations: Array.isArray(data.affiliations) ? data.affiliations : [],
            attendanceNumber: data.attendanceNumber != null ? data.attendanceNumber : null
        });
    });
    if (userSnap.size >= RO_STUDENT_LIMIT) {
        await showDialog(`生徒の表示上限 (${RO_STUDENT_LIMIT}人) に達しています。表示されていない生徒は年度更新の対象に含まれません。`);
    }
}

function rolloverStudentsOf(classId) {
    return roStudents.filter(s => rolloverStudentInClass(s, classId));
}

function rolloverRenderClassList() {
    const wrap = document.getElementById('ro-class-list');
    wrap.innerHTML = '';
    roClasses.forEach(cls => {
        const count = rolloverStudentsOf(cls.id).length;
        const row = document.createElement('div');
        row.className = 'border rounded-lg p-4 space-y-3';
        row.dataset.classId = cls.id;

        const head = document.createElement('div');
        head.className = 'flex flex-wrap items-center gap-2';
        const title = document.createElement('span');
        title.className = 'font-bold text-gray-800';
        title.textContent = cls.name;
        const badge = document.createElement('span');
        badge.className = 'text-xs text-gray-400 border border-gray-300 rounded px-1';
        badge.textContent = cls.termType === 'indefinite' ? '無期限' : '年度制';
        const cnt = document.createElement('span');
        cnt.className = 'text-sm text-gray-500';
        cnt.textContent = `生徒 ${count} 人`;
        head.appendChild(title);
        head.appendChild(badge);
        head.appendChild(cnt);
        row.appendChild(head);

        const controls = document.createElement('div');
        controls.className = 'flex flex-wrap items-center gap-2';

        const typeSel = document.createElement('select');
        typeSel.className = 'ro-dest-type border p-2 rounded-lg text-sm bg-white shadow-sm focus:ring-2 focus:ring-indigo-500 outline-none';
        [['skip', '変更しない'], ['new', '新しいクラスを作成して進級'], ['existing', '既存のクラスへ移す'], ['graduate', '卒業']].forEach(([v, label]) => {
            const opt = document.createElement('option');
            opt.value = v;
            opt.textContent = label;
            typeSel.appendChild(opt);
        });

        const nameInput = document.createElement('input');
        nameInput.type = 'text';
        nameInput.className = 'ro-new-name border p-2 rounded-lg text-sm bg-white shadow-sm focus:ring-2 focus:ring-indigo-500 outline-none hidden';
        nameInput.placeholder = '新しいクラス名 (例: 2年A組)';
        nameInput.maxLength = 100;

        const existSel = document.createElement('select');
        existSel.className = 'ro-existing border p-2 rounded-lg text-sm bg-white shadow-sm focus:ring-2 focus:ring-indigo-500 outline-none hidden';
        const ph = document.createElement('option');
        ph.value = '';
        ph.textContent = '移す先のクラスを選択';
        existSel.appendChild(ph);
        roClasses.forEach(other => {
            if (other.id === cls.id) return;
            const opt = document.createElement('option');
            opt.value = other.id;
            opt.textContent = other.name;
            existSel.appendChild(opt);
        });

        const syncVisibility = () => {
            nameInput.classList.toggle('hidden', typeSel.value !== 'new');
            existSel.classList.toggle('hidden', typeSel.value !== 'existing');
            rolloverInvalidatePlan();
        };
        typeSel.addEventListener('change', syncVisibility);
        nameInput.addEventListener('input', rolloverInvalidatePlan);
        existSel.addEventListener('change', rolloverInvalidatePlan);

        controls.appendChild(typeSel);
        controls.appendChild(nameInput);
        controls.appendChild(existSel);
        row.appendChild(controls);
        wrap.appendChild(row);
    });
}

function rolloverInvalidatePlan() {
    roPlan = null;
    document.getElementById('ro-preview-section').classList.add('hidden');
}

// 画面の設定から実行計画を作る。不正な設定があればメッセージを返す。
function rolloverBuildPlan() {
    const plan = [];
    const rows = document.querySelectorAll('#ro-class-list > div[data-class-id]');
    for (const row of rows) {
        const classId = row.dataset.classId;
        const cls = roClasses.find(c => c.id === classId);
        const type = row.querySelector('.ro-dest-type').value;
        if (type === 'skip') continue;
        const students = rolloverStudentsOf(classId);
        if (type === 'new') {
            const newName = row.querySelector('.ro-new-name').value.trim();
            if (!newName) return { error: `「${cls.name}」の新しいクラス名を入力してください` };
            plan.push({ fromId: classId, fromName: cls.name, action: 'new', newName: newName, destId: null, students: students });
        } else if (type === 'existing') {
            const destId = row.querySelector('.ro-existing').value;
            if (!destId) return { error: `「${cls.name}」の移す先のクラスを選択してください` };
            const dest = roClasses.find(c => c.id === destId);
            plan.push({ fromId: classId, fromName: cls.name, action: 'existing', destId: destId, destName: dest ? dest.name : destId, students: students });
        } else if (type === 'graduate') {
            plan.push({ fromId: classId, fromName: cls.name, action: 'graduate', destId: null, students: students });
        }
    }
    return { plan: plan };
}

function rolloverPlanLine(item) {
    if (item.action === 'new') return `${item.fromName}（${item.students.length}人）→ 新しいクラス「${item.newName}」を作成して進級`;
    if (item.action === 'existing') return `${item.fromName}（${item.students.length}人）→ 既存のクラス「${item.destName}」へ`;
    return `${item.fromName}（${item.students.length}人）→ 卒業`;
}

async function rolloverPreview() {
    const built = rolloverBuildPlan();
    if (built.error) { await showDialog(built.error); return; }
    if (!built.plan.length) { await showDialog('進級先が指定されているクラスがありません。「変更しない」以外の指定をしてください。'); return; }
    roPlan = built.plan;
    const wrap = document.getElementById('ro-preview');
    wrap.innerHTML = '';
    let total = 0;
    roPlan.forEach(item => {
        total += item.students.length;
        const p = document.createElement('p');
        p.textContent = rolloverPlanLine(item);
        wrap.appendChild(p);
    });
    const sum = document.createElement('p');
    sum.className = 'font-bold pt-2';
    sum.textContent = `対象の生徒は合計 ${total} 人です。`;
    wrap.appendChild(sum);
    document.getElementById('ro-progress').textContent = '';
    document.getElementById('ro-preview-section').classList.remove('hidden');
}

async function rolloverExecute() {
    if (!roPlan) { await showDialog('先にプレビューを表示してください'); return; }
    const fiscalYear = parseInt(document.getElementById('ro-fiscal-year').value, 10);
    if (isNaN(fiscalYear) || fiscalYear < 2000 || fiscalYear > 2100) { await showDialog('対象年度を正しく入力してください'); return; }
    const total = roPlan.reduce((n, item) => n + item.students.length, 0);
    const lines = roPlan.map(rolloverPlanLine).join('\n');
    if (!await showConfirm(`年度更新を実行します。\n\n${lines}\n\n対象の生徒: 合計 ${total} 人\n対象年度: ${fiscalYear}年度\n\nこの操作は取り消しが難しいです。実行しますか？`)) return;

    const execBtn = document.getElementById('ro-execute-btn');
    const progress = document.getElementById('ro-progress');
    execBtn.disabled = true;
    try {
        // 1. 新しいクラスを先に作る
        progress.textContent = '新しいクラスを作成しています...';
        for (const item of roPlan) {
            if (item.action !== 'new') continue;
            const ref = await db.collection('classes').add({
                name: item.newName,
                type: 'class',
                termType: 'school_year',
                schoolId: roProfile.schoolId,
                tenantId: roProfile.tenantId,
                createdAt: firebase.firestore.FieldValue.serverTimestamp()
            });
            item.destId = ref.id;
            item.destName = item.newName;
        }

        // 2. 生徒の所属を付け替える (バッチ 400 件ずつ)
        progress.textContent = '生徒の所属を付け替えています...';
        let batch = db.batch();
        let inBatch = 0;
        let updated = 0;
        let failed = 0;
        const flush = async () => {
            if (!inBatch) return;
            try { await batch.commit(); updated += inBatch; }
            catch (e) { console.error(e); failed += inBatch; }
            batch = db.batch();
            inBatch = 0;
        };
        for (const item of roPlan) {
            for (const student of item.students) {
                const update = rolloverBuildStudentUpdate(student, item, fiscalYear);
                if (!update) continue;
                batch.update(db.collection('users').doc(student.id), update);
                inBatch++;
                if (inBatch >= 400) await flush();
            }
        }
        await flush();

        // 3. 監査ログに残す
        const detail = roPlan.map(i => `${i.fromName}→${i.action === 'graduate' ? '卒業' : (i.destName || '')} (${i.students.length}人)`).join('、');
        await gbAudit('year_rollover', 'school', roProfile.schoolId, roSchoolName,
            `${fiscalYear}年度: ${detail} / 更新 ${updated} 人` + (failed ? ` / 失敗 ${failed} 人` : ''),
            { schoolId: roProfile.schoolId, tenantId: roProfile.tenantId });

        if (failed) {
            await showDialog(`年度更新が完了しましたが、${failed} 人分の更新に失敗しました。\n更新できた生徒: ${updated} 人\n\n失敗した生徒は元のクラスのままです。通信環境を確認して、もう一度実行してください。`);
        } else {
            await showDialog(`年度更新が完了しました。\n更新した生徒: ${updated} 人`);
        }

        // 最新の状態を読み直す
        roPlan = null;
        document.getElementById('ro-preview-section').classList.add('hidden');
        await rolloverLoad();
        rolloverRenderClassList();
    } catch (e) {
        console.error(e);
        await showDialog('年度更新に失敗しました: ' + (e && e.message ? e.message : e));
    } finally {
        execBtn.disabled = false;
        progress.textContent = '';
    }
}

// ルール v3.22: classIds (所属クラス ID 一覧) をトップ classId と
// affiliations から導出する。年度更新のたびに affiliations と同期する。
function rolloverClassIdsOf(affiliations, topClassId) {
    const ids = [];
    if (typeof topClassId === 'string' && topClassId) ids.push(topClassId);
    (affiliations || []).forEach(a => {
        if (a && typeof a.classId === 'string' && a.classId && !ids.includes(a.classId)) ids.push(a.classId);
    });
    return ids;
}

// 1人分の更新内容を作る。対象でない場合は null。
function rolloverBuildStudentUpdate(student, item, fiscalYear) {
    const fromId = item.fromId;
    const isPrimary = student.classId === fromId;
    const aff = Array.isArray(student.affiliations) ? student.affiliations.map(a => ({ ...a })) : [];

    if (item.action === 'graduate') {
        const kept = aff.filter(a => !(a && a.classId === fromId && a.yearType !== 'club'));
        const update = {
            affiliations: kept,
            // 部活等の残る所属分だけを classIds に残す (卒業クラスの先生からは見えなくなる)
            classIds: rolloverClassIdsOf(kept, isPrimary ? null : student.classId),
            graduated: true,
            graduationYear: fiscalYear
        };
        if (isPrimary) update.classId = null;
        return update;
    }

    // 進級 (new / existing)
    const destId = item.destId;
    if (!destId) return null;
    let replaced = false;
    aff.forEach(a => {
        if (a && a.classId === fromId && a.yearType !== 'club') {
            a.classId = destId;
            replaced = true;
        }
    });
    if (!replaced) {
        aff.push({
            schoolId: roProfile.schoolId,
            classId: destId,
            role: 'student',
            yearType: 'current',
            attendanceNumber: student.attendanceNumber
        });
    }
    const update = {
        affiliations: aff,
        classIds: rolloverClassIdsOf(aff, isPrimary ? destId : student.classId),
        graduated: firebase.firestore.FieldValue.delete(),
        graduationYear: firebase.firestore.FieldValue.delete()
    };
    if (isPrimary) update.classId = destId;
    return update;
}
