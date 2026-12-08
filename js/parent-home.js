// 保護者ホーム (第4波)
// 保護者 (role 'parent') 専用。見るもの・押すものを最小限に絞る:
//   - お子さん一覧 (名前・クラス・未読の有無)
//   - 担任の先生への連絡 (スレッドは開いている間だけ購読する)
//   - 学校・クラスからのお知らせ (閲覧のみ。プロフィールの classIds のクラス宛てだけを読む)
// 未読件数の全体購読はしない (開いたスレッドの購読 + 子どもごとの未読チェック1回のみ)。

let phUser = null;
let phProfile = null;
let phChildren = [];   // { studentId, name, classId, className, teachers: [{uid, name}], unread: bool }
let phThread = null;   // { studentId, counterpartUid, messages: Map(id->data), unsubs: [fn] }
let phChildMessages = {}; // studentId -> Map(id->data) (その子の全やり取り。相手の候補抽出に使う)

function phStudentClassId(d) {
    if (d.classId) return d.classId;
    if (Array.isArray(d.affiliations)) {
        const cur = d.affiliations.find(a => a && a.classId && a.yearType === 'current');
        if (cur) return cur.classId;
        const any = d.affiliations.find(a => a && a.classId);
        if (any) return any.classId;
    }
    return null;
}

function phIsMemberOfClass(d, classId) {
    if (!d || !classId) return false;
    if (d.classId === classId) return true;
    return Array.isArray(d.affiliations) && d.affiliations.some(a => a && a.classId === classId);
}

window.__firebaseReady.then(() => {
    auth.onAuthStateChanged(async user => {
        if (!user) { window.location.href = 'login.html'; return; }
        phUser = user;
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
        phProfile = doc.data();
        if (phProfile.role !== 'parent') {
            await showDialog('権限がありません');
            window.location.href = 'login.html';
            return;
        }
        document.getElementById('ph-user-name').textContent = (phProfile.name || '') + ' さん';

        try {
            await phLoadChildren();
        } catch (e) {
            console.error(e);
            await showDialog('お子さんの情報の読み込みに失敗しました。');
        }
        document.getElementById('loading').classList.add('hidden');
        if (!phChildren.length) {
            document.getElementById('empty').classList.remove('hidden');
            return;
        }
        document.getElementById('main').classList.remove('hidden');
        phRenderChildren();
        phLoadAnnouncements();
    });
});

async function phLoadChildren() {
    phChildren = [];
    const studentIds = Array.isArray(phProfile.studentIds) ? phProfile.studentIds : [];
    if (!studentIds.length) return;

    // 担任の候補: 同じ学校の先生を1回だけ取得し、クラス所属で振り分ける
    let schoolTeachers = [];
    try {
        const tSnap = await db.collection('users')
            .where('schoolId', '==', phProfile.schoolId)
            .where('role', '==', 'teacher')
            .get();
        tSnap.forEach(d => schoolTeachers.push({ uid: d.id, name: d.data().name || d.data().displayName || '(名前未設定)', data: d.data() }));
    } catch (e) {
        console.warn('先生一覧の取得に失敗しました', e);
    }

    const classNameCache = {};
    for (let i = 0; i < studentIds.length; i++) {
        const sid = studentIds[i];
        let sDoc;
        try {
            sDoc = await db.collection('users').doc(sid).get();
        } catch (e) {
            console.warn('生徒情報の取得に失敗しました', sid, e);
            continue;
        }
        if (!sDoc.exists) continue;
        const sd = sDoc.data();
        let classId = phStudentClassId(sd);
        if (!classId && Array.isArray(phProfile.classIds)) classId = phProfile.classIds[i] || null;
        let className = '';
        if (classId) {
            if (!(classId in classNameCache)) {
                try {
                    const cDoc = await db.collection('classes').doc(classId).get();
                    classNameCache[classId] = cDoc.exists ? (cDoc.data().name || '') : '';
                } catch (e) {
                    classNameCache[classId] = '';
                }
            }
            className = classNameCache[classId];
        }
        const teachers = schoolTeachers
            .filter(t => phIsMemberOfClass(t.data, classId))
            .map(t => ({ uid: t.uid, name: t.name }));
        phChildren.push({
            studentId: sid,
            name: sd.name || sd.displayName || '(名前未設定)',
            classId: classId,
            className: className,
            teachers: teachers,
            unread: false
        });
    }

    // 未読チェックは子どもごとに1回だけ (limit 1)。全体購読はしない。
    for (const child of phChildren) {
        try {
            const snap = await db.collection('parentMessages')
                .where('toUid', '==', phUser.uid)
                .where('studentId', '==', child.studentId)
                .where('readAt', '==', null)
                .limit(1)
                .get();
            child.unread = !snap.empty;
        } catch (e) {
            console.warn('未読チェックに失敗しました', e);
        }
    }
}

function phRenderChildren() {
    const wrap = document.getElementById('ph-children');
    wrap.innerHTML = '';
    phChildren.forEach(child => {
        const card = document.createElement('div');
        card.className = 'flex flex-wrap items-center gap-3 border border-gray-200 rounded-lg p-4 bg-gray-50';
        const info = document.createElement('div');
        info.className = 'flex-grow';
        const nameLine = document.createElement('div');
        nameLine.className = 'font-bold text-gray-800 flex items-center gap-2';
        const nameSpan = document.createElement('span');
        nameSpan.textContent = child.name;
        nameLine.appendChild(nameSpan);
        if (child.unread) {
            const badge = document.createElement('span');
            badge.className = 'text-xs bg-red-500 text-white px-2 py-0.5 rounded-full';
            badge.textContent = '未読あり';
            badge.id = 'ph-unread-' + child.studentId;
            nameLine.appendChild(badge);
        }
        info.appendChild(nameLine);
        const classLine = document.createElement('div');
        classLine.className = 'text-sm text-gray-500';
        classLine.textContent = child.className || (child.classId ? '' : 'クラス未設定');
        info.appendChild(classLine);
        card.appendChild(info);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'bg-indigo-600 text-white px-4 py-2 rounded-lg text-sm font-bold hover:bg-indigo-700 transition';
        btn.textContent = '先生への連絡';
        btn.addEventListener('click', () => phOpenChild(child.studentId));
        card.appendChild(btn);
        wrap.appendChild(card);
    });
}

// その子のやり取り (送受信とも) を取得する。相手候補の抽出にも使う。
async function phLoadChildMessages(studentId) {
    const map = new Map();
    const base = db.collection('parentMessages');
    const q1 = base.where('fromUid', '==', phUser.uid).where('studentId', '==', studentId).limit(200);
    const q2 = base.where('toUid', '==', phUser.uid).where('studentId', '==', studentId).limit(200);
    const [s1, s2] = await Promise.all([q1.get(), q2.get()]);
    s1.forEach(d => map.set(d.id, { id: d.id, ...d.data() }));
    s2.forEach(d => map.set(d.id, { id: d.id, ...d.data() }));
    phChildMessages[studentId] = map;
    return map;
}

// 相手候補: 担任の先生 + すでにやり取りのある相手 (学校管理者など)
function phCounterpartsFor(child, messages) {
    const byUid = new Map();
    child.teachers.forEach(t => byUid.set(t.uid, { uid: t.uid, name: t.name + ' 先生', isTeacher: true }));
    if (messages) {
        messages.forEach(m => {
            const other = m.fromUid === phUser.uid ? m.toUid : m.fromUid;
            if (other && other !== phUser.uid && !byUid.has(other)) {
                const otherName = m.fromUid === other ? (m.fromName || '先生') : '';
                byUid.set(other, { uid: other, name: otherName || '先生', isTeacher: false });
            }
        });
    }
    return Array.from(byUid.values());
}

async function phOpenChild(studentId) {
    const child = phChildren.find(c => c.studentId === studentId);
    if (!child) return;
    phCloseThread();

    const section = document.getElementById('ph-thread-section');
    section.classList.remove('hidden');
    document.getElementById('ph-thread-title').textContent = `${child.name} さんの先生への連絡`;
    const note = document.getElementById('ph-thread-note');
    const sendBox = document.getElementById('ph-send-box');
    const msgWrap = document.getElementById('ph-messages');
    msgWrap.innerHTML = '<p class="text-sm text-gray-400">読み込み中...</p>';
    note.classList.add('hidden');
    sendBox.classList.remove('hidden');

    if (!child.classId) {
        msgWrap.innerHTML = '';
        sendBox.classList.add('hidden');
        note.textContent = 'クラスに所属していないため、先生への連絡はまだ利用できません。学校の管理者にお問い合わせください。';
        note.classList.remove('hidden');
        section.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
    }

    let messages;
    try {
        messages = await phLoadChildMessages(studentId);
    } catch (e) {
        console.error(e);
        msgWrap.innerHTML = '<p class="text-sm text-red-500">メッセージの読み込みに失敗しました。</p>';
        return;
    }

    const counterparts = phCounterpartsFor(child, messages);
    const select = document.getElementById('ph-counterpart-select');
    select.innerHTML = '';
    counterparts.forEach(cp => {
        const opt = document.createElement('option');
        opt.value = cp.uid;
        opt.textContent = cp.name;
        select.appendChild(opt);
    });
    select.classList.toggle('hidden', counterparts.length <= 1);
    select.onchange = () => phOpenThread(studentId, select.value);

    if (!counterparts.length) {
        msgWrap.innerHTML = '';
        sendBox.classList.add('hidden');
        note.textContent = '担任の先生がまだ登録されていません。学校の管理者にお問い合わせください。';
        note.classList.remove('hidden');
        section.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
    }
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    phOpenThread(studentId, counterparts[0].uid);
}

function phCloseThread() {
    if (phThread && phThread.unsubs) phThread.unsubs.forEach(fn => { try { fn(); } catch (e) { /* 無視 */ } });
    phThread = null;
}

function phOpenThread(studentId, counterpartUid) {
    phCloseThread();
    const child = phChildren.find(c => c.studentId === studentId);
    if (!child) return;
    phThread = { studentId: studentId, counterpartUid: counterpartUid, messages: new Map(), unsubs: [] };

    // 初期表示は取得済みのその子のメッセージから相手分だけを抜く
    const cached = phChildMessages[studentId];
    if (cached) {
        cached.forEach(m => {
            if (m.fromUid === counterpartUid || m.toUid === counterpartUid) phThread.messages.set(m.id, m);
        });
    }
    phRenderThread();
    phMarkThreadRead();

    // 購読は開いているスレッド分だけ (送受信の2クエリ)。閉じるときに解除する。
    const base = db.collection('parentMessages');
    const q1 = base.where('fromUid', '==', phUser.uid).where('toUid', '==', counterpartUid).where('studentId', '==', studentId);
    const q2 = base.where('fromUid', '==', counterpartUid).where('toUid', '==', phUser.uid).where('studentId', '==', studentId);
    const onSnap = snap => {
        if (!phThread || phThread.counterpartUid !== counterpartUid || phThread.studentId !== studentId) return;
        snap.forEach(d => phThread.messages.set(d.id, { id: d.id, ...d.data() }));
        phRenderThread();
        phMarkThreadRead();
    };
    const onErr = e => console.warn('連絡の購読に失敗しました', e);
    phThread.unsubs.push(q1.onSnapshot(onSnap, onErr));
    phThread.unsubs.push(q2.onSnapshot(onSnap, onErr));
}

// 開いているスレッドの自分宛て未読を既読にする (readAt のみ更新する)
async function phMarkThreadRead() {
    if (!phThread) return;
    const targets = [];
    phThread.messages.forEach(m => {
        if (m.toUid === phUser.uid && !m.readAt) targets.push(m.id);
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
            const m = phThread.messages.get(id);
            if (m) m.readAt = new Date(); // 表示上の仮反映 (購読で正確な値に置き換わる)
        });
        // 子ども一覧の未読バッジも消す
        const child = phChildren.find(c => c.studentId === phThread.studentId);
        if (child) {
            const badge = document.getElementById('ph-unread-' + child.studentId);
            if (badge) badge.remove();
            child.unread = false;
        }
        phRenderThread();
    } catch (e) {
        console.warn('既読化に失敗しました', e);
    }
}

function phRenderThread() {
    const wrap = document.getElementById('ph-messages');
    if (!wrap || !phThread) return;
    const msgs = Array.from(phThread.messages.values())
        .sort((a, b) => ((a.createdAt ? a.createdAt.toMillis() : 0) - (b.createdAt ? b.createdAt.toMillis() : 0)));
    wrap.innerHTML = '';
    if (!msgs.length) {
        wrap.innerHTML = '<p class="text-sm text-gray-400">まだメッセージはありません。下の欄から送信できます。</p>';
        return;
    }
    msgs.forEach(m => {
        const mine = m.fromUid === phUser.uid;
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

async function phSendMessage() {
    if (!phThread) return;
    const input = document.getElementById('ph-input');
    const text = input.value.trim();
    if (!text) return;
    const child = phChildren.find(c => c.studentId === phThread.studentId);
    if (!child) return;
    const btn = document.getElementById('ph-send-btn');
    btn.disabled = true;
    try {
        await db.collection('parentMessages').add({
            fromUid: phUser.uid,
            fromName: phProfile.name || '',
            fromRole: 'parent',
            toUid: phThread.counterpartUid,
            studentId: child.studentId,
            studentName: child.name,
            classId: child.classId,
            schoolId: phProfile.schoolId,
            tenantId: phProfile.tenantId,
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

// お知らせ: ルールの判定基準であるプロフィールの classIds のクラス宛てだけを
// クラスごとに取得し、新しい順に5件まで。
// 学校全体宛て (classId の無い文書) はクエリで絞れないため対象外 (ルール上は閲覧可)。
async function phLoadAnnouncements() {
    const wrap = document.getElementById('ph-announcements');
    const classIds = Array.from(new Set((Array.isArray(phProfile.classIds) ? phProfile.classIds : []).filter(Boolean)));
    if (!classIds.length) {
        wrap.innerHTML = '<p class="text-sm text-gray-400">お知らせはありません</p>';
        return;
    }
    try {
        const docs = [];
        for (const cid of classIds) {
            const snap = await db.collection('announcements')
                .where('classId', '==', cid)
                .where('schoolId', '==', phProfile.schoolId)
                .get();
            snap.forEach(d => docs.push(d));
        }
        docs.sort((a, b) => ((b.data().createdAt ? b.data().createdAt.toMillis() : 0) - (a.data().createdAt ? a.data().createdAt.toMillis() : 0)));
        wrap.innerHTML = '';
        if (!docs.length) {
            wrap.innerHTML = '<p class="text-sm text-gray-400">お知らせはありません</p>';
            return;
        }
        docs.slice(0, 5).forEach(doc => {
            const d = doc.data();
            const box = document.createElement('div');
            box.className = 'bg-gray-50 p-4 rounded-xl border-l-4 ' + (d.urgent === true ? 'border-red-500' : 'border-blue-400');
            const head = document.createElement('div');
            head.className = 'flex justify-between mb-1';
            const title = document.createElement('span');
            title.className = 'font-bold text-gray-800 text-sm';
            title.textContent = (d.urgent === true ? '【緊急】' : '') + (d.title || '');
            const date = document.createElement('span');
            date.className = 'text-xs text-gray-400';
            date.textContent = d.createdAt ? d.createdAt.toDate().toLocaleDateString('ja-JP') : '';
            head.appendChild(title);
            head.appendChild(date);
            box.appendChild(head);
            const body = document.createElement('p');
            body.className = 'text-sm text-gray-600 whitespace-pre-wrap';
            body.textContent = d.body || '';
            box.appendChild(body);
            wrap.appendChild(box);
        });
    } catch (e) {
        console.error(e);
        wrap.innerHTML = '<p class="text-sm text-red-500">お知らせの読み込みに失敗しました。</p>';
    }
}
