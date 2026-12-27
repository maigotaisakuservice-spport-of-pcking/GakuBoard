// js/transfer.js — 生徒の別テナント移行（転校）
//
// 設計:
// - 移行元管理者が移行コードを発行する。生徒データ（氏名・読み仮名・
//   出欠・健康観察）はコード由来鍵で AES-256-GCM 暗号化した
//   transferPackages/{sha256(code)} に置く。平文の個人情報は置かない。
// - 移行先管理者がコードを入力して復号し、引継ぎ範囲を選ぶ。
//   移行先では招待（whitelist）と引継ぎ予約 transferImports/{uid}
//   （移行先テナント鍵で暗号化）を作成し、パッケージを使用済みにする。
// - 生徒本人が次回ログインすると、auth.js が移行元プロフィール・
//   関連データを自動削除し（管理者の手動確認は不要）、招待から
//   移行先プロフィールが作られ、applyTransferImport が引継ぎ予約を
//   取り込む。削除失敗時は次回ログインで再試行する。
//   同じ Auth アカウント（同じ uid・メール）のまま移行する。
// - テナント鍵は移行元・移行先で異なるため、暗号化データは
//   移行元で復号（ファサード自動）→コード暗号化→移行先で復号→
//   移行先鍵で再暗号化（ファサード自動）する。両テナントの鍵を
//   1つの端末に揃える必要はない。
(function () {
    'use strict';

    var CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    var PACKAGE_TTL_DAYS = 14;

    function el(tag, style, text) {
        var e = document.createElement(tag);
        if (style) e.style.cssText = style;
        if (text !== undefined) e.textContent = text;
        return e;
    }
    function schoolYearOf(d) {
        d = d || new Date();
        return d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
    }
    function yearRange(year) {
        return {
            from: year + '-04-01',
            to: (year + 1) + '-03-31'
        };
    }
    function b64(bytes) {
        var s = '';
        bytes.forEach(function (b) { s += String.fromCharCode(b); });
        return btoa(s);
    }
    function unb64(str) {
        var s = atob(str);
        var out = new Uint8Array(s.length);
        for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
        return out;
    }
    async function sha256Hex(text) {
        var buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return Array.from(new Uint8Array(buf)).map(function (b) {
            return b.toString(16).padStart(2, '0');
        }).join('');
    }
    async function codeKey(code, salt) {
        var material = await crypto.subtle.importKey(
            'raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveKey']);
        return crypto.subtle.deriveKey(
            { name: 'PBKDF2', salt: salt, iterations: 100000, hash: 'SHA-256' },
            material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    }
    function generateCode() {
        var bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        var raw = Array.from(bytes).map(function (b) {
            return CODE_ALPHABET[b % CODE_ALPHABET.length];
        }).join('');
        return raw.replace(/(.{4})(?=.)/g, '$1-');
    }
    // 生の英語エラー (permission-denied 等) をそのまま出さないための変換。
    // 日本語の自前エラーはそのまま返す。
    function friendlyError(e, fallback) {
        var code = (e && e.code) || '';
        var msg = (e && e.message) || '';
        if (/[ぁ-んァ-ヶ一-龠]/.test(msg)) return msg;
        if (code === 'permission-denied' || /insufficient permissions/i.test(msg)) {
            return 'この操作を行う権限がありません。対象の所属（自校・自テナント）を確認してください。' +
                '受け入れの場合は、同じメールアドレスの招待が他の学校・組織に既にある可能性もあります。';
        }
        if (code === 'not-found' || /no document/i.test(msg)) {
            return '対象が見つかりませんでした。画面を再読み込みして、もう一度お試しください。';
        }
        if (/network|unavailable|deadline|timeout|offline/i.test(code + ' ' + msg)) {
            return '通信がうまくいきませんでした。通信環境を確認して、少し待ってからもう一度お試しください。';
        }
        return fallback || 'うまくいきませんでした。時間をおいて、もう一度お試しください。';
    }
    function normalizeCode(code) {
        return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    }

    async function myProfile() {
        var user = auth.currentUser;
        if (!user) throw new Error('ログインしていません');
        var doc = await db.collection('users').doc(user.uid).get();
        if (!doc.exists) throw new Error('プロフィールが見つかりません');
        return { user: user, profile: doc.data() || {} };
    }
    function audit(action, targetId, targetName, detail, scope) {
        if (typeof window.gbAudit === 'function') {
            return window.gbAudit(action, 'user', targetId, targetName, detail, scope);
        }
        return Promise.resolve();
    }

    // ---------------------------------------------------------------
    // 移行元: コード発行
    // ---------------------------------------------------------------
    async function issueTransferCode(uid) {
        var me = await myProfile();
        var doc = await db.collection('users').doc(uid).get();
        if (!doc.exists) throw new Error('対象ユーザーが見つかりません');
        var p = doc.data() || {};
        if (p.role !== 'student') throw new Error('移行できるのは生徒のみです');
        if (p.tenantId !== me.profile.tenantId) throw new Error('自テナントの生徒のみ移行できます');
        if (me.profile.role === 'school_admin' && p.schoolId !== me.profile.schoolId) {
            throw new Error('自校の生徒のみ移行できます');
        }
        var year = schoolYearOf();
        var range = yearRange(year);
        var attendance = [];
        var asnap = await db.collection('attendance')
            .where('studentId', '==', uid)
            .where('tenantId', '==', p.tenantId).get();
        asnap.forEach(function (d) {
            var a = d.data() || {};
            if (a.date >= range.from && a.date <= range.to) {
                attendance.push({
                    date: a.date, type: a.type || a.status || 'absent',
                    reason: a.reason || '', suspendUntil: a.suspendUntil || null
                });
            }
        });
        var daily = [];
        var dsnap = await db.collection('daily_records')
            .where('studentId', '==', uid)
            .where('tenantId', '==', p.tenantId).get();
        dsnap.forEach(function (d) {
            var r = d.data() || {};
            var date = null;
            if (r.createdAt && r.createdAt.toDate) {
                // toISOString() は UTC 基準で朝の記録が前日になるため、ローカル日付で作る
                var rd = r.createdAt.toDate();
                date = rd.getFullYear() + '-' + String(rd.getMonth() + 1).padStart(2, '0') +
                    '-' + String(rd.getDate()).padStart(2, '0');
            }
            if (date && date >= range.from && date <= range.to) {
                daily.push({
                    date: date, mood: r.mood || null,
                    temperature: (typeof r.temperature === 'number') ? r.temperature : null,
                    comment: r.comment || ''
                });
            }
        });
        var payload = {
            version: 1,
            uid: uid,
            email: p.email || '',
            name: p.name || p.displayName || '',
            kana: p.kana || '',
            attendanceNumber: (typeof p.attendanceNumber === 'number') ? p.attendanceNumber : null,
            schoolYear: year,
            attendance: attendance,
            daily: daily
        };
        if (!payload.email) throw new Error('メールアドレスが無いため移行できません');
        var code = generateCode();
        var normalized = normalizeCode(code);
        var salt = crypto.getRandomValues(new Uint8Array(16));
        var iv = crypto.getRandomValues(new Uint8Array(12));
        var key = await codeKey(normalized, salt);
        var cipher = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: iv }, key,
            new TextEncoder().encode(JSON.stringify(payload)));
        var packageId = await sha256Hex(normalized);
        var expires = new Date(Date.now() + PACKAGE_TTL_DAYS * 86400000);
        await db.collection('transferPackages').doc(packageId).set({
            sourceTenantId: p.tenantId,
            sourceSchoolId: p.schoolId || null,
            sourceUid: uid,
            status: 'issued',
            schoolYear: year,
            attendanceCount: attendance.length,
            dailyCount: daily.length,
            salt: b64(salt),
            iv: b64(iv),
            ciphertext: b64(new Uint8Array(cipher)),
            createdBy: me.user.uid,
            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
            expiresAt: firebase.firestore.Timestamp.fromDate(expires)
        });
        await audit('transfer_code_issue', uid, payload.name,
            '移行コードを発行（出欠' + attendance.length + '件・健康観察' + daily.length + '件）',
            { tenantId: p.tenantId, schoolId: p.schoolId || null });
        return { code: code, expires: expires, payload: payload };
    }

    function overlay(title) {
        var back = el('div',
            'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9999;' +
            'display:flex;align-items:center;justify-content:center;padding:1rem;');
        var box = el('div',
            'background:#fff;border-radius:1rem;max-width:560px;width:100%;' +
            'max-height:90vh;overflow:auto;padding:1.25rem;color:#111827;');
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-label', title);
        box.appendChild(el('h2', 'font-size:1.1rem;font-weight:bold;margin:0 0 .75rem;', title));
        var body = el('div', 'font-size:.9rem;line-height:1.7;');
        box.appendChild(body);
        var close = el('button',
            'margin-top:1rem;padding:.5rem 1rem;border:1px solid #d1d5db;border-radius:.5rem;background:#fff;',
            '閉じる');
        close.type = 'button';
        close.title = 'この画面を閉じて、管理画面に戻ります';
        function closeOverlay() {
            document.removeEventListener('keydown', onKey, true);
            back.remove();
        }
        function onKey(e) {
            if (e.key === 'Escape' && !close.disabled) { e.preventDefault(); closeOverlay(); }
        }
        close.addEventListener('click', closeOverlay);
        document.addEventListener('keydown', onKey, true);
        box.appendChild(close);
        back.appendChild(box);
        document.body.appendChild(back);
        return { back: back, body: body, closeBtn: close };
    }
    function primaryBtn(label) {
        var b = el('button',
            'margin-top:.75rem;padding:.55rem 1.1rem;border:0;border-radius:.5rem;' +
            'background:#2563eb;color:#fff;font-weight:bold;', label);
        b.type = 'button';
        return b;
    }

    window.openTransferIssue = async function (uid) {
        var ui = overlay('転校（別テナント移行）のコード発行');
        ui.body.appendChild(el('p', '',
            '転校先の学校でもGakuBoardが使われていれば、移行コードで氏名・読み仮名や' +
            '今年度の出欠データを引き継げます。発行中です…'));
        // 発行中に閉じるとコードを確認できないまま発行だけ済んでしまうため、完了まで閉じられない
        ui.closeBtn.disabled = true;
        ui.closeBtn.textContent = '発行中…';
        try {
            var res = await issueTransferCode(uid);
            ui.body.innerHTML = '';
            ui.body.appendChild(el('p', '',
                '移行コードを発行しました。転校先の学校へコードをメールなどで送信してください。'));
            var codeEl = el('p',
                'font-size:1.4rem;font-weight:bold;letter-spacing:.08em;text-align:center;' +
                'background:#eff6ff;border:1px solid #93c5fd;border-radius:.75rem;padding:.8rem;',
                res.code);
            ui.body.appendChild(codeEl);
            ui.body.appendChild(el('p', '',
                '有効期限: ' + res.expires.toLocaleDateString('ja-JP') +
                '（' + PACKAGE_TTL_DAYS + '日間・一回限り）。この画面を閉じるとコードは再表示できません。'));
            ui.body.appendChild(el('p', '',
                '移行先でコードが使われると、下の「転校（別テナント移行）」パネルに表示されます。' +
                '生徒本人が次回ログインしたときに、移行元のデータは自動で削除され、' +
                '移行先で使えるようになります（管理者の削除操作は不要です）。'));
        } catch (e) {
            console.warn('transfer issue failed:', e);
            ui.body.innerHTML = '';
            ui.body.appendChild(el('p', 'color:#b91c1c;',
                '発行に失敗しました。' + friendlyError(e)));
        } finally {
            ui.closeBtn.disabled = false;
            ui.closeBtn.textContent = '閉じる';
        }
    };

    // ---------------------------------------------------------------
    // 移行先: コード入力・引継ぎ選択・取込
    // ---------------------------------------------------------------
    async function fetchPackage(code) {
        var normalized = normalizeCode(code);
        if (normalized.length !== 16) {
            throw new Error('コードの形式が正しくありません。XXXX-XXXX-XXXX-XXXX の16文字（ハイフンは省略可）で入力してください');
        }
        var packageId = await sha256Hex(normalized);
        var doc = await db.collection('transferPackages').doc(packageId).get();
        if (!doc.exists) throw new Error('コードが見つかりません。入力した文字を確認してください（移行元で発行し直した場合は、新しいコードを使ってください）');
        var pkg = doc.data() || {};
        if (pkg.status === 'consumed') throw new Error('このコードは既に受け入れ済みです。生徒本人の次回ログインで移行が完了します');
        if (pkg.status !== 'issued') throw new Error('このコードは既に使用されています。移行元で再発行してください');
        if (pkg.expiresAt && pkg.expiresAt.toDate() < new Date()) {
            throw new Error('コードの有効期限が切れています。移行元で再発行してください');
        }
        var key = await codeKey(normalized, unb64(pkg.salt));
        var plain;
        try {
            plain = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: unb64(pkg.iv) }, key, unb64(pkg.ciphertext));
        } catch (e) {
            throw new Error('コードが正しくありません');
        }
        return {
            packageId: packageId, pkg: pkg,
            payload: JSON.parse(new TextDecoder().decode(plain))
        };
    }

    async function destinationSchools(me) {
        if (me.profile.role === 'school_admin') {
            return [{ id: me.profile.schoolId, name: '自校' }];
        }
        var snap = await db.collection('schools')
            .where('tenantId', '==', me.profile.tenantId).get();
        var out = [];
        snap.forEach(function (d) {
            out.push({ id: d.id, name: (d.data() || {}).name || d.id });
        });
        return out;
    }
    async function destinationClasses(schoolId) {
        var snap = await db.collection('classes')
            .where('schoolId', '==', schoolId).get();
        var out = [];
        snap.forEach(function (d) {
            var c = d.data() || {};
            if (c.type && c.type !== 'class') return;
            out.push({ id: d.id, name: c.name || d.id });
        });
        return out;
    }

    async function importTransfer(found, options) {
        var me = await myProfile();
        var payload = found.payload;
        if (found.pkg.sourceTenantId === me.profile.tenantId) {
            throw new Error('同じテナント内では移行コードを使えません（クラス変更を使ってください）');
        }
        var schoolId = options.schoolId;
        var classId = options.classId || null;
        var expires = new Date(Date.now() + 31 * 86400000);
        await db.collection('whitelist').doc(payload.email).set({
            email: payload.email,
            role: 'student',
            schoolId: schoolId,
            tenantId: me.profile.tenantId,
            classId: classId,
            createdAt: firebase.firestore.FieldValue.serverTimestamp(),
            createdBy: me.user.uid,
            expiresAt: firebase.firestore.Timestamp.fromDate(expires)
        });
        var importPayload = {
            name: payload.name,
            kana: payload.kana || '',
            attendanceNumber: payload.attendanceNumber,
            attendance: options.attendance ? payload.attendance : [],
            daily: options.daily ? payload.daily : []
        };
        await db.collection('transferImports').doc(payload.uid).set({
            tenantId: me.profile.tenantId,
            schoolId: schoolId,
            classId: classId,
            payload: JSON.stringify(importPayload),
            packageId: found.packageId,
            sourceTenantId: found.pkg.sourceTenantId,
            sourceSchoolId: found.pkg.sourceSchoolId || null,
            sourceDeleteState: 'pending',
            sourceDeleteAttempts: 0,
            createdBy: me.user.uid,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        await db.collection('transferPackages').doc(found.packageId).update({
            status: 'consumed',
            destTenantId: me.profile.tenantId,
            destSchoolId: schoolId,
            consumedBy: me.user.uid,
            consumedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        await audit('transfer_import', payload.uid, payload.name,
            '転校移行を受け付け（出欠' + importPayload.attendance.length +
            '件・健康観察' + importPayload.daily.length + '件）',
            { tenantId: me.profile.tenantId, schoolId: schoolId });
    }

    async function openImportFlow() {
        var ui = overlay('転校（別テナント移行）の受け入れ');
        ui.body.appendChild(el('p', '',
            '転校元の学校から受け取った移行コードを入力してください。' +
            '転校先でもGakuBoardが使われていれば、氏名・読み仮名や今年度の出欠データを引き継げます。'));
        var input = el('input',
            'width:100%;padding:.6rem;border:1px solid #d1d5db;border-radius:.5rem;' +
            'font-size:1.05rem;letter-spacing:.06em;box-sizing:border-box;');
        input.placeholder = 'XXXX-XXXX-XXXX-XXXX';
        input.setAttribute('aria-label', '移行コード');
        input.autocomplete = 'off';
        input.title = '転校元の学校から受け取った16文字の移行コードを入力します';
        ui.body.appendChild(input);
        var msg = el('p', 'color:#b91c1c;');
        ui.body.appendChild(msg);
        var btn = primaryBtn('コードを確認する');
        ui.body.appendChild(btn);
        btn.addEventListener('click', async function () {
            btn.disabled = true;
            msg.textContent = '';
            try {
                var found = await fetchPackage(input.value);
                await renderImportChoices(ui, found);
            } catch (e) {
                console.warn('transfer fetch failed:', e);
                msg.textContent = friendlyError(e, 'コードを確認できませんでした。入力を確認して、もう一度お試しください。');
                btn.disabled = false;
            }
        });
    }

    async function renderImportChoices(ui, found) {
        var me = await myProfile();
        var payload = found.payload;
        var sameYear = payload.schoolYear === schoolYearOf();
        ui.body.innerHTML = '';
        ui.body.appendChild(el('p', '',
            '氏名: ' + payload.name + (payload.kana ? '（' + payload.kana + '）' : '') +
            ' / メール: ' + payload.email));
        ui.body.appendChild(el('p', '', '引き継ぐデータを選んでください。'));
        function check(label, checked, disabled) {
            var wrap = el('label', 'display:block;margin:.35rem 0;');
            var box = el('input', 'margin-right:.5rem;');
            box.type = 'checkbox';
            box.checked = !!checked;
            box.disabled = !!disabled;
            wrap.appendChild(box);
            wrap.appendChild(document.createTextNode(label));
            ui.body.appendChild(wrap);
            return box;
        }
        check('氏名・読み仮名（必須）', true, true);
        var attBox = check(
            '出欠データ（' + payload.attendance.length + '件）' +
            (sameYear ? '' : ' ※今年度分ではないため引き継げません'),
            sameYear && payload.attendance.length > 0,
            !sameYear || !payload.attendance.length);
        var dailyBox = check(
            '健康観察（' + payload.daily.length + '件）' +
            (sameYear ? '' : ' ※今年度分ではないため引き継げません'),
            false, !sameYear || !payload.daily.length);
        var schools = await destinationSchools(me);
        if (!schools.length || !schools[0].id) {
            ui.body.appendChild(el('p', 'color:#b91c1c;',
                '受け入れ先の学校がありません。先に学校を作成してから、もう一度コードを入力してください。'));
            return;
        }
        var schoolSelect = el('select',
            'width:100%;padding:.55rem;border:1px solid #d1d5db;border-radius:.5rem;margin:.4rem 0;');
        schools.forEach(function (s) {
            var o = el('option', '', s.name);
            o.value = s.id;
            schoolSelect.appendChild(o);
        });
        ui.body.appendChild(el('p', '', '受け入れ先の学校'));
        ui.body.appendChild(schoolSelect);
        var classSelect = el('select',
            'width:100%;padding:.55rem;border:1px solid #d1d5db;border-radius:.5rem;margin:.4rem 0;');
        ui.body.appendChild(el('p', '', '受け入れ先のクラス（あとで変更できます）'));
        ui.body.appendChild(classSelect);
        async function loadClasses() {
            classSelect.innerHTML = '';
            var none = el('option', '', 'クラス未定');
            none.value = '';
            classSelect.appendChild(none);
            var classes;
            try {
                classes = await destinationClasses(schoolSelect.value);
            } catch (e) {
                console.warn('transfer class load failed:', e);
                var errOpt = el('option', '', 'クラス一覧を読み込めませんでした（クラス未定で受け入れ、後で変更できます）');
                errOpt.value = '';
                classSelect.appendChild(errOpt);
                return;
            }
            classes.forEach(function (c) {
                var o = el('option', '', c.name);
                o.value = c.id;
                classSelect.appendChild(o);
            });
        }
        schoolSelect.addEventListener('change', loadClasses);
        await loadClasses();
        var msg = el('p', 'color:#b91c1c;');
        ui.body.appendChild(msg);
        var btn = primaryBtn('この内容で受け入れる');
        ui.body.appendChild(btn);
        btn.addEventListener('click', async function () {
            if (typeof window.showConfirm === 'function') {
                var schoolName = schoolSelect.selectedOptions && schoolSelect.selectedOptions[0]
                    ? schoolSelect.selectedOptions[0].textContent : '';
                var ok = await window.showConfirm(
                    '「' + payload.name + '」さんを' + (schoolName ? '「' + schoolName + '」' : '受け入れ先の学校') +
                    'へ受け入れますか？\n\n受け入れると移行コードは使用済みになり、生徒本人の次回ログイン時に' +
                    '移行元のデータが自動で削除されます。取り消しはできません。',
                    { danger: true, okText: '受け入れる' });
                if (!ok) return;
            }
            btn.disabled = true;
            msg.textContent = '';
            try {
                await importTransfer(found, {
                    schoolId: schoolSelect.value,
                    classId: classSelect.value || null,
                    attendance: attBox.checked,
                    daily: dailyBox.checked
                });
                ui.body.innerHTML = '';
                ui.body.appendChild(el('p', '',
                    '受け入れを登録しました。生徒本人が今までのアカウントで次回ログインすると、' +
                    '移行元のデータが自動で削除され、選んだデータが自動で取り込まれます。' +
                    '移行元への削除依頼は不要です。'));
            } catch (e) {
                console.warn('transfer import failed:', e);
                msg.textContent = '受け入れに失敗しました。' + friendlyError(e) +
                    '（途中まで登録されている可能性があるため、招待一覧も確認してください）';
                btn.disabled = false;
            }
        });
    }

    // 移行元: 状態確認のみ (削除は本人ログイン時に自動実行)
    async function renderPanel(panel) {
        var me;
        try { me = await myProfile(); } catch (e) { return; }
        if (['school_admin', 'tenant_admin'].indexOf(me.profile.role) === -1) return;
        panel.innerHTML = '';
        panel.appendChild(el('p', '',
            '転校先の学校でもGakuBoardが使われていれば、移行コードで氏名・読み仮名や' +
            '今年度の出欠データを引き継げます。コード発行はユーザー一覧の「その他」から、' +
            '受け入れは下のボタンから行います。'));
        var importBtn = primaryBtn('移行コードで受け入れる');
        importBtn.addEventListener('click', openImportFlow);
        panel.appendChild(importBtn);
        var list = el('div', 'margin-top:.75rem;');
        panel.appendChild(list);
        try {
            var q = db.collection('transferPackages')
                .where('sourceTenantId', '==', me.profile.tenantId);
            if (me.profile.role === 'school_admin') {
                q = q.where('sourceSchoolId', '==', me.profile.schoolId);
            }
            var snap = await q.get();
            var rows = [];
            snap.forEach(function (d) { rows.push({ id: d.id, pkg: d.data() || {} }); });
            rows = rows.filter(function (r) { return r.pkg.status !== 'completed'; });
            if (!rows.length) {
                list.appendChild(el('p', 'color:#6b7280;', '発行中の移行コードはありません。'));
                return;
            }
            for (var i = 0; i < rows.length; i++) {
                (function (row) {
                    var line = el('div',
                        'border:1px solid #e5e7eb;border-radius:.5rem;padding:.6rem;margin:.4rem 0;');
                    var expired = row.pkg.status !== 'consumed' && row.pkg.expiresAt
                        && row.pkg.expiresAt.toDate() < new Date();
                    var statusText = row.pkg.status === 'consumed'
                        ? '移行先で受け入れ済み。生徒本人の次回ログイン時に移行元データが自動削除されます（操作不要）。'
                        : expired
                        ? '期限切れです（期限: ' + row.pkg.expiresAt.toDate().toLocaleDateString('ja-JP') +
                            '）。移行先では使えないため、必要な場合はユーザー一覧から発行し直してください。'
                        : '移行先の受け入れ待ち（期限: ' +
                            (row.pkg.expiresAt ? row.pkg.expiresAt.toDate().toLocaleDateString('ja-JP') : '-') + '）';
                    line.appendChild(el('p', '', statusText));
                    list.appendChild(line);
                })(rows[i]);
            }
        } catch (e) {
            console.warn('transfer panel load failed:', e);
            list.appendChild(el('p', 'color:#b91c1c;',
                '移行状況を読み込めませんでした。' + friendlyError(e)));
        }
    }

    function initPanel() {
        if (!window.__firebaseReady) return;
        window.__firebaseReady.then(function () {
            if (typeof auth === 'undefined' || typeof db === 'undefined') return;
            var unsub = auth.onAuthStateChanged(function (user) {
                if (!user) return;
                unsub();
                var details = el('details',
                    'margin:1rem;padding:.75rem 1rem;background:#f0fdf4;border:1px solid #86efac;' +
                    'border-radius:.75rem;font-size:.875rem;color:#14532d;');
                details.id = 'gb-transfer-panel';
                details.appendChild(el('summary', 'cursor:pointer;font-weight:bold;',
                    '転校（別テナント移行）'));
                var panel = el('div', 'margin-top:.5rem;line-height:1.7;');
                details.appendChild(panel);
                var nav = document.querySelector('nav.gb-header, nav');
                var bar = document.getElementById('gb-target-bar');
                var anchor = bar || nav;
                if (anchor && anchor.parentNode) {
                    anchor.parentNode.insertBefore(details, anchor.nextSibling);
                } else {
                    document.body.appendChild(details);
                }
                renderPanel(panel);
            });
        }).catch(function () { /* 初期化失敗は他画面の表示に任せる */ });
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initPanel);
    } else {
        initPanel();
    }
})();
