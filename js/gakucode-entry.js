(function () {
    'use strict';
    var WORKER_URL = 'https://gakuboard-tenant-key.gakuboard.workers.dev';
    var GAKUCODE_URL = 'https://gakucode.gakuboard.f5.si/';

    function authUser() {
        var u = null;
        try {
            if (typeof currentUser !== 'undefined' && currentUser) u = currentUser;
        } catch (e) { }
        if (!u) u = (window.auth && window.auth.currentUser) || null;
        return (u && typeof u.getIdToken === 'function') ? u : null;
    }
    async function callWorker(action) {
        var idToken = await authUser().getIdToken();
        var res = await fetch(WORKER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: action, idToken: idToken })
        });
        return res.json().catch(function () { return null; });
    }
    async function openGakuCode() {
        var tab = window.open('about:blank', '_blank');
        if (tab) { try { tab.opener = null; } catch (e) { } }
        try {
            var data = await callWorker('gakucodeLaunch');
            if (!data || !data.ok || !data.launchToken) {
                var reason = data && data.reason ? data.reason : 'network';
                throw new Error(reason === 'no_contract'
                    ? 'GakuCodeの契約が有効ではありません。学校の管理者に確認してください。'
                    : 'GakuCodeを開けませんでした。時間をおいて再度お試しください。（' + reason + '）');
            }
            var url = GAKUCODE_URL + '#launch=' + encodeURIComponent(data.launchToken);
            if (tab) tab.location.href = url; else window.open(url, '_blank', 'noopener,noreferrer');
        } catch (e) {
            if (tab) tab.close();
            alert(e && e.message ? e.message : 'GakuCodeを開けませんでした。');
        }
    }
    function init() {
        var nav = document.getElementById('nav-gakucode');
        if (!nav) return;
        nav.addEventListener('click', openGakuCode);
        var shown = false, busy = false, attempt = 0, lastCheck = 0, authWaits = 0;
        var delays = [0, 3000, 8000, 20000, 45000];
        async function check() {
            if (busy) return;
            if (!authUser()) {
                if (++authWaits <= 150) setTimeout(check, 2000);
                return;
            }
            busy = true;
            lastCheck = Date.now();
            try {
                var data = await callWorker('gakucodeStatus');
                if (data && data.ok) {
                    shown = data.contracted === true;
                    nav.classList.toggle('hidden', !shown);
                    nav.classList.toggle('flex', shown);
                    var wrap = document.getElementById('gakucode-app-wrap');
                    if (wrap) { wrap.classList.toggle('hidden', !shown); wrap.classList.toggle('grid', shown); }
                    document.querySelectorAll('#app-grid-school .gb-empty, #portal-list-shared .gb-empty').forEach(function (el) {
                        el.style.display = shown ? 'none' : '';
                    });
                    attempt = delays.length;
                }
            } catch (e) {
                console.warn('GakuCode入口の契約判定に失敗:', e);
            } finally {
                busy = false;
                schedule();
            }
        }
        function schedule() {
            var delay = attempt < delays.length ? delays[attempt++] : 5 * 60 * 1000;
            setTimeout(check, delay);
        }
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden && !shown && Date.now() - lastCheck > 30000) check();
        });
        check();
    }
    if (document.readyState === 'loading')
        document.addEventListener('DOMContentLoaded', init);
    else init();
})();
