// escape.js 未読込ページでも安全側に倒すためのフォールバック (通常は js/escape.js が先に読まれる)
if (typeof window !== 'undefined' && typeof window.escapeHtml !== 'function') {
    window.escapeHtml = function (v) { if (v === null || v === undefined) return ''; return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\//g, '&#x2F;'); };
    window.sanitizeUrl = function (v) { if (v === null || v === undefined) return '#'; var u = String(v).trim(); return /^(https?:\/\/|\/|\.\/|\.\.\/|#)/i.test(u) ? window.escapeHtml(u) : '#'; };
}
// js/gakutalk.js

// --- GAKU-Talk 初回表示の高速化 (A-1) ---
// - 所属クラスの取得は Promise.all で並列化 (逐次 await の for ループを廃止)
// - テナントの GAKU-Talk 有効チェックはグループ一覧の描画をブロックしない
// - プロフィール＋グループ一覧を sessionStorage にキャッシュし、再訪時は即描画→裏で最新化
// - キャッシュキーは uid 付き (他ユーザーのデータを誤表示しない)。ログアウト時は
//   js/auth.js の handleLogout() が消去する。
const GT_DEBUG = false; // true にすると初期化の各段の所要時間 (ms) を console.info に出す
const GT_CACHE_TTL_MS = 60 * 60 * 1000; // キャッシュの有効期間 (1時間)。sessionStorage はタブを閉じると消える。

let gtInitStart = 0;
let gtStages = [];
let gtSummaryLogged = false;
function gtMark(label) {
    if (!GT_DEBUG) return;
    gtStages.push({ label: label, ms: Math.round(performance.now() - gtInitStart) });
}
function gtLogSummary() {
    if (!GT_DEBUG || gtSummaryLogged) return;
    gtSummaryLogged = true;
    const total = Math.round(performance.now() - gtInitStart);
    console.info('[gakutalk] init ' + total + 'ms: ' + gtStages.map(s => s.label + '=' + s.ms + 'ms').join(', '));
}
function gtCacheKey(kind, uid) { return 'gakutalk:' + kind + ':' + uid; }
function gtReadCache(kind, uid) {
    try {
        const raw = sessionStorage.getItem(gtCacheKey(kind, uid));
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        if (Date.now() - (parsed.savedAt || 0) > GT_CACHE_TTL_MS) return null;
        return parsed.value;
    } catch (e) { return null; }
}
function gtWriteCache(kind, uid, value) {
    try { sessionStorage.setItem(gtCacheKey(kind, uid), JSON.stringify({ savedAt: Date.now(), value: value })); } catch (e) { /* 容量不足等は無視 */ }
}
// グループ一覧の同一性判定 (id/name/type のみで比較)
function gtGroupsKey(gs) {
    return JSON.stringify((gs || []).map(g => [g.id, g.name, g.type || null]).sort((a, b) => a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
}
// プロフィールのうちグループ一覧に影響する部分の同一性判定
function gtProfileGroupsKey(p) {
    return JSON.stringify({ c: p.classId || null, a: p.affiliations || null, s: p.schoolId || null, r: p.role || null });
}
function gtHasAffiliation(p) {
    return !!(p.classId || (p.affiliations && p.affiliations.length > 0));
}
function gtIsAdminRole(role) {
    return role === 'school_admin' || role === 'tenant_admin' || role === 'super_admin';
}
// 実効 schoolId の解決: profile-setup は affiliations のみ更新するため、トップレベル
// schoolId が無い／null のままの users 文書が正規の経路で生まれる。その場合は
// affiliations[0].schoolId を実効値として採用する。
function gtEffectiveSchoolId(p) {
    if (!p) return null;
    if (p.schoolId) return p.schoolId;
    if (p.affiliations && p.affiliations.length > 0 && p.affiliations[0] && p.affiliations[0].schoolId) {
        return p.affiliations[0].schoolId;
    }
    return null;
}
// userData.schoolId を実効値で揃える (以降のクエリ・自動作成は userData.schoolId を参照する)
function gtNormalizeSchoolId(p) {
    if (p && !p.schoolId) {
        const eff = gtEffectiveSchoolId(p);
        if (eff) p.schoolId = eff;
    }
    return p;
}
// 空一覧の表示。所属が無い一般ユーザーには従来の専用メッセージを出す。
function renderGroupsOrEmpty(groups) {
    if (groups.length === 0 && !gtIsAdminRole(userData.role) && !gtHasAffiliation(userData)) {
        document.getElementById('groups-grid').innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">所属しているグループがありません</p>';
    } else {
        renderGroups(groups);
    }
}

let currentUser = null;
let userData = null;
let currentGroupId = null;
let currentChannelId = null;
let msgUnsubscribe = null;
let chanUnsubscribe = null;

// Phase C: Firebase 初期化 (モジュール) の完了後に登録する
window.__firebaseReady.then(() => {
// メッセージ入力欄の Enter 送信。日本語IMEの変換確定 Enter (isComposing 中)
// では送信しない。Shift+Enter は送信しない (将来の複数行化でも改行として残す)。
const msgInput = document.getElementById('msg-input');
if (msgInput) {
    msgInput.addEventListener('keydown', e => {
        if (e.key !== 'Enter' || e.shiftKey) return;
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        sendMessage();
    });
}
auth.onAuthStateChanged(async user => {
    if (!user) {
        window.location.href = 'login.html';
        return;
    }
    currentUser = user;
    gtInitStart = performance.now();
    gtStages = [];
    gtSummaryLogged = false;

    // 1) キャッシュがあれば即描画 (uid 付きキーなので他ユーザーのデータは混ざらない)
    const cachedProfile = gtReadCache('profile', user.uid);
    if (cachedProfile) {
        userData = gtNormalizeSchoolId(cachedProfile);
        document.getElementById('user-info').textContent = `${userData.name} さん`;
        // テナントチェックとグループ一覧を並行開始 (一覧はチェック完了を待たない)
        checkTenantGakutalk(userData.tenantId);
        loadGroups(); // キャッシュがあれば即描画、裏で最新化
        refreshProfile(user.uid); // プロフィールの裏最新化 (所属が変わったら一覧も再取得)
        return;
    }

    // キャッシュ無し: プロフィールを取得
    let doc;
    try {
        doc = await db.collection('users').doc(user.uid).get();
    } catch (e) {
        console.error(e);
        await showDialog('プロフィールの読み込みに失敗しました。ログイン画面に戻ります。\n(' + (e && e.message ? e.message : e) + ')');
        window.location.href = 'login.html';
        return;
    }
    gtMark('profile-get');
    if (doc.exists) {
        userData = doc.data();
        if (!userData.name && userData.displayName) userData.name = userData.displayName; // 管理者作成アカウントは displayName のみの場合がある
        gtNormalizeSchoolId(userData);
        gtWriteCache('profile', user.uid, userData);

        document.getElementById('user-info').textContent = `${userData.name} さん`;
        // テナントチェックとグループ一覧を並行開始 (一覧はチェック完了を待たない)
        checkTenantGakutalk(userData.tenantId);
        loadGroups();
    } else {
        await showDialog('プロフィールが見つかりませんでした。ログイン画面に戻ります。');
        window.location.href = 'login.html';
        return;
    }
});
});

// テナントの GAKU-Talk 有効チェック。グループ一覧の描画はブロックしない。
// 無効ならダイアログを出して後から閉じる。取得失敗時はログイン画面へ戻る (従来どおり)。
function checkTenantGakutalk(tenantId) {
    db.collection('tenants').doc(tenantId).get().then(tenantDoc => {
        gtMark('tenant-check');
        if (!tenantDoc.exists || tenantDoc.data().gakutalkEnabled !== true) {
            showDialog("GAKU-Talkは現在ご利用いただけません（テナント管理者により無効化されています）").then(() => {
                window.close();
                // window.close() が効かないタブ (スクリプトで開いていない場合) の保険:
                // 閉じられなければログイン画面へ戻す
                setTimeout(() => { window.location.href = 'login.html'; }, 500);
            });
        }
    }).catch(async e => {
        console.error(e);
        await showDialog('テナント情報の読み込みに失敗しました。ログイン画面に戻ります。\n(' + (e && e.message ? e.message : e) + ')');
        window.location.href = 'login.html';
    });
}

// キャッシュ表示の裏でプロフィールを最新化する。所属が変わっていた場合のみ一覧を再取得する。
async function refreshProfile(uid) {
    try {
        const doc = await db.collection('users').doc(uid).get();
        if (!doc.exists) return;
        const fresh = doc.data();
        if (!fresh.name && fresh.displayName) fresh.name = fresh.displayName;
        gtNormalizeSchoolId(fresh);
        const groupsChanged = gtProfileGroupsKey(fresh) !== gtProfileGroupsKey(userData);
        const tenantChanged = fresh.tenantId !== userData.tenantId;
        userData = fresh;
        gtWriteCache('profile', uid, fresh);
        const el = document.getElementById('user-info');
        if (el) el.textContent = `${userData.name} さん`;
        if (groupsChanged) loadGroups();
        if (tenantChanged) checkTenantGakutalk(fresh.tenantId); // 所属テナントが変わっていたら有効チェックもやり直す
    } catch (e) {
        console.error(e); // 裏での最新化の失敗は画面を止めない
    }
}

async function loadGroups() {
    const grid = document.getElementById('groups-grid');

    // キャッシュがあれば即描画し、裏で最新化する
    const cached = currentUser ? gtReadCache('groups', currentUser.uid) : null;
    if (cached) {
        renderGroupsOrEmpty(cached);
        gtMark('groups-cache-render');
        gtLogSummary();
    } else {
        grid.innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">読み込み中...</p>';
    }

    let groups;
    try {
        groups = await fetchGroups();
    } catch (e) {
        console.error(e);
        if (!cached) grid.innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">グループの読み込みに失敗しました</p>';
        return;
    }
    gtMark('groups-fetch');
    if (currentUser) gtWriteCache('groups', currentUser.uid, groups);
    // キャッシュと内容が変わった場合のみ再描画
    if (!cached || gtGroupsKey(groups) !== gtGroupsKey(cached)) {
        renderGroupsOrEmpty(groups);
    }
    gtLogSummary();
}

async function fetchGroups() {
    const groups = [];
    // 管理者ロールの取得方法はロールごとに異なる。
    // - tenant_admin: schoolId を持たないため tenantId で絞る
    //   (schoolId === undefined のクエリは例外になり一覧全体が落ちるため)
    // - school_admin: 所属校の schoolId で絞る (従来どおり)
    // - super_admin: schoolId を持たないのが通常のため絞り込みなしで全件取得
    // クエリに使うキーが undefined/null の場合はクエリを発行せず空結果として扱う。
    if (userData.role === 'tenant_admin') {
        if (userData.tenantId != null) {
            const snap = await db.collection('classes').where('tenantId', '==', userData.tenantId).get();
            snap.forEach(d => groups.push({id: d.id, ...d.data()}));
        }
        return groups;
    }
    if (userData.role === 'school_admin') {
        if (userData.schoolId != null) {
            const snap = await db.collection('classes').where('schoolId', '==', userData.schoolId).get();
            snap.forEach(d => groups.push({id: d.id, ...d.data()}));
        }
        return groups;
    }
    if (userData.role === 'super_admin') {
        const snap = await db.collection('classes').get();
        snap.forEach(d => groups.push({id: d.id, ...d.data()}));
        return groups;
    }

    const ids = [];
    if (userData.classId) ids.push(userData.classId);
    if (userData.affiliations) userData.affiliations.forEach(a => ids.push(a.classId));

    if (ids.length === 0) return groups;

    // Split into chunks of 10 for Firestore 'in' query
    const chunks = [];
    for (let i = 0; i < ids.length; i += 10) {
        chunks.push(ids.slice(i, i + 10));
    }

    // 逐次 await だったループを Promise.all で並列化 (所属が多いほど効く)
    const snaps = await Promise.all(chunks.map(chunk =>
        db.collection('classes').where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get()
    ));
    snaps.forEach(snap => snap.forEach(d => groups.push({id: d.id, ...d.data()})));
    return groups;
}

function renderGroups(groups) {
    const grid = document.getElementById('groups-grid');
    grid.innerHTML = '';

    if (groups.length === 0) {
        grid.innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">表示できるグループがありません</p>';
        return;
    }

    groups.forEach(data => {
        const typeLabel = data.type === 'club' ? '部活動' : 'クラス';
        const card = document.createElement('div');
        card.className = "group-card bg-white p-6 rounded-2xl shadow-sm border border-gray-100 cursor-pointer transition hover:shadow-md hover:border-indigo-300 flex flex-col justify-between";
        card.onclick = () => enterGroup(data.id, data.name);
        card.innerHTML = `
            <div>
                <span class="text-xs font-bold px-2 py-1 rounded bg-indigo-50 text-indigo-600 mb-2 inline-block">${typeLabel}</span>
                <h3 class="text-xl font-bold text-gray-800">${escapeHtml(data.name)}</h3>
            </div>
            <div class="mt-4 flex justify-end">
                <span class="text-indigo-600 font-bold text-sm flex items-center gap-1">参加する
                    <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="9 5l7 7-7 7" />
                    </svg>
                </span>
            </div>
        `;
        grid.appendChild(card);
    });
}

function enterGroup(groupId, groupName) {
    currentGroupId = groupId;
    document.getElementById('group-list-screen').classList.add('hidden');
    document.getElementById('chat-screen').classList.remove('hidden');
    document.getElementById('selected-group-name').textContent = groupName;

    if (userData.role === 'teacher' || userData.role === 'school_admin') {
        document.getElementById('btn-add-channel').classList.remove('hidden');
    }

    loadChannels(groupId);
}

function exitGroup() {
    currentGroupId = null;
    currentChannelId = null;
    if (msgUnsubscribe) msgUnsubscribe();
    if (chanUnsubscribe) chanUnsubscribe();
    document.getElementById('chat-screen').classList.add('hidden');
    document.getElementById('group-list-screen').classList.remove('hidden');
}

function loadChannels(groupId) {
    const list = document.getElementById('channel-list');
    list.innerHTML = '';

    if (chanUnsubscribe) chanUnsubscribe();

    // ルール v3: チャネル文書に schoolId が無いと、配下メッセージの所属判定 (親チャネルの schoolId 照合) が通らない
    let chanQuery = db.collection('channels').where('classId', '==', groupId);
    if (userData.schoolId) chanQuery = chanQuery.where('schoolId', '==', userData.schoolId);
    // 学校を持たない tenant_admin は schoolId 絞り込みが付かず classId のみになる。
    // その場合ルールは「自テナントのチャネルである」ことをクエリ条件から証明
    // できないため一覧全体が拒否される。schoolId と同じ並びで tenantId 絞り
    // 込みを加え、ルールの tenant 分岐を証明できる形にする。
    if (userData.role === 'tenant_admin' && userData.tenantId) chanQuery = chanQuery.where('tenantId', '==', userData.tenantId);
    chanUnsubscribe = chanQuery
        .onSnapshot(async snap => {
            list.innerHTML = '';
            if (snap.empty) {
                // Auto create "一般" if teacher
                if (userData.role === 'teacher' || userData.role === 'school_admin') {
                    list.innerHTML = '<p class="text-xs text-gray-400">チャネルを作成中...</p>';
                    // 作成の完了 (サーバー確定) を待ってから選択する。未確定の
                    // ローカル文書のまま選択すると、親チャネル文書がサーバーに
                    // 存在せず rules の get が評価エラーになり、メッセージ
                    // 読み込みで一度だけ権限エラーが表示されるため。
                    const ref = await createDefaultChannel(groupId);
                    if (ref && !currentChannelId) selectChannel(ref.id, '一般');
                } else {
                    // 生徒等はチャネルを作成できないため、自動作成を待つ表示にはしない
                    list.innerHTML = '<p class="text-xs text-gray-400">先生がチャネルを作成するまでお待ちください</p>';
                }
                return;
            }

            snap.forEach(doc => {
                const data = doc.data();
                const div = document.createElement('div');
                div.className = "flex items-center group";
                const btn = document.createElement('button');
                btn.className = `flex-grow text-left px-3 py-2 rounded text-sm font-medium transition ${currentChannelId === doc.id ? 'bg-indigo-50 text-indigo-700 font-bold' : 'text-gray-600 hover:bg-gray-100'}`;
                btn.textContent = `# ${data.name}`;
                btn.onclick = () => selectChannel(doc.id, data.name);

                div.appendChild(btn);

                if (userData.role === 'teacher' || userData.role === 'school_admin') {
                    const editBtn = document.createElement('button');
                    editBtn.className = "opacity-0 group-hover:opacity-100 text-gray-400 hover:text-indigo-600 px-1 text-xs transition";
                    editBtn.innerHTML = "✎";
                    editBtn.onclick = (e) => { e.stopPropagation(); editChannel(doc.id, data.name); };

                    const delBtn = document.createElement('button');
                    delBtn.className = "opacity-0 group-hover:opacity-100 text-gray-400 hover:text-red-600 px-1 text-xs transition";
                    delBtn.innerHTML = "×";
                    delBtn.onclick = (e) => { e.stopPropagation(); deleteChannel(doc.id); };

                    div.appendChild(editBtn);
                    div.appendChild(delBtn);
                }

                list.appendChild(div);
            });

            if (!currentChannelId && !snap.empty) {
                // サーバー未確定 (hasPendingWrites) の文書は自動選択しない。
                // 親チャネル文書がサーバーに存在しない間は rules の get が
                // 評価エラーになり、メッセージ読み込みで権限エラーが出るため
                // (手動作成直後の自動選択でも同種の競合が起きる)。
                const first = snap.docs.find(d => !(d.metadata && d.metadata.hasPendingWrites));
                if (first) selectChannel(first.id, first.data().name);
            }
        }, err => {
            console.error(err);
            list.innerHTML = '<p class="text-xs text-red-500">チャネルの読み込みに失敗しました: ' + escapeHtml(err.message) + '</p>';
        });
}

// 既定チャネル「一般」の自動作成。schoolId は作成者の値ではなく対象クラス文書から引く。
// 作成者の schoolId が null のまま書かれると、配下メッセージの所属判定 (親チャネルの
// schoolId 照合) が通らず読み書きできなくなるため。クラス文書から引けない場合のみ
// 実効 schoolId にフォールバックする。
// 戻り値: 作成したチャネルの DocumentReference (失敗時は null)。呼び出し側は
// サーバー確定後に選択できるよう、この完了を await すること。
async function createDefaultChannel(groupId) {
    let schoolId = gtEffectiveSchoolId(userData);
    try {
        const classDoc = await db.collection('classes').doc(groupId).get();
        if (classDoc.exists && classDoc.data().schoolId) schoolId = classDoc.data().schoolId;
    } catch (e) {
        console.warn('クラス文書からの schoolId 取得に失敗したため、実効 schoolId を使用します:', e);
    }
    try {
        return await db.collection('channels').add({
            classId: groupId,
            schoolId: schoolId,
            tenantId: userData.tenantId,
            name: "一般",
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        console.error('既定チャネルの自動作成に失敗しました:', e);
        return null;
    }
}

async function createNewChannel() {
    const name = (await showInputDialog("チャネル名を入力してください", { title: 'チャネルの作成', placeholder: '例: 連絡事項', okText: '作成' }) || '').trim();
    if (!name) return;
    try {
        await db.collection('channels').add({
            classId: currentGroupId,
            schoolId: userData.schoolId,
            tenantId: userData.tenantId,
            name: name,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        await showDialog("作成に失敗しました: " + e.message);
    }
}

async function editChannel(id, oldName) {
    const name = (await showInputDialog("チャネル名を変更", { title: 'チャネル名の変更', defaultValue: oldName, okText: '変更' }) || '').trim();
    if (!name || name === oldName) return;
    try {
        await db.collection('channels').doc(id).update({ name: name });
    } catch (e) {
        await showDialog("変更に失敗しました: " + e.message);
    }
}

async function deleteChannel(id) {
    if (!(await showConfirm("チャネルを削除しますか？メッセージも全て削除されます。"))) return;
    try {
        // 確認文のとおり、配下の messages サブコレクションを全て削除してから
        // チャネル文書を削除する。件数が多い場合に備え、バッチ上限 (500件)
        // 未満の 400 件ずつに分割して確実に消す。
        const msgsRef = db.collection('channels').doc(id).collection('messages');
        while (true) {
            const snap = await msgsRef.limit(400).get();
            if (snap.empty) break;
            const batch = db.batch();
            snap.forEach(d => batch.delete(d.ref));
            await batch.commit();
            if (snap.size < 400) break;
        }
        await db.collection('channels').doc(id).delete();
        if (currentChannelId === id) currentChannelId = null;
    } catch (e) {
        console.error(e);
        await showDialog("削除に失敗しました: " + e.message);
    }
}

function selectChannel(chanId, chanName) {
    currentChannelId = chanId;
    document.getElementById('current-channel-name').textContent = `# ${chanName}`;

    // UI Update
    document.querySelectorAll('#channel-list button').forEach(btn => {
        if (btn.textContent === `# ${chanName}`) {
            btn.classList.add('bg-indigo-50', 'text-indigo-700', 'font-bold');
            btn.classList.remove('text-gray-600', 'hover:bg-gray-100');
        } else {
            btn.classList.remove('bg-indigo-50', 'text-indigo-700', 'font-bold');
            btn.classList.add('text-gray-600', 'hover:bg-gray-100');
        }
    });

    loadMessages(chanId);
}

function loadMessages(chanId) {
    if (msgUnsubscribe) msgUnsubscribe();

    const container = document.getElementById('chat-messages');
    container.innerHTML = '<p class="text-center py-10 text-gray-400">メッセージを読み込み中...</p>';

    msgUnsubscribe = db.collection('channels').doc(chanId).collection('messages')
        .orderBy('createdAt', 'asc')
        .limitToLast(100)
        .onSnapshot(snap => {
            container.innerHTML = '';
            if (snap.empty) {
                container.innerHTML = '<p class="text-center py-10 text-gray-400">メッセージがありません</p>';
                return;
            }

            snap.forEach(doc => {
                const data = doc.data();
                const isMe = data.senderId === currentUser.uid;

                const div = document.createElement('div');
                div.className = `flex ${isMe ? 'justify-end' : 'justify-start'}`;

                const time = data.createdAt ? data.createdAt.toDate().toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) : '';

                const wrapper = document.createElement('div');
                wrapper.className = `max-w-xs md:max-w-md ${isMe ? 'bg-indigo-600 text-white rounded-l-xl rounded-tr-xl' : 'bg-white border text-gray-800 rounded-r-xl rounded-tl-xl'} p-3 shadow-sm relative`;

                if (!isMe) {
                    const name = document.createElement('p');
                    name.className = "text-xs font-bold text-indigo-600 mb-1";
                    name.textContent = data.senderName;
                    wrapper.appendChild(name);
                }

                const msgBody = document.createElement('p');
                msgBody.className = "text-sm whitespace-pre-wrap";
                msgBody.textContent = data.text;
                wrapper.appendChild(msgBody);

                const timeEl = document.createElement('p');
                timeEl.className = `text-right text-xs mt-1 ${isMe ? 'text-indigo-200' : 'text-gray-400'}`;
                timeEl.textContent = time;
                wrapper.appendChild(timeEl);

                div.appendChild(wrapper);
                container.appendChild(div);
            });
            container.scrollTop = container.scrollHeight;
        }, err => {
            console.error(err);
            container.innerHTML = '<p class="text-center py-10 text-red-500">メッセージの読み込みに失敗しました: ' + escapeHtml(err.message) + '</p>';
        });
}

async function sendMessage() {
    const input = document.getElementById('msg-input');
    const text = input.value.trim();
    if (!text || !currentChannelId) return;

    input.value = '';
    const sendBtn = document.getElementById('btn-send-message');
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '送信中...'; }
    try {
        await db.collection('channels').doc(currentChannelId).collection('messages').add({
            senderId: currentUser.uid,
            senderName: userData.name,
            text: text,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    } catch (e) {
        console.error(e);
        await showDialog("送信に失敗しました: " + e.message);
    } finally {
        if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = '送信'; }
    }
}

// Meeting
function startMeeting() {
    if (!currentChannelId) return;
    const url = `meeting.html?groupId=${encodeURIComponent(currentGroupId)}&channelId=${encodeURIComponent(currentChannelId)}`;
    window.open(url, '_blank', 'width=1200,height=800');
}
