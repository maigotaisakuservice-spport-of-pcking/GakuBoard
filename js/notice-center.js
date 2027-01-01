(function () {
    'use strict';

    var STORE_KEY = 'gb-notices:' + location.pathname;
    var MAX_ITEMS = 50;
    var items = load();
    var panel = null;
    var panelOpen = false;
    var detailId = null;
    var lastFocus = null;

    function load() {
        try {
            var raw = sessionStorage.getItem(STORE_KEY);
            var parsed = raw ? JSON.parse(raw) : [];
            return Array.isArray(parsed) ? parsed.slice(0, MAX_ITEMS) : [];
        } catch (e) { return []; }
    }
    function save() {
        try { sessionStorage.setItem(STORE_KEY, JSON.stringify(items.slice(0, MAX_ITEMS))); } catch (e) { }
    }
    function parseCount(text) {
        var m = String(text || '').replace(/,/g, '').match(/\d+/);
        return m ? parseInt(m[0], 10) : 0;
    }
    function firstLine(text, limit) {
        var line = String(text || '').split('\n')[0].trim();
        return line.length > limit ? line.slice(0, limit) + '…' : line;
    }
    function fmtTime(ts) {
        try { return new Date(ts).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); }
        catch (e) { return ''; }
    }

    var ATTENTION_SOURCES = [
        { id: 'incident-open-count', kind: '要確認', title: '緊急ロックアウトの要確認案件',
          body: '非常停止の申請・案件が判断待ちです。「要対応」画面で解除・暗号化・復元・却下を判断してください。',
          jump: function () { if (window.switchSuperTab) window.switchSuperTab('attention'); } },
        { id: 'support-ticket-open-count', kind: 'サポート', title: 'サポートチケットの未対応',
          body: 'テナント管理者・学校管理者からの問い合わせが未対応です。「要対応」画面のサポートチケットで内容を確認してください。',
          jump: function () { if (window.switchSuperTab) window.switchSuperTab('attention'); } },
        { id: 'gb-alert-badge', kind: '要確認', title: '要確認の生徒',
          body: '体調不良の報告や先生からの通知など、確認・対応すべき生徒がいます。「要確認」画面で対応してください。',
          jump: function () { if (window.switchTab) window.switchTab('alerts'); } }
    ];

    function attentionItems() {
        var out = [];
        ATTENTION_SOURCES.forEach(function (src) {
            var el = document.getElementById(src.id);
            if (!el) return;
            var n = parseCount(el.textContent);
            if (n > 0) out.push({ id: 'attn:' + src.id, kind: src.kind, title: src.title + '（' + n + '件）', body: src.body, ts: Date.now(), read: false, attention: true, jump: src.jump, count: n });
        });
        var urgent = document.getElementById('urgent-banner');
        if (urgent && !urgent.classList.contains('hidden') && urgent.textContent.trim()) {
            var countMatch = urgent.textContent.match(/未確認\s*(\d+)\s*件/);
            out.push({ id: 'attn:urgent', kind: '緊急連絡', title: '未確認の緊急連絡', body: firstLine(urgent.textContent.trim().replace(/\s+/g, ' '), 300), ts: Date.now(), read: false, attention: true, count: countMatch ? parseInt(countMatch[1], 10) : 1,
                jump: function () {
                    urgent.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    var confirmBtn = urgent.querySelector('button');
                    if (confirmBtn) setTimeout(function () { confirmBtn.focus(); }, 350);
                } });
        }
        return out;
    }
    function unreadCount() {
        var attn = attentionItems().reduce(function (s, i) { return s + (i.count || 1); }, 0);
        return attn + items.filter(function (i) { return !i.read; }).length;
    }

    function addNotice(opts) {
        var o = opts || {};
        var body = String(o.body || o.message || '').trim();
        if (!body && !o.title) return null;
        var item = {
            id: 'n' + Date.now().toString(36) + Array.from(crypto.getRandomValues(new Uint8Array(6)), function (b) { return b.toString(16).padStart(2, '0'); }).join(''),
            kind: String(o.kind || 'お知らせ'),
            title: String(o.title || firstLine(body, 60)),
            body: body,
            ts: Date.now(),
            read: false
        };
        items.unshift(item);
        items = items.slice(0, MAX_ITEMS);
        save();
        syncBadges(true);
        if (panelOpen && !detailId) renderList();
        return item;
    }

    function el(tag, style, text) {
        var e = document.createElement(tag);
        if (style) e.style.cssText = style;
        if (text != null) e.textContent = text;
        return e;
    }

    function syncBadges(pulse) {
        var n = unreadCount();
        var hasUrgent = attentionItems().some(function (i) { return i.kind === '緊急連絡'; });
        document.querySelectorAll('.gb-notice-badge').forEach(function (b) {
            b.textContent = n > 0 ? (n > 99 ? '99+' : String(n)) : '';
            b.style.display = n > 0 ? 'inline-block' : 'none';
        });
        document.querySelectorAll('.gb-notice-bell').forEach(function (b) {
            b.setAttribute('aria-label', n > 0
                ? 'お知らせ（未読' + n + '件' + (hasUrgent ? '、未確認の緊急連絡があります' : '') + '）'
                : 'お知らせ');
            if (pulse && n > 0) {
                b.style.transform = 'scale(1.15)';
                setTimeout(function () { b.style.transform = ''; }, 180);
            }
        });
    }

    function ensurePanel() {
        if (panel && document.body.contains(panel)) return panel;
        panel = el('div', 'position:fixed;top:4.25rem;right:1rem;z-index:10001;width:min(24rem,calc(100vw - 2rem));max-height:min(70vh,36rem);display:none;flex-direction:column;background:#fff;color:#1f2937;border:1px solid #d1d5db;border-radius:0.75rem;box-shadow:0 20px 40px rgba(0,0,0,0.25);overflow:hidden;font-size:0.875rem;');
        panel.id = 'gb-notice-panel';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', 'お知らせ一覧');
        document.body.appendChild(panel);
        return panel;
    }

    function panelHeader(title, showBack) {
        var head = el('div', 'display:flex;align-items:center;gap:0.5rem;padding:0.75rem 1rem;border-bottom:1px solid #e5e7eb;background:#f9fafb;flex:none;');
        if (showBack) {
            var back = el('button', 'border:0;background:transparent;cursor:pointer;font-size:0.875rem;font-weight:bold;color:#1d4ed8;padding:0.25rem;', '← 一覧');
            back.type = 'button';
            back.addEventListener('click', function () { detailId = null; renderList(); });
            head.appendChild(back);
        }
        var h = el('span', 'font-weight:bold;font-size:1rem;flex:1;overflow-wrap:anywhere;', title);
        h.tabIndex = -1;
        h.className = 'gb-notice-heading';
        head.appendChild(h);
        var close = el('button', 'border:0;background:transparent;cursor:pointer;font-size:1.125rem;line-height:1;color:#6b7280;padding:0.25rem;min-width:2rem;min-height:2rem;', '×');
        close.type = 'button';
        close.setAttribute('aria-label', 'お知らせを閉じる');
        close.addEventListener('click', closePanel);
        head.appendChild(close);
        return head;
    }

    function kindBadge(kind) {
        var urgent = kind === '緊急連絡' || kind === '要確認';
        return el('span', 'flex:none;font-size:0.6875rem;font-weight:bold;padding:0.125rem 0.5rem;border-radius:9999px;color:#fff;background:' + (urgent ? '#dc2626' : '#2563eb') + ';', kind);
    }

    function renderList() {
        var p = ensurePanel();
        p.innerHTML = '';
        p.appendChild(panelHeader('お知らせ', false));
        var list = el('div', 'overflow-y:auto;flex:1;');
        var all = attentionItems().concat(items);
        if (!all.length) {
            list.appendChild(el('p', 'padding:1.5rem 1rem;color:#6b7280;text-align:center;', 'お知らせはありません'));
        }
        all.forEach(function (item) {
            var row = el('button', 'display:flex;gap:0.625rem;align-items:flex-start;width:100%;text-align:left;border:0;border-bottom:1px solid #f3f4f6;background:' + (item.read ? '#fff' : '#eff6ff') + ';cursor:pointer;padding:0.75rem 1rem;');
            row.type = 'button';
            row.setAttribute('aria-label', item.kind + ': ' + item.title + (item.read ? '' : '（未読）'));
            row.appendChild(kindBadge(item.kind));
            var main = el('span', 'flex:1;min-width:0;');
            main.appendChild(el('span', 'display:block;font-weight:' + (item.read ? 'normal' : 'bold') + ';overflow-wrap:anywhere;', item.title));
            var preview = firstLine(item.body, 80);
            if (preview && preview !== item.title) main.appendChild(el('span', 'display:block;color:#6b7280;font-size:0.8125rem;margin-top:0.125rem;overflow-wrap:anywhere;', preview));
            if (!item.attention) main.appendChild(el('span', 'display:block;color:#9ca3af;font-size:0.75rem;margin-top:0.25rem;', fmtTime(item.ts)));
            row.appendChild(main);
            if (!item.read) row.appendChild(el('span', 'flex:none;width:0.5rem;height:0.5rem;border-radius:9999px;background:#2563eb;margin-top:0.375rem;'));
            row.addEventListener('click', function () { renderDetail(item.id); });
            list.appendChild(row);
        });
        p.appendChild(list);
        var foot = el('div', 'display:flex;gap:0.5rem;padding:0.625rem 1rem;border-top:1px solid #e5e7eb;flex:none;');
        var readAll = el('button', 'flex:1;border:1px solid #d1d5db;background:#fff;border-radius:0.5rem;padding:0.5rem;cursor:pointer;font-weight:bold;', 'すべて既読にする');
        readAll.type = 'button';
        readAll.addEventListener('click', function () {
            items.forEach(function (i) { i.read = true; });
            save(); syncBadges(false); renderList();
        });
        var clear = el('button', 'flex:1;border:1px solid #d1d5db;background:#fff;border-radius:0.5rem;padding:0.5rem;cursor:pointer;color:#6b7280;', '履歴を消す');
        clear.type = 'button';
        clear.addEventListener('click', function () {
            items = []; save(); syncBadges(false); renderList();
        });
        foot.appendChild(readAll);
        foot.appendChild(clear);
        p.appendChild(foot);
    }

    function findItem(id) {
        var attn = attentionItems();
        for (var i = 0; i < attn.length; i++) if (attn[i].id === id) return attn[i];
        for (var j = 0; j < items.length; j++) if (items[j].id === id) return items[j];
        return null;
    }

    function renderDetail(id) {
        var item = findItem(id);
        if (!item) { detailId = null; renderList(); return; }
        detailId = id;
        if (!item.attention && !item.read) { item.read = true; save(); syncBadges(false); }
        var p = ensurePanel();
        p.innerHTML = '';
        p.appendChild(panelHeader(item.title, true));
        var body = el('div', 'overflow-y:auto;flex:1;padding:1rem;');
        var meta = el('div', 'display:flex;align-items:center;gap:0.5rem;margin-bottom:0.75rem;');
        meta.appendChild(kindBadge(item.kind));
        if (!item.attention) meta.appendChild(el('span', 'color:#9ca3af;font-size:0.75rem;', fmtTime(item.ts)));
        body.appendChild(meta);
        body.appendChild(el('p', 'white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.7;margin:0;', item.body || item.title));
        if (item.attention && item.jump) {
            var go = el('button', 'display:block;width:100%;margin-top:1rem;border:0;background:#2563eb;color:#fff;border-radius:0.5rem;padding:0.625rem;cursor:pointer;font-weight:bold;', '画面で開く');
            go.type = 'button';
            go.addEventListener('click', function () { closePanel(); item.jump(); });
            body.appendChild(go);
        }
        p.appendChild(body);
        var heading = p.querySelector('.gb-notice-heading');
        if (heading) heading.focus();
    }

    function openPanel() {
        ensurePanel();
        panelOpen = true;
        detailId = null;
        renderList();
        panel.style.display = 'flex';
        document.querySelectorAll('.gb-notice-bell').forEach(function (b) { b.setAttribute('aria-expanded', 'true'); });
        var heading = panel.querySelector('.gb-notice-heading');
        if (heading) heading.focus();
    }
    function closePanel() {
        panelOpen = false;
        detailId = null;
        if (panel) panel.style.display = 'none';
        document.querySelectorAll('.gb-notice-bell').forEach(function (b) { b.setAttribute('aria-expanded', 'false'); });
        if (lastFocus && document.body.contains(lastFocus)) lastFocus.focus();
    }
    function togglePanel(btn) {
        if (panelOpen) { closePanel(); return; }
        lastFocus = btn || document.activeElement;
        openPanel();
    }

    function makeBell() {
        var btn = el('button', 'position:relative;border:0;background:transparent;color:inherit;cursor:pointer;font-size:1.125rem;line-height:1;padding:0.5rem;min-width:2.5rem;min-height:2.5rem;border-radius:9999px;transition:transform 0.15s;');
        btn.type = 'button';
        btn.className = 'gb-notice-bell';
        btn.setAttribute('aria-haspopup', 'dialog');
        btn.setAttribute('aria-controls', 'gb-notice-panel');
        btn.setAttribute('aria-expanded', 'false');
        btn.setAttribute('aria-label', 'お知らせ');
        btn.title = 'お知らせ';
        var icon = el('i');
        icon.className = 'fa-solid fa-bell';
        icon.setAttribute('aria-hidden', 'true');
        btn.appendChild(icon);
        var badge = el('span', 'position:absolute;top:0;right:0;min-width:1.125rem;text-align:center;background:#dc2626;color:#fff;border-radius:9999px;font-size:0.625rem;font-weight:bold;padding:0.0625rem 0.25rem;display:none;');
        badge.className = 'gb-notice-badge';
        badge.setAttribute('aria-hidden', 'true');
        btn.appendChild(badge);
        btn.addEventListener('click', function (e) { e.stopPropagation(); togglePanel(btn); });
        return btn;
    }

    function mountBells() {
        var headers = document.querySelectorAll('.gb-header');
        var mounted = 0;
        headers.forEach(function (header) {
            if (header.querySelector('.gb-notice-bell')) { mounted++; return; }
            var bell = makeBell();
            var logout = null;
            header.querySelectorAll('button').forEach(function (b) {
                if (!logout && b.textContent.indexOf('ログアウト') !== -1) logout = b;
            });
            var nameMenu = header.querySelector('.gb-name-menu');
            if (nameMenu) header.insertBefore(bell, nameMenu);
            else if (logout && logout.parentNode) logout.parentNode.insertBefore(bell, logout);
            else header.appendChild(bell);
            mounted++;
        });
        if (!mounted && document.body && !document.querySelector('.gb-notice-bell')) {
            var bell = makeBell();
            bell.style.cssText = bell.style.cssText + 'position:fixed;top:0.75rem;right:0.75rem;z-index:10000;background:#1f2937;color:#fff;box-shadow:0 4px 12px rgba(0,0,0,0.25);';
            document.body.appendChild(bell);
        }
        syncBadges(false);
    }

    var watched = {};
    function watchAttention() {
        ATTENTION_SOURCES.forEach(function (src) {
            var target = document.getElementById(src.id);
            if (target && !watched[src.id]) {
                watched[src.id] = true;
                new MutationObserver(function () { syncBadges(false); if (panelOpen && !detailId) renderList(); })
                    .observe(target, { childList: true, characterData: true, subtree: true });
            }
        });
        var urgent = document.getElementById('urgent-banner');
        if (urgent && !watched.urgent) {
            watched.urgent = true;
            new MutationObserver(function () { syncBadges(true); if (panelOpen && !detailId) renderList(); })
                .observe(urgent, { childList: true, attributes: true, attributeFilter: ['class'] });
        }
    }

    function hookToast() {
        var original = window.showToast;
        if (typeof original !== 'function' || original.__gbNoticeHooked) return;
        var hooked = function (message, opts) {
            var o = opts || {};
            addNotice({ kind: o.kind || 'お知らせ', title: o.title, body: message });
            if (o.toast === true || o.urgent === true) original(message, o);
        };
        hooked.__gbNoticeHooked = true;
        window.showToast = hooked;
        window.gbToast = hooked;
    }

    document.addEventListener('click', function (e) {
        if (panelOpen && panel && !panel.contains(e.target)) closePanel();
    });
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && panelOpen) closePanel();
    });

    window.gbNotice = {
        add: addNotice,
        open: function () { lastFocus = document.activeElement; openPanel(); },
        close: closePanel,
        unread: unreadCount,
        _parseCount: parseCount,
        _firstLine: firstLine
    };

    function init() {
        hookToast();
        mountBells();
        watchAttention();
        setTimeout(function () { mountBells(); watchAttention(); syncBadges(false); }, 1500);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
