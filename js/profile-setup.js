// escape.js 未読込ページでも安全側に倒すためのフォールバック (通常は js/escape.js が先に読まれる)
if (typeof window !== 'undefined' && typeof window.escapeHtml !== 'function') {
    window.escapeHtml = function (v) { if (v === null || v === undefined) return ''; return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\//g, '&#x2F;'); };
    window.sanitizeUrl = function (v) { if (v === null || v === undefined) return '#'; var u = String(v).replace(/[\u0000-\u0020\u007f]/g, ''); if (/^[\/\\]{2}/.test(u)) return '#'; return /^(https?:\/\/|\/(?![\/\\])|\.\/|\.\.\/|#)/i.test(u) ? window.escapeHtml(u) : '#'; };
}
// js/profile-setup.js
// Handles the "Tell me about yourself" initial setup flow
//
// セキュリティ方針 (H-3):
// - 所属クラス・出席番号は招待／管理者が決めるもので、本人が自己申告で
//   付け替えられないよう読み取り専用表示にする。保存時も affiliations /
//   classId / attendanceNumber は一切書き込まない (管理者の変更を上書きしない)。
// - 氏名も、既に登録されている場合は読み取り専用。未登録 (空・仮名) の
//   初回だけ入力できる。
// - 本人が編集できるのはふりがな (と初回氏名) のみ。
// - 所属が未設定のまま招待された場合 (クラスなし招待) は、その旨と
//   管理者への連絡を案内する。自己申告で所属を付ける経路は残さない。

async function checkAndShowProfileSetup(user, db, force = false) {
    if (!user) return;

    try {
        const userDocRef = db.collection('users').doc(user.uid);
        const doc = await userDocRef.get();

        if (!doc.exists) {
            // 明示的に開いた場合に無反応にしない (自動表示時は邪魔しない)
            if (force && typeof showDialog === 'function') {
                await showDialog('アカウント情報が見つかりませんでした。一度ログアウトしてログインし直してください。直らない場合は学校の管理者に連絡してください。');
            }
            return;
        }

        const data = doc.data();

        if (!force && data.isProfileComplete === true) {
            return;
        }

        // If not complete or forced, show modal
        showProfileModal(userDocRef, data, db, force || data.isProfileComplete === true, user);

    } catch (e) {
        console.error("Error checking profile:", e);
        if (force && typeof showDialog === 'function') {
            // 存在しない文書の get は権限エラーになることがあるため、
            // 英語の生エラーではなく次の手順を案内する
            await showDialog(e && (e.code === 'permission-denied' || e.code === 'failed-precondition')
                ? 'アカウント情報を確認できませんでした。一度ログアウトしてログインし直してください。直らない場合は学校の管理者に連絡してください。'
                : 'プロフィールを読み込めませんでした。通信環境を確認して、もう一度お試しください。');
        }
    }
}

function showProfileModal(userDocRef, userData, db, closeable, user) {
    const modalId = 'profile-setup-modal';
    if (document.getElementById(modalId)) return; // Already showing

    // 氏名が未登録 (空、または OAuth 初回登録時の仮名) の場合だけ初回入力を許す
    const existingName = (userData.name || '').trim();
    const nameEditable = !existingName || existingName === 'No Name';

    // 表示する所属 (読み取り専用)。affiliations が無く旧 classId だけある場合はそれを表示する。
    let affiliations = (userData.affiliations || []).filter(a => a && typeof a.classId === 'string' && a.classId);
    if (affiliations.length === 0 && userData.classId) {
        affiliations = [{ classId: userData.classId, yearType: 'current', attendanceNumber: userData.attendanceNumber }];
    }

    const modal = document.createElement('div');
    modal.id = modalId;
    modal.className = "fixed inset-0 bg-gray-900 bg-opacity-75 flex items-center justify-center z-50 overflow-y-auto";
    modal.innerHTML = `
        <div class="bg-white rounded-lg shadow-xl w-full max-w-2xl m-4 p-6">
            <div class="flex items-start justify-between gap-3">
                <h2 class="text-2xl font-bold text-blue-800 mb-2">あなたについて教えてください</h2>
                ${closeable ? '<button type="button" id="close-profile-btn" aria-label="閉じる" class="text-2xl leading-none text-gray-500 hover:text-gray-800 px-2">&times;</button>' : ''}
            </div>
            <p class="text-gray-600 mb-6 text-sm">システムを利用するために必要な情報を登録します。</p>

            <div class="space-y-4">
                <!-- Name Section -->
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                        <label for="setup-name" class="block text-gray-700 text-sm font-bold mb-1">名前 (姓・名)</label>
                        <input type="text" maxlength="100" id="setup-name" autocomplete="name" placeholder="例: 山田 太郎" value="${nameEditable ? '' : escapeHtml(existingName)}" ${nameEditable ? '' : 'readonly'} class="w-full border p-2 rounded ${nameEditable ? '' : 'bg-gray-100 text-gray-600'}">
                        <p class="text-xs text-gray-500 mt-1">${nameEditable
                            ? '※ 氏名は初回だけ入力できます。保存後の変更は学校の管理者に連絡してください。'
                            : '※ 氏名の変更は学校の管理者に連絡してください。'}</p>
                    </div>
                    <div>
                        <label for="setup-kana" class="block text-gray-700 text-sm font-bold mb-1">名前 (ふりがな)</label>
                        <input type="text" maxlength="100" id="setup-kana" value="${escapeHtml(userData.kana || '')}" placeholder="例: やまだ たろう" aria-describedby="setup-kana-note" class="w-full border p-2 rounded">
                        <p id="setup-kana-note" class="text-xs text-gray-500 mt-1">ひらがなで入力してください。</p>
                    </div>
                </div>

                <!-- Affiliations Section (読み取り専用) -->
                <div>
                    <label class="block text-gray-700 text-sm font-bold mb-2">クラスと出席番号</label>
                    <div id="affiliations-list" class="space-y-3"></div>
                    <p class="text-xs text-gray-500 mt-2">
                        ※ 所属クラスと出席番号は学校が登録するものです。間違っている場合は学校の管理者に連絡してください。
                    </p>
                </div>

                <!-- Display Settings: 端末側 (localStorage) の設定。プロフィールの保存とは独立 -->
                <div>
                    <label class="block text-gray-700 text-sm font-bold mb-1">表示設定（この端末のみ）</label>
                    <p class="text-xs text-gray-500 mb-2">文字の大きさを選ぶと、すぐに切り替わります。「保存する」を押さなくても、この端末に保存されます。</p>
                    <div class="flex gap-2">
                        <button type="button" data-fontsize="standard" class="fontsize-btn border px-4 py-2 rounded bg-white">標準</button>
                        <button type="button" data-fontsize="large" class="fontsize-btn border px-4 py-2 rounded bg-white">大きめ</button>
                        <button type="button" data-fontsize="xlarge" class="fontsize-btn border px-4 py-2 rounded bg-white">特大</button>
                    </div>
                </div>

                <!-- Error Msg -->
                <div id="setup-error" class="text-red-500 text-sm hidden" role="alert"></div>

                <!-- Footer -->
                <div class="flex justify-end gap-2 pt-4 border-t mt-4">
                    ${closeable ? '<button type="button" id="cancel-profile-btn" class="bg-gray-200 text-gray-700 font-bold py-2 px-6 rounded hover:bg-gray-300">閉じる</button>'
                        : '<button type="button" id="logout-profile-btn" class="bg-gray-200 text-gray-700 font-bold py-2 px-6 rounded hover:bg-gray-300">ログアウト</button>'}
                    <button id="save-profile-btn" class="bg-blue-600 text-white font-bold py-2 px-6 rounded hover:bg-blue-700">保存する</button>
                </div>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    const logoutBtn = document.getElementById('logout-profile-btn');
    if (logoutBtn) {
        // 初回設定で閉じられない場合でも、別アカウントで入り直せる導線を残す
        logoutBtn.addEventListener('click', () => {
            if (typeof handleLogout === 'function') handleLogout();
            else window.location.href = 'login.html';
        });
    }
    if (closeable) {
        const initialName = document.getElementById('setup-name').value;
        const initialKana = document.getElementById('setup-kana').value;
        const closeModal = async () => {
            const dirty = document.getElementById('setup-name').value !== initialName
                || document.getElementById('setup-kana').value !== initialKana;
            if (dirty && typeof showConfirm === 'function') {
                const ok = await showConfirm('入力した内容は保存されていません。閉じてもよろしいですか？');
                if (!ok) return;
            }
            document.removeEventListener('keydown', onEsc); modal.remove();
        };
        const onEsc = (e) => { if (e.key === 'Escape') closeModal(); };
        document.addEventListener('keydown', onEsc);
        modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
        const closeBtn = document.getElementById('close-profile-btn');
        if (closeBtn) closeBtn.addEventListener('click', closeModal);
        const cancelBtn = document.getElementById('cancel-profile-btn');
        if (cancelBtn) cancelBtn.addEventListener('click', closeModal);
    }

    // 表示設定 (文字の大きさ) のボタン配線: js/display-settings.js が無いページでは何もしない
    if (typeof window.gbSetFontSize === 'function' && typeof window.gbGetFontSize === 'function') {
        const fsBtns = modal.querySelectorAll('.fontsize-btn');
        const renderFsBtns = () => {
            const cur = window.gbGetFontSize();
            fsBtns.forEach(b => {
                const sel = b.getAttribute('data-fontsize') === cur;
                b.classList.toggle('bg-blue-600', sel);
                b.classList.toggle('text-white', sel);
                b.classList.toggle('font-bold', sel);
                b.classList.toggle('bg-white', !sel);
            });
        };
        fsBtns.forEach(b => b.addEventListener('click', () => { window.gbSetFontSize(b.getAttribute('data-fontsize')); renderFsBtns(); }));
        renderFsBtns();
    }

    // 所属を読み取り専用で表示する。クラス名は所属分だけ取得する
    // (学校の全クラス一覧は取得しない)。
    const listEl = document.getElementById('affiliations-list');
    if (affiliations.length === 0) {
        const notice = document.createElement('div');
        notice.className = 'bg-yellow-50 border border-yellow-200 text-yellow-800 text-sm rounded p-3';
        notice.textContent = '所属クラスが未設定です。所属が必要な場合は、学校の管理者に連絡して登録してもらってください。';
        listEl.appendChild(notice);
    } else {
        affiliations.forEach(aff => {
            const row = document.createElement('div');
            row.className = 'flex gap-2 items-center bg-gray-100 p-3 rounded border text-sm text-gray-700';
            const classNameEl = document.createElement('span');
            classNameEl.className = 'flex-grow font-bold';
            classNameEl.textContent = '読み込み中...';
            row.appendChild(classNameEl);
            if (aff.yearType) {
                const yearEl = document.createElement('span');
                yearEl.className = 'text-xs text-gray-500';
                yearEl.textContent = aff.yearType === 'indefinite' ? '無期限'
                    : aff.yearType === 'club' ? '部活動'
                    : aff.yearType === 'current' ? '現在の年度' : '';
                row.appendChild(yearEl);
            }
            const numEl = document.createElement('span');
            numEl.className = 'text-gray-600';
            numEl.textContent = (aff.attendanceNumber !== undefined && aff.attendanceNumber !== null && aff.attendanceNumber !== '')
                ? '出席番号: ' + aff.attendanceNumber
                : '出席番号: 未設定';
            row.appendChild(numEl);
            listEl.appendChild(row);

            db.collection('classes').doc(aff.classId).get().then(clsDoc => {
                classNameEl.textContent = clsDoc.exists
                    ? (clsDoc.data().name || 'クラス名未設定')
                    : 'クラスが見つかりません（学校の管理者に連絡してください）';
            }).catch(() => {
                // 存在しないクラス文書の get は権限エラーになるため、
                // 「取得失敗」とだけ言わず連絡先まで案内する
                classNameEl.textContent = 'クラス名を確認できませんでした（学校の管理者に連絡してください）';
            });
        });
    }

    document.getElementById('save-profile-btn').onclick = async () => {
        const kana = document.getElementById('setup-kana').value.trim();
        const name = document.getElementById('setup-name').value.trim();

        const showSetupError = (message, inputId) => {
            const errorEl = document.getElementById('setup-error');
            errorEl.textContent = message;
            errorEl.classList.remove('hidden');
            errorEl.scrollIntoView({ block: 'nearest' });
            const input = document.getElementById(inputId);
            if (input) input.focus();
        };
        if (nameEditable && name.length > 100) {
            showSetupError('名前は100文字以内で入力してください。', 'setup-name');
            return;
        }
        if (kana.length > 100) {
            showSetupError('ふりがなは100文字以内で入力してください。', 'setup-kana');
            return;
        }
        if (nameEditable && !name) {
            showSetupError('名前を入力してください。', 'setup-name');
            return;
        }
        if (!kana) {
            showSetupError('ふりがなを入力してください。', 'setup-kana');
            return;
        }

        const saveBtn = document.getElementById('save-profile-btn');
        if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '保存中...'; }
        try {
            // 氏名・ふりがなは暗号化フィールド。更新データに tenantId が
            // 無いため、鍵未取得・currentTenant未設定だと暗号化が
            // fail-closed で保存全体が失敗する。保存前に本人の
            // テナント鍵を取得して currentTenant を確定させる。
            var tenantIdForKey = userData.tenantId
                || ((userData.affiliations || []).find(a => a && a.tenantId) || {}).tenantId;
            if (window.FieldCrypto && typeof window.FieldCrypto.ensureKey === 'function' && user) {
                var gotKey = await window.FieldCrypto.ensureKey(user, tenantIdForKey);
                if (!gotKey && !(window.FieldCrypto.lastKeyError
                    && window.FieldCrypto.lastKeyError() === 'not-configured')) {
                    throw new Error('暗号化キーを取得できないため保存できません。再ログインして、もう一度お試しください。直らない場合は学校の管理者に連絡してください。');
                }
            }
            // 本人が書き換えられるのはふりがなと初回氏名だけ。
            // 所属・出席番号・登録済み氏名はここでは一切書き込まない。
            const update = {
                kana: kana,
                isProfileComplete: true,
                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            };
            if (nameEditable) update.name = name;
            await userDocRef.update(update);

            await showDialog("プロフィールを保存しました");
            modal.remove();

            // Reload page to reflect changes
            window.location.reload();

        } catch (e) {
            console.error(e);
            if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '保存する'; }
            // 英語の生エラー (permission-denied 等) をそのまま出さない
            if (typeof window.gbShowErrorDialog === 'function') {
                await window.gbShowErrorDialog('プロフィールの保存', e);
            } else if (typeof authErrorMessageJa === 'function') {
                await showDialog('保存に失敗しました。' + authErrorMessageJa(e));
            } else {
                await showDialog('保存に失敗しました。通信環境を確認して、もう一度お試しください。');
            }
        }
    };
}
