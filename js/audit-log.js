// 監査ログ閲覧ページ (第3波-b)
// 管理操作の記録 (auditLogs) を、自分の管理範囲分だけ期間を絞って表示する。
// 記録側は js/admin-utils.js の gbAudit / gbAuditStrict と
// js/cbt-api.js の audit、js/quiz.js の qzAuditDuplicate で、
// v3.33 から auditCounters 増分と同一トランザクションで書く
// (大量投入レート制限)。このページは閲覧専用で書込みはしない。
// ページを開いただけでは読まず、「表示する」を押したときに範囲内の分だけ読む。
// 購読・定期取得はしない。

let auditUser = null;
let auditProfile = null;
let auditRows = [];
let auditLoaded = false;
// auditRows: { createdAt(Date|null), action, targetType, targetId, targetName, actorName, actorRole, detail }

const AUDIT_MAX_DAYS = 366;   // 期間の上限 (読み取り範囲の上限)
const AUDIT_LIMIT = 500;      // 1回の表示件数の上限

const AUDIT_ACTION_LABELS = {
    user_delete: 'ユーザー完全削除',
    transfer_code_issue: '転校移行コードの発行',
    transfer_import: '転校移行の受け入れ',
    transfer_source_delete: '転校移行に伴う移行元削除',
    user_suspend: '利用停止',
    user_activate: '利用停止の解除',
    user_class_change: 'ユーザーのクラス変更',
    csv_user_delete: 'CSV一括削除',
    csv_user_suspend: 'CSV一括利用停止',
    csv_user_activate: 'CSV一括有効化',
    invite_create: '招待の作成',
    invite_delete: '招待の削除（取り消し）',
    tenant_create: 'テナント作成',
    tenant_delete: 'テナント削除',
    tenant_rename: 'テナント名の変更',
    school_create: '学校作成',
    school_rename: '学校名の変更',
    school_delete: '学校削除',
    class_create: 'クラス作成',
    class_rename: 'クラス名の変更',
    class_settings_change: 'クラス設定の変更',
    class_delete: 'クラス削除',
    ai_settings_change: 'AI設定の変更',
    password_reset: 'パスワードリセット送信',
    password_set_by_admin: '管理者によるパスワード設定',
    year_rollover: '年度更新の実行',
    affiliation_confirm: '生徒本人の所属確認',
    graduated_user_auto_delete: '卒業ユーザーの自動削除',
    emergency_announcement_send: '緊急連絡の送信',
    student_dm_setting_change: '生徒同士のDM設定の変更',
    attendance_calendar_change: '出欠カレンダーの変更',
    cbt_settings_change: 'GakuCabinet設定の変更',
    gakucode_settings_change: 'GakuCode設定の変更',
    cbt_exam_publish: 'GakuCabinet試験の公開',
    cbt_exam_close: 'GakuCabinet試験の締切',
    cbt_results_publish: 'GakuCabinet結果の公開',
    cbt_exam_delete: 'GakuCabinet試験の削除',
    cbt_attempt_void: 'GakuCabinet受験の無効化',
    cbt_regrade: 'GakuCabinet再採点',
    // v3.33 棚卸しで不足していた既存 action のラベルを追加
    // (ルールの許可リストと一致させる。表示のみで記録側は不変)
    announcement_send: 'お知らせの送信',
    emergency_announcement_delete: '緊急連絡の削除',
    survey_create: 'アンケートの作成',
    user_create: 'ユーザーの作成',
    teacher_class_add: '先生の担当クラス追加',
    portal_link_create: 'ポータルリンクの作成',
    portal_link_delete: 'ポータルリンクの削除',
    alert_handling_change: '要対応記録の対応状況変更',
    alert_handler_assign: '要対応記録の担当設定',
    alert_note_update: '要対応記録のメモ更新',
    club_create: '部活動・グループの作成',
    club_member_add: '部活動・グループのメンバー追加',
    club_member_remove: '部活動・グループのメンバー除名',
    gakutalk_setting_change: 'GAKU-Talk設定の変更',
    daily_record_setting_change: '健康観察設定の変更',
    data_export: 'データのエクスポート',
    support_ticket_create: 'サポートチケットの作成',
    support_ticket_status_change: 'サポートチケットの状態変更',
    support_ticket_delete: 'サポートチケットの削除',
    incident_delete: '緊急ロックアウト案件の削除',
    lockout_judge: '緊急ロックアウトの判断',
    lockout_direct: '緊急ロックアウトの直接実行',
    cbt_exam_duplicate: 'GakuCabinet試験の複製',
    cbt_exam_migrate: 'GakuCabinet旧形式試験の移行',
    quiz_duplicate: '小テストの複製',
    quiz_duplicate_to_cbt: '小テストのGakuCabinetへの複製',
    tenant_key_issue: '暗号化鍵の発行',
    timetable_override_save: '時間割の変更（その日だけ）',
    timetable_override_range_save: '時間割の変更（期間指定）',
    timetable_override_revert: '時間割変更の取り消し',
    class_data_carry: '年度更新での時間割引き継ぎ',
    class_data_reset: '年度更新での内部データ初期化'
};

const AUDIT_ROLE_LABELS = {
    super_admin: 'スーパー管理者',
    tenant_admin: 'テナント管理者',
    school_admin: '学校管理者',
    teacher: '先生',
    student: '生徒'
};

// ローカル日付 (JST) の YYYY-MM-DD。toISOString() は UTC 基準でずれるため使わない。
function auditLocalDateStr(d) {
    const x = d || new Date();
    const m = String(x.getMonth() + 1).padStart(2, '0');
    const day = String(x.getDate()).padStart(2, '0');
    return `${x.getFullYear()}-${m}-${day}`;
}

function auditParseDateStr(str) {
    const p = (str || '').split('-').map(Number);
    if (p.length !== 3 || p.some(isNaN)) return null;
    return new Date(p[0], p[1] - 1, p[2]);
}

window.__firebaseReady.then(() => {
    auth.onAuthStateChanged(async user => {
        if (!user) { window.location.href = 'login.html'; return; }
        auditUser = user;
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
        auditProfile = doc.data();
        const role = auditProfile.role;
        if (role !== 'super_admin' && role !== 'tenant_admin' && role !== 'school_admin') {
            await showDialog('監査ログは学校管理者・テナント管理者・スーパー管理者用です。ログイン画面に戻ります。');
            window.location.href = 'login.html';
            return;
        }
        const backMap = { super_admin: 'super-admin.html', tenant_admin: 'tenant-admin.html', school_admin: 'school-admin.html' };
        document.getElementById('audit-back-link').href = backMap[role];
        document.getElementById('audit-scope').textContent =
            role === 'super_admin' ? '（全テナント分）'
            : role === 'tenant_admin' ? '（自テナント分）'
            : '（自校分）';

        // 操作フィルターの選択肢
        const filter = document.getElementById('audit-action-filter');
        Object.keys(AUDIT_ACTION_LABELS).forEach(key => {
            const opt = document.createElement('option');
            opt.value = key;
            opt.textContent = AUDIT_ACTION_LABELS[key];
            filter.appendChild(opt);
        });

        document.getElementById('loading').classList.add('hidden');
        document.getElementById('main').classList.remove('hidden');
        auditSetPreset('month');
    });
});

function auditSetPreset(kind) {
    const today = new Date();
    let start;
    if (kind === 'today') {
        start = today;
    } else if (kind === 'week') {
        start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7));
    } else {
        start = new Date(today.getFullYear(), today.getMonth(), 1);
    }
    document.getElementById('audit-start').value = auditLocalDateStr(start);
    document.getElementById('audit-end').value = auditLocalDateStr(today);
    // プリセットは期間を入れるだけ。読み込み済みの場合は「表示する」が必要なことを伝える
    const statusEl = document.getElementById('audit-status');
    if (statusEl && auditLoaded) statusEl.textContent = '期間を変更しました。新しい期間で見るには「表示する」を押してください。';
}

async function auditRun() {
    const startStr = document.getElementById('audit-start').value;
    const endStr = document.getElementById('audit-end').value;
    const start = auditParseDateStr(startStr);
    const end = auditParseDateStr(endStr);
    if (!start || !end) { await showDialog('期間の開始日と終了日を選んでください'); return; }
    if (start.getTime() > end.getTime()) { await showDialog('開始日が終了日より後になっています'); return; }
    const spanDays = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
    if (spanDays > AUDIT_MAX_DAYS) { await showDialog('期間は1年（366日）までにしてください'); return; }

    const rangeStart = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    const rangeEndExcl = new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1);

    const status = document.getElementById('audit-status');
    const btn = document.getElementById('audit-run-btn');
    status.textContent = '読み込み中...';
    document.getElementById('audit-result').classList.add('hidden');
    btn.disabled = true;
    try {
        // 自分の管理範囲で絞ってから期間で絞る (範囲外は読まない)
        let query = db.collection('auditLogs');
        const role = auditProfile.role;
        if (role === 'tenant_admin') {
            if (!auditProfile.tenantId) throw new Error('所属テナントが設定されていないため、監査ログを表示できません。スーパー管理者に連絡してください。');
            query = query.where('tenantId', '==', auditProfile.tenantId);
        } else if (role === 'school_admin') {
            if (!auditProfile.schoolId) throw new Error('所属学校が設定されていないため、監査ログを表示できません。テナント管理者に連絡してください。');
            query = query.where('schoolId', '==', auditProfile.schoolId);
        }
        query = query
            .where('createdAt', '>=', rangeStart)
            .where('createdAt', '<', rangeEndExcl)
            .orderBy('createdAt', 'desc')
            .limit(AUDIT_LIMIT);
        const snap = await query.get();

        auditRows = [];
        snap.forEach(doc => {
            const d = doc.data();
            auditRows.push({
                createdAt: (d.createdAt && typeof d.createdAt.toDate === 'function') ? d.createdAt.toDate() : null,
                action: d.action || '',
                targetType: d.targetType || '',
                targetId: d.targetId || '',
                targetName: d.targetName || '',
                actorName: d.actorName || '',
                actorRole: d.actorRole || '',
                detail: d.detail || ''
            });
        });
        auditLoaded = true;
        auditRender();
        status.textContent = snap.size >= AUDIT_LIMIT
            ? `表示上限 (${AUDIT_LIMIT}件) に達しています。期間を短くすると、それ以外も確認できます。`
            : '';
    } catch (e) {
        console.error(e);
        status.textContent = (e && e.code === 'permission-denied')
            ? 'この範囲の監査ログを見る権限がありません。ログインし直しても直らない場合は、上位の管理者に連絡してください。'
            : (e && e.code === 'failed-precondition')
            ? '読み込みに失敗しました。検索用の準備（インデックス作成）が終わっていない可能性があります。少し待ってから再試行してください。'
            : (e && /所属(テナント|学校)が設定されていない/.test(e.message || ''))
            ? e.message
            : '読み込みに失敗しました。通信環境を確認して、もう一度「表示する」を押してください。';
    } finally {
        btn.disabled = false;
    }
}

function auditRender() {
    const filterValue = document.getElementById('audit-action-filter').value;
    const searchEl = document.getElementById('audit-search');
    const q = searchEl ? searchEl.value.trim().toLowerCase() : '';
    // 検索は読み込み済み最大500件の中だけ (追加読み取りなし)
    const rows = auditRows.filter(r => {
        if (filterValue && r.action !== filterValue) return false;
        if (!q) return true;
        const haystack = [
            AUDIT_ACTION_LABELS[r.action] || r.action || '',
            r.targetName || '', r.targetId || '',
            r.actorName || '', AUDIT_ROLE_LABELS[r.actorRole] || r.actorRole || '',
            r.detail || ''
        ].join(' ').toLowerCase();
        return haystack.indexOf(q) >= 0;
    });
    const tbody = document.getElementById('audit-list-body');
    tbody.innerHTML = '';
    document.getElementById('audit-summary').textContent = `${rows.length} 件の記録`;
    const searchCount = document.getElementById('audit-search-count');
    if (searchCount) {
        searchCount.textContent = (q || filterValue)
            ? `${rows.length} / ${auditRows.length} 件（表示中の記録の中だけ）` : '';
    }
    if (!rows.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 5;
        td.className = 'p-4 text-center text-gray-400';
        td.textContent = !auditLoaded ? '「表示する」を押すと記録を読み込みます'
            : (q || filterValue) ? '表示中の記録の中に、検索・絞り込みに一致するものはありません（表示上限の外にある可能性もあります）'
            : 'この期間の記録はありません';
        tr.appendChild(td);
        tbody.appendChild(tr);
    }
    rows.forEach(r => {
        const tr = document.createElement('tr');

        const tdTime = document.createElement('td');
        tdTime.className = 'p-2 text-gray-500 whitespace-nowrap';
        tdTime.textContent = r.createdAt ? r.createdAt.toLocaleString('ja-JP') : '-';

        const tdAction = document.createElement('td');
        tdAction.className = 'p-2 font-bold whitespace-nowrap';
        tdAction.textContent = AUDIT_ACTION_LABELS[r.action] || r.action || '-';

        const tdTarget = document.createElement('td');
        tdTarget.className = 'p-2';
        tdTarget.textContent = r.targetName || r.targetId || '-';

        const tdActor = document.createElement('td');
        tdActor.className = 'p-2';
        const roleLabel = AUDIT_ROLE_LABELS[r.actorRole] || r.actorRole;
        tdActor.textContent = roleLabel ? `${r.actorName || '-'}（${roleLabel}）` : (r.actorName || '-');

        const tdDetail = document.createElement('td');
        tdDetail.className = 'p-2 text-gray-600';
        tdDetail.textContent = r.detail || '';

        tr.appendChild(tdTime);
        tr.appendChild(tdAction);
        tr.appendChild(tdTarget);
        tr.appendChild(tdActor);
        tr.appendChild(tdDetail);
        tbody.appendChild(tr);
    });
    document.getElementById('audit-result').classList.remove('hidden');
}
