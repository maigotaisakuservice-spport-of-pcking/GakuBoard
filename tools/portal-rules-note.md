# Firestore ルール v3.3 公開メモ（2026-12-06）

## 変更点（v3.2 → v3.3、3箇所のみ。書き込みはすべて変更なし）
1. `match /portal_links/{linkId}` の read を
   `allow read: if isSuperAdmin() || docTenantIsMine() || docSchoolIsMine();` に変更。
   （テナント共通リンクは文書に schoolId が無いため、旧 read では先生・生徒・学校管理者から読めなかった）
2. トップレベルの `match /activities/{activityId}` の read の先頭に `resource == null ||` を追加。
   （画面共有の文書は誰かが共有を始めるまで存在せず、存在しない文書の get は拒否されていたため
   生徒側が常時「読み込みエラー」になっていた。存在しない文書に漏れるデータは無い）
3. `match /daily_records/{recordId}` の read に `(hasRole('tenant_admin') && docTenantIsMine())` を追加。
   （ユーザー削除時の記録掃除で権限エラーが出ていたため。tenantId の無い過去の記録は従来どおり読めない）

## 公開前 Playground チェックリスト
対象テナントは動作確認テナント 0D1Q2KbetD52xSU8qGyE。UID は Authentication で確認すること。

### ポータル（portal_links/{任意ID}）
1. 同テナント teacher の読取（tenantId 一致・schoolId 無しの文書データ）→ 許可
2. 同テナント student の読取（同上）→ 許可
3. 同テナント school_admin の読取（同上）→ 許可
4. 他テナント teacher の読取（tenantId 不一致）→ 拒否
5. 未ログインの読取 → 拒否
6. teacher の portal_links 書き込み（create）→ 拒否（登録は管理者のみ、変更なし）
7. tenant_admin の書き込み（create / delete）→ 許可（変更なし）

### 画面共有（activities/screenshare_{classId}）
8. 同校の生徒による存在しない文書の get → 許可
9. 同校の生徒による存在する文書の get → 許可
10. 他校の生徒による存在する文書の get → 拒否
11. 未ログインの get → 拒否
12. 生徒による create → 拒否（変更なし）

### 健康記録（daily_records/{recordId}）
13. tenant_admin による同テナント記録（tenantId 付き文書）の get → 許可
14. 他テナント記録の get → 拒否
15. tenant_admin による同テナント記録（tenantId 付き文書）の delete → 許可
16. 生徒本人による自分の記録の read → 許可（回帰）
17. 他校の先生による他校記録の read → 拒否（回帰）

### 回帰（v3.1 / v3.2 の維持）
18. tenant_admin の tenants 文書で aiSettings.usageEnabled トグル → 許可、
    aiSettings.contractEnabled 変更 → 拒否（v3.1 F-1 修正の維持）
19. 同テナント teacher の private_config/ai read → 許可（v3.2 の維持）
20. super_admin の private_config/ai write（apiKey を含む）→ 拒否（v3.2 の維持）

全ケースが期待通りなら公開する。1件でも外れたら公開せず、失敗したケースを報告すること。
公開は GitHub の firestore.rules 全文ではなく、公開中のルールに対する差分（上記3箇所＋ v3.3 コメント）
だけを反映すればよい。公開後にルール画面のバージョン履歴で「今日・現在」が追加されたことを確認する。
