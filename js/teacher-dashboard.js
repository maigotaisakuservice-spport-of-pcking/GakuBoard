// escape.js 未読込ページでも安全側に倒すためのフォールバック (通常は js/escape.js が先に読まれる)
if (typeof window !== 'undefined' && typeof window.escapeHtml !== 'function') {
    window.escapeHtml = function (v) { if (v === null || v === undefined) return ''; return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\//g, '&#x2F;'); };
    window.sanitizeUrl = function (v) { if (v === null || v === undefined) return '#'; var u = String(v).replace(/[\u0000-\u0020\u007f]/g, ''); if (/^[\/\\]{2}/.test(u)) return '#'; return /^(https?:\/\/|\/(?![\/\\])|\.\/|\.\.\/|#)/i.test(u) ? window.escapeHtml(u) : '#'; };
}
// js/teacher-dashboard.js

let currentUser = null;
let currentProfile = null; // users/{uid} プロフィール (schoolId / tenantId の供給元)
let currentClassId = null; // The currently selected context class ID
let availableClasses = []; // List of all classes teacher belongs to
let wbUnsubscribe = null;
let currentSectionId = null; // 表示中のセクションID (クラス切替時の再読込先)
let dailyRecordEnabled = true; // 学校の健康観察フラグ (features.dailyRecord)。明示的に false の時だけ無効

// ボタンの二重送信防止: 処理中は無効化して表示を切り替える。
// 失敗時はエラーを画面に表示し、false を返す (呼び出し側は成功表示を出さないこと)。
async function withBusy(btn, busyText, fn) {
    const run = async () => {
        try { await fn(); return true; }
        catch (e) {
            console.error(e);
            await showDialog('送信に失敗しました。通信環境を確認して、もう一度お試しください。\n(' + (e && e.message ? e.message : e) + ')');
            return false;
        }
    };
    if (!btn) return run();
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '';
    const sp = document.createElement('span'); sp.className = 'gb-spinner'; btn.appendChild(sp);
    btn.appendChild(document.createTextNode(' ' + busyText));
    try { return await run(); } finally { btn.disabled = false; btn.innerHTML = orig; }
}

// 一覧ローダの失敗時に「読み込み中...」を残さず、エラーメッセージと
// 「再試行」ボタンを出す (共通の形)。retryFn を渡すとボタンが付き、
// 押すとまず「読み込み中...」に戻してから retryFn を呼ぶ。
function showListError(list, msg, retryFn) {
    if (!list) return;
    list.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'text-red-500 text-sm';
    p.textContent = msg || (typeof retryFn === 'function'
        ? '読み込みに失敗しました。通信環境を確認してください。'
        : '読み込みに失敗しました。通信環境を確認して、ページを再読み込みしてください。');
    list.appendChild(p);
    if (typeof retryFn === 'function') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'gb-btn gb-btn-sm';
        btn.style.marginTop = '0.5rem';
        btn.textContent = '再試行';
        btn.addEventListener('click', () => {
            list.innerHTML = '<p class="text-gray-400 text-sm">読み込み中...</p>';
            retryFn();
        });
        list.appendChild(btn);
    }
}

// --- 「今日やること」集約カード (ホーム上部) ---
// 既に読み込んでいるデータ + 最小限のクエリだけで集約する。
// 追加の購読・定期取得はしない。各項目は取得元ごとに状態を持ち
// (null=未取得 / {skip:true}=表示なし / {error:true}=失敗 / それ以外=表示データ)、
// 取得が終わるたびに renderTodayCard() で描き直す (段階的表示)。
// 失敗した項目だけ「読み込めませんでした」+再試行を出し、カード全体は落とさない。
const todayState = { schedule: null, assign: null, talk: null, announce: null, events: null, health: null };
let todayAssignClassId = null;    // 課題サマリを取得済みのクラス (二重取得防止)
let todayAnnounceClassId = null;  // お知らせサマリを取得済みのクラス (二重取得防止)

// classes 文書の schedule フィールドから「今日の時間割」を取り出す。
// 形式は第2波で正式に決めるため、ここでは寛容に解釈する:
//   - 配列 (添字 = 曜日番号 0=日..6=土)
//   - オブジェクト (キー: '0'..'6' / 'sun'..'sat' / '日'..'土')
//   - 各要素は文字列、または { period|nth, subject|name|title }
// データが無い・今日の分が無い場合は null を返し、枠ごと出さない。
function gbTodayScheduleEntries(classData) {
    const s = classData && classData.schedule;
    if (!s) return null;
    const day = new Date().getDay();
    let entries = null;
    if (Array.isArray(s)) {
        entries = s[day];
    } else if (typeof s === 'object') {
        const keys = [String(day),
            ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][day],
            ['日', '月', '火', '水', '木', '金', '土'][day]];
        for (const k of keys) { if (Array.isArray(s[k])) { entries = s[k]; break; } }
    }
    if (!Array.isArray(entries)) return null;
    return gbNormalizeDayEntries(entries);
}

// 1日分の時間割エントリを { period, subject } に正規化する (標準・その日だけ変更で共用)。
// 文字列だけの配列や { subject|name|title } 形式も許容する。空なら null。
function gbNormalizeDayEntries(entries) {
    if (!Array.isArray(entries)) return null;
    const norm = [];
    entries.forEach((e, i) => {
        if (typeof e === 'string') { if (e) norm.push({ period: i + 1, subject: e }); return; }
        if (e && typeof e === 'object') {
            const subject = e.subject || e.name || e.title || '';
            if (subject) norm.push({ period: (e.period != null ? e.period : (e.nth != null ? e.nth : i + 1)), subject: subject });
        }
    });
    norm.sort((a, b) => a.period - b.period);
    return norm.length ? norm : null;
}

// カードの1行を DOM で組み立てる (タイトル等の利用者データは textContent で入れる)
function buildTodayRow(iconClass, opts) {
    const row = document.createElement('div');
    row.className = 'flex items-start gap-3 py-1.5 px-2 -mx-2 rounded-lg' + (opts.onClick ? ' cursor-pointer hover:bg-indigo-50' : '');
    const icon = document.createElement('span');
    icon.className = 'text-indigo-400 mt-0.5 w-5 text-center flex-none';
    icon.innerHTML = '<i class="fa-solid ' + iconClass + '"></i>';
    row.appendChild(icon);
    const body = document.createElement('div');
    body.className = 'flex-grow min-w-0';
    const main = document.createElement('div');
    main.className = opts.error ? 'text-gray-500' : 'text-gray-700';
    main.textContent = opts.text;
    body.appendChild(main);
    if (opts.subText) {
        const sub = document.createElement('div');
        sub.className = 'text-xs text-gray-400 truncate';
        sub.textContent = opts.subText;
        body.appendChild(sub);
    }
    row.appendChild(body);
    if (opts.error && opts.onRetry) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'gb-btn gb-btn-sm flex-none';
        btn.textContent = '再試行';
        btn.addEventListener('click', (ev) => { ev.stopPropagation(); opts.onRetry(); });
        row.appendChild(btn);
    }
    if (opts.onClick) {
        row.addEventListener('click', opts.onClick);
        const chev = document.createElement('span');
        chev.className = 'text-gray-300 mt-0.5 flex-none';
        chev.innerHTML = '<i class="fa-solid fa-chevron-right"></i>';
        row.appendChild(chev);
    }
    return row;
}

function renderTodayCard() {
    const card = document.getElementById('today-card');
    const rowsEl = document.getElementById('today-rows');
    if (!card || !rowsEl) return;
    const dateEl = document.getElementById('today-date');
    if (dateEl) dateEl.textContent = new Date().toLocaleDateString('ja-JP', { month: 'long', day: 'numeric', weekday: 'short' });
    rowsEl.innerHTML = '';
    let shown = 0;
    const st = todayState;

    // 時間割 (データがある時だけ。その日だけ変更があればそちらを優先表示)
    if (st.schedule && !st.schedule.skip) {
        const text = st.schedule.entries.map(e => e.period + '限 ' + e.subject).join(' ・ ');
        rowsEl.appendChild(buildTodayRow('fa-clock', {
            text: (st.schedule.overridden ? '今日の時間割 (変更あり): ' : '今日の時間割: ') + text,
            subText: st.schedule.overridden && st.schedule.note ? 'メモ: ' + st.schedule.note : '',
            onClick: () => { window.location.href = 'timetable.html'; }
        }));
        shown++;
    }
    // 課題の提出状況 (最新の課題の提出件数)
    if (st.assign && !st.assign.skip) {
        if (st.assign.error) {
            rowsEl.appendChild(buildTodayRow('fa-file-lines', { text: '課題の読み込みができませんでした', error: true, onRetry: () => loadTodayAssignments(true) }));
        } else {
            rowsEl.appendChild(buildTodayRow('fa-file-lines', {
                text: '課題「' + st.assign.title + '」: 提出 ' + st.assign.submitted + ' 件',
                subText: st.assign.totalAssignments > 1 ? '課題は全 ' + st.assign.totalAssignments + ' 件あります (最新の課題の提出数です)' : '',
                onClick: () => showSection('assignments')
            }));
        }
        shown++;
    }
    // GAKU-Talk 未読 (キャッシュで分かる範囲のみ)
    if (st.talk && !st.talk.skip) {
        if (st.talk.count > 0) {
            rowsEl.appendChild(buildTodayRow('fa-comments', { text: 'GAKU-Talk に未読が ' + st.talk.count + ' 件あります', onClick: () => { window.open('gakutalk.html', '_blank', 'noopener'); } }));
        } else {
            rowsEl.appendChild(buildTodayRow('fa-comments', { text: 'GAKU-Talk の未読はありません' }));
        }
        shown++;
    }
    // お知らせ
    if (st.announce && !st.announce.skip) {
        if (st.announce.error) {
            rowsEl.appendChild(buildTodayRow('fa-bullhorn', { text: 'お知らせの読み込みができませんでした', error: true, onRetry: () => loadTodayAnnouncements(true) }));
        } else if (st.announce.count > 0) {
            rowsEl.appendChild(buildTodayRow('fa-bullhorn', { text: '新しいお知らせが ' + st.announce.count + ' 件あります', subText: st.announce.latestTitle || '', onClick: () => showSection('announce') }));
        } else {
            rowsEl.appendChild(buildTodayRow('fa-bullhorn', { text: '新しいお知らせはありません' }));
        }
        shown++;
    }
    // 学校行事 (今日〜1週間以内に自分のクラス・学校全体の行事がある時だけ)
    if (st.events && !st.events.skip) {
        if (st.events.items.length) {
            const text = st.events.items.map(it => (it.date === localDateStr() ? '今日' : it.date.slice(5).replace('-', '/')) + ' ' + it.title).join(' ・ ');
            rowsEl.appendChild(buildTodayRow('fa-calendar-check', {
                text: '学校行事: ' + text,
                onClick: () => { window.location.href = 'events.html'; }
            }));
            shown++;
        }
    }
    // 要対応の健康観察が未対応のまま残っている時だけ (健康観察フラグOFFの学校では出さない。他の行はそのまま)
    if (dailyRecordEnabled && st.health && !st.health.skip && st.health.count > 0) {
        rowsEl.appendChild(buildTodayRow('fa-triangle-exclamation', {
            text: '未対応の要対応記録 (健康観察) が ' + st.health.count + ' 件あります',
            onClick: () => showSection('daily')
        }));
        shown++;
    }

    card.classList.toggle('hidden', shown === 0);
}

// GAKU-Talk の未読は、gakutalk.js / 先読みが温めた sessionStorage キャッシュ
// ('gakutalk:unread:<uid>', { savedAt, value }, TTL 1時間) を読むだけにする。
// キャッシュが無い場合は行ごと出さない (重い全件計算はしない)。
// ミュート中のチャンネル (プロフィールの gakutalkMuted) は数えない。
function computeTodayTalk() {
    if (!currentUser) { todayState.talk = { skip: true }; renderTodayCard(); return; }
    try {
        const raw = sessionStorage.getItem('gakutalk:unread:' + currentUser.uid);
        if (!raw) { todayState.talk = { skip: true }; renderTodayCard(); return; }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed.savedAt !== 'number' || !isFinite(parsed.savedAt)
            || (Date.now() - parsed.savedAt > GT_PREFETCH_TTL_MS)
            || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) { todayState.talk = { skip: true }; renderTodayCard(); return; }
        const counts = parsed.value;
        const muted = (currentProfile && currentProfile.gakutalkMuted) || {};
        let total = 0;
        Object.keys(counts).forEach(id => { const n = counts[id]; if (!muted[id] && /^[A-Za-z0-9_-]{1,200}$/.test(id) && typeof n === 'number' && isFinite(n) && n > 0) total += Math.floor(n); });
        todayState.talk = { count: total };
    } catch (e) { todayState.talk = { skip: true }; }
    renderTodayCard();
}

function refreshTodaySchedule() {
    const cls = availableClasses.find(c => c.id === currentClassId);
    const entries = gbTodayScheduleEntries(cls);
    todayState.schedule = entries ? { entries: entries } : { skip: true };
    renderTodayCard();
    // その日だけの変更 (scheduleOverrides/今日) があれば優先する。
    // 表示時の取得のみ (1回だけ・購読なし)。失敗しても標準の表示のままにする。
    if (currentClassId) loadTodayScheduleOverride(currentClassId);
}

// クラス×日付ごとの取得結果キャッシュ (再描画のたびに読み直さない)
const todayOverrideCache = {};
async function loadTodayScheduleOverride(classId) {
    const key = classId + '|' + localDateStr();
    if (key in todayOverrideCache) { applyTodayScheduleOverride(classId); return; }
    try {
        const doc = await db.collection('classes').doc(classId).collection('scheduleOverrides').doc(localDateStr()).get();
        todayOverrideCache[key] = (doc.exists && Array.isArray(doc.data().periods))
            ? { entries: gbNormalizeDayEntries(doc.data().periods), note: doc.data().note || '' }
            : null;
    } catch (e) {
        // ルール未公開・通信失敗など。標準の時間割表示のままにする
        todayOverrideCache[key] = null;
    }
    applyTodayScheduleOverride(classId);
}

function applyTodayScheduleOverride(classId) {
    if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
    const ov = todayOverrideCache[classId + '|' + localDateStr()];
    if (ov && ov.entries) {
        todayState.schedule = { entries: ov.entries, overridden: true, note: ov.note };
        renderTodayCard();
    }
}

// 課題サマリ: 課題画面と同じクエリ + 最新の課題の提出件数だけ数える。
// (未提出者数の厳密な集計は名簿全件の読み取りが必要になるため行わない)
async function loadTodayAssignments(force) {
    if (!currentUser || !currentClassId || !currentProfile) { todayState.assign = { skip: true }; renderTodayCard(); return; }
    if (!force && todayAssignClassId === currentClassId && todayState.assign && !todayState.assign.error) return;
    const classId = currentClassId;
    todayAssignClassId = classId;
    try {
        const snap = await db.collection('assignments').where('classId', '==', classId).where('schoolId', '==', currentProfile.schoolId).get();
        const docs = []; snap.forEach(d => docs.push(d));
        sortAnnouncementsNewestFirst(docs);
        if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
        if (!docs.length) { todayState.assign = { skip: true }; renderTodayCard(); return; }
        const newest = docs[0];
        const subSnap = await db.collection('assignments').doc(newest.id).collection('submissions').get();
        if (classId !== currentClassId) return;
        todayState.assign = { title: newest.data().title || '', submitted: subSnap.size, totalAssignments: docs.length };
    } catch (e) {
        console.error(e);
        if (classId !== currentClassId) return;
        todayState.assign = { error: true };
    }
    renderTodayCard();
}


// お知らせの並び替え用時刻。serverTimestamp 反映前 (null) の新規文書は
// 「今作成されたもの」として最上位に置く (0 扱いだと新規が一番下になる)。
// Timestamp / Date / 数値 / 文字列 / {seconds} のどれでも読めるようにする。
function announceTsMs(doc) {
    const v = doc && doc.data ? doc.data().createdAt : null;
    if (v == null) return Number.MAX_SAFE_INTEGER;
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'number') return v;
    if (typeof v.seconds === 'number') return v.seconds * 1000;
    const t = Date.parse(v);
    return isNaN(t) ? 0 : t;
}
function sortAnnouncementsNewestFirst(docs) {
    docs.sort((a, b) => announceTsMs(b) - announceTsMs(a));
    return docs;
}

// お知らせサマリ: お知らせ画面と同じクエリで件数と最新1件だけ出す
async function loadTodayAnnouncements(force) {
    if (!currentUser || !currentClassId || !currentProfile) { todayState.announce = { skip: true }; renderTodayCard(); return; }
    if (!force && todayAnnounceClassId === currentClassId && todayState.announce && !todayState.announce.error) return;
    const classId = currentClassId;
    todayAnnounceClassId = classId;
    try {
        // クラス宛て + 学校全体宛て (classId: null。学校管理者の緊急連絡など) を合わせて読む
        const [classSnap, schoolSnap] = await Promise.all([
            db.collection('announcements').where('classId', '==', classId).where('schoolId', '==', currentProfile.schoolId).get(),
            db.collection('announcements').where('classId', '==', null).where('schoolId', '==', currentProfile.schoolId).get()
        ]);
        const docs = []; const seenIds = new Set();
        [classSnap, schoolSnap].forEach(s => s.forEach(d => { if (!seenIds.has(d.id)) { seenIds.add(d.id); docs.push(d); } }));
        sortAnnouncementsNewestFirst(docs);
        if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
        todayState.announce = { count: docs.length, latestTitle: docs.length ? (docs[0].data().title || '') : '' };
        // 緊急連絡バナー: 同じ取得結果に相乗りし、未確認の緊急お知らせだけを拾う
        checkUrgentConfirmations(docs.filter(doc => doc.data().urgent === true));
    } catch (e) {
        console.error(e);
        if (classId !== currentClassId) return;
        todayState.announce = { error: true };
    }
    renderTodayCard();
}

// --- 緊急連絡バナー (第3波-a) ---
// 緊急のお知らせ (urgent: true) のうち、自分がまだ確認していないものを
// ホーム上部に1件ずつ大きく表示する。「確認しました」を押すと
// announcements/{id}/confirmations/{自分のuid} に記録され、次の未確認が出る。
// 確認状態の取得は緊急お知らせの件数分だけ (通常は 0〜数件)。購読はしない。
let urgentQueue = [];

async function checkUrgentConfirmations(urgentDocs) {
    if (!currentUser) { urgentQueue = []; renderUrgentBanner(); return; }
    const results = await Promise.all(urgentDocs.map(async doc => {
        try {
            const conf = await db.collection('announcements').doc(doc.id).collection('confirmations').doc(currentUser.uid).get();
            return conf.exists ? null : { id: doc.id, title: doc.data().title || '', body: doc.data().body || '', createdAt: doc.data().createdAt || null };
        } catch (e) {
            // ルール未公開・通信失敗時はバナーを出さない (通常のお知らせ表示は別途ある)
            console.warn('Urgent confirmation check failed:', e);
            return null;
        }
    }));
    urgentQueue = results.filter(Boolean);
    renderUrgentBanner();
}

function renderUrgentBanner() {
    const banner = document.getElementById('urgent-banner');
    if (!banner) return;
    banner.innerHTML = '';
    if (!urgentQueue.length) { banner.classList.add('hidden'); return; }
    banner.classList.remove('hidden');
    const item = urgentQueue[0];
    const box = document.createElement('div');
    box.className = 'bg-red-50 border-l-8 border-red-500 rounded-xl p-5 shadow-sm';
    const head = document.createElement('div');
    head.className = 'flex flex-wrap items-center gap-2 mb-2';
    const badge = document.createElement('span');
    badge.className = 'bg-red-600 text-white text-xs px-2 py-1 rounded-full font-bold';
    badge.textContent = '緊急連絡';
    head.appendChild(badge);
    if (urgentQueue.length > 1) {
        const count = document.createElement('span');
        count.className = 'text-xs font-bold text-red-700';
        count.textContent = `未確認 ${urgentQueue.length} 件`;
        head.appendChild(count);
    }
    const date = document.createElement('span');
    date.className = 'text-xs text-gray-500 ml-auto';
    date.textContent = item.createdAt ? item.createdAt.toDate().toLocaleString('ja-JP') : '';
    head.appendChild(date);
    box.appendChild(head);
    const title = document.createElement('div');
    title.className = 'font-bold text-lg text-red-800 mb-1';
    title.textContent = item.title;
    box.appendChild(title);
    const body = document.createElement('p');
    body.className = 'text-sm text-gray-700 whitespace-pre-wrap mb-3';
    body.textContent = item.body;
    box.appendChild(body);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bg-red-600 text-white px-5 py-2 rounded-lg font-bold hover:bg-red-700 transition';
    btn.textContent = '確認しました';
    btn.addEventListener('click', () => confirmUrgent(item.id));
    box.appendChild(btn);
    banner.appendChild(box);
}

async function confirmUrgent(announceId) {
    try {
        await db.collection('announcements').doc(announceId).collection('confirmations').doc(currentUser.uid)
            .set({ confirmedAt: firebase.firestore.FieldValue.serverTimestamp() });
        urgentQueue = urgentQueue.filter(a => a.id !== announceId);
        renderUrgentBanner();
    } catch (e) {
        console.error(e);
        await showDialog('確認の記録に失敗しました。通信環境を確認して、もう一度お試しください。');
    }
}

// 緊急連絡の確認状況 (先生用): 対象は「表示中のクラス」ではなく、お知らせ自体の
// 宛先で決める。クラス宛て (classId あり) ならそのクラスの生徒+先生、学校全体宛て
// (classId なし) ならその学校の生徒+先生全員。
// 名簿の読み取りはボタンを押した時だけ行う。お知らせ本文は一覧表示時に読み込んだ
// データ (announceDataMap) を再利用し、追加の読み取りはしない。
//
// ルール v3.22: 先生の users 読み取りは自校の先生・学校管理者と担当クラスの
// 生徒のみ。先生の場合はクエリを分割する:
//   - クラス宛て: 宛先クラスがトップ classId の生徒 (主) + classIds
//     array-contains 分 (try/catch で併合) + 自校の先生・学校管理者 (各 role)。
//     宛先が担当外クラスだと生徒分は証明できず取得できないため、その分は
//     注記して先生・学校管理者分だけで集計を続行する (全体を落とさない)。
//   - 学校全体宛て: 担当各クラスの生徒 + 自校の先生・学校管理者のみ集計し、
//     「担当クラス分のみ」と注記する。
// 学校管理者等は従来どおり自校全員を1クエリで数える。
async function showAnnouncementConfirmations(announceId) {
    try {
        const schoolId = currentProfile.schoolId;
        const tenantId = currentProfile.tenantId;
        const isTeacher = currentProfile.role === 'teacher';
        let announce = announceDataMap[announceId] || null;
        if (!announce) {
            // 一覧に無いお知らせ (念のための経路) だけ単体で読み直す
            const adoc = await db.collection('announcements').doc(announceId).get();
            if (!adoc.exists) { await showDialog('お知らせが見つかりませんでした。'); return; }
            announce = adoc.data();
        }
        const targetClassId = announce.classId || null; // null = 学校全体宛て
        const targetSchoolId = announce.schoolId || schoolId;
        const confSnap = await db.collection('announcements').doc(announceId).collection('confirmations').get();
        const confirmed = new Set();
        confSnap.forEach(d => confirmed.add(d.id));
        const targetById = new Map();
        const addTarget = doc => {
            const d = doc.data();
            if (!targetById.has(doc.id)) {
                targetById.set(doc.id, { id: doc.id, name: d.name || d.displayName || '(名前なし)' });
            }
        };
        let note = '';
        if (!isTeacher) {
            const usersSnap = await db.collection('users').where('schoolId', '==', schoolId).where('tenantId', '==', tenantId).get();
            usersSnap.forEach(doc => {
                const d = doc.data();
                if (d.role !== 'student' && d.role !== 'teacher') return;
                if (targetClassId) {
                    // クラス宛て: そのクラスのメンバーだけを数える
                    if (d.classId === targetClassId || (d.affiliations && d.affiliations.some(a => a.classId === targetClassId))) {
                        addTarget(doc);
                    }
                } else {
                    // 学校全体宛て: その学校のメンバー全員 (名簿クエリは自校で絞り済み。
                    // 学校IDを持つ文書はお知らせの学校と一致するものだけに限定する)
                    if (!d.schoolId || d.schoolId === targetSchoolId) addTarget(doc);
                }
            });
        } else {
            // 先生・学校管理者 (自校・自テナント、role ごとに証明できる形で取得)
            const staffQueries = ['teacher', 'school_admin'].map(role =>
                db.collection('users')
                    .where('schoolId', '==', schoolId)
                    .where('tenantId', '==', tenantId)
                    .where('role', '==', role).get()
                    .then(snap => snap.forEach(addTarget))
                    .catch(e => console.warn('確認状況: 先生・学校管理者の取得に失敗しました:', role, e))
            );
            // 対象クラスの生徒: 主クエリ (トップ classId) + classIds 併合 (try/catch)。
            // 担当外クラス宛てでは主クエリも証明できないため、失敗したら
            // そのクラス分を落として続行し、注記で分かるようにする。
            let studentsUnavailable = false;
            const collectClassStudents = async classId => {
                try {
                    const snap = await db.collection('users')
                        .where('classId', '==', classId)
                        .where('schoolId', '==', schoolId)
                        .where('tenantId', '==', tenantId)
                        .where('role', '==', 'student').get();
                    snap.forEach(addTarget);
                } catch (e) {
                    console.warn('確認状況: 生徒名簿の取得に失敗しました:', classId, e);
                    studentsUnavailable = true;
                    return;
                }
                try {
                    const mergeSnap = await db.collection('users')
                        .where('classIds', 'array-contains', classId)
                        .where('schoolId', '==', schoolId)
                        .where('tenantId', '==', tenantId)
                        .where('role', '==', 'student').get();
                    mergeSnap.forEach(addTarget);
                } catch (e) {
                    console.warn('確認状況: classIds 名簿マージに失敗しました (主クエリ分で続行):', e);
                }
            };
            if (targetClassId) {
                await Promise.all([...staffQueries, collectClassStudents(targetClassId)]);
                if (studentsUnavailable) {
                    note = '※担当外クラスのため、生徒分は集計できていません（先生・学校管理者分のみ）。';
                }
            } else {
                const myClassIds = new Set();
                if (typeof currentProfile.classId === 'string' && currentProfile.classId) myClassIds.add(currentProfile.classId);
                if (Array.isArray(currentProfile.affiliations)) {
                    currentProfile.affiliations.forEach(a => {
                        if (a && typeof a.classId === 'string' && a.classId) myClassIds.add(a.classId);
                    });
                }
                await Promise.all([...staffQueries, ...Array.from(myClassIds).map(collectClassStudents)]);
                note = '※先生は担当クラスの生徒と先生・学校管理者のみ集計しています（担当クラス分のみ）。';
                if (studentsUnavailable) note += '\n※一部の担当クラスの生徒分は取得できませんでした。';
            }
        }
        const targets = Array.from(targetById.values());
        targets.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
        const pending = targets.filter(t => !confirmed.has(t.id));
        let msg = `確認済み: ${targets.length - pending.length} / ${targets.length} 人`;
        if (!targetClassId) msg = '対象: 学校全体' + (isTeacher ? '（担当クラス分のみ）' : '') + '\n' + msg;
        if (note) msg += '\n' + note;
        if (pending.length) msg += '\n\n未確認:\n' + pending.map(t => '・' + t.name).join('\n');
        else if (targets.length) msg += '\n\n全員が確認済みです。';
        await showDialog(msg, { title: '緊急連絡の確認状況' });
    } catch (e) {
        console.error(e);
        await showDialog('確認状況の読み込みに失敗しました。');
    }
}

// --- 学校行事サマリ (第3波-a): 今日〜1週間以内の行事を最大2件 ---
let todayEventsClassId = null;
async function loadTodayEvents(force) {
    if (!currentUser || !currentClassId || !currentProfile) { todayState.events = { skip: true }; renderTodayCard(); return; }
    if (!force && todayEventsClassId === currentClassId && todayState.events && !todayState.events.skip) return;
    const classId = currentClassId;
    todayEventsClassId = classId;
    try {
        const start = localDateStr();
        const endDate = new Date();
        endDate.setDate(endDate.getDate() + 7);
        const snap = await db.collection('schoolEvents')
            .where('schoolId', '==', currentProfile.schoolId)
            .where('date', '>=', start).where('date', '<=', localDateStr(endDate))
            .get();
        if (classId !== currentClassId) return;
        const items = [];
        snap.forEach(d => {
            const data = d.data();
            if (!data.classId || data.classId === classId) items.push({ date: data.date || '', title: data.title || '' });
        });
        items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        todayState.events = { items: items.slice(0, 2) };
    } catch (e) {
        // ルール未公開の間は行ごと出さない (エラー行でカードを騒がせない)
        console.warn('Today events load failed:', e);
        if (classId !== currentClassId) return;
        todayState.events = { skip: true };
    }
    renderTodayCard();
}

// --- GAKU-Talk 先読み (プリフェッチ) ---
// ダッシュボード表示中に裏でプロフィールとグループ一覧を取得し、
// js/gakutalk.js と同じキャッシュ形式で localStorage に温めておくことで、
// GAKU-Talk を開いた直後の初回表示を速くする。GAKU-Talk は別タブで開くため
// sessionStorage は引き継がれないので、先読みの保存先は localStorage を主とし、
// 同一タブ遷移でも効くよう sessionStorage にも併記する。
// キャッシュ形式 (gakutalk.js と一致させること):
//   キー: 'gakutalk:profile:<uid>' / 'gakutalk:groups:<uid>'
//   値:   JSON { savedAt: <ms>, value: <データ> }
//   gakutalk.js 側は localStorage の保存から5分以内なら初期表示に採用し、
//   裏で最新を取り直す (sessionStorage 側は TTL 1時間で読み側が判定)。
// gakutalk.js 自体はダッシュボードでは読み込まれない (認証リスナーと
// 全域変数 currentUser 等が衝突する) ため、取得ロジックは gakutalk.js の
// fetchGroups() と同一に保つ。本体表示はブロックせず、失敗は静かに無視する
// (GAKU-Talk 側が開かれた時点で再取得する)。ログアウト時は js/auth.js の
// handleLogout() が 'gakutalk:' キーを全消去する。書き込み直前にログイン中の
// 本人であることを確認し、ログアウト後の書き戻しで消去と競合しないようにする。
const GT_PREFETCH_TTL_MS = 60 * 60 * 1000;
// キャッシュは改変され得るため型・ID形式を検証し、書込は必要最小限に絞る
// (js/gakutalk.js の gtSanitizeCacheValue と同じ規則。メール等は残さない)。
const GT_PREFETCH_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const GT_PREFETCH_ROLES = { super_admin: true, tenant_admin: true, school_admin: true, teacher: true, student: true };
function gtPrefetchSanitize(kind, value) {
    if (kind === 'groups') {
        if (!Array.isArray(value)) return null;
        const out = [];
        value.slice(0, 500).forEach(g => {
            if (!g || typeof g !== 'object' || typeof g.id !== 'string' || !GT_PREFETCH_ID_RE.test(g.id)) return;
            if (typeof g.name !== 'string' || g.name.length > 200) return;
            const item = { id: g.id, name: g.name };
            if (g.type === 'class' || g.type === 'club') item.type = g.type;
            out.push(item);
        });
        return out;
    }
    if (kind === 'profile') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        const name = (typeof value.name === 'string' && value.name) ? value.name
            : (typeof value.displayName === 'string' ? value.displayName : '');
        const out = { name: name.slice(0, 100) };
        if (typeof value.role === 'string' && GT_PREFETCH_ROLES[value.role]) out.role = value.role;
        ['tenantId', 'schoolId', 'classId'].forEach(k => {
            out[k] = (typeof value[k] === 'string' && GT_PREFETCH_ID_RE.test(value[k])) ? value[k] : null;
        });
        if (Array.isArray(value.affiliations)) {
            out.affiliations = value.affiliations.slice(0, 10)
                .filter(a => a && typeof a === 'object' && !Array.isArray(a))
                .map(a => ({
                    schoolId: (typeof a.schoolId === 'string' && GT_PREFETCH_ID_RE.test(a.schoolId)) ? a.schoolId : null,
                    classId: (typeof a.classId === 'string' && GT_PREFETCH_ID_RE.test(a.classId)) ? a.classId : null,
                    role: (typeof a.role === 'string' && GT_PREFETCH_ROLES[a.role]) ? a.role : null,
                    yearType: (a.yearType === 'current' || a.yearType === 'club') ? a.yearType : null
                }));
        }
        return out;
    }
    return null;
}
function gtPrefetchIsFresh(uid, kind) {
    const key = 'gakutalk:' + kind + ':' + uid;
    const raws = [];
    try { raws.push(localStorage.getItem(key)); } catch (e) { /* 使えない環境は無視 */ }
    try { raws.push(sessionStorage.getItem(key)); } catch (e) { /* 使えない環境は無視 */ }
    for (const raw of raws) {
        if (!raw) continue;
        try {
            const parsed = JSON.parse(raw);
            if (!!parsed && typeof parsed.savedAt === 'number' && isFinite(parsed.savedAt)
                && (Date.now() - parsed.savedAt >= -60 * 1000)
                && (Date.now() - parsed.savedAt <= GT_PREFETCH_TTL_MS)
                && gtPrefetchSanitize(kind, parsed.value) !== null) return true;
        } catch (e) { /* 壊れたエントリは鮮度なしとして扱う */ }
    }
    return false;
}
function gtPrefetchWrite(uid, kind, value) {
    if (typeof uid !== 'string' || !GT_PREFETCH_ID_RE.test(uid)) return;
    const minimal = gtPrefetchSanitize(kind, value);
    if (minimal === null) return;
    const payload = JSON.stringify({ savedAt: Date.now(), value: minimal });
    try { localStorage.setItem('gakutalk:' + kind + ':' + uid, payload); } catch (e) { /* 容量不足等は無視 */ }
    try { sessionStorage.setItem('gakutalk:' + kind + ':' + uid, payload); } catch (e) { /* 容量不足等は無視 */ }
}
function prefetchGakuTalkGroups(profile) {
    const uid = currentUser && currentUser.uid;
    if (!uid || !profile) return;
    if (gtPrefetchIsFresh(uid, 'groups') && gtPrefetchIsFresh(uid, 'profile')) return;
    (async () => {
        try {
            // GAKU-Talk が無効なテナントでは先読みしない
            if (profile.tenantId) {
                const tenantDoc = await db.collection('tenants').doc(profile.tenantId).get();
                if (!tenantDoc.exists || tenantDoc.data().gakutalkEnabled !== true) return;
            }
            if (!auth.currentUser || auth.currentUser.uid !== uid) return; // ログアウト済みなら書かない
            // プロフィールキャッシュは gakutalk.js 側の正規化に合わせる。
            // 管理者作成アカウントは displayName のみで name が無い場合があり、
            // そのまま書くと GAKU-Talk の初回表示で名前が undefined になる。
            const normalizedProfile = { ...profile };
            if (!normalizedProfile.name && normalizedProfile.displayName) normalizedProfile.name = normalizedProfile.displayName;
            gtPrefetchWrite(uid, 'profile', normalizedProfile);
            if (gtPrefetchIsFresh(uid, 'groups')) return;

            // 以下は gakutalk.js の fetchGroups() と同一ロジック (ロール別取得)
            const groups = [];
            if (profile.role === 'tenant_admin') {
                if (profile.tenantId != null) {
                    const snap = await db.collection('classes').where('tenantId', '==', profile.tenantId).get();
                    snap.forEach(d => groups.push({ id: d.id, ...d.data() }));
                }
            } else if (profile.role === 'school_admin') {
                if (profile.schoolId != null) {
                    const snap = await db.collection('classes').where('schoolId', '==', profile.schoolId).get();
                    snap.forEach(d => groups.push({ id: d.id, ...d.data() }));
                }
            } else if (profile.role === 'super_admin') {
                const snap = await db.collection('classes').get();
                snap.forEach(d => groups.push({ id: d.id, ...d.data() }));
            } else {
                const ids = [];
                if (profile.classId) ids.push(profile.classId);
                // classId: null の所属エントリ (クラスなし招待) を documentId クエリに入れない
                if (profile.affiliations) profile.affiliations.forEach(a => { if (a && typeof a.classId === 'string' && a.classId) ids.push(a.classId); });
                if (ids.length > 0) {
                    const chunks = [];
                    for (let i = 0; i < ids.length; i += 10) chunks.push(ids.slice(i, i + 10));
                    const snaps = await Promise.all(chunks.map(chunk =>
                        db.collection('classes').where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get()
                    ));
                    snaps.forEach(snap => snap.forEach(d => groups.push({ id: d.id, ...d.data() })));
                }
            }
            if (!auth.currentUser || auth.currentUser.uid !== uid) return; // ログアウト済みなら書かない
            gtPrefetchWrite(uid, 'groups', groups);
        } catch (e) { /* 先読みの失敗は静かに無視する */ }
    })();
}

// Init
// Phase C: Firebase 初期化 (モジュール) の完了後に登録する
window.__firebaseReady.then(() => {
auth.onAuthStateChanged(async user => {
    if (user) {
        currentUser = user;
        const userDocRef = db.collection('users').doc(user.uid);
        let doc;
        try {
            doc = await userDocRef.get();
        } catch (e) {
            console.error(e);
            await showDialog('プロフィールの読み込みに失敗しました。ログイン画面に戻ります。\n(' + (e && e.message ? e.message : e) + ')');
            window.location.href = 'login.html';
            return;
        }

        if (doc.exists) {
            const data = doc.data();
            if (!data.name && data.displayName) data.name = data.displayName; // 管理者作成アカウントは displayName のみの場合がある
            currentProfile = data;
            document.querySelectorAll('.teacher-name-label').forEach(el => { el.textContent = data.name || data.displayName || '先生'; });
            if (data.role !== 'teacher') {
                await showDialog('権限がありません');
                window.location.href = 'login.html';
                return;
            }

            try {
                await loadAffiliatedClasses(data);
            } catch (e) {
                // 所属クラスの読み込みに失敗してもログイン画面へは戻さない。
                // クラス未割当 (所属 0 件) は異常ではなく管理者の割当待ちの状態であり、
                // その場合はホームに案内を表示して画面自体は使えるようにする。
                console.error(e);
            }
            if (availableClasses.length === 0) {
                const notice = document.getElementById('no-class-notice');
                if (notice) notice.classList.remove('hidden');
            }
            document.getElementById('loading').classList.add('hidden');

            // Feature Flag Check (Daily Record)
            try {
                const schoolId = data.schoolId;
                const schoolDoc = await db.collection('schools').doc(schoolId).get();
                if(schoolDoc.exists && schoolDoc.data().features && schoolDoc.data().features.dailyRecord === false) {
                    dailyRecordEnabled = false;
                    document.querySelectorAll('[data-daily-nav]').forEach(el => { el.style.display = 'none'; });
                    const recordsBtn = document.getElementById('nav-records');
                    if(recordsBtn) recordsBtn.setAttribute('onclick', "showSection('students')");
                    // 健康観察の集計だけ隠す (欠席・遅刻の連絡まで消さないよう親カードは隠さない)
                    const widget = document.getElementById('home-stats');
                    if(widget) widget.style.display = 'none';
                    // フラグ確認前に読み込まれていた場合も「今日やること」の健康行だけ消す
                    todayState.health = { skip: true };
                    renderTodayCard();
                }
            } catch(e) { console.warn("Feature flag check failed", e); }

            // GAKU-Talk の先読み（裏でキャッシュを温める。本体表示はブロックしない）
            prefetchGakuTalkGroups(data);

            // Check AI Config
            // AI が使えない場合もボタンは隠さず、無効化して理由を表示する
            // （隠すと「ボタンが無い」ように見えて原因が分からないため）。
            try {
                const aiConfig = await AIService.checkAvailability(data.tenantId);
                setAiDraftAvailability(aiConfig);
            } catch(e) {
                setAiDraftAvailability({ enabled: false, message: 'AIの設定を確認できませんでした。通信環境を確認してください。' });
            }

            // Set date pickers (ローカル日付で初期化する。valueAsDate は UTC 換算で前日になることがある)
            const dp = document.getElementById('daily-date-picker');
            if(dp) dp.value = localDateStr();
            const homeDp = document.getElementById('home-absent-date');
            if(homeDp) {
                homeDp.value = localDateStr();
                homeDp.onchange = loadAbsenteesWidget;
            }

            // Run Cleanup
            cleanOldLogs(db).catch(e => console.error("Cleanup error", e));

            const hashSection = (location.hash || '').replace('#', '');
            // stats.html の戻りリンクは teacher-dashboard.html#daily (記録セクション)。
            // 健康観察フラグOFFの学校では記録の代わりに生徒一覧を開く。
            const initialSection = (hashSection === 'daily' && !dailyRecordEnabled)
                ? 'students'
                : (['home','materials','assignments','announce','surveys','daily','students','schedule'].includes(hashSection) ? hashSection : 'home');
            showSection(initialSection);
        } else {
            await showDialog('プロフィールが見つかりませんでした。ログイン画面に戻ります。');
            window.location.href = 'login.html';
            return;
        }
    } else {
        window.location.href = 'login.html';
    }
});
});

async function loadAffiliatedClasses(userData) {
    availableClasses = [];
    const select = document.getElementById('ctx-class-select');
    select.innerHTML = '';
    const classIds = new Set();
    if (userData.classId) classIds.add(userData.classId);
    // クラスなし招待で作られたプロフィールは affiliations に classId: null の
    // エントリを持つ (js/auth.js の buildProfileData)。null / 空文字を documentId の
    // 'in' クエリに入れると "Invalid query. When querying with documentId()..."
    // で全体が落ちるため、有効な ID だけを集める。
    if (userData.affiliations) userData.affiliations.forEach(a => { if (a && typeof a.classId === 'string' && a.classId) classIds.add(a.classId); });
    const idsArray = Array.from(classIds);
    if (idsArray.length > 0) {
        const chunks = [];
        for (let i = 0; i < idsArray.length; i += 10) { chunks.push(idsArray.slice(i, i + 10)); }
        for (const chunk of chunks) {
            const snap = await db.collection('classes').where(firebase.firestore.FieldPath.documentId(), 'in', chunk).get();
            snap.forEach(d => availableClasses.push({ id: d.id, ...d.data() }));
        }
    }
    if (availableClasses.length === 0) {
        const opt = document.createElement('option'); opt.text = "所属クラスなし"; select.appendChild(opt); return;
    }
    const classGroup = document.createElement('optgroup'); classGroup.label = "クラス (ホームルーム)";
    const clubGroup = document.createElement('optgroup'); clubGroup.label = "部活動";
    availableClasses.forEach(c => {
        const opt = document.createElement('option'); opt.value = c.id; opt.textContent = c.name;
        if (c.type === 'club') clubGroup.appendChild(opt); else classGroup.appendChild(opt);
    });
    if(classGroup.children.length > 0) select.appendChild(classGroup);
    if(clubGroup.children.length > 0) select.appendChild(clubGroup);
    select.onchange = (e) => switchClassContext(e.target.value);
    switchClassContext(availableClasses[0].id);
}

function switchClassContext(classId) {
    // 所属外クラスへの切替は拒否する (availableClasses は classId/affiliations 由来。
    // select の改変やコンソールからの呼び出しで他クラスの表示・送信先にしない)。
    if (!classId || !availableClasses.some(c => c.id === classId)) {
        const sel = document.getElementById('ctx-class-select');
        if (sel && currentClassId) sel.value = currentClassId;
        if (currentClassId) showDialog('所属していないクラスには切り替えられません');
        return;
    }
    const prevClassId = currentClassId;
    currentClassId = classId;
    const cls = availableClasses.find(c => c.id === classId);
    const homeHeader = document.getElementById('home-class-name');
    if (homeHeader) homeHeader.textContent = cls ? `(${cls.name})` : '';
    const select = document.getElementById('ctx-class-select');
    if (select && select.value !== classId) select.value = classId;
    if (prevClassId && prevClassId !== classId) {
        // 旧クラスの表示・キャッシュを残さない。表示中セクションは下で再読込し、
        // それ以外のセクションは旧クラスの内容を消しておく (開いた時に再読込される)。
        // 追加の読み取りは表示中セクション分だけに抑える。
        todayState.assign = null;
        todayState.announce = null;
        todayState.events = null;
        todayState.health = null;
        todayAssignClassId = null;
        todayAnnounceClassId = null;
        todayEventsClassId = null;
        urgentQueue = [];
        renderUrgentBanner();
        announceDataMap = {};
        Object.keys(dailyRecordMap).forEach(k => { delete dailyRecordMap[k]; });
        const viewer = document.getElementById('submission-viewer');
        if (viewer) viewer.classList.add('hidden');
        if (wbUnsubscribe) { wbUnsubscribe(); wbUnsubscribe = null; }
        ['material-list', 'portal-list-edit', 'assignment-list', 'survey-list',
         'announce-history', 'daily-list', 'student-list-body', 'wb-list',
         'home-absentees-container'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.innerHTML = '';
        });
        const statsEl = document.getElementById('home-stats');
        if (statsEl) statsEl.innerHTML = '<p class="text-gray-500">データ取得中...</p>';
        renderTodayCard();
    }
    // 表示中セクション (学習・お知らせ等) を新クラスで再読込する
    if (currentSectionId) loadSectionData(currentSectionId);
}

// ルール v3 は文書の schoolId / tenantId が本人の所属と一致することを要求するため、
// クラス配下コンテンツの作成時には必ず所属フィールドを付ける。
function affiliationFields() {
    const f = {};
    if (currentProfile) {
        if (currentProfile.schoolId) f.schoolId = currentProfile.schoolId;
        if (currentProfile.tenantId) f.tenantId = currentProfile.tenantId;
    }
    return f;
}

// ローカル日付 (JST) の YYYY-MM-DD。toISOString() は UTC 基準で日付がずれるため使わない。
function localDateStr(d) {
    const x = d || new Date();
    const m = String(x.getMonth() + 1).padStart(2, '0');
    const day = String(x.getDate()).padStart(2, '0');
    return `${x.getFullYear()}-${m}-${day}`;
}

// モバイル表示でサイドバーを開閉する (ボタンは teacher-dashboard.html のモバイルヘッダー)
function toggleSidebar() {
    const sb = document.getElementById('dashboard-sidebar');
    if (sb) sb.classList.toggle('gb-sidebar-open');
}

// UI整理 (2026-12-13): サイドバー6項目のグループ対応。配下画面はサブタブで切り替える。
const NAV_GROUPS = { home: 'home', materials: 'learning', assignments: 'learning', announce: 'announce', surveys: 'announce', schedule: 'schedule', daily: 'records', students: 'records' };
function showSection(id) {
    if (id === 'daily' && !dailyRecordEnabled) id = 'students'; // 健康観察フラグOFFでは記録画面を開かない
    const target = document.getElementById(`section-${id}`);
    if (!target) return; // 対象が無い場合は全セクションを隠す前に止める (真っ白にしない)
    currentSectionId = id;
    const sb = document.getElementById('dashboard-sidebar');
    if (sb) sb.classList.remove('gb-sidebar-open'); // モバイルでは遷移後に閉じる
    document.querySelectorAll('section').forEach(el => el.classList.add('hidden'));
    target.classList.remove('hidden');
    document.querySelectorAll('.nav-item').forEach(btn => {
        if (btn.dataset.navGroup && btn.dataset.navGroup === NAV_GROUPS[id]) btn.classList.add('bg-indigo-800', 'font-bold');
        else btn.classList.remove('bg-indigo-800', 'font-bold');
    });
    loadSectionData(id);
}

// 右上の名前メニュー (表示設定・Q&A・ログアウト) の開閉
function toggleNameMenu(btn) {
    const list = btn && btn.parentElement ? btn.parentElement.querySelector('.gb-name-menu-list') : null;
    if (!list) return;
    const willOpen = list.classList.contains('hidden');
    document.querySelectorAll('.gb-name-menu-list').forEach(el => el.classList.add('hidden'));
    if (willOpen) list.classList.remove('hidden');
}
document.addEventListener('click', (e) => {
    if (!e.target.closest('.gb-name-menu')) {
        document.querySelectorAll('.gb-name-menu-list').forEach(el => el.classList.add('hidden'));
    }
});

// ホーム「授業を始める」メニューの開閉
function toggleLessonMenu() {
    const menu = document.getElementById('lesson-menu');
    if (menu) menu.classList.toggle('hidden');
}

function loadSectionData(id) {
    if (!currentClassId) return;
    if (id === 'daily') loadDailyRecords();
    if (id === 'materials') { loadPortalLinks(); loadMaterials(); }
    if (id === 'announce') loadAnnouncements();
    if (id === 'students') loadStudentList();
    if (id === 'assignments') loadAssignments();
    if (id === 'surveys') loadSurveys();
    if (id === 'home') { loadHomeStats(); loadWhiteboards(); loadAbsenteesWidget(); computeTodayTalk(); loadTodayAssignments(); loadTodayAnnouncements(); refreshTodaySchedule(); loadTodayEvents(); }
}

// --- HOME ---
async function loadHomeStats() {
    if (!currentClassId) return;
    const classId = currentClassId;
    const statsEl = document.getElementById('home-stats');
    // 健康観察フラグOFFの学校では健康行を出さず、集計クエリ自体も行わない
    if (!dailyRecordEnabled) { todayState.health = { skip: true }; renderTodayCard(); return; }
    try {
    const today = new Date(); today.setHours(0,0,0,0);
    const userDoc = await db.collection('users').doc(currentUser.uid).get();
    const recordsSnap = await db.collection('daily_records')
        .where('classId', '==', classId)
        .where('schoolId', '==', userDoc.data().schoolId)
        .where('createdAt', '>=', today).get();
    if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
    // 要対応の未対応件数も同じ取得結果から数える (「今日やること」用。追加クエリなし)
    // 旧SOS記録 (sos: true) も mood: 'bad' としてここに数えられる。
    // 健康観察の提出人数には旧SOS記録を含めない。
    let healthCount = 0;
    let submittedCount = 0;
    recordsSnap.forEach(doc => {
        const d = doc.data();
        if (!d.sos) submittedCount++;
        const isAbnormal = (d.temperature > 37.5) || (d.mood === 'bad');
        if (isAbnormal && (d.status || 'unhandled') === 'unhandled') healthCount++;
    });
    todayState.health = healthCount > 0 ? { count: healthCount } : { skip: true };
    renderTodayCard();
    // UI整理: 本日の状況は要対応件数を主役に圧縮表示する
    const html = `<p class="text-sm text-gray-600">健康観察提出 <span class="font-bold text-indigo-600">${submittedCount}人</span> ／ 要対応（未対応） <span class="font-bold ${healthCount > 0 ? 'text-red-600' : 'text-gray-400'}">${healthCount}件</span></p>` +
        (healthCount > 0 ? `<button type="button" onclick="showSection('daily')" class="mt-2 text-sm font-bold text-red-600 hover:underline">記録で対応する →</button>` : '');
    if (statsEl) statsEl.innerHTML = html;
    } catch (e) { console.error(e); if (classId === currentClassId && statsEl) showListError(statsEl, undefined, loadHomeStats); }
}

async function loadAbsenteesWidget() {
    if (!currentClassId) return;
    const classId = currentClassId;
    const container = document.getElementById('home-absentees-container');
    if(!container) return;
    container.innerHTML = '<p class="text-gray-400 text-sm">読み込み中...</p>';
    try {
    const dateInput = document.getElementById('home-absent-date');
    const dateStr = dateInput ? dateInput.value : localDateStr();
    const userDoc = await db.collection('users').doc(currentUser.uid).get();
    const snap = await db.collection('attendance').where('classId', '==', classId).where('schoolId', '==', userDoc.data().schoolId).where('date', '==', dateStr).get();
    if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
    if(snap.empty) { container.innerHTML = '<p class="text-gray-500 text-sm text-center py-4 bg-gray-50 rounded-lg">欠席・遅刻の連絡はありません</p>'; return; }
    let html = '<h4 class="font-bold text-sm text-gray-600 mb-2">欠席・遅刻の連絡</h4><ul class="space-y-2">';
    const reasons = [];
    snap.forEach(doc => {
        const d = doc.data();
        let badgeColor = d.type === 'absent' ? 'bg-red-500' : d.type === 'suspend' ? 'bg-purple-500' : 'bg-yellow-500';
        reasons.push(d.reason || 'なし');
        html += `<li data-reason-idx="${reasons.length - 1}" class="absentee-item flex justify-between items-center bg-gray-50 p-3 rounded-lg border border-gray-100 cursor-pointer hover:bg-gray-100 transition"><span class="font-bold text-sm">${escapeHtml(d.studentName)}</span><span class="${badgeColor} text-white text-xs px-2 py-1 rounded-full font-bold">${d.type === 'absent' ? '欠席' : d.type === 'suspend' ? '出席停止' : '遅刻'}</span></li>`;
    });
    html += '</ul>'; container.innerHTML = html;
    container.querySelectorAll('.absentee-item').forEach(li => { li.addEventListener('click', () => showDialog('理由: ' + reasons[Number(li.dataset.reasonIdx)])); });
    } catch (e) { console.error(e); if (classId === currentClassId) showListError(container, undefined, loadAbsenteesWidget); }
}

async function launchActivity(type) {
    if (!currentClassId) return showDialog("クラス設定エラー");
    window.open(`${type}.html?classId=${encodeURIComponent(currentClassId)}`, '_blank', 'noopener');
}

// --- WHITEBOARDS ---
function loadWhiteboards() {
    if (wbUnsubscribe) wbUnsubscribe();
    if (!currentClassId) return;
    const classId = currentClassId;
    const list = document.getElementById('wb-list');
    if (!list) return;
    wbUnsubscribe = db.collection('classes').doc(classId).collection('active_boards').onSnapshot(snap => {
        if (classId !== currentClassId) return; // 旧クラスの購読結果で上書きしない
        list.innerHTML = '';
        if (snap.empty) { list.innerHTML = '<p class="text-xs text-gray-400">開催中のボードはありません</p>'; return; }
        snap.forEach(doc => {
            const data = doc.data();
            const div = document.createElement('div'); div.className = "flex justify-between items-center bg-indigo-50 p-2 rounded-lg border border-indigo-100";
            div.innerHTML = `<span class="text-sm font-bold text-indigo-800 truncate flex-grow mr-2">${escapeHtml(data.name)}</span><button class="text-xs bg-white border border-indigo-300 px-2 py-1 rounded text-indigo-600 hover:bg-indigo-100 transition">開く</button>`;
            const boardId = doc.id;
            div.querySelector('button').addEventListener('click', () => joinWhiteboard(boardId));
            list.appendChild(div);
        });
    }, err => {
        console.error(err);
        showListError(list, 'ボード一覧の読み込みに失敗しました', loadWhiteboards);
    });
}
async function createWhiteboard() {
    const nameInput = document.getElementById('new-wb-name');
    if (!nameInput.value) return showDialog("名前を入力してください");
    if (nameInput.value.length > 100) return showDialog("ボード名は100文字以内で入力してください");
    joinWhiteboard('wb_' + (function(){ const b = new Uint8Array(16); crypto.getRandomValues(b); return Array.from(b, x => x.toString(16).padStart(2, '0')).join(''); })(), nameInput.value);
    nameInput.value = '';
}
async function joinWhiteboard(boardId, name) { if (name === undefined) { try { const s = await db.collection('classes').doc(currentClassId).collection('active_boards').doc(boardId).get(); name = s.exists ? (s.data().name || '') : ''; } catch (e) { name = ''; } } window.open(`whiteboard.html?classId=${encodeURIComponent(currentClassId)}&boardId=${encodeURIComponent(boardId)}&name=${encodeURIComponent(name)}`, '_blank', 'noopener'); }

// --- MATERIALS ---
async function loadMaterials() {
    const classId = currentClassId;
    const list = document.getElementById('material-list'); if (!list) return; list.innerHTML = '<p class="text-gray-400 text-sm">読み込み中...</p>';
    try {
    const snap = await db.collection('materials').where('classId', '==', classId).where('schoolId', '==', currentProfile.schoolId).get();
    if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
    list.innerHTML = '';
    if(snap.empty) { list.innerHTML = '<p class="text-gray-400 text-sm italic">登録された教材はありません</p>'; return; }
    snap.forEach(doc => {
        const d = doc.data();
        const div = document.createElement('div'); div.className = "flex justify-between items-center bg-gray-50 p-3 rounded-lg border border-gray-100 group";
        div.innerHTML = `<div class="flex items-center gap-3"><span class="text-xl"><i class="fa-solid fa-file"></i></span><a href="${sanitizeUrl(d.url)}" target="_blank" rel="noopener" class="text-sm font-bold text-indigo-600 hover:underline truncate max-w-xs">${escapeHtml(d.title)}</a></div><button data-gb-action="deleteMaterial" data-gb-arg="${escapeHtml(doc.id)}" class="text-red-400 hover:text-red-600 transition">&times;</button>`;
        list.appendChild(div);
    });
    } catch (e) { console.error(e); if (classId === currentClassId) showListError(list, undefined, loadMaterials); }
}
async function addMaterial() {
    const title = document.getElementById('mat-title').value; const url = document.getElementById('mat-url').value;
    if(!title || !url) return showDialog("入力してください");
    if (title.length > 200 || url.length > 2048) return showDialog("タイトルは200文字以内、URLは2048文字以内で入力してください");
    const ok = await withBusy(document.getElementById('btn-add-material'), '追加中...', async () => {
        await db.collection('materials').add({ classId: currentClassId, ...affiliationFields(), title, url, createdBy: currentUser.uid, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
    });
    if (!ok) return;
    document.getElementById('mat-title').value = ''; document.getElementById('mat-url').value = ''; loadMaterials();
    await showDialog('教材を追加しました');
}
async function deleteMaterial(id) { if(await showConfirm("削除しますか？")) { await db.collection('materials').doc(id).delete(); loadMaterials(); } }

// --- PORTAL ---
async function loadPortalLinks() {
    const classId = currentClassId;
    const container = document.getElementById('portal-list-edit'); if (!container) return; container.innerHTML = '';
    try {
    const snap = await db.collection('portal_links').where('classId', '==', classId).where('schoolId', '==', currentProfile.schoolId).get();
    if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
    if (snap.empty) { container.innerHTML = '<p class="gb-empty" style="grid-column:1/-1">リンクが登録されていません</p>'; }
    snap.forEach(doc => {
        const d = doc.data();
        const div = document.createElement('div'); div.className = "bg-gray-50 p-3 rounded-lg flex flex-col items-center relative group border";
        div.innerHTML = `<img src="${sanitizeUrl(d.iconUrl || 'https://via.placeholder.com/64')}" class="w-12 h-12 rounded mb-2 object-cover"><span class="font-bold text-xs text-center truncate w-full">${escapeHtml(d.title)}</span><button data-gb-action="deletePortalLink" data-gb-arg="${escapeHtml(doc.id)}" class="absolute -top-2 -right-2 bg-red-500 text-white rounded-full w-5 h-5 flex items-center justify-center text-xs transition shadow">×</button>`;
        container.appendChild(div);
    });
    } catch (e) { console.error(e); if (classId === currentClassId) showListError(container, undefined, loadPortalLinks); }
    if (classId !== currentClassId) return; // 旧クラスの取得結果で共通リンクを二重に足さない
    // テナント共通・学校共通のリンクも表示する（閲覧のみ。ルール v3.3 で同一テナントの全員が読める）。
    const shared = document.getElementById('portal-list-shared');
    if (shared) {
        shared.innerHTML = '';
        try {
            const snapTenant = await db.collection('portal_links').where('tenantId', '==', currentProfile.tenantId).where('isTenantWide', '==', true).get();
            if (classId !== currentClassId) return;
            snapTenant.forEach(doc => renderSharedPortalLink(doc.data(), shared));
        } catch (e) { console.warn('Tenant-wide portal links unavailable:', e); }
        try {
            const snapSchool = await db.collection('portal_links').where('schoolId', '==', currentProfile.schoolId).where('isSchoolWide', '==', true).get();
            if (classId !== currentClassId) return;
            snapSchool.forEach(doc => renderSharedPortalLink(doc.data(), shared));
        } catch (e) { console.warn('School-wide portal links unavailable:', e); }
        if (!shared.children.length) shared.innerHTML = '<p class="gb-empty" style="grid-column:1/-1">共通のアプリはありません</p>';
    }
}
function renderSharedPortalLink(d, container) {
    const a = document.createElement('a');
    a.href = (function(){ try { var u = new URL(d.url, window.location.href); return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : '#'; } catch (e) { return '#'; } })();
    a.target = "_blank"; a.rel = "noopener";
    a.className = "bg-gray-50 p-3 rounded-lg flex flex-col items-center border hover:shadow-md transition";
    a.innerHTML = `<img src="${sanitizeUrl(d.iconUrl || 'https://via.placeholder.com/64')}" class="w-12 h-12 rounded mb-2 object-cover"><span class="font-bold text-xs text-center truncate w-full">${escapeHtml(d.title || '')}</span>`;
    container.appendChild(a);
}
async function addPortalLink() {
    const title = document.getElementById('link-title').value; const url = document.getElementById('link-url').value; const iconUrl = document.getElementById('link-icon').value;
    if (!title || !url) return showDialog('必須項目を入力してください');
    if (title.length > 100 || url.length > 2048 || iconUrl.length > 2048) return showDialog("アプリ名は100文字以内、URLは2048文字以内で入力してください");
    const ok = await withBusy(document.getElementById('btn-add-portal'), '追加中...', async () => {
        await db.collection('portal_links').add({ classId: currentClassId, ...affiliationFields(), title, url, iconUrl, createdBy: currentUser.uid, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
    });
    if (!ok) return;
    document.getElementById('link-title').value = ''; document.getElementById('link-url').value = ''; document.getElementById('link-icon').value = ''; loadPortalLinks();
}
async function deletePortalLink(id) { if(await showConfirm('削除しますか？')) { await db.collection('portal_links').doc(id).delete(); loadPortalLinks(); } }

// --- ASSIGNMENTS ---
async function loadAssignments() {
    const classId = currentClassId;
    const list = document.getElementById('assignment-list'); if (!list) return; list.innerHTML = '<p class="col-span-full text-center text-gray-400 py-10">読み込み中...</p>';
    try {
    // ルール v3 の証明可能性のため schoolId でも絞り込む。orderBy は複合インデックス要求を避けるため付けず、クライアント側で並べ替える。
    const snap = await db.collection('assignments').where('classId', '==', classId).where('schoolId', '==', currentProfile.schoolId).get();
    if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
    const assignDocs = []; snap.forEach(d => assignDocs.push(d));
    assignDocs.sort((a, b) => ((b.data().createdAt ? b.data().createdAt.toMillis() : 0) - (a.data().createdAt ? a.data().createdAt.toMillis() : 0)));
    list.innerHTML = '';
    if(assignDocs.length === 0) { list.innerHTML = '<p class="col-span-full text-center text-gray-400 py-10">課題がありません</p>'; return; }
    assignDocs.forEach(doc => {
        const d = doc.data();
        const div = document.createElement('div'); div.className = "bg-white p-6 rounded-xl shadow-sm border border-gray-100 flex flex-col justify-between";
        div.innerHTML = `<div><h3 class="font-bold text-lg text-gray-800 mb-2">${escapeHtml(d.title)}</h3><p class="text-sm text-gray-500 mb-4 truncate">${escapeHtml(d.description || '')}</p><div class="text-xs text-red-500 font-bold mb-4">期限: ${escapeHtml(d.dueDate ? new Date(d.dueDate).toLocaleString() : 'なし')}</div></div><div class="flex gap-2"><button data-gb-action="viewSubmissions" data-gb-arg="${escapeHtml(doc.id)}" class="flex-grow bg-indigo-50 text-indigo-700 py-2 rounded-lg font-bold hover:bg-indigo-100 transition">提出物を確認</button><button data-gb-action="deleteAssignment" data-gb-arg="${escapeHtml(doc.id)}" class="bg-gray-100 text-gray-400 p-2 rounded-lg hover:text-red-600 transition"><i class="fa-solid fa-trash"></i></button></div>`;
        list.appendChild(div);
    });
    } catch (e) { console.error(e); if (classId === currentClassId) showListError(list, undefined, loadAssignments); }
}
// 提出期限のキーボード入力 (例: 2026/12/15 23:59 / 2026-12-15 23:59 / 2026/12/15) を
// datetime-local と同じ形式 (YYYY-MM-DDTHH:mm) に変換する。不正な形式・日付は null。
// 日にちだけの場合はその日の 23:59 を期限とする。
function parseDueDateText(str) {
    const m = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(String(str || '').trim());
    if (!m) return null;
    const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
    const hour = m[4] === undefined ? 23 : Number(m[4]);
    const minute = m[5] === undefined ? 59 : Number(m[5]);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
    const d = new Date(year, month - 1, day, hour, minute);
    // 2月30日など、存在しない日付は Date が翌月へ繰り上げるので一致確認で弾く
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
    const p2 = n => String(n).padStart(2, '0');
    return `${year}-${p2(month)}-${p2(day)}T${p2(hour)}:${p2(minute)}`;
}

// カレンダー (datetime-local) とキーボード入力欄を相互に同期する。
// どちらで入力してももう一方に同じ期限が入り、画面上の表示が食い違わないようにする。
(function initAssignDueSync() {
    const picker = document.getElementById('new-assign-due');
    const text = document.getElementById('new-assign-due-text');
    if (!picker || !text) return;
    picker.addEventListener('change', () => {
        if (!picker.value) { text.value = ''; return; }
        text.value = picker.value.replace('T', ' ').replace(/-/g, '/');
    });
    text.addEventListener('change', () => {
        const parsed = parseDueDateText(text.value);
        if (parsed) picker.value = parsed; // 不正な入力は作成時の検証で日本語エラーにする
    });
})();

async function createAssignment() {
    const title = document.getElementById('new-assign-title').value; const description = document.getElementById('new-assign-desc').value;
    let dueDate = document.getElementById('new-assign-due').value;
    // キーボード入力欄に値がある場合はそちらを優先し、形式を検証する
    const dueTextEl = document.getElementById('new-assign-due-text');
    const dueText = dueTextEl ? dueTextEl.value.trim() : '';
    if (dueText) {
        const parsed = parseDueDateText(dueText);
        if (!parsed) return showDialog('提出期限の形式が正しくありません。\n例: 2026/12/15 23:59 のように入力してください。');
        dueDate = parsed;
    }
    if(!title) return showDialog("タイトルは必須です");
    if (title.length > 200 || description.length > 5000) return showDialog("課題名は200文字以内、説明は5000文字以内で入力してください");
    const ok = await withBusy(document.getElementById('btn-create-assignment'), '作成中...', async () => {
        await db.collection('assignments').add({ classId: currentClassId, ...affiliationFields(), title, description, dueDate, createdBy: currentUser.uid, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
    });
    if (!ok) return;
    closeModals(); loadAssignments();
}
async function deleteAssignment(id) { if(await showConfirm("この課題を削除しますか？")) { await db.collection('assignments').doc(id).delete(); loadAssignments(); } }
async function viewSubmissions(assignId, title) {
    if (title === undefined) { try { const s = await db.collection('assignments').doc(assignId).get(); title = s.exists ? (s.data().title || '') : ''; } catch (e) { title = ''; } }
    document.getElementById('view-assignment-title').textContent = title;
    const list = document.getElementById('submission-list-body'); list.innerHTML = '<tr><td colspan="4" class="p-4 text-center">読み込み中...</td></tr>';
    document.getElementById('submission-viewer').classList.remove('hidden');
    let snap;
    try {
        snap = await db.collection('assignments').doc(assignId).collection('submissions').get();
    } catch (e) {
        console.error(e);
        list.innerHTML = '<tr><td colspan="4" class="p-4 text-center text-red-500">提出物の読み込みに失敗しました <button data-gb-action="viewSubmissions" data-gb-arg="' + escapeHtml(assignId) + '" class="gb-btn gb-btn-sm" style="margin-left:0.5rem">再試行</button></td></tr>';
        return;
    }
    list.innerHTML = '';
    if(snap.empty) { list.innerHTML = '<tr><td colspan="4" class="p-4 text-center text-gray-400">未提出</td></tr>'; return; }
    snap.forEach(doc => {
        const d = doc.data(); const date = d.createdAt ? d.createdAt.toDate().toLocaleString() : '-';
        const tr = document.createElement('tr');
        tr.innerHTML = `<td class="p-3 font-bold">${escapeHtml(d.studentName)}</td><td class="p-3"><a href="${sanitizeUrl(d.url)}" target="_blank" rel="noopener" class="text-blue-600 underline">開く</a></td><td class="p-3 text-xs text-gray-400">${escapeHtml(date)}</td><td class="p-3 text-center"><input type="text" maxlength="200" placeholder="評価" id="grade-${escapeHtml(doc.id)}" value="${escapeHtml(d.feedback || '')}" class="border rounded px-2 py-1 text-xs w-24"><button data-gb-action="saveFeedback" data-gb-arg="${escapeHtml(assignId)}" data-gb-arg2="${escapeHtml(doc.id)}" class="bg-indigo-600 text-white text-xs px-2 py-1 rounded ml-1">保存</button></td>`;
        list.appendChild(tr);
    });
}
async function saveFeedback(assignId, subId) {
    const val = document.getElementById(`grade-${subId}`).value;
    if (val.length > 200) return showDialog("評価は200文字以内で入力してください");
    try {
        await db.collection('assignments').doc(assignId).collection('submissions').doc(subId).update({ feedback: val });
        await showDialog("保存しました");
    } catch (e) {
        console.error(e);
        await showDialog("保存に失敗しました。通信環境を確認して、もう一度お試しください。\n(" + (e && e.message ? e.message : e) + ')');
    }
}
function hideSubmissions() { document.getElementById('submission-viewer').classList.add('hidden'); }

// --- SURVEYS ---
async function loadSurveys() {
    const classId = currentClassId;
    const list = document.getElementById('survey-list'); if (!list) return; list.innerHTML = '<p class="col-span-full text-center py-10 text-gray-400">読み込み中...</p>';
    try {
    const snap = await db.collection('surveys').where('classId', '==', classId).where('schoolId', '==', currentProfile.schoolId).get();
    if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
    const surveyDocs = []; snap.forEach(d => surveyDocs.push(d));
    surveyDocs.sort((a, b) => ((b.data().createdAt ? b.data().createdAt.toMillis() : 0) - (a.data().createdAt ? a.data().createdAt.toMillis() : 0)));
    list.innerHTML = '';
    if(surveyDocs.length === 0) { list.innerHTML = '<p class="col-span-full text-center text-gray-400 py-10">アンケートはありません</p>'; return; }
    surveyDocs.forEach(doc => {
        const d = doc.data();
        const div = document.createElement('div'); div.className = "bg-white p-6 rounded-xl shadow-sm border border-gray-100";
        div.innerHTML = `<h3 class="font-bold text-lg mb-2">${escapeHtml(d.title)}</h3><p class="text-sm text-gray-500 mb-4">${escapeHtml(d.description || '')}</p><div class="flex gap-2"><button data-gb-action="viewSurveyResults" data-gb-arg="${escapeHtml(doc.id)}" class="flex-grow bg-blue-50 text-blue-700 py-2 rounded-lg font-bold hover:bg-blue-100 transition">集計結果</button><button data-gb-action="deleteSurvey" data-gb-arg="${escapeHtml(doc.id)}" class="bg-gray-100 text-gray-400 p-2 rounded-lg hover:text-red-600"><i class="fa-solid fa-trash"></i></button></div>`;
        list.appendChild(div);
    });
    } catch (e) { console.error(e); if (classId === currentClassId) showListError(list, undefined, loadSurveys); }
}
async function createSurvey() {
    const title = document.getElementById('new-survey-title').value; const description = document.getElementById('new-survey-desc').value;
    const options = Array.from(document.querySelectorAll('.survey-opt-input')).map(i => i.value).filter(v => v);
    if(!title || options.length < 2) return showDialog("タイトルと2つ以上の選択肢が必要です");
    if (title.length > 200 || description.length > 2000 || options.length > 20 || options.some(o => o.length > 200)) return showDialog("タイトル・選択肢は200文字以内（選択肢は20個まで）、説明は2000文字以内で入力してください");
    const ok = await withBusy(document.getElementById('btn-create-survey'), '作成中...', async () => {
        await db.collection('surveys').add({ classId: currentClassId, ...affiliationFields(), title, description, options, createdBy: currentUser.uid, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
    });
    if (!ok) return;
    closeModals(); loadSurveys();
}
async function deleteSurvey(id) { if(await showConfirm("削除しますか？")) { await db.collection('surveys').doc(id).delete(); loadSurveys(); } }
async function viewSurveyResults(surveyId, title) {
    if (title === undefined) { try { const s = await db.collection('surveys').doc(surveyId).get(); title = s.exists ? (s.data().title || '') : ''; } catch (e) { title = ''; } }
    const snap = await db.collection('surveys').doc(surveyId).collection('responses').get();
    const counts = {}; snap.forEach(doc => { const choice = doc.data().choice; counts[choice] = (counts[choice] || 0) + 1; });
    let resStr = `【${title}】の集計結果 (${snap.size}件)\n\n`; for(const key in counts) { resStr += `${key}: ${counts[key]}票\n`; }
    await showDialog(resStr || "まだ回答がありません");
}

// AI下書きボタンの有効・無効を切り替える（無効時は理由を表示する。隠さない）。
function setAiDraftAvailability(aiConfig) {
    const btn = document.getElementById('btn-ai-draft');
    const note = document.getElementById('ai-draft-note');
    if (!btn) return;
    if (aiConfig && aiConfig.enabled) {
        btn.disabled = false;
        btn.classList.remove('opacity-50', 'cursor-not-allowed');
        if (note) note.classList.add('hidden');
    } else {
        btn.disabled = true;
        btn.classList.add('opacity-50', 'cursor-not-allowed');
        if (note) {
            note.textContent = 'AI下書きは現在利用できません。' + ((aiConfig && aiConfig.message) || '') + '（AIの利用にはスーパー管理者による設定と付与が必要です）';
            note.classList.remove('hidden');
        }
    }
}

// --- DAILY RECORDS (健康観察) ---
async function loadDailyRecords() {
    if (!dailyRecordEnabled) return; // フラグOFFの学校では記録一覧を読まない (生徒側の送信停止と揃える)
    if (!currentClassId) return;
    const classId = currentClassId;
    const list = document.getElementById('daily-list'); if (!list) return; list.innerHTML = '<tr><td colspan="5" class="p-4 text-center">読み込み中...</td></tr>';
    try {
    const dateVal = document.getElementById('daily-date-picker').value;
    // <input type="date"> の値はローカル日付として解釈する (new Date('YYYY-MM-DD') は UTC 0時になる)
    const dpParts = (dateVal || localDateStr()).split('-').map(Number);
    const date = new Date(dpParts[0], dpParts[1] - 1, dpParts[2]); const nextDate = new Date(date); nextDate.setDate(date.getDate() + 1);
    const userDoc = await db.collection('users').doc(currentUser.uid).get();
    const snap = await db.collection('daily_records')
        .where('classId', '==', classId).where('schoolId', '==', userDoc.data().schoolId)
        .where('createdAt', '>=', date).where('createdAt', '<', nextDate).orderBy('createdAt', 'desc').get();
    if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
    list.innerHTML = '';
    if (snap.empty) { list.innerHTML = '<tr><td colspan="5" class="p-4 text-center text-gray-400">データなし</td></tr>'; return; }
    let todayUnhandled = 0;
    snap.forEach(doc => {
        const d = doc.data(); const time = d.createdAt ? d.createdAt.toDate().toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) : '--:--';
        const isAbnormal = (d.temperature > 37.5) || (d.mood === 'bad');
        dailyRecordMap[doc.id] = d;
        const st = recordStatusInfo(d);
        if (isAbnormal && st.key === 'unhandled') todayUnhandled++;
        const tr = document.createElement('tr'); tr.className = isAbnormal ? "bg-red-50 border-l-4 border-red-500" : "";
        let actionRowHtml = '';
        let statusBadge = '';
        if (isAbnormal) {
            const notifiedText = d.adminNotified ? '<span class="text-green-600 font-bold text-xs ml-2">通知済み</span>' : '';
            const notifyBtn = !d.adminNotified ? `<button data-gb-action="notifyAdmin" data-gb-arg="${escapeHtml(doc.id)}" class="bg-red-600 text-white text-xs px-2 py-1 rounded hover:bg-red-700">管理者に通知</button>` : '';
            statusBadge = `<span class="text-xs px-2 py-0.5 rounded-full font-bold ml-2 ${st.cls}">${st.label}</span>`;
            const handlerText = d.handledByName ? `<span class="text-xs text-gray-600">担当: ${escapeHtml(d.handledByName)}</span>` : '';
            const noteText = d.handlingNote ? `<span class="text-xs text-gray-600">メモ: ${escapeHtml(d.handlingNote)}</span>` : '';
            const btnCls = 'bg-white border border-gray-300 text-gray-700 text-xs px-2 py-1 rounded hover:bg-gray-100';
            // UI整理: 主操作1つ＋「対応」メニューに残りを集約する
            let primaryBtn = '';
            let menuBtns = '';
            if (st.key !== 'resolved') primaryBtn = `<button data-gb-action="setRecordHandling" data-gb-arg="${escapeHtml(doc.id)}" data-gb-arg2="resolved" class="bg-green-600 text-white text-xs px-2 py-1 rounded hover:bg-green-700">対応済みにする</button>`;
            else primaryBtn = `<button data-gb-action="setRecordHandling" data-gb-arg="${escapeHtml(doc.id)}" data-gb-arg2="unhandled" class="${btnCls}">未対応に戻す</button>`;
            if (st.key === 'unhandled') menuBtns += `<button data-gb-action="setRecordHandling" data-gb-arg="${escapeHtml(doc.id)}" data-gb-arg2="in_progress" class="${btnCls}">対応中にする</button>`;
            if (d.handledBy !== currentUser.uid) menuBtns += `<button data-gb-action="assignRecordHandler" data-gb-arg="${escapeHtml(doc.id)}" class="${btnCls}">担当者になる</button>`;
            menuBtns += `<button data-gb-action="editRecordNote" data-gb-arg="${escapeHtml(doc.id)}" class="${btnCls}">メモ</button>`;
            if (notifyBtn) menuBtns += notifyBtn;
            const handlingBtns = primaryBtn + `<details class="inline-block"><summary class="${btnCls} cursor-pointer list-none">対応 ▾</summary><span class="inline-flex flex-wrap gap-2 ml-2 align-middle">${menuBtns}</span></details>`;
            // 操作要素は tr 直下に div では置けない (ブラウザが表の外へ移動させてしまい表示されない) ため、
            // colspan の td を持つ専用の行として、ホバーに依存せず常時表示する。
            const alertText = '⚠️ 要対応: 保健室へ誘導してください';
            actionRowHtml = `<td colspan="5" class="px-3 pb-3 pt-0"><div class="flex flex-wrap items-center gap-2"><span class="font-bold text-red-600">${alertText}</span>${notifiedText}${handlerText}${noteText}${handlingBtns}</div></td>`;
        }
        const tempText = (typeof d.temperature === 'number') ? escapeHtml(d.temperature) + '℃' : '—';
        tr.innerHTML = `<td class="p-3 font-bold">${escapeHtml(d.studentName || '不明')}${statusBadge}</td><td class="p-3 text-2xl">${d.mood === 'good' ? '😊' : d.mood === 'bad' ? '😫' : '😐'}</td><td class="p-3 ${d.temperature > 37.5 ? 'text-red-600 font-bold' : ''}">${tempText}</td><td class="p-3 text-gray-600 truncate max-w-xs">${escapeHtml(d.comment || '')}</td><td class="p-3 text-xs text-gray-400">${escapeHtml(time)}</td>`;
        list.appendChild(tr);
        if (actionRowHtml) {
            const actionTr = document.createElement('tr'); actionTr.className = "bg-red-50 border-l-4 border-red-500";
            actionTr.innerHTML = actionRowHtml;
            list.appendChild(actionTr);
        }
    });
    // 今日分を見ている時は「今日やること」の未対応件数も合わせて更新する (追加クエリなし)
    // 健康観察フラグOFFの学校では健康行を出さない
    if (dailyRecordEnabled && (dateVal || localDateStr()) === localDateStr()) {
        todayState.health = todayUnhandled > 0 ? { count: todayUnhandled } : { skip: true };
        renderTodayCard();
    }
    } catch (e) { console.error(e); if (classId === currentClassId) list.innerHTML = '<tr><td colspan="5" class="p-4 text-center text-red-500">読み込みに失敗しました <button onclick="loadDailyRecords()" class="gb-btn gb-btn-sm" style="margin-left:0.5rem">再試行</button></td></tr>'; }
}
async function notifyAdmin(recordId) {
    if(!(await showConfirm("管理者にこの生徒の体調不良を通知しますか？"))) return;
    try { await db.collection('daily_records').doc(recordId).update({ adminNotified: true, notifiedAt: firebase.firestore.FieldValue.serverTimestamp() }); loadDailyRecords(); await showDialog("管理者に通知しました"); }
    catch(e) { await showDialog("通知に失敗しました"); }
}

// --- 要対応記録の対応フロー (第3波-a) ---
// 対応状況は daily_records 文書自身に持つ: status ('unhandled'|'in_progress'|'resolved'。
// 未設定 = 'unhandled') / handledBy / handledByName / handlingNote / handledAt。
// 既存の通知フロー (adminNotified) とは独立に更新し、通知済みでも対応状況は追える。
const dailyRecordMap = {};

function recordStatusInfo(d) {
    const st = (d && d.status) || 'unhandled';
    if (st === 'resolved') return { key: 'resolved', label: '対応済み', cls: 'bg-green-100 text-green-700' };
    if (st === 'in_progress') return { key: 'in_progress', label: '対応中', cls: 'bg-yellow-100 text-yellow-800' };
    return { key: 'unhandled', label: '未対応', cls: 'bg-red-100 text-red-700' };
}

function myDisplayName() {
    return (currentProfile && (currentProfile.name || currentProfile.displayName)) || '';
}

async function setRecordHandling(recordId, status) {
    const data = { status, handledAt: firebase.firestore.FieldValue.serverTimestamp() };
    if (status === 'unhandled') { data.handledBy = null; data.handledByName = null; }
    else { data.handledBy = currentUser.uid; data.handledByName = myDisplayName(); }
    try { await db.collection('daily_records').doc(recordId).update(data); loadDailyRecords(); }
    catch (e) { console.error(e); await showDialog('対応状況の更新に失敗しました'); }
}

async function assignRecordHandler(recordId) {
    const d = dailyRecordMap[recordId] || {};
    const data = { handledBy: currentUser.uid, handledByName: myDisplayName(), handledAt: firebase.firestore.FieldValue.serverTimestamp() };
    if (!d.status || d.status === 'unhandled') data.status = 'in_progress';
    try { await db.collection('daily_records').doc(recordId).update(data); loadDailyRecords(); }
    catch (e) { console.error(e); await showDialog('担当者の設定に失敗しました'); }
}

async function editRecordNote(recordId) {
    const d = dailyRecordMap[recordId] || {};
    const note = await showInputDialog('対応メモを入力してください（空にするとメモを消します）', { title: '対応メモ', defaultValue: d.handlingNote || '', okText: '保存', maxLength: 1000 });
    if (note === null) return;
    if (note.length > 1000) return showDialog('対応メモは1000文字以内で入力してください');
    try { await db.collection('daily_records').doc(recordId).update({ handlingNote: note }); loadDailyRecords(); }
    catch (e) { console.error(e); await showDialog('メモの保存に失敗しました'); }
}

// --- ANNOUNCEMENTS ---
// 一覧で読み込んだお知らせ本文のキャッシュ (確認状況の対象判定に再利用し、追加クエリを避ける)
let announceDataMap = {};
async function loadAnnouncements() {
    const classId = currentClassId;
    const div = document.getElementById('announce-history'); if (!div) return; div.innerHTML = '';
    announceDataMap = {}; // 旧クラス・削除済みお知らせのキャッシュを残さない
    try {
    // クラス宛て + 学校全体宛て (classId: null。学校管理者の緊急連絡など) を合わせて読む
    const [classSnap, schoolSnap] = await Promise.all([
        db.collection('announcements').where('classId', '==', classId).where('schoolId', '==', currentProfile.schoolId).get(),
        db.collection('announcements').where('classId', '==', null).where('schoolId', '==', currentProfile.schoolId).get()
    ]);
    if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
    const announceDocs = []; const announceSeenIds = new Set();
    [classSnap, schoolSnap].forEach(s => s.forEach(d => { if (!announceSeenIds.has(d.id)) { announceSeenIds.add(d.id); announceDocs.push(d); } }));
    announceDocs.forEach(d => { announceDataMap[d.id] = d.data(); });
    sortAnnouncementsNewestFirst(announceDocs);
    if (announceDocs.length === 0) { div.innerHTML = '<p class="gb-empty">お知らせはありません</p>'; return; }
    announceDocs.slice(0, 10).forEach(doc => {
        const d = doc.data(); const date = (d.createdAt && d.createdAt.toDate) ? d.createdAt.toDate().toLocaleDateString() : '';
        const urgentBadge = d.urgent ? '<span class="bg-red-600 text-white text-xs px-2 py-0.5 rounded-full font-bold ml-2 align-middle">緊急</span>' : '';
        const confBtn = d.urgent ? `<button data-gb-action="showAnnouncementConfirmations" data-gb-arg="${escapeHtml(doc.id)}" class="text-xs bg-red-50 text-red-700 border border-red-200 px-2 py-1 rounded hover:bg-red-100 mr-2">確認状況</button>` : '';
        // 削除できるのは作成者本人 (作成者不明の旧文書は担当クラス分のみ。ルール準拠)
        const delBtn = (!d.createdBy || d.createdBy === currentUser.uid) ? `<button data-gb-action="deleteAnnouncement" data-gb-arg="${escapeHtml(doc.id)}" class="text-xs bg-gray-100 text-gray-500 border border-gray-200 px-2 py-1 rounded hover:bg-red-50 hover:text-red-600 mr-2">削除</button>` : '';
        const card = document.createElement('div'); card.className = "border p-4 rounded-xl bg-white shadow-sm"; card.dataset.announceId = doc.id;
        card.innerHTML = `<div class="flex justify-between items-start mb-2"><span class="font-bold text-lg">${escapeHtml(d.title)}${urgentBadge}</span><span class="flex-none">${confBtn}${delBtn}<span class="text-xs text-gray-500">${escapeHtml(date)}</span></span></div><p class="text-sm text-gray-700 whitespace-pre-wrap">${escapeHtml(d.body)}</p>`;
        div.appendChild(card);
    });
    } catch (e) { console.error(e); if (classId === currentClassId) showListError(div, undefined, loadAnnouncements); }
}
async function deleteAnnouncement(id) {
    const d = announceDataMap[id] || {};
    if (!await showConfirm(`お知らせ「${d.title || ''}」を削除しますか？\n確認記録も一緒に削除され、元に戻せません。`)) return;
    try {
        // 確認記録 (サブコレクション) を先に消してから本体を削除する
        const confSnap = await db.collection('announcements').doc(id).collection('confirmations').get();
        if (!confSnap.empty) { const batch = db.batch(); confSnap.forEach(c => batch.delete(c.ref)); await batch.commit(); }
        await db.collection('announcements').doc(id).delete();
        // 再取得 (キャッシュが古い場合がある) を待たず、一覧から即時に消す
        delete announceDataMap[id];
        const cardEl = document.querySelector('#announce-history [data-announce-id="' + id + '"]');
        if (cardEl) cardEl.remove();
        const histEl = document.getElementById('announce-history');
        if (histEl && !histEl.querySelector('[data-announce-id]')) histEl.innerHTML = '<p class="gb-empty">お知らせはありません</p>';
        await showDialog('削除しました');
        await loadAnnouncements(); loadTodayAnnouncements(true);
    } catch (e) { console.error(e); await showDialog('削除に失敗しました（権限がない可能性があります）'); }
}
async function draftAnnouncementWithAI() {
    const userDoc = await db.collection('users').doc(currentUser.uid).get();
    const topic = await showInputDialog("AI下書きのトピックを入力してください", { title: 'AI下書き', placeholder: '例: 運動会のお知らせ', okText: '生成' });
    if (!topic) return;
    const btn = document.getElementById('btn-ai-draft'); btn.textContent = "AI生成中..."; btn.disabled = true;
    try { const draft = await AIService.draftAnnouncement(userDoc.data().tenantId, topic); document.getElementById('announce-body').value = draft; } catch(e) { await showDialog(e && e.message ? e.message : "AI生成エラー"); }
    finally { btn.innerHTML = '<i class="fa-solid fa-robot"></i> AI下書き'; btn.disabled = false; }
}
async function postAnnouncement() {
    const title = document.getElementById('announce-title').value; const body = document.getElementById('announce-body').value;
    if(!title || !body) return showDialog("入力してください");
    if (title.length > 200 || body.length > 10000) return showDialog("件名は200文字以内、本文は10000文字以内で入力してください");
    const urgentEl = document.getElementById('announce-urgent');
    const urgent = !!(urgentEl && urgentEl.checked);
    const ok = await withBusy(document.getElementById('btn-post-announce'), '送信中...', async () => {
        const payload = { classId: currentClassId, ...affiliationFields(), title, body, createdBy: currentUser.uid, createdAt: firebase.firestore.FieldValue.serverTimestamp() };
        if (urgent) payload.urgent = true; // 緊急連絡: 相手のダッシュボードに確認するまで大きく表示される
        await db.collection('announcements').add(payload);
    });
    if (!ok) return;
    document.getElementById('announce-title').value = ''; document.getElementById('announce-body').value = '';
    if (urgentEl) urgentEl.checked = false;
    await showDialog("送信しました"); loadAnnouncements();
    loadTodayAnnouncements(true); // 「今日やること」と緊急バナーの状態も更新する
}

// --- STUDENT LIST (UX Restore) ---
async function loadStudentList() {
    const classId = currentClassId;
    const tbody = document.getElementById('student-list-body'); if (!tbody) return; tbody.innerHTML = '<tr><td colspan="5" class="text-center p-4">読み込み中...</td></tr>';
    try {
    const userDoc = await db.collection('users').doc(currentUser.uid).get(); const schoolId = userDoc.data().schoolId;
    const absentCounts = {}; const oneYearAgo = new Date(); oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);
    // D9: 欠席数の取得失敗は無言で 0 にしない。失敗時は一覧の下部に注意を表示する。
    let absenceCountFailed = false;
    try {
        const attendSnap = await db.collection('attendance').where('classId', '==', classId).where('schoolId', '==', schoolId).get();
        attendSnap.forEach(doc => { const d = doc.data(); if (d.type !== 'absent' && d.type !== 'suspend') return; const t = d.createdAt && d.createdAt.toDate ? d.createdAt.toDate() : null; if (t && t < oneYearAgo) return; absentCounts[d.studentId] = (absentCounts[d.studentId] || 0) + 1; });
    } catch(e) { console.warn('Absence count query failed (counts may show 0):', e); absenceCountFailed = true; }
    // ルール v3.22: 先生の users 読み取りは自校の先生・学校管理者と担当クラスの
    // 生徒のみ。そのため先生は「対象クラスがトップ classId の生徒」を主クエリにし、
    // affiliations のみで所属する生徒 (部活等) は classIds array-contains で
    // 併合する。array-contains 側はルールで証明できない場合があるため
    // try/catch で握り、失敗しても主クエリ分で一覧を出す (サービス停止回避)。
    // 学校管理者等は従来どおり自校の生徒全員から所属で絞る。
    const tenantId = userDoc.data().tenantId;
    const isTeacher = userDoc.data().role === 'teacher';
    const studentById = new Map();
    const addStudentDoc = doc => {
        const d = doc.data();
        if (d.classId === classId || (d.affiliations && d.affiliations.some(a => a.classId === classId))
            || (Array.isArray(d.classIds) && d.classIds.includes(classId))) {
            if (!studentById.has(doc.id)) studentById.set(doc.id, { id: doc.id, ...d });
        }
    };
    if (isTeacher) {
        if (classId) {
            const snap = await db.collection('users')
                .where('classId', '==', classId)
                .where('schoolId', '==', schoolId)
                .where('tenantId', '==', tenantId)
                .where('role', '==', 'student').get();
            snap.forEach(addStudentDoc);
            try {
                const mergeSnap = await db.collection('users')
                    .where('classIds', 'array-contains', classId)
                    .where('schoolId', '==', schoolId)
                    .where('tenantId', '==', tenantId)
                    .where('role', '==', 'student').get();
                mergeSnap.forEach(addStudentDoc);
            } catch (e) {
                console.warn('classIds 名簿マージに失敗しました (主クエリ分で続行):', e);
            }
        }
    } else {
        const snap = await db.collection('users').where('schoolId', '==', schoolId).where('tenantId', '==', tenantId).where('role', '==', 'student').get();
        snap.forEach(addStudentDoc);
    }
    const clubSnap = await db.collection('classes').where('schoolId', '==', schoolId).where('type', '==', 'club').get();
    if (classId !== currentClassId) return; // 取得中にクラスが切り替わっていたら破棄する
    const clubMap = {}; clubSnap.forEach(c => clubMap[c.id] = c.data().name);
    const students = Array.from(studentById.values());
    tbody.innerHTML = ''; if(students.length === 0) { tbody.innerHTML = '<tr><td colspan="5" class="text-center p-4">生徒がいません</td></tr>'; return; }
    const gbNum = s => { const aff = Array.isArray(s.affiliations) ? s.affiliations.find(a => a && a.classId === classId) : null; const v = (s.attendanceNumber != null && s.attendanceNumber !== '') ? s.attendanceNumber : (aff ? aff.attendanceNumber : null); const n = parseInt(v, 10); return isNaN(n) ? null : n; };
    students.sort((a,b) => { const na = gbNum(a), nb = gbNum(b); if (na === null && nb === null) return String(a.name || '').localeCompare(String(b.name || ''), 'ja'); if (na === null) return 1; if (nb === null) return -1; return na - nb || String(a.name || '').localeCompare(String(b.name || ''), 'ja'); });
    students.forEach(s => { const dispNum = gbNum(s);
        const count = absentCounts[s.id] || 0; const clubs = s.affiliations ? s.affiliations.map(a => clubMap[a.classId]).filter(n => n).join(', ') : '-';
        const tr = document.createElement('tr'); tr.className = "border-b hover:bg-gray-50 transition";
        tr.innerHTML = `<td class="p-3 text-center">${escapeHtml(dispNum != null ? dispNum : '-')}</td><td class="p-3 font-bold">${escapeHtml(s.name || s.displayName || '')}</td><td class="p-3 text-sm text-gray-600">${escapeHtml(clubs)}</td><td class="p-3 text-center text-xs text-gray-400 font-bold">${count > 0 ? count + '回' : '-'}</td><td class="p-3 text-center"><button data-gb-action="editStudent" data-gb-arg="${escapeHtml(s.id)}" class="bg-gray-100 px-3 py-1 rounded text-xs hover:bg-gray-200 transition">編集</button></td>`;
        tbody.appendChild(tr);
    });
    if (absenceCountFailed) {
        const noteTr = document.createElement('tr');
        noteTr.innerHTML = '<td colspan="5" class="text-center p-2 text-xs text-amber-600">欠席数の取得に失敗しました（検索用インデックス未作成の可能性があります）。欠席数は 0 と表示されています。</td>';
        tbody.appendChild(noteTr);
    }
    } catch (e) { console.error(e); if (classId === currentClassId) tbody.innerHTML = '<tr><td colspan="5" class="text-center p-4 text-red-500">生徒一覧の読み込みに失敗しました <button onclick="loadStudentList()" class="gb-btn gb-btn-sm" style="margin-left:0.5rem">再試行</button></td></tr>'; }
}
async function editStudent(uid, name, currentNum) {
    if (name === undefined) { try { const s = await db.collection('users').doc(uid).get(); if (s.exists) { name = s.data().name || ''; currentNum = s.data().attendanceNumber || ''; } } catch (e) { name = ''; currentNum = ''; } }
    const modalId = 'edit-student-modal'; if(document.getElementById(modalId)) document.getElementById(modalId).remove();
    const div = document.createElement('div'); div.id = modalId; div.className = "fixed inset-0 bg-gray-900 bg-opacity-75 flex items-center justify-center z-50";
    div.innerHTML = `<div class="bg-white rounded p-6 w-96"><h3 class="font-bold text-lg mb-4">${escapeHtml(name)} の編集</h3><label class="block text-sm font-bold mb-1">出席番号</label><input type="number" min="1" max="999" id="edit-num" value="${escapeHtml(currentNum)}" class="border p-2 w-full mb-4 rounded"><p class="text-xs text-red-500 mb-4">※ 学年・クラスの変更は、学校管理画面または本人のプロフィール設定から行ってください。</p><div class="flex justify-end gap-2"><button id="btn-cancel-student" class="bg-gray-300 px-4 py-2 rounded">キャンセル</button><button id="btn-save-student" class="bg-blue-600 text-white px-4 py-2 rounded">保存</button></div></div>`;
    document.body.appendChild(div);
    document.getElementById('btn-cancel-student').addEventListener('click', () => div.remove());
    document.getElementById('btn-save-student').onclick = async () => {
        const rawNum = document.getElementById('edit-num').value.trim();
        // 空欄・不正値は NaN を書かず null にする (型は数値 or null に統一)
        const parsedNum = rawNum === '' ? null : parseInt(rawNum, 10);
        if (parsedNum !== null && (isNaN(parsedNum) || parsedNum < 1 || parsedNum > 999)) { await showDialog('出席番号は1〜999で入力してください'); return; }
        const newAttendanceNumber = parsedNum;
        try { await db.collection('users').doc(uid).update({ attendanceNumber: newAttendanceNumber }); await showDialog("更新しました"); document.getElementById(modalId).remove(); loadStudentList(); }
        catch(e) { await showDialog("更新失敗"); }
    };
}

async function cleanOldLogs(db) {
    // 自動削除は無効化 (no-op)。削除基準日を端末時計 (new Date()) で計算していたため、
    // 端末の時計が進んでいる/誤設定の先生が開くだけで、保持期間内の健康観察
    // (daily_records)・出欠 (attendance) まで消えてしまう。サーバ側 (サーバ時刻基準の
    // 定期処理) へ移行するまではクライアントから一切削除しない。
    // 呼び出し側はそのまま残し、移行時にここを差し替える。
    return;
}
