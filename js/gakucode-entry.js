// GakuCode 入口（別サービス https://gakucode.gakuboard.f5.si/）
// 契約（tenants.gakucodeContract + schools.gakucodeEnabled）が有効な
// 学校でのみ、先生・生徒ダッシュボードのナビに表示する。判定は
// tenant-key Worker の gakucodeStatus（SA照合）に一本化する:
// クライアントの Firestore 直読はルール（トップレベル tenantId 必須）
// やプロフィール形状（affiliations のみ等）で先生だけ表示されない
// ことがあり、launch 発行可否とも食い違うため。
// クリック時は同 Worker の gakucodeLaunch で起動トークン（uid束縛・
// 5分）を取得し #launch=<token> 付きで別タブを開く。直接アクセスは
// token-exchange 側で起動トークン必須のため通らない。
(function () {
    'use strict';
    var WORKER_URL = 'https://gakuboard-tenant-key.gakuboard.workers.dev';
    var GAKUCODE_URL = 'https://gakucode.gakuboard.f5.si/';

    function authUser() {
        var u = null;
        try {
            if (typeof currentUser !== 'undefined' && currentUser) u = currentUser;
        } catch (e) { /* fall through */ }
        if (!u) u = (window.auth && window.auth.currentUser) || null;
        // 生徒プレビュー（getIdToken の無いモック）では出さない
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
        try {
            var data = await callWorker('gakucodeLaunch');
            if (!data || !data.ok || !data.launchToken) {
                var reason = data && data.reason ? data.reason : 'network';
                throw new Error(reason === 'no_contract'
                    ? 'GakuCodeの契約が有効ではありません。学校の管理者に確認してください。'
                    : 'GakuCodeを開けませんでした。時間をおいて再度お試しください。（' + reason + '）');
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
        nav.addEventListener('click', openGakuCode);
        var shown = false, busy = false, attempt = 0, lastCheck = 0, authWaits = 0;
        // 初期化待ち・契約ON直後を拾う再試行間隔。その後は5分間隔で
        // 契約ON/OFFの切替にも追従する（Worker側 uid上限30/分に対し十分低頻度）
        var delays = [0, 3000, 8000, 20000, 45000];
        async function check() {
            if (busy) return;
            if (!authUser()) {
                // 認証初期化待ちは再試行枠を消費せず2秒間隔で待つ（最大約5分）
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
                    attempt = delays.length; // 以後は低頻度チェックのみ
                }
            } catch (e) {
                // 判定失敗時は現状維持（初回は非表示のまま再試行）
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
        // タブに戻った時に契約ON直後を早く拾う（30秒に1回まで）
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden && !shown && Date.now() - lastCheck > 30000) check();
        });
        check();
    }
    if (document.readyState === 'loading')
        document.addEventListener('DOMContentLoaded', init);
    else init();
})();
