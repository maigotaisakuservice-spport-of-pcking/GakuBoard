// 年度更新ページ (第3波-b): 進級・クラス替え・卒業
// クラスごとに進級先 (新しいクラス / 既存のクラス / 卒業 / 変更しない) を指定し、
// プレビューで対象人数を確認してから実行する。
// 対象は生徒のみ。先生の担当クラス付け替えと、部活動 (クラブ) の所属は扱わない。
// 卒業はアカウントを消さず、classId を外して graduated / graduationYear /
// graduatedAt を記録する。卒業済みアカウントは年度更新期間 (3/20〜4/10) と
// その後1週間 (4/17まで) に自動巡回 (tools/patrol/patrol.mjs) が完全削除する。
// 進級した生徒には affiliationConfirmPendingYear (実行した年の西暦) を付け、
// 次回ログイン時に生徒ダッシュボードで所属 (クラス・部活) の確認画面を出す。
// 本人が保存すると affiliationConfirmedYear が同年になり、その年度内は
// 本人では変更できない (管理者は既存の管理画面でいつでも変更できる)。
// 実行可能期間は毎年3/20〜4/10のみ。super_admin も同じ条件にする
// (年度途中の誤操作で全生徒の所属・卒業状態が一括で変わるのを防ぐため。
// 期間外の個別修正は学校管理画面のクラス変更・部活メンバー追加/除名で可能)。
// 読み取りは画面表示時だけ。購読・定期取得はしない。
// クラス内部データ (時間割・お知らせ・課題・教材・アンケート・リンク・小テスト) は
// クラスごとに「初期化 (削除、既定) / そのまま残す / 時間割だけ進級先へ引き継ぐ」
// を選べ、一括適用ボタンで全クラスに同じ設定を入れてからクラス別に上書きできる。
// 「変更しない」クラスは内部データも変更しない (既定の初期化で誤って消さないため)。
// 出欠・提出物などの記録は年度の記録として残すため初期化対象にしない。
// 削除はプレビューで件数を確認し、最終確認を経てから実行し、監査ログに記録する。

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

// 実行可能期間: 毎年3/20〜4/10 (端末のローカル日付。学校は日本国内前提)。
// 戻り値: { open, message } 期間外は理由と次回期間を含む message を返す。
function rolloverWindowState(now) {
    const n = now || new Date();
    const y = n.getFullYear();
    const m = n.getMonth() + 1;
    const d = n.getDate();
    const open = (m === 3 && d >= 20) || (m === 4 && d <= 10);
    if (open) {
        return { open: true, message: `実行可能期間中です（${y}年3月20日〜4月10日）。期間を過ぎると実行できなくなります。` };
    }
    // 次回期間: 3/20より前なら今年、それ以外は来年
    const nextYear = (m < 3 || (m === 3 && d < 20)) ? y : y + 1;
    return {
        open: false,
        message: `現在は年度更新の実行可能期間外のため実行できません。年度更新は毎年3月20日〜4月10日のみ実行できます（次回は${nextYear}年3月20日〜4月10日）。`
            + 'これは、年度の途中で誤って実行して全生徒の所属や卒業状態が変わってしまうのを防ぐためで、スーパー管理者も同じ条件です。'
            + '期間外に個別の所属を直す場合は、学校管理画面のクラス変更・部活動メンバー追加/除名を使ってください。'
    };
}

// 期間外はプレビュー・実行ボタンと入力をすべて無効化し、理由を表示する。
// 画面の見た目だけでなく rolloverPreview / rolloverExecute でも再判定する
// (日付境界をまたいだ場合や DOM が書き換えられた場合に実行させない)。
function rolloverApplyWindowState() {
    const state = rolloverWindowState();
    const banner = document.getElementById('ro-window-banner');
    if (banner) {
        banner.textContent = state.message;
        banner.className = state.open
            ? 'text-sm rounded-lg p-3 bg-green-50 text-green-800 border border-green-200'
            : 'text-sm rounded-lg p-3 bg-yellow-50 text-yellow-800 border border-yellow-200';
        banner.classList.remove('hidden');
    }
    if (!state.open) {
        document.querySelectorAll('#main button, #main input, #main select').forEach(el => { el.disabled = true; });
    }
    return state;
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
            await showDialog('アカウント情報の読み込みに失敗しました。通信環境を確認して、ログインし直してください。', { detail: e });
            window.location.href = 'login.html';
            return;
        }
        if (!doc.exists) {
            await showDialog('アカウント情報が見つかりませんでした。招待・登録が完了しているか確認して、ログインし直してください。');
            window.location.href = 'login.html';
            return;
        }
        roProfile = doc.data();
        const role = roProfile.role;
        if (!['school_admin', 'tenant_admin', 'super_admin'].includes(role) || !roProfile.schoolId) {
            await showDialog(!['school_admin', 'tenant_admin', 'super_admin'].includes(role)
                ? '年度更新は管理者用です。ログイン画面に戻ります。'
                : 'このアカウントには所属学校が設定されていないため、年度更新を開けません。学校管理者のアカウントでログインしてください。');
            window.location.href = 'login.html';
            return;
        }
        document.getElementById('ro-fiscal-year').value = rolloverDefaultFiscalYear();
        // 対象年度を変えたらプレビューは古くなるため破棄する
        document.getElementById('ro-fiscal-year').addEventListener('input', rolloverInvalidatePlan);
        let loadFailed = false;
        try {
            await rolloverLoad();
        } catch (e) {
            console.error(e);
            loadFailed = true;
            await showDialog((e && e.code === 'permission-denied')
                ? 'この学校のクラス・生徒を見る権限がありません。所属学校を確認してください。'
                : 'クラスと生徒の読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。',
                { detail: e });
        }
        document.getElementById('loading').classList.add('hidden');
        if (!roClasses.length) {
            if (loadFailed) {
                // 読み込み失敗を「対象クラスがありません」と誤表示しない
                document.getElementById('empty').textContent =
                    'クラスと生徒を読み込めなかったため、年度更新を表示できません。通信環境と所属学校を確認して、ページを再読み込みしてください。';
            }
            rolloverApplyWindowState();
            document.getElementById('empty').classList.remove('hidden');
            return;
        }
        document.getElementById('main').classList.remove('hidden');
        rolloverRenderClassList();
        rolloverApplyWindowState();
    });
});

async function rolloverLoad() {
    const schoolDoc = await db.collection('schools').doc(roProfile.schoolId).get();
    if (!schoolDoc.exists) {
        // 存在しない学校はルールで権限エラーになる場合もあるが、ここまで来たら不存在として伝える
        throw new Error('所属学校の情報が見つかりませんでした。テナント管理者に連絡してください。');
    }
    roSchoolName = schoolDoc.data().name || '';
    document.getElementById('ro-school-name').textContent = roSchoolName;

    const classSnap = await db.collection('classes').where('schoolId', '==', roProfile.schoolId).get();
    roClasses = [];
    classSnap.forEach(d => {
        const data = d.data();
        if (data.type === 'club') return; // 部活動は対象外
        roClasses.push({ id: d.id, name: data.name || '(名称未設定)', termType: data.termType || 'school_year', schedule: data.schedule || null });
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

        const dataRow = document.createElement('div');
        dataRow.className = 'flex flex-wrap items-center gap-2';
        const dataLabel = document.createElement('span');
        dataLabel.className = 'text-sm text-gray-600';
        dataLabel.textContent = '旧クラスの内部データ:';
        const dataSel = document.createElement('select');
        dataSel.className = 'ro-data-mode border p-2 rounded-lg text-sm bg-white shadow-sm focus:ring-2 focus:ring-indigo-500 outline-none';
        [['reset', '初期化する（削除）'], ['keep', 'そのまま残す'], ['carry', '時間割だけ進級先へ引き継ぐ']].forEach(([v, label]) => {
            const opt = document.createElement('option');
            opt.value = v;
            opt.textContent = label;
            dataSel.appendChild(opt);
        });
        dataSel.value = 'reset'; // 既定は初期化
        dataSel.addEventListener('change', rolloverInvalidatePlan);
        const dataNote = document.createElement('span');
        dataNote.className = 'text-xs text-gray-500';
        dataNote.textContent = '対象: 時間割・お知らせ・課題・教材・アンケート・リンク・小テスト（出欠・提出物の記録は残ります）。「変更しない」クラスは内部データも変更しません';
        dataRow.appendChild(dataLabel);
        dataRow.appendChild(dataSel);
        dataRow.appendChild(dataNote);
        row.appendChild(dataRow);
        wrap.appendChild(row);
    });
}

// 内部データの扱いを全クラスに一括適用する。適用後にクラス別の
// セレクトで上書きできる。ここでは設定を入れるだけで、削除自体は
// プレビュー確認後の実行時に行う。
function rolloverApplyBulkDataMode() {
    const bulk = document.getElementById('ro-bulk-data-mode');
    if (!bulk) return;
    const mode = bulk.value;
    let n = 0;
    document.querySelectorAll('#ro-class-list .ro-data-mode').forEach(sel => {
        sel.value = mode;
        n++;
    });
    rolloverInvalidatePlan();
    const note = document.getElementById('ro-bulk-data-note');
    if (note) {
        const label = mode === 'reset' ? '初期化する（削除）'
            : mode === 'carry' ? '時間割だけ進級先へ引き継ぐ' : 'そのまま残す';
        note.textContent = `全 ${n} クラスに「${label}」を適用しました。クラスごとに変更もできます。内容はプレビューで確認してください。`;
    }
}

function rolloverInvalidatePlan() {
    roPlan = null;
    document.getElementById('ro-preview-section').classList.add('hidden');
}

// 画面の設定から実行計画を作る。不正な設定があればメッセージを返す。
function rolloverBuildPlan() {
    const plan = [];
    const newNames = new Set();
    const rows = document.querySelectorAll('#ro-class-list > div[data-class-id]');
    for (const row of rows) {
        const classId = row.dataset.classId;
        const cls = roClasses.find(c => c.id === classId);
        const type = row.querySelector('.ro-dest-type').value;
        const dataMode = row.querySelector('.ro-data-mode').value;
        // 「変更しない」クラスは内部データも変更しない。既定が初期化のため、
        // ここで計画に入れると進級先を指定していないクラスまで消えてしまう。
        if (type === 'skip') continue;
        if (type === 'graduate' && dataMode === 'carry') return { error: `「${cls.name}」は卒業のため引き継ぎ先がありません。内部データは「そのまま残す」か「初期化する」を選んでください` };
        const students = rolloverStudentsOf(classId);
        if (type === 'new') {
            const newName = row.querySelector('.ro-new-name').value.trim();
            if (!newName) return { error: `「${cls.name}」の新しいクラス名を入力してください` };
            if (newNames.has(newName)) {
                return { error: `新しいクラス名「${newName}」が複数のクラスで指定されています。同名のクラスが複数できて見分けられなくなるため、名前を変えてください` };
            }
            newNames.add(newName);
            plan.push({ fromId: classId, fromName: cls.name, action: 'new', newName: newName, destId: null, students: students, dataMode: dataMode, schedule: cls.schedule });
        } else if (type === 'existing') {
            const destId = row.querySelector('.ro-existing').value;
            if (!destId) return { error: `「${cls.name}」の移す先のクラスを選択してください` };
            const dest = roClasses.find(c => c.id === destId);
            plan.push({ fromId: classId, fromName: cls.name, action: 'existing', destId: destId, destName: dest ? dest.name : destId, students: students, dataMode: dataMode, schedule: cls.schedule });
        } else if (type === 'graduate') {
            plan.push({ fromId: classId, fromName: cls.name, action: 'graduate', destId: null, students: students, dataMode: dataMode, schedule: cls.schedule });
        }
    }
    return { plan: plan };
}

function rolloverDataModeLabel(item) {
    if (item.dataMode === 'carry') return '／内部データ: 時間割だけ引き継ぎ';
    if (item.dataMode === 'reset') return '／内部データ: 初期化（削除）';
    return '／内部データ: そのまま残す';
}
function rolloverPlanLine(item) {
    const suffix = rolloverDataModeLabel(item)
        + (item.dataCounts ? `（${item.dataCounts}）` : '');
    if (item.action === 'new') return `${item.fromName}（${item.students.length}人）→ 新しいクラス「${item.newName}」を作成して進級${suffix}`;
    if (item.action === 'existing') return `${item.fromName}（${item.students.length}人）→ 既存のクラス「${item.destName}」へ${suffix}`;
    return `${item.fromName}（${item.students.length}人）→ 卒業${suffix}`;
}

// 初期化/引き継ぎ対象のクラス紐付きデータ (出欠・提出物等の記録は対象外)
const RO_DATA_COLLECTIONS = [
    ['announcements', 'お知らせ'], ['assignments', '課題'], ['materials', '教材'],
    ['surveys', 'アンケート'], ['portal_links', 'リンク'], ['quizzes', '小テスト']
];
const RO_DATA_LIMIT = 500;

async function rolloverCountClassData(classId) {
    const parts = [];
    for (const [col, label] of RO_DATA_COLLECTIONS) {
        const snap = await db.collection(col).where('classId', '==', classId).limit(RO_DATA_LIMIT + 1).get();
        if (snap.size) parts.push(`${label} ${snap.size > RO_DATA_LIMIT ? RO_DATA_LIMIT + '件以上' : snap.size + '件'}`);
    }
    const ov = await db.collection('classes').doc(classId).collection('scheduleOverrides').limit(RO_DATA_LIMIT + 1).get();
    if (ov.size) parts.push(`時間割の変更 ${ov.size > RO_DATA_LIMIT ? RO_DATA_LIMIT + '件以上' : ov.size + '件'}`);
    return parts.length ? parts.join('・') : '対象データなし';
}

// 内部データ処理。戻り値は監査ログ用の要約文字列。
async function rolloverProcessClassData(item, progress) {
    if (item.dataMode === 'keep') return '';
    if (item.dataMode === 'carry') {
        // 時間割 (標準 schedule + その日だけ変更) を進級先へコピーする。
        // お知らせ等は所属変更がルールで禁止のため旧クラスに残す。
        let copied = 0;
        if (item.schedule) {
            await db.collection('classes').doc(item.destId).update({ schedule: item.schedule });
        }
        const ov = await db.collection('classes').doc(item.fromId).collection('scheduleOverrides').get();
        let batch = db.batch(); let n = 0;
        for (const d of ov.docs) {
            batch.set(db.collection('classes').doc(item.destId).collection('scheduleOverrides').doc(d.id), d.data());
            copied++; n++;
            if (n >= 400) { await batch.commit(); batch = db.batch(); n = 0; }
        }
        if (n) await batch.commit();
        await gbAudit('class_data_carry', 'class', item.fromId, item.fromName,
            `時間割を「${item.destName || ''}」へ引き継ぎ（変更 ${copied} 件）`,
            { schoolId: roProfile.schoolId, tenantId: roProfile.tenantId });
        return `時間割引き継ぎ ${copied} 件`;
    }
    // reset: 対象コレクションと時間割を削除する
    let deleted = 0;
    for (const [col] of RO_DATA_COLLECTIONS) {
        for (;;) {
            const snap = await db.collection(col).where('classId', '==', item.fromId).limit(400).get();
            if (snap.empty) break;
            const batch = db.batch();
            snap.docs.forEach(d => batch.delete(d.ref));
            await batch.commit();
            deleted += snap.size;
            progress.textContent = `「${item.fromName}」の内部データを初期化しています...（${deleted} 件削除）`;
            if (snap.size < 400) break;
        }
    }
    for (;;) {
        const ov = await db.collection('classes').doc(item.fromId).collection('scheduleOverrides').limit(400).get();
        if (ov.empty) break;
        const batch = db.batch();
        ov.docs.forEach(d => batch.delete(d.ref));
        await batch.commit();
        deleted += ov.size;
        if (ov.size < 400) break;
    }
    await db.collection('classes').doc(item.fromId).update({
        schedule: firebase.firestore.FieldValue.delete()
    }).catch(() => {});
    await gbAudit('class_data_reset', 'class', item.fromId, item.fromName,
        `年度更新で内部データを初期化（${deleted} 件削除。出欠・提出物の記録は対象外）`,
        { schoolId: roProfile.schoolId, tenantId: roProfile.tenantId });
    return `初期化 ${deleted} 件削除`;
}

async function rolloverPreview() {
    const state = rolloverWindowState();
    if (!state.open) { rolloverApplyWindowState(); await showDialog(state.message); return; }
    const built = rolloverBuildPlan();
    if (built.error) { await showDialog(built.error); return; }
    if (!built.plan.length) { await showDialog('進級先が指定されているクラスがありません。「変更しない」以外の指定をしてください。'); return; }
    const previewBtn = document.getElementById('ro-preview-btn');
    if (previewBtn) { previewBtn.disabled = true; previewBtn.textContent = '件数を確認しています...'; }
    roPlan = built.plan;
    // 初期化/引き継ぎ対象の件数を数えてプレビューに出す (誤削除防止)
    for (const item of roPlan) {
        if (item.dataMode !== 'keep') {
            try { item.dataCounts = await rolloverCountClassData(item.fromId); item.dataCountFailed = false; }
            catch (e) { console.error(e); item.dataCounts = '件数確認に失敗'; item.dataCountFailed = true; }
        }
    }
    if (previewBtn) { previewBtn.disabled = false; previewBtn.textContent = 'プレビューを表示'; }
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
    const fiscalYear = parseInt(document.getElementById('ro-fiscal-year').value, 10);
    const yearLine = document.createElement('p');
    yearLine.className = 'text-gray-500';
    yearLine.textContent = `対象年度: ${isNaN(fiscalYear) ? '（未入力）' : fiscalYear + '年度'}（卒業年度の記録に使います）`;
    wrap.appendChild(yearLine);
    // 同名の既存クラス・進級先自体も移動対象、といった見落としやすい組み合わせを注意表示する
    const plannedFromIds = new Set(roPlan.map(i => i.fromId));
    roPlan.forEach(item => {
        const warns = [];
        if (item.action === 'new' && roClasses.some(c => c.name === item.newName)) {
            warns.push(`新しいクラス名「${item.newName}」は既存のクラスと同名です（別のクラスとして新規作成されます）`);
        }
        if (item.action === 'existing' && plannedFromIds.has(item.destId)) {
            warns.push(`進級先「${item.destName}」自体も今回の移動・卒業の対象です。移る生徒は進級先の元の生徒とは別に扱われます`);
        }
        if (item.dataCountFailed) {
            warns.push(`「${item.fromName}」の内部データ件数を確認できませんでした。件数を確認できるまで実行できません`);
        }
        warns.forEach(w => {
            const wp = document.createElement('p');
            wp.className = 'text-amber-700 font-bold';
            wp.textContent = '注意: ' + w;
            wrap.appendChild(wp);
        });
    });
    const skipped = roClasses.length - roPlan.length;
    if (skipped > 0) {
        const note = document.createElement('p');
        note.className = 'text-gray-500';
        note.textContent = `「変更しない」クラス ${skipped} 件は、内部データも変更しません。`;
        wrap.appendChild(note);
    }
    document.getElementById('ro-progress').textContent = '';
    document.getElementById('ro-preview-section').classList.remove('hidden');
}

async function rolloverExecute() {
    const state = rolloverWindowState();
    if (!state.open) { rolloverApplyWindowState(); await showDialog(state.message); return; }
    if (!roPlan) { await showDialog('先にプレビューを表示してください'); return; }
    const fiscalYear = parseInt(document.getElementById('ro-fiscal-year').value, 10);
    const defaultYear = rolloverDefaultFiscalYear();
    if (isNaN(fiscalYear) || fiscalYear < defaultYear - 1 || fiscalYear > defaultYear + 1) {
        await showDialog(`対象年度を確認してください（通常は ${defaultYear} 年度です）。卒業年度の記録に使われるため、大きくずれた年度では実行できません。`);
        return;
    }
    if (roPlan.some(item => item.dataCountFailed)) {
        await showDialog('内部データの件数を確認できていないクラスがあります。誤削除を防ぐため、通信環境を確認してプレビューを表示し直してから実行してください。');
        return;
    }
    const total = roPlan.reduce((n, item) => n + item.students.length, 0);
    const lines = roPlan.map(rolloverPlanLine).join('\n');
    if (!await showConfirm(`年度更新を実行します。\n\n${lines}\n\n対象の生徒: 合計 ${total} 人\n対象年度: ${fiscalYear}年度\n\n進級した生徒には、次回ログイン時に所属（クラス・部活）の確認画面が表示されます。\n卒業した生徒のアカウントとデータは、年度更新期間中から自動で完全削除されます。\n内部データを「初期化する」としたクラスは、時間割・お知らせ・課題・教材・アンケート・リンク・小テストが削除され、元に戻せません（出欠・提出物の記録は残ります）。\n\nこの操作は取り消しが難しいです。実行しますか？`,
        { title: '年度更新の最終確認', danger: true, okText: '年度更新を実行する' })) return;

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

        // 2.5 クラス内部データの引き継ぎ/初期化
        const dataSummaries = [];
        for (const item of roPlan) {
            if (item.dataMode === 'keep') continue;
            progress.textContent = `「${item.fromName}」の内部データを処理しています...`;
            try {
                const summary = await rolloverProcessClassData(item, progress);
                if (summary) dataSummaries.push(`${item.fromName}: ${summary}`);
            } catch (e) {
                console.error(e);
                dataSummaries.push(`${item.fromName}: 内部データ処理に失敗 (${e && e.message ? e.message : e})`);
            }
        }

        // 3. 監査ログに残す
        const detail = roPlan.map(i => `${i.fromName}→${i.action === 'graduate' ? '卒業' : (i.destName || '')} (${i.students.length}人)`).join('、');
        await gbAudit('year_rollover', 'school', roProfile.schoolId, roSchoolName,
            `${fiscalYear}年度: ${detail} / 更新 ${updated} 人` + (failed ? ` / 失敗 ${failed} 人` : '') + (dataSummaries.length ? ` / ${dataSummaries.join('、')}` : ''),
            { schoolId: roProfile.schoolId, tenantId: roProfile.tenantId });

        if (failed) {
            await showDialog(`年度更新が完了しましたが、${failed} 人分の更新に失敗しました。\n更新できた生徒: ${updated} 人\n\n失敗した生徒は元のクラスのままです。画面は最新の状態に読み直されます。新しいクラスが既に作成されている場合があるため、クラス一覧を確認したうえで、失敗した生徒だけを学校管理画面のクラス変更で直してください（同じ内容で再実行すると同名クラスが増える場合があります）。内部データの初期化・引き継ぎは実行済みの場合があります。`);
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
        await showDialog('年度更新の途中で失敗しました。新しいクラスが既に作成されている場合があるため、ページを再読み込みしてクラス一覧と生徒の所属を確認してから、残りを個別に直してください。同じ内容で再実行すると同名クラスが増える場合があります。', { detail: e });
    } finally {
        execBtn.disabled = false;
        progress.textContent = '';
        // 実行中に期間を過ぎていたら再び無効化する
        rolloverApplyWindowState();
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
    // 部活追加で schoolId 無しの所属エントリが残っている場合がある。
    // ルールの affiliationsWithinSchool は全エントリに schoolId を要求するため、
    // この機会に自校で補完する (補完しないとその生徒の更新だけ失敗する)。
    const aff = (Array.isArray(student.affiliations) ? student.affiliations : [])
        .filter(a => a && typeof a === 'object')
        .map(a => ({ ...a, schoolId: a.schoolId || roProfile.schoolId }));

    if (item.action === 'graduate') {
        const kept = aff.filter(a => !(a.classId === fromId && a.yearType !== 'club'));
        const update = {
            affiliations: kept,
            // 部活等の残る所属分だけを classIds に残す (卒業クラスの先生からは見えなくなる)。
            // 部活所属自体は自動削除のときにアカウントごと除去される。
            classIds: rolloverClassIdsOf(kept, isPrimary ? null : student.classId),
            graduated: true,
            graduationYear: fiscalYear,
            // 自動削除の判定用 (卒業処理が期間内に行われたことの記録)
            graduatedAt: firebase.firestore.FieldValue.serverTimestamp(),
            // 卒業生に所属確認画面は出さない
            affiliationConfirmPendingYear: firebase.firestore.FieldValue.delete(),
            affiliationConfirmedYear: firebase.firestore.FieldValue.delete()
        };
        if (isPrimary) update.classId = null;
        return update;
    }

    // 進級 (new / existing)
    const destId = item.destId;
    if (!destId) return null;
    let replaced = false;
    aff.forEach(a => {
        if (a.classId === fromId && a.yearType !== 'club') {
            a.classId = destId;
            a.yearType = 'current';
            if (!a.role) a.role = 'student';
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
        graduationYear: firebase.firestore.FieldValue.delete(),
        graduatedAt: firebase.firestore.FieldValue.delete(),
        // 次回ログイン時に所属確認画面を出す。実行は3/20〜4/10なので、
        // 実行した年の西暦がそのまま新年度の西暦になる (3月実行でも新年度は同年)。
        // 同じ期間内に再実行した場合も確認し直せるよう、確認済み記録は消す。
        affiliationConfirmPendingYear: new Date().getFullYear(),
        affiliationConfirmedYear: firebase.firestore.FieldValue.delete()
    };
    if (isPrimary) update.classId = destId;
    return update;
}
