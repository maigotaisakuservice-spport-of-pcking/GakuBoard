// GakuCode 入口（別サービス https://gakucode.gakuboard.f5.si/）
// 契約（tenants.gakucodeContract + schools.gakucodeEnabled）が有効な
// 学校でのみナビを表示する。クリック時は tenant-key Worker の
// gakucodeLaunch で起動トークン（uid束縛・5分）を取得し、
// #launch=<token> 付きで別タブを開く。直接アクセスは token-exchange
// 側で起動トークン必須のため通らない。取得失敗時は開かず理由を出す。
(function () {
    'use strict';
    var LAUNCH_URL = 'https://gakuboard-tenant-key.gakuboard.workers.dev';
    var GAKUCODE_URL = 'https://gakucode.gakuboard.f5.si/';

    function profile() {
        try {
            if (typeof currentUser === 'undefined' || !currentUser) return null;
            if (typeof userData === 'undefined' || !userData) return null;
            return userData;
        } catch (e) { return null; }
    }
    function pairs(p) {
        var out = [];
        function add(o) {
            if (o && o.tenantId && o.schoolId) out.push([o.tenantId, o.schoolId]);
        }
        add(p);
        (p.affiliations || []).forEach(function (a) {
            if (a && !a.locked && !a.suspended) add(a);
        });
        return out;
    }
    async function contracted(p) {
        for (var i = 0; i < pairs(p).length; i++) {
            var t = pairs(p)[i][0], s = pairs(p)[i][1];
            var td = await db.collection('tenants').doc(t).get();
            if (!td.exists || td.data().gakucodeContract !== true) continue;
            var sd = await db.collection('schools').doc(s).get();
            if (sd.exists && sd.data().gakucodeEnabled === true) return true;
        }
        return false;
    }
    async function openGakuCode() {
        var tab = window.open('about:blank', '_blank');
        try {
            var idToken = await currentUser.getIdToken();
            var res = await fetch(LAUNCH_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'gakucodeLaunch', idToken: idToken })
            });
            var data = await res.json().catch(function () { return null; });
            if (!data || !data.ok || !data.launchToken) {
                throw new Error(data && data.reason === 'no_contract'
                    ? 'GakuCodeの契約が有効ではありません。学校の管理者に確認してください。'
                    : 'GakuCodeを開けませんでした。時間をおいて再度お試しください。');
            }
            var url = GAKUCODE_URL + '#launch=' + encodeURIComponent(data.launchToken);
            if (tab) tab.location.href = url; else window.open(url, '_blank', 'noopener');
        } catch (e) {
            if (tab) tab.close();
            alert(e && e.message ? e.message : 'GakuCodeを開けませんでした。');
        }
    }
    function init() {
        var nav = document.getElementById('nav-gakucode');
        if (!nav) return;
        var tries = 0;
        var timer = setInterval(async function () {
            var p = profile();
            if (!p) { if (++tries > 60) clearInterval(timer); return; }
            clearInterval(timer);
            try {
                if (await contracted(p)) {
                    nav.classList.remove('hidden');
                    nav.classList.add('flex');
                    nav.addEventListener('click', openGakuCode);
                }
            } catch (e) { /* 判定失敗時は導線を出さない（fail-safe） */ }
        }, 1000);
    }
    if (document.readyState === 'loading')
        document.addEventListener('DOMContentLoaded', init);
    else init();
})();
