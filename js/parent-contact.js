// 保護者連絡 (先生・学校管理者側) (第4波)
// 自分の担当クラス (学校管理者は自校全体) の生徒の保護者との 1 対 1 連絡。
// 購読は開いているスレッド分だけ。未読チェックはページを開いたときに
// 組み合わせごとに limit 1 で1回だけ行う (常時購読はしない)。

let pcUser = null;
let pcProfile = null;
let pcClasses = [];        // { id, name }
let pcStudents = new Map(); // studentId -> { name, classId, className }
let pcPairs = [];          // { parentUid, parentName, studentId, studentName, classId, className, unread }
let pcThread = null;       // { parentUid, studentId, messages: Map, unsubs: [fn] }

function pcMemberClassIds(profile) {
    const ids = new Set();
    if (profile.classId) ids.add(profile.classId);
    if (Array.isArray(profile.affiliations)) profile.affiliations.forEach(a => { if (a && a.classId) ids.add(a.classId); });
    return ids;
}

function pcStudentClassId(d) {
    if (d.classId) return d.classId;
    if (Array.isArray(d.affiliations)) {
        const cur = d.affiliations.find(a => a && a.classId && a.yearType === 'current');
        if (cur) return cur.classId;
        const any = d.affiliations.find(a => a && a.classId);
        if (any) return any.classId;
    }
    return null;
}

function pcIsMemberOfClass(d, classId) {
    if (!d || !classId) return false;
    if (d.classId === classId) return true;
    return Array.isArray(d.affiliations) && d.affiliations.some(a => a && a.classId === classId);
}

window.__firebaseReady.then(() => {
    auth.onAuthStateChanged(async user => {
        if (!user) { window.location.href = 'login.html'; return; }
        pcUser = user;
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
        pcProfile = doc.data();
        const role = pcProfile.role;
        if (role !== 'teacher' && role !== 'school_admin') {
            await showDialog('権限がありません');
            window.location.href = 'login.html';
            return;
        }
        document.getElementById('pc-back-link').href = role === 'school_admin' ? 'school-admin.html' : 'teacher-dashboard.html';

        try {
            await pcLoadPairs();
        } catch (e) {
            console.error(e);
            await showDialog('保護者一覧の読み込みに失敗しました。');
        }
        document.getElementById('loading').classList.add('hidden');
        if (!pcPairs.length) {
            document.getElementById('empty').classList.remove('hidden');
            return;
        }
        document.getElementById('main').classList.remove('hidden');
        pcRenderPairs();
        pcCheckUnread();
    });
});

async function pcLoadPairs() {
    pcPairs = [];
    pcStudents = new Map();
    pcClasses = [];

    // 対象クラス: 先生は自分の所属クラス、学校管理者は自校の全クラス
    const classIds = new Set();
    if (pcProfile.role === 'school_admin') {
        const snap = await db.collection('classes').where('schoolId', '==', pcProfile.schoolId).get();
        snap.forEach(d => { pcClasses.push({ id: d.id, name: d.data().name || '' }); classIds.add(d.id); });
    } else {
        const ids = Array.from(pcMemberClassIds(pcProfile));
        for (let i = 0; i < ids.length; i += 10) {
            const chunk = ids.slice(i, i + 10);
            if (!chunk.length) break;
            const snap = await db.collection('classes').where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get();
            snap.forEach(d => { pcClasses.push({ id: d.id, name: d.data().name || '' }); classIds.add(d.id); });
        }
    }
    const classNameById = {};
    pcClasses.forEach(c => { classNameById[c.id] = c.name; });

    // 自分のクラスの生徒
    const sSnap = await db.collection('users')
        .where('schoolId', '==', pcProfile.schoolId)
        .where('role', '==', 'student')
        .get();
    sSnap.forEach(d => {
        const data = d.data();
        const cid = pcStudentClassId(data);
        if (cid && classIds.has(cid)) {
            pcStudents.set(d.id, { name: data.name || data.displayName || '(名前未設定)', classId: cid, className: classNameById[cid] || '' });
        }
    });
    // affiliations のみで所属する生徒 (トップレベル classId が無い・食い違う場合) も拾う
    sSnap.forEach(d => {
        if (pcStudents.has(d.id)) return;
        const data = d.data();
        for (const cid of classIds) {
            if (pcIsMemberOfClass(data, cid)) {
                pcStudents.set(d.id, { name: data.name || data.displayName || '(名前未設定)', classId: cid, className: classNameById[cid] || '' });
                break;
            }
        }
    });

    // 保護者: 自校の保護者のうち、自分のクラスの生徒に紐づく人だけ
    const pSnap = await db.collection('users')
        .where('schoolId', '==', pcProfile.schoolId)
        .where('role', '==', 'parent')
        .get();
    pSnap.forEach(d => {
        const data = d.data();
        const linked = Array.isArray(data.studentIds) ? data.studentIds : [];
        linked.forEach(sid => {
            const st = pcStudents.get(sid);
            if (st) {
                pcPairs.push({
                    parentUid: d.id,
                    parentName: data.name || data.displayName || '(名前未設定)',
                    studentId: sid,
                    studentName: st.name,
                    classId: st.classId,
                    className: st.className,
                    unread: false
                });
            }
        });
    });
    pcPairs.sort((a, b) =>
        (a.className || '').localeCompare(b.className || '', 'ja')
        || (a.studentName || '').localeCompare(b.studentName || '', 'ja')
        || (a.parentName || '').localeCompare(b.parentName || '', 'ja'));
}

// 未読チェックはページを開いたときに組み合わせごとに1回だけ (limit 1)
async function pcCheckUnread() {
    for (const pair of pcPairs) {
        try {
            const snap = await db.collection('parentMessages')
                .where('toUid', '==', pcUser.uid)
                .where('fromUid', '==', pair.parentUid)
                .where('studentId', '==', pair.studentId)
                .where('readAt', '==', null)
                .limit(1)
                .get();
            pair.unread = !snap.empty;
        } catch (e) {
            console.warn('未読チェックに失敗しました', e);
        }
    }
    pcRenderPairs();
}

function pcRenderPairs() {
    const wrap = document.getElementById('pc-pairs');
    if (!wrap) return;
    wrap.innerHTML = '';
    pcPairs.forEach(pair => {
        const btn = document.createElement('button');
        btn.type = 'button';
        const active = pcThread && pcThread.parentUid === pair.parentUid && pcThread.studentId === pair.studentId;
        btn.className = 'w-full text-left border rounded-lg p-3 transition ' + (active ? 'border-indigo-400 bg-indigo-50' : 'border-gray-200 bg-gray-50 hover:bg-gray-100');
        const line1 = document.createElement('div');
        line1.className = 'font-bold text-gray-800 text-sm flex items-center gap-2';
        const nameSpan = document.createElement('span');
        nameSpan.textContent = pair.parentName;
        line1.appendChild(nameSpan);
        if (pair.unread) {
            const dot = document.createElement('span');
            dot.className = 'w-2.5 h-2.5 bg-red-500 rounded-full flex-none';
            dot.title = '未読の連絡があります';
            line1.appendChild(dot);
        }
        btn.appendChild(line1);
        const line2 = document.createElement('div');
        line2.className = 'text-xs text-gray-500 mt-0.5';
        line2.textContent = `お子さん: ${pair.studentName}` + (pair.className ? `（${pair.className}）` : '');
        btn.appendChild(line2);
        btn.addEventListener('click', () => pcOpenThread(pair));
        wrap.appendChild(btn);
    });
}

function pcCloseThread() {
    if (pcThread && pcThread.unsubs) pcThread.unsubs.forEach(fn => { try { fn(); } catch (e) { /* 無視 */ } });
    pcThread = null;
}

async function pcOpenThread(pair) {
    pcCloseThread();
    pcThread = { parentUid: pair.parentUid, studentId: pair.studentId, messages: new Map(), unsubs: [] };
    pcRenderPairs();

    document.getElementById('pc-thread-title').textContent = `${pair.parentName} さん（${pair.studentName} さん）への連絡`;
    document.getElementById('pc-send-box').classList.remove('hidden');
    const wrap = document.getElementById('pc-messages');
    wrap.innerHTML = '<p class="text-sm text-gray-400">読み込み中...</p>';

    // 初期取得 (送受信の2クエリ) してから、開いている間だけ購読する
    const base = db.collection('parentMessages');
    try {
        const q1 = base.where('fromUid', '==', pcUser.uid).where('toUid', '==', pair.parentUid).where('studentId', '==', pair.studentId).limit(200);
        const q2 = base.where('fromUid', '==', pair.parentUid).where('toUid', '==', pcUser.uid).where('studentId', '==', pair.studentId).limit(200);
        const [s1, s2] = await Promise.all([q1.get(), q2.get()]);
        if (!pcThread || pcThread.parentUid !== pair.parentUid || pcThread.studentId !== pair.studentId) return;
        s1.forEach(d => pcThread.messages.set(d.id, { id: d.id, ...d.data() }));
        s2.forEach(d => pcThread.messages.set(d.id, { id: d.id, ...d.data() }));
        pcRenderThread();
        await pcMarkThreadRead();
    } catch (e) {
        console.error(e);
        wrap.innerHTML = '<p class="text-sm text-red-500">メッセージの読み込みに失敗しました。</p>';
        return;
    }

    const q1 = base.where('fromUid', '==', pcUser.uid).where('toUid', '==', pair.parentUid).where('studentId', '==', pair.studentId);
    const q2 = base.where('fromUid', '==', pair.parentUid).where('toUid', '==', pcUser.uid).where('studentId', '==', pair.studentId);
    const onSnap = snap => {
        if (!pcThread || pcThread.parentUid !== pair.parentUid || pcThread.studentId !== pair.studentId) return;
        snap.forEach(d => pcThread.messages.set(d.id, { id: d.id, ...d.data() }));
        pcRenderThread();
        pcMarkThreadRead();
    };
    const onErr = e => console.warn('連絡の購読に失敗しました', e);
    pcThread.unsubs.push(q1.onSnapshot(onSnap, onErr));
    pcThread.unsubs.push(q2.onSnapshot(onSnap, onErr));
}

// 開いているスレッドの自分宛て未読を既読にする (readAt のみ更新する)
async function pcMarkThreadRead() {
    if (!pcThread) return;
    const targets = [];
    pcThread.messages.forEach(m => {
        if (m.toUid === pcUser.uid && !m.readAt) targets.push(m.id);
    });
    if (!targets.length) return;
    try {
        const batch = db.batch();
        targets.forEach(id => {
            batch.update(db.collection('parentMessages').doc(id), {
                readAt: firebase.firestore.FieldValue.serverTimestamp()
            });
        });
        await batch.commit();
        targets.forEach(id => {
            const m = pcThread.messages.get(id);
            if (m) m.readAt = new Date();
        });
        const pair = pcPairs.find(p => p.parentUid === pcThread.parentUid && p.studentId === pcThread.studentId);
        if (pair && pair.unread) { pair.unread = false; pcRenderPairs(); }
        pcRenderThread();
    } catch (e) {
        console.warn('既読化に失敗しました', e);
    }
}

function pcRenderThread() {
    const wrap = document.getElementById('pc-messages');
    if (!wrap || !pcThread) return;
    const msgs = Array.from(pcThread.messages.values())
        .sort((a, b) => ((a.createdAt ? a.createdAt.toMillis() : 0) - (b.createdAt ? b.createdAt.toMillis() : 0)));
    wrap.innerHTML = '';
    if (!msgs.length) {
        wrap.innerHTML = '<p class="text-sm text-gray-400">まだメッセージはありません。下の欄から送信できます。</p>';
        return;
    }
    msgs.forEach(m => {
        const mine = m.fromUid === pcUser.uid;
        const row = document.createElement('div');
        row.className = 'flex ' + (mine ? 'justify-end' : 'justify-start');
        const bubble = document.createElement('div');
        bubble.className = 'max-w-[85%] rounded-2xl px-4 py-3 ' + (mine ? 'bg-indigo-600 text-white' : 'bg-gray-100 text-gray-800');
        const body = document.createElement('p');
        body.className = 'text-sm whitespace-pre-wrap';
        body.textContent = m.text || '';
        bubble.appendChild(body);
        const meta = document.createElement('div');
        meta.className = 'text-xs mt-1 ' + (mine ? 'text-indigo-200' : 'text-gray-400');
        const time = m.createdAt ? m.createdAt.toDate().toLocaleString('ja-JP') : '';
        meta.textContent = time + (mine ? (m.readAt ? ' ・ 既読' : ' ・ 未読') : '');
        bubble.appendChild(meta);
        row.appendChild(bubble);
        wrap.appendChild(row);
    });
}

async function pcSendMessage() {
    if (!pcThread) return;
    const input = document.getElementById('pc-input');
    const text = input.value.trim();
    if (!text) return;
    const pair = pcPairs.find(p => p.parentUid === pcThread.parentUid && p.studentId === pcThread.studentId);
    if (!pair) return;
    const btn = document.getElementById('pc-send-btn');
    btn.disabled = true;
    try {
        await db.collection('parentMessages').add({
            fromUid: pcUser.uid,
            fromName: pcProfile.name || '',
            fromRole: pcProfile.role,
            toUid: pair.parentUid,
            studentId: pair.studentId,
            studentName: pair.studentName,
            classId: pair.classId,
            schoolId: pcProfile.schoolId,
            tenantId: pcProfile.tenantId,
            text: text,
            readAt: null,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        input.value = '';
    } catch (e) {
        console.error(e);
        await showDialog('送信に失敗しました。通信環境を確認して、もう一度お試しください。');
    } finally {
        btn.disabled = false;
    }
}
