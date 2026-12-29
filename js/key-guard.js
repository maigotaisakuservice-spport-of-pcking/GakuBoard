(function () {
    'use strict';
    var ADMIN_ROLES = ['super_admin', 'tenant_admin', 'school_admin'];

    window.gbEnsureKey = async function (user, profile) {
        if (!user || !profile) return false;
        if (!window.FieldCrypto) return false;
        var tid = profile.tenantId ||
            ((Array.isArray(profile.affiliations) && profile.affiliations[0]) || {}).tenantId;
        if (tid) window.FieldCrypto.setCurrentTenant(tid);
        if (ADMIN_ROLES.indexOf(profile.role) !== -1) {
            if (!window.AdminMfa) return false;
            var ok = await window.AdminMfa.ensure(user, profile);
            if (!ok) return false;
            if (profile.role === 'super_admin') {
                var all = await window.FieldCrypto.ensureAllKeys(user);
                return !!all.ok;
            }
        }
        if (!tid) return false;
        return await window.FieldCrypto.ensureKey(user, tid);
    };
})();
