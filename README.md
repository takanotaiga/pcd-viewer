# PCD Viewer

`.pcd.bin` / `.pcd` の点群をブラウザだけで可視化する、完全クライアント完結の静的サイトです。
ビルド不要・依存ライブラリ無し（素の WebGL2）。GitHub Pages にそのまま置けます。

## 特長

- **クライアント完結** — ファイルはサーバーに送られず、ブラウザ内で解析・描画します。
- **高速** — Web Worker で解析し、点群は 1 ドローコールで GPU 描画。数百万点でも軽快。
- **自動フォーマット推定** — ヘッダー無しの生バイナリは点あたりのバイト数を自動推定。
  ASCII / バイナリの PCD ヘッダーがあればそれを解釈します。
- **シンプルな UI** — ファイル選択・色付けモード・点サイズのみ。

## 使い方

1. ヘッダーバーの「**ファイルを開く**」を押すか、ウィンドウへファイルを**ドラッグ &
   ドロップ**します。
2. 操作:
   - ドラッグ … 回転
   - ホイール / ピンチ … ズーム
   - 右ドラッグ・中ドラッグ・Shift+ドラッグ … 平行移動
   - `F` キー … 全体表示（フィット）
3. 色付け（高さ / 距離 / 強度 / 単色）と点サイズはバーから変更できます。

> 起動時は何も表示されません。可視化するには必ずファイルを選択してください
> （リポジトリ内の検証用 `frame_0000.pcd.bin` も自動では読み込みません）。

## 対応フォーマット

- **生バイナリ（ヘッダー無し）**: 先頭 3 つの `float32` を `x, y, z` とみなし、点あたりの
  バイト数（stride）を自動推定します。`offset 12` に `float32` があれば強度として扱います。
  （例として同梱の `frame_0000.pcd.bin` は 20 byte/点 = `x, y, z, intensity, flag`。）
- **PCD（ASCII / binary）**: `FIELDS / SIZE / TYPE / COUNT / DATA` を解釈。
  `binary_compressed` には未対応です。

## GitHub Pages へのデプロイ（GitHub Actions）

このリポジトリは **GitHub Actions 経由**で Pages にデプロイします。

1. リポジトリの **Settings → Pages → Build and deployment → Source** を
   **GitHub Actions** に設定します。
2. `main` ブランチへ push すると [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml)
   が走り、リポジトリ直下の静的ファイルがそのまま公開されます（ビルド不要）。
   `workflow_dispatch` により Actions タブから手動実行も可能です。

公開対象は次の静的ファイルです（点群データ `*.pcd.bin` などは `.gitignore` で除外）。

```
index.html
style.css
app.js
parser.worker.js
.nojekyll
```

ローカル確認はパスを汚さない簡易サーバーで:

```bash
python3 -m http.server 8000
# → http://localhost:8000
```

（Web Worker を使うため、`file://` 直開きではなく HTTP 経由で開いてください。）
