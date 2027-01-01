#!/usr/bin/env python3
# インラインのスクリプト／スタイルを変更したら再実行し、ハッシュを更新する。
import re, glob, hashlib, base64, os, sys

ROOT = os.path.expanduser('~/workspace/gakuboard-impl')
os.chdir(ROOT)
VER = '20270102a'

FIREBASE_CONNECT = ("https://firestore.googleapis.com wss://firestore.googleapis.com "
    "https://identitytoolkit.googleapis.com https://securetoken.googleapis.com "
    "https://www.googleapis.com https://script.google.com https://script.googleusercontent.com "
    "https://gakuboard-support-ticket.gakuboard.workers.dev "
    "https://gakuboard-admin-password.gakuboard.workers.dev "
    "https://gakuboard-tenant-key.gakuboard.workers.dev "
    "https://gakuboard-lockout.gakuboard.workers.dev")
AUTH_FRAME = "https://gakuboard.firebaseapp.com https://accounts.google.com"
CDNJS = "https://cdnjs.cloudflare.com"
GSTATIC = "https://www.gstatic.com https://apis.google.com"
UNPKG = "https://unpkg.com"
PEER_CONNECT = "https://0.peerjs.com wss://0.peerjs.com"
AI_CONNECT = ""

EXTRA = {
 'login.html': dict(script="https://js.hcaptcha.com https://*.hcaptcha.com",
                    connect="https://*.hcaptcha.com",
                    frame="https://*.hcaptcha.com",
                    style="https://*.hcaptcha.com"),
 'meeting.html': dict(script=UNPKG, connect=PEER_CONNECT),
 'screenshare.html': dict(script=UNPKG, connect=PEER_CONNECT),
 'whiteboard.html': dict(script=UNPKG, connect=PEER_CONNECT + " https:"),
 'school-admin.html': dict(connect=AI_CONNECT, img="https:"),
 'tenant-admin.html': dict(connect=AI_CONNECT, img="https:"),
 'student-dashboard.html': dict(connect="https://gakuboard-tenant-key.gakuboard.workers.dev", img="https:"),
 'teacher-dashboard.html': dict(connect="https://gakuboard-tenant-key.gakuboard.workers.dev", img="https:"),
 'demo/screenshare.html': dict(script=UNPKG, connect=PEER_CONNECT),
 'demo/whiteboard.html': dict(script=UNPKG, connect=PEER_CONNECT),
}
KEY_ISSUE_PAGES = {'super-admin.html','tenant-admin.html','school-admin.html','quiz.html','cbt/index.html'}

def hashes(s, tag):
    out = []
    for m in re.finditer(r'<%s(?![^>]*\bsrc=)[^>]*>(.*?)</%s>' % (tag, tag), s, re.S):
        body = m.group(1).replace('\r\n', '\n').replace('\r', '\n')
        h = base64.b64encode(hashlib.sha256(body.encode('utf-8')).digest()).decode()
        out.append("'sha256-%s'" % h)
    return sorted(set(out))

def build_csp(path, s):
    extra = EXTRA.get(path, {})
    is_static = path in ('index.html', '404.html') or path.startswith('site/')
    is_demo = path.startswith('demo/')
    is_qa = path == 'qa.html'
    firebase = not (is_static or is_demo or is_qa)
    cdnjs = not is_static
    script_hosts = []
    if firebase: script_hosts.append(GSTATIC)
    if extra.get('script'): script_hosts.append(extra['script'])
    style_hosts = ([CDNJS] if cdnjs else []) + ([extra['style']] if extra.get('style') else [])
    script_hashes = hashes(s, 'script')
    style_hashes = hashes(s, 'style')
    connect = ["'self'"]
    if firebase: connect.append(FIREBASE_CONNECT)
    if extra.get('connect'): connect.append(extra['connect'])
    frame = []
    if firebase: frame.append(AUTH_FRAME)
    if extra.get('frame'): frame.append(extra['frame'])
    img = ["'self'", 'data:', 'blob:'] + ([extra['img']] if extra.get('img') else [])
    font = ["'self'"] + ([CDNJS] if cdnjs else []) + ['data:']
    d = []
    d.append("default-src 'none'")
    d.append("script-src 'self' " + ' '.join(script_hosts + ["'unsafe-inline'"]))
    d.append("script-src-elem 'self' " + ' '.join(script_hosts + script_hashes))
    # インラインのイベント属性は全ページで廃止済み（data-gb-<イベント> 委譲、js/escape.js）。
    # 属性経由のスクリプト実行は全ページで禁止する。
    d.append("script-src-attr 'none'")
    d.append("style-src 'self' " + ' '.join(style_hosts + ["'unsafe-inline'"]))
    d.append("style-src-elem 'self' " + ' '.join(style_hosts + style_hashes))
    # インラインのスタイル属性は全ページで廃止済み（クラス化／CSSOM）。
    d.append("style-src-attr 'none'")
    d.append("font-src " + ' '.join(font))
    d.append("img-src " + ' '.join(img))
    d.append("media-src 'self' data: blob:")
    d.append("connect-src " + ' '.join(connect))
    d.append("frame-src " + (' '.join(frame) if frame else "'none'"))
    d.append("worker-src 'self' blob:")
    d.append("manifest-src 'self'")
    d.append("object-src 'none'")
    d.append("base-uri 'self'")
    d.append("form-action 'self'")
    return '; '.join(x.strip() for x in d)

COMMENT = ""

for path in sorted(glob.glob('**/*.html', recursive=True)):
    s = open(path, encoding='utf-8').read()
    if 'Content-Security-Policy' not in s:
        print(path, 'no CSP meta, skipped'); continue
    orig = s
    prefix = '../' if '/' in path else ''
    if 'frame-guard.js' not in s:
        tag = '<script src="%sjs/frame-guard.js?v=%s"></script>' % (prefix, VER)
        s, n = re.subn(r'(<meta http-equiv="Content-Security-Policy"[^>]*>)',
                       r'\1' + tag, s, count=1)
        assert n == 1, path
    if path in KEY_ISSUE_PAGES and 'key-issue.js' not in s:
        tag = '<script src="%sjs/key-issue.js?v=%s"></script>' % (prefix, VER)
        assert '</body>' in s, path
        s = s.replace('</body>', tag + '</body>', 1)
    if path == 'cbt/index.html':
        if s != orig:
            open(path, 'w', encoding='utf-8').write(s)
            print(path, 'scripts inserted, CSP kept')
        continue
    csp = build_csp(path, s)
    s2, n = re.subn(r'<meta http-equiv="Content-Security-Policy" content="[^"]*">',
                    '<meta http-equiv="Content-Security-Policy" content="%s">' % csp, s, count=1)
    assert n == 1, path
    s = s2
    if COMMENT not in s:
        s = s.replace('<meta http-equiv="Content-Security-Policy"',
                      COMMENT + '<meta http-equiv="Content-Security-Policy"', 1)
    if s != orig:
        open(path, 'w', encoding='utf-8').write(s)
    print(path, 'csp bytes', len(csp))
