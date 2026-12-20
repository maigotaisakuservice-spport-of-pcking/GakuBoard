# GakuBoard 緊急ロックアウト実行基盤

不正利用時の非常停止（緊急ロックアウト）のうち、GitHub Actions 側の実行基盤です。
申請の受付は GAS、判断画面はスーパー管理者画面「要確認」が担当し、重い処理
（照合・遮断・暗号化・復号）はこのワークフローが実行します。

## 全体の流れ

1. テナント管理者／学校管理者が GAS の申請ページから申請（テナントID＋メール＋理由、
   メールの確認コードで確定）。
2. GAS がこのワークフローを `operation=lock` で起動。
3. ワークフローが「申請者が本当にそのテナント／学校の管理者か」を DB で照合してから
   遮断する。照合失敗・重複申請は何も止めず、`incidents` に `state='rejected'` で
   記録して正常終了する。
4. スーパー管理者が「要確認」で判断し、GAS 経由で `unlock` / `encrypt` / `restore`
   を起動する。

遮断の内容:

- 対象ユーザーの `users/{uid}` に `locked=true` と `lockIncidentId` を一括設定
  （Firestore ルールがこのフラグを見て読み書きを全面拒否する）。
- 招待（`whitelist`）を `incidents/{id}/invitesSnapshot` へ退避してから削除
  （新規アカウント作成の入口を止める）。元の招待文書IDはメールアドレス
  そのものなので、退避文書のIDはその SHA-256 ハッシュにし、元のIDは
  中身の `originalInviteDocId` フィールドに保持する
  （案件記録の文書IDとしてメールアドレスを残さないため）。
- ログインアカウント無効化＋リフレッシュトークン失効。
- `super_admin` は絶対に対象にしない。別案件で遮断中のユーザーは上書きしない。

解除（`unlock`）は上記の逆で、元々無効化されていたアカウントは有効化せず、
招待は `originalInviteDocId` に保持した元のIDで復元し、既に同IDが存在する
場合は上書きしない（`originalInviteDocId` は退避用の付加情報なので除き、
元のフィールドのみ書き戻す）。退避コピーは復元後に削除する。

暗号化（`encrypt`）は個人情報フィールドのみを AES-256-GCM で上書きする
（対象一覧は `lockout.mjs` の `ENCRYPT_TARGETS` 参照。監査ログは証拠保全のため
対象外、所属・役割・ID・時刻などの構造フィールドも対象外）。
鍵は生成直後に GAS の Script Properties へ預け（escrow-store）、ワークフロー側に
残さない。預け入れに失敗したら1件も暗号化せずに中止する。
復号（`restore`）は、スーパー管理者の承認記録がある場合のみ GAS から鍵を受け取る。
受け取れなければ何も変更せずに終了する。

`encrypt` / `restore` は冪等（暗号化済みは再暗号化せず、平文は復号で素通りする）。
途中失敗時は `state='failed'` と進捗（`incidents.progress`）を残すので、
同じ操作を再実行すれば続きから処理できる。再実行時の鍵は GAS から受け取るため、
スーパー管理者の承認が必要になる場合がある（その場合は履歴に記録され、
承認後に再実行する）。

暗号化済みデータが残っている案件は `unlock` できない（暗号文のまま通常利用に
戻さないため）。先に `restore` で復号すること。

## 前提

- 認証は patrol と同じ Workload Identity Federation（鍵ファイルなし）。
  サービスアカウント `gakuboard-patrol@gakuboard.iam.gserviceaccount.com` を
  このリポジトリから借用する。Firestore と Firebase Auth の管理権限が必要
  （patrol が既に使っている範囲。Auth の無効化／有効化／トークン失効を含む）。
- 必要な Actions secrets:
  - `GAS_LOCKOUT_URL`: GAS ウェブアプリの URL
  - `GAS_SHARED_SECRET`: GAS との鍵受け渡し用共有シークレット
    （GAS 側の Script Properties に同じ値を設定する）
- `tools/lockout/package-lock.json` がコミットされていること（`npm ci` に必要）。
  依存を変えたら `tools/lockout` で `npm install` して lockfile を更新する。

## ワークフロー入力

| 入力 | 説明 |
| --- | --- |
| `operation` | `lock` / `unlock` / `encrypt` / `restore`（必須） |
| `incident_id` | 案件ID（`lock` 以外で必須） |
| `tenant_id` | テナントID（`lock` で必須） |
| `school_id` | 学校ID（`scope=school` の `lock` で必須） |
| `scope` | `tenant`（テナント全体）/ `school`（学校単位）（`lock` で必須） |
| `applicant_email` | 申請者メールアドレス（`lock` のみ） |
| `applicant_role` | `tenant_admin` / `school_admin` / `super_admin`（`lock` のみ） |
| `reason` | 申請理由（`lock` のみ） |

申請者の照合ルール:

- `tenant_admin`: 自テナントの遮断が可能。`scope=school` の場合は指定の学校が
  自テナントに属すること。
- `school_admin`: 自校（`scope=school`）のみ。
- `super_admin`: 照合免除（GAS 側で本人確認済みであることが前提）。

## 手動実行での確認手順

GitHub の Actions タブ → `lockout` → Run workflow から手動実行できる。
本番データで試す前に、テスト用テナントで一巡させること。

1. テスト用テナントと管理者・生徒アカウントを用意する。
2. `operation=lock`, `scope=tenant`, `tenant_id`, `applicant_email`（テナント管理者）,
   `applicant_role=tenant_admin`, `reason=動作確認` で実行。
   - 対象ユーザーがログインできなくなり、招待が退避されていることを確認。
   - `incidents` に `state='locked'` の案件ができていることを確認（案件IDを控える）。
3. 存在しない申請者でもう一度 `lock` を実行し、`state='rejected'` で記録され、
   何も止まらないことを確認。
4. `operation=encrypt`, `incident_id` で実行。個人情報フィールドが `enc:v1:` /
   `enc:v1j:` 形式になり、構造フィールドと監査ログが平文のままであることを確認。
5. 承認なしで `operation=restore` を実行し、鍵を受け取れず何も変わらないことを確認。
6. スーパー管理者の承認を記録してから `restore` を再実行し、平文に戻ることを確認。
7. `operation=unlock`, `incident_id` で実行。ログイン・招待が元に戻ることを確認。

暗号モジュール単体の確認はローカルで実行できる（実データには触れない）:

```sh
node tools/lockout/selftest.mjs
```

## Spark 無料枠に関する注意

Firestore Spark プランの上限は概ね読み取り 50,000 件/日、書き込み 20,000 件/日。
`lock` / `unlock` はユーザー数＋招待数の数倍程度で収まるが、`encrypt` / `restore`
は対象文書を全件読み書きするため、大規模テナント（メッセージ履歴が多い学校など）
では1日分の枠を超えて複数日に分かれる可能性がある。

- 遮断自体は `lock` の時点で完了しているため、暗号化が翌日以降にずれても
  漏洩は止まったままである。慌てて有料化する必要はない。
- 枠切れで失敗した場合は `state='failed'` と進捗が残る。翌日（枠リセット後）に
  同じ `encrypt` / `restore` を再実行すれば、処理済み分をスキップして続きから進む。
  再実行時の鍵受け取りにスーパー管理者の承認が必要な場合がある。
- 暗号化の対象列挙は `tenantId` 付き文書と、旧形式で `schoolId` のみ付いた文書を
  拾う。どちらも付いていない旧文書は対象にできない（所属不明のため）。
- ワークフローのタイムアウトは120分。超えた場合も再実行で続きから処理できる。

## 2026-12-20 修正 (暗号化対応)

- 申請者照合は `LOCKOUT_APPLICANT_UID` (GAS が ID トークンで認証した uid)
  で `users/{uid}` を引く方式に変更。users.email は暗号化済みのため
  メール等値クエリは使わない。workflow_dispatch に `applicant_uid`
  input を追加し、環境変数で渡すこと。
- 案件暗号化の接頭辞を `enc:lk1:` / `enc:lk1j:` に分離。テナント鍵暗号文
  (`enc:v2:`) は外側から包み、復元で包みだけ解く。旧 `enc:v1*` / 案件
  `enc:v2*` の復号互換は維持。
