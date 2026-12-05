# GakuBoard バックフィル（schoolId / tenantId 後付け）

ルール v3 は、クラス系コンテンツの文書に `schoolId`（および規則が参照する場合は
`tenantId`）が入っていて、読み手の所属と一致することを要求します。
2025-12-05 のアプリ修正より前に作られた文書には `schoolId` が無く、
fail-closed で誰からも読めなくなっています。

確認済みの実例: 2026-01-29 作成の `channels` 文書2件に `schoolId` が無く、
その配下のメッセージが全員に拒否されていました。

このツールは、不足している `schoolId` / `tenantId` を**クラス文書から導出して**
後付けします。一回限りの移行作業を想定しています。

## 対象コレクション

`channels`, `materials`, `assignments`, `surveys`, `announcements`,
`portal_links`, `activities`、およびサブコレクション
`assignments/{id}/submissions`, `surveys/{id}/responses`（collectionGroup で走査）。

## 導出ロジック（推測はしない）

- 文書に `classId` があれば `classes/{classId}` を引き、その `schoolId` / `tenantId` を使う。
- クラス文書に `tenantId` が無ければ `schools/{schoolId}` から `tenantId` を引く。
- `submissions` / `responses` は文書自体に `classId` が無いため、親文書
  （assignment / survey）の `classId` / `schoolId` を使う。親が同じ実行で後付け
  対象になっている場合は、その計画値も含めて判定する。
- `activities` は文書 ID 自体が `classId` の場合があるため、`classes/{文書ID}` が
  実在する場合に限り文書 ID を `classId` として使う。
- `portal_links` のうち `classId` が無く `tenantId` だけがある文書は「テナント共通」
  として意図的に `schoolId` を持たない設計なので、対象外として数える。
- クラス文書が無い・クラス文書に `schoolId` が無い等で辿れない文書は **SKIP** して
  理由と文書 ID をログに残す。推測で埋めることは絶対にしない。
- 既に `schoolId` がある文書は変更しない（`tenantId` だけ不足していて導出できる
  場合は `tenantId` のみ後付けする）。

## 安全設計

- `BACKFILL_MODE` が正確に `apply` のときだけ書き込む。それ以外はすべて
  ドライラン（計画のログ出力のみ・書き込みゼロ）。
- 計画件数が `BACKFILL_MAX_DOCS`（既定 500）を超えたら、書き込む前に中止する。
- 書き込みは Firestore バッチ（1バッチ最大400件）の `update` のみ。
  新規作成・削除は行わない。
- 認証は ADC（GitHub Actions では WIF 経由で `gakuboard-patrol` を借用）。
  鍵ファイルは使わない。

## 前提: IAM ロールの付与が必要

書き込みには、サービスアカウント `gakuboard-patrol@gakuboard.iam.gserviceaccount.com`
へ **Cloud Datastore User**（`roles/datastore.user`）ロールの付与が必要です。

現状の `gakuboard-patrol` は Firebase Authentication Admin と
Cloud Datastore **Viewer** のみで、**このままでは apply が権限エラーになります**
（ドライランは読み取りだけなので現状のロールでも実行可能）。

付与は Google Cloud Console の IAM 画面、または gcloud で行ってください:

```
gcloud projects add-iam-policy-binding gakuboard \
  --member="serviceAccount:gakuboard-patrol@gakuboard.iam.gserviceaccount.com" \
  --role="roles/datastore.user"
```

移行が終わったら、このロールは剥奪して Viewer に戻すことを推奨します。

## 実行方法

### GitHub Actions（推奨）

`backfill.yml` を `.github/workflows/backfill.yml` として配置してから、
Actions 画面で手動実行（workflow_dispatch のみ・スケジュールなし）。

- 入力 `mode`: `dry-run`（既定）→ スクリプト側では report として扱われ書き込まない /
  `apply` → 実際に書き込む。
- **必ず最初に dry-run で実行し**、ログの計画（コレクション別件数・SKIP の理由と
  文書 ID）を確認してから apply すること。

### ローカル

ADC が使える環境（`gcloud auth application-default login` 済み、または
サービスアカウント借用が可能な環境）で:

```
cd tools/backfill
npm ci          # 初回のみ（package-lock.json が必要）
node backfill.mjs            # ドライラン（BACKFILL_MODE 未設定 = 書き込まない）
BACKFILL_MODE=apply node backfill.mjs   # 実際に書き込む
```

任意の環境変数: `BACKFILL_MAX_DOCS`（既定 500）。

## ログの見方

コレクションごとに次を集計して最後にサマリを出します:

- `scanned`: 走査した文書数
- `alreadyOk`: 変更不要だった文書数
- `planned` / `applied`: 後付け計画数 / 実際に書き込んだ数
- `skippedUnresolvable`: 導出できずに諦めた数（個別の理由と文書 ID がログに出る）
- `skippedByDesign`: テナント共通 portal_links など、設計上対象外の数
