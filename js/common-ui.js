/* js/common-ui.js — フォーム・リンクの共通補助 (2026-12-21 UX修正第3波 担当I)
 *
 * 全主要ページで読み込む。やることは3つだけ (UIを散らかさない範囲):
 *  1. 必須表示: required / data-gb-required の欄のラベルに「（必須）」を付ける
 *  2. 文字数カウンタ: maxlength のある文字入力欄の直下に「現在 / 上限」を小さく出す
 *     (パスワード欄は長さが見えてしまうため出さない)
 *  3. 欄直下エラー: window.gbFieldError(欄, 文) で該当欄の直下に赤字を出し、
 *     入力を直し始めると自動で消える。必須欄を空のまま離れた場合も直下に出す。
 *  4. 新しいタブで開くリンク (target="_blank") に小さな ↗ と title を付ける
 *
 * 動的に追加される欄・リンク (モーダル・行追加など) にも効くよう
 * MutationObserver で監視する。個別に止めたい欄は data-gb-no-count /
 * data-gb-no-required を付ける。
 */
(function () {
    'use strict';

    var TEXT_TYPES = { text: 1, search: 1, email: 1, url: 1, tel: 1, '': 1 };

    function isTextField(el) {
        if (!el || el.nodeType !== 1) return false;
        if (el.tagName === 'TEXTAREA') return true;
        if (el.tagName !== 'INPUT') return false;
        return !!TEXT_TYPES[(el.getAttribute('type') || '').toLowerCase()];
    }

    function isRequiredField(el) {
        return el.hasAttribute('required') || el.hasAttribute('data-gb-required');
    }

    // 欄に対応するラベルを探す (for= / 包んでいる label / 直前の label)
    function findLabel(el) {
        if (el.id) {
            var byFor = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
            if (byFor) return byFor;
        }
        var wrap = el.closest ? el.closest('label') : null;
        if (wrap) return wrap;
        var prev = el.previousElementSibling;
        while (prev) {
            if (prev.tagName === 'LABEL') return prev;
            // ラベルと欄の間に注意書き等が挟まる場合は1つだけ遡る
            if (prev.querySelector && prev.querySelector('input,select,textarea')) break;
            prev = prev.previousElementSibling;
            break;
        }
        return null;
    }

    function markRequired(el) {
        if (!isRequiredField(el) || el.hasAttribute('data-gb-no-required')) return;
        el.setAttribute('aria-required', 'true');
        var label = findLabel(el);
        if (!label || label.querySelector('.gb-required')) return;
        if (/必須/.test(label.textContent)) return;
        var mark = document.createElement('span');
        mark.className = 'gb-required';
        mark.textContent = '（必須）';
        label.appendChild(mark);
    }

    function updateCounter(el) {
        var counter = el._gbCounter;
        if (!counter) return;
        var max = el.maxLength;
        var len = (el.value || '').length;
        counter.textContent = len + ' / ' + max;
        counter.classList.toggle('gb-char-count-full', len >= max);
    }

    function addCounter(el) {
        if (!isTextField(el) || el.hasAttribute('data-gb-no-count')) return;
        if (!el.maxLength || el.maxLength < 0) return;
        if (el._gbCounter) { updateCounter(el); return; }
        var counter = document.createElement('span');
        counter.className = 'gb-char-count';
        counter.setAttribute('aria-hidden', 'true');
        el._gbCounter = counter;
        if (el.parentNode) el.parentNode.insertBefore(counter, el.nextSibling);
        el.addEventListener('input', function () { updateCounter(el); });
        updateCounter(el);
    }

    // --- 欄直下エラー ---
    function resolveField(field) {
        if (typeof field === 'string') return document.getElementById(field);
        return field || null;
    }

    function gbFieldError(field, message, opts) {
        var el = resolveField(field);
        if (!el || !el.parentNode) return false;
        gbClearFieldError(el);
        var err = document.createElement('span');
        err.className = 'gb-field-error';
        err.setAttribute('role', 'alert');
        err.textContent = message;
        // カウンタがある場合はその後ろ (欄の直下の並びを崩さない)
        var anchor = el._gbCounter || el;
        anchor.parentNode.insertBefore(err, anchor.nextSibling);
        el._gbError = err;
        el.setAttribute('aria-invalid', 'true');
        if (!el._gbErrorClearBound) {
            el._gbErrorClearBound = true;
            el.addEventListener('input', function () { gbClearFieldError(el); });
            el.addEventListener('change', function () { gbClearFieldError(el); });
        }
        if (el.focus && !(opts && opts.focus === false)) el.focus();
        return true;
    }

    function gbClearFieldError(field) {
        var el = resolveField(field);
        if (!el) return;
        if (el._gbError && el._gbError.parentNode) el._gbError.parentNode.removeChild(el._gbError);
        el._gbError = null;
        el.removeAttribute('aria-invalid');
    }

    // 必須欄を空のまま離れたら直下に知らせる (最初から赤くはしない)
    function bindRequiredBlur(el) {
        if (!isRequiredField(el) || el._gbBlurBound) return;
        el._gbBlurBound = true;
        el.addEventListener('blur', function () {
            if (!(el.value || '').trim()) {
                // blur 直後の focus 戻しはしない (移動を妨げない)。
                // 何を入力するか分かるよう、ラベル名を添える
                var label = findLabel(el);
                var name = label ? label.textContent.replace(/（必須）/g, '').trim() : '';
                gbFieldError(el, name ? '「' + name + '」を入力してください' : '入力してください', { focus: false });
            }
        });
    }

    function enhanceField(el) {
        markRequired(el);
        addCounter(el);
        bindRequiredBlur(el);
    }

    // --- 新しいタブ表示 ---
    function markNewTab(a) {
        if (!a || a._gbNewTabMarked) return;
        a._gbNewTabMarked = true;
        if (!a.getAttribute('title')) a.setAttribute('title', '新しいタブで開きます');
        if (/新しいタブ/.test(a.textContent || '')) return;
        if (a.querySelector('img')) return;
        var mark = document.createElement('span');
        mark.className = 'gb-newtab';
        mark.setAttribute('aria-hidden', 'true');
        mark.textContent = '↗';
        a.appendChild(mark);
        var label = (a.getAttribute('aria-label') || a.textContent || '').trim();
        if (label && !/新しいタブ/.test(label)) {
            a.setAttribute('aria-label', label + '（新しいタブで開きます）');
        }
    }

    function scan(root) {
        if (!root || root.nodeType !== 1) return;
        if (root.matches && root.matches('input,textarea,select')) enhanceField(root);
        if (root.matches && root.matches('a[target="_blank"]')) markNewTab(root);
        if (root.querySelectorAll) {
            root.querySelectorAll('input,textarea,select').forEach(enhanceField);
            root.querySelectorAll('a[target="_blank"]').forEach(markNewTab);
        }
    }

    function init() {
        scan(document.body);
        if (typeof MutationObserver !== 'undefined' && document.body) {
            var observer = new MutationObserver(function (mutations) {
                mutations.forEach(function (m) {
                    m.addedNodes.forEach(function (node) { scan(node); });
                });
            });
            observer.observe(document.body, { childList: true, subtree: true });
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    window.gbFieldError = gbFieldError;
    window.gbClearFieldError = gbClearFieldError;
})();
