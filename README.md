# PCD Viewer

ブラウザだけで点群（`.pcd.bin` / `.pcd`）を可視化するシンプルなビューアです。ファイルを選ぶだけで表示できます。

🔗 https://takanotaiga.github.io/pcd-viewer/

## 対応ファイル形式

### PCD（`.pcd`）

- `DATA ascii`（1点につき1行、空白区切り）と `DATA binary`（非圧縮、リトルエンディアン、点ごとにフィールドを並べる形式）に対応します。`DATA binary_compressed` は未対応です。
- `FIELDS` に `x`、`y`、`z` が必要です。強度には `intensity` または `i` を使います（両方ある場合は `intensity` を優先）。省略した場合は強度を `0` として表示します。
- 点数は `POINTS` で指定します。省略した場合は `WIDTH × HEIGHT` を使い、`HEIGHT` の既定値は `1` です。
- バイナリでは `FIELDS`、`SIZE`、`TYPE`、`COUNT` で各点のレイアウトを指定します。読み取るフィールドの `TYPE` / `SIZE`（バイト）は、浮動小数点 `F` が `4` / `8`、符号付き整数 `I` と符号なし整数 `U` が `1` / `2` / `4` に対応します。
- `COUNT` を省略すると全フィールドが `1` になります。複数要素のフィールドは先頭の要素を使い、`rgb` や `normal_x` などの追加フィールドは表示に使いません。
- ファイル先頭の48バイト以内に PCD を識別できる `# .PCD`、`VERSION`、`FIELDS` などを置き、`DATA` 行の改行までを先頭の8,192バイト以内に収めてください。

`DATA ascii` の例

```pcd
# .PCD v0.7
VERSION 0.7
FIELDS x y z intensity
SIZE 4 4 4 4
TYPE F F F F
COUNT 1 1 1 1
WIDTH 2
HEIGHT 1
POINTS 2
DATA ascii
0.0 0.0 0.0 0.5
1.0 2.0 3.0 0.8
```

### ヘッダーなしの生バイナリ（`.pcd.bin` / `.bin`）

1点はリトルエンディアンの `float32` 5個（20バイト）で固定です。先頭から `x`、`y`、`z`、`intensity` を読み、5番目の値は読み飛ばします。ファイルサイズは20バイトの正の倍数である必要があります。`x, y, z, intensity` の4要素（16バイト/点）形式は未対応です。

形式はファイルの内容から判定します。どちらの形式でも、座標に `NaN` や `Infinity` を含む点は表示対象から外れます。
