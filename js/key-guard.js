// js/key-guard.js — auth.js を読み込まない画面 (会議/ホワイトボード/画面共有/
// GAKU-Talk) 用の暗号化鍵ガード。
// 別タブで開く画面では sessionStorage の鍵キャッシュが引き継がれないため、
// プロフィール取得直後・描画や購読の前に呼んで鍵を確保する。
// 管理者は MFA 通過後でないと GAS が鍵を渡さないため、先に MFA を通す。
// 戻り値: true=鍵あり(または対象外) / false=MFAキャンセル・鍵取得失敗。
(function () {
    'use strict';
    var ADMIN_ROLES = ['super_admin', 'tenant_admin', 'school_admin'];

    window.gbEnsureKey = async function (user, profile) {
        if (!user || !profile) return false; // プロフィール取得失敗時は fail-closed
        if (!window.FieldCrypto) return false; // モジュール不在時は fail-closed
        var tid = profile.tenantId ||
            ((Array.isArray(profile.affiliations) && profile.affiliations[0]) || {}).tenantId;
        if (tid) window.FieldCrypto.setCurrentTenant(tid);
        if (ADMIN_ROLES.indexOf(profile.role) !== -1) {
            if (!window.AdminMfa) return false; // MFA モジュール不在時は fail-closed
            var ok = await window.AdminMfa.ensure(user, profile);
            if (!ok) return false;
            if (profile.role === 'super_admin') {
                var all = await window.FieldCrypto.ensureAllKeys(user);
                return !!all.ok;
            }
        }
        if (!tid) return false; // 所属テナント不明時は鍵を確保できないため fail-closed
        return await window.FieldCrypto.ensureKey(user, tid);
    };
})();
