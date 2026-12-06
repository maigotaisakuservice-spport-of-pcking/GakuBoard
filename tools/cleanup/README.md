# GakuBoard 孤児データ削除（12件・一回限り）

2026-01-29 作成の旧テナントの文書のうち、参照先のクラス文書
（`classes/8c9p5rZKNotQ8xDKBPvf`、`classes/kU3r4ofCEYCFLRD2TSoL`）が
既に削除されているため、誰からも開けず、バックフィルでも復旧できない
「孤児」12件を削除する。削除対象はスクリプト内の `TARGETS` に固定されて
おり、それ以外は一切触らない。

## 削除対象（12件・ユーザー承認済み）

| コレクション | 文書 ID |
|---|---|
| channels | REHMmyE7AGn9BKm9w4qy |
| channels | yxL4eRPOXkHYIgdkdBs6 |
| materials | 9jHtfJSmeKFZWGn7eWY5 |
| materials | hH1VY8TOp3BO1VogH3iK |
| assignments | 8qFjdZ3UPg4tIhkyW5Rd |
| surveys | tl7oRdmEeicx82Iwma1D |
| announcements | 499oZGIAVG0mxdcPlK1g |
| announcements | RyNnt0KcxwWHO1AT7MkX |
| portal_links | o2yXxHQfJmDZkK4mDlfL |
| activities | screenshare_8c9p5rZKNotQ8xDKBPvf |
| activities | screenshare_kU3r4ofCEYCFLRD2TSoL |
| submissions（サブコレクション） | CJ9GXv56PeKdrDoi0Du7 |

対象の根拠: 2026-12-05 の backfill ドライラン（Actions run 47469224013）で
`skippedUnresolvable` と判定された12件と一致する。

## 安全設計

- `DELETE_ORPHANS` が正確に `confirm` のときだけ削除する。それ以外は
  すべてドライラン（対象の存在確認とフィールド要約のログ出力のみ・削除ゼロ）。
- 削除前に各文書を再取得し、孤児条件を再確認する。`classId` が削除済み
  クラス2件のいずれかを指すこと、または activities は文書 ID が
  `screenshare_<削除済みクラス>` であること。条件を満たさなくなった文書は
  SKIP して削除しない。
- `submissions` は親が不明なサブコレクションのため、collectionGroup で
  文書 ID 検索してフルパスを解決する。0件または2件以上見つかったら中止する。
  孤児条件は親 assignment の `classId` で確認する（親自体が既に無い場合も
  親子とも孤児として扱う）。
- 解決できた対象がちょうど12件でなければ、削除モードでは削除前に中止する。
- 削除は1件ずつ行い、結果を1件ずつログに残す。

## 前提: IAM ロールの付与が必要

削除には、サービスアカウント `gakuboard-patrol@gakuboard.iam.gserviceaccount.com`
へ **Cloud Datastore User**（`roles/datastore.user`）ロールの付与が必要です。

現状の `gakuboard-patrol` は Firebase Authentication Admin と
Cloud Datastore **Viewer** のみで、**このままでは削除が権限エラーになります**
（ドライランは読み取りだけなので現状のロールでも実行可能）。

付与は Google Cloud Console の IAM 画面、または gcloud で行ってください:

```
gcloud projects add-iam-policy-binding gakuboard \
  --member="serviceAccount:gakuboard-patrol@gakuboard.iam.gserviceaccount.com" \
  --role="roles/datastore.user"
```

削除が終わったら、このロールは剥奪して Viewer に戻すことを推奨します。

## 実行方法

### GitHub Actions（推奨）

`delete-orphans.yml` を `.github/workflows/delete-orphans.yml` として配置してから、
Actions 画面で手動実行（workflow_dispatch のみ・スケジュールなし）。

- 入力 `mode`: `dry-run`（既定）→ 削除しない / `delete` → 実際に削除する。
- **必ず最初に dry-run で実行し**、ログの対象12件（存在・孤児条件・フィールド
  要約）を確認してから delete すること。

### ローカル

ADC が使える環境（`gcloud auth application-default login` 済み、または
サービスアカウント借用が可能な環境）で:

```
cd tools/cleanup
npm ci          # 初回のみ（package-lock.json が必要）
node delete-orphans.mjs                  # ドライラン（削除しない）
DELETE_ORPHANS=confirm node delete-orphans.mjs   # 実際に削除する
```

## ログの見方

最後にサマリを出します:

- `resolved`: 存在が確認できた対象数（12件のはず）
- `verified`: 孤児条件を満たした数（削除候補数）
- `deleted` / `skipped` / `missing` / `failed`: 削除数 / 条件不一致で見送った数 /
  既に無かった数 / 削除に失敗した数
