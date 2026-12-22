# MP3 → MIDI → PSG（Browser local）

MP3 などの音源を **ブラウザの中だけ** で採譜し、MIDI・MSX 風の AY-3-8910 3声 PSG・PSG 音源へ変換するツールです。音源ファイルはサーバーへ送信しません。解析、MIDI 書き出し、編曲、PSG 合成、WAV / MP3 / OGG エンコードまで、すべてクライアント側の JavaScript / WebAssembly で実行します。

- 公開 URL: <https://mp3-mid-psg-converter.yomiplush.dev/>
- Cloudflare Pages 既定 URL: <https://mp3-mid-psg-converter.pages.dev/>
- カスタムドメイン: `mp3-mid-psg-converter.yomiplush.dev`（Cloudflare Pages / ゾーン `yomiplush.dev` で設定済み）
- リポジトリ: <https://github.com/yomiplush/mp3-mid-psg-converter>

![デスクトップ版 UI](docs/ui-desktop.png)

## できること

- MP3 / WAV / FLAC / OGG / M4A / AAC / Opus などの音声を読み込み（デコード可否はブラウザ依存）
- MIDI ファイルを入力すると採譜を省略して編曲だけ実行
- 波形を見ながら変換範囲を指定（既定 30 秒、最長 600 秒）
- 主旋律（A チャンネル）・伴奏（B チャンネル）・ベース（C チャンネル）の 3 声に編曲
- 共有ノイズチャンネルでスネア / キック / ハットを割り当て
- プリセット `msx` / `msx-high` / `msx-soft`、声部ごとのオクターブ調整
- PSG 音源をブラウザ内で生成し、WAV と（任意で）MP3 / OGG を書き出し
- ピアノロール、PSG 検証結果、警告、`project.json` を表示・保存

![モバイル幅の UI](docs/ui-mobile.png)

## 出力ファイル

| ファイル | 内容 |
| --- | --- |
| `original.mid` | 採譜したオリジナルの MIDI（format 1、主旋律 / 伴奏 / ベース / ドラム） |
| `arranged.psg.mid` | 3 声 + ノイズに割り当てた後の MIDI |
| `preview.wav` | 48 kHz / 16-bit / モノラル WAV |
| `preview.mp3` | 48 kHz / モノラル / 192 kbps MP3（チェック時） |
| `game.ogg` | 48 kHz / モノラル Ogg Vorbis（チェック時） |
| `project.json` | 入力情報、採譜結果、編曲、レジスターイベント、検証、設定 |

## 使い方

1. 音源または MIDI をドロップ（またはクリックして選択）。
2. 波形をドラッグして範囲を決める。端で長さを調整、`Shift` + ドラッグで移動。
3. プリセットやオクターブを必要に応じて変更し、「変換する」を押す。
4. 結果の「採譜 MIDI」「編曲 3声」「PSG 音源」「レポート」を確認してダウンロード。

## しくみ

```
src/
  main.ts                 UI、Web Audio デコード、Worker とのやり取り
  style.css               ダークテーマ UI
  ui/draw.ts              波形とピアノロールの Canvas 描画
  engine/
    config.ts             AY-3-8910 定数、プリセット、音名
    score.ts              Note / Score モデル、正規化、拍グリッド
    analysis.ts           STFT、ハーモニック salience、クロマ、テンポ / 拍追跡
    pitch.ts              Viterbi 音高追跡、音符化、音高補正、拍スナップ
    chords.ts             コード推定（Viterbi、コード進行）
    percussion.ts         キック / スネア / ハットの簡易検出
    transcribe.ts         音声 → 採譜パイプライン
    midi.ts               SMF の読み書き、テンポマップ
    arrange.ts            3 声割り当て、ビブラート、アルペジオ、共有ノイズ、レジスター計画
    render.ts             AY-3-8910 波形合成（8 倍オーバーサンプル、17-bit LFSR）
    verify.ts             受け入れチェック
    wav.ts                16-bit WAV エンコード
    pipeline.ts           MIDI / 編曲 / 描画 / project.json の一括処理
    worker.ts             Web Worker エントリと WASM エンコード
```

- 音声は Web Audio API で 22.05 kHz モノラルにデコードし、専用 Worker に渡します。
- 解析は 22.05 kHz、PSG のフレームは 60 Hz。AY クロックは 1,789,773 Hz、A4 のトーン周期は 254。
- 3 音チャンネル + 1 共有ノイズチャンネル。PSG 出力は 8 倍オーバーサンプリングして 48 kHz に落とし、20 Hz ハイパスとピーク正規化を行います。
- MP3 / OGG は `wasm-media-encoders`（LAME / libvorbis の WebAssembly ビルド）を Worker 内で実行します。
- サーバー API、データベース、外部 CDN、解析サービスはありません。`dist/` は静的ファイルだけです。

### 受け入れチェック

画面の「レポート」と `checks` に以下を出力します。

- A4 の周期が 254
- 同時発音数が 3 以下
- トーン周期が 1〜4095 の範囲
- 曲末 2 フレームがミュートされている
- WAV の長さがフレームグリッドと一致
- 末尾の鳴り残りがない
- 共有ノイズが重ならない / ヒット中に周期が安定している
- ループ復帰状態が保存されている

## ローカル開発

Node.js 22.12 以上が必要です（Vitest 5 の要件。Node 24 も利用可）。

```bash
npm install
npm run dev       # http://localhost:5173
npm test          # Vitest（30 tests）
npm run build     # 型検査 + 本番ビルド
npm run preview   # dist をローカル配信
```

### テスト

- 30 個の Vitest テスト: 定数、FFT、MIDI の往復、PSG 編曲、波形合成、採譜、コード推定、WASM エンコード、パイプライン全体。
- `tests/fixtures/` の 30 秒合成デモ（22.05 kHz WAV）で、主旋律 59 音 / 伴奏 45 音 / ベース 60 音 / 打楽器 44 音、C–Am–F–G の 4 小節進行を確認しています。
- 開発時の追加確認として、Playwright (Chromium) でデスクトップ 1280×1000 とモバイル 390×844 の実ブラウザ変換を行い、アプリ由来のコンソールエラーなし・横スクロールなし・MIDI / WAV / MP3 / OGG の生成を確認しました。カスタムドメインでは Cloudflare の Web Analytics タグが CSP でブロックされるため、開発者ツールにその CSP 違反だけが表示されます。
- CI（GitHub Actions）で `npm test` と `npm run build` を実行します。

## Cloudflare Pages へのデプロイ

このリポジトリは **Cloudflare Pages の静的配信** を前提にしています。音声処理用のサーバーや Worker は不要です。

### CLI から手動デプロイ

```bash
npx wrangler login
npm run deploy
```

`npm run deploy` は次を実行します。

```bash
npm run build
npx wrangler pages deploy dist --project-name mp3-mid-psg-converter --branch main
```

Pages プロジェクト名は `mp3-mid-psg-converter`、本番URLは <https://mp3-mid-psg-converter.pages.dev/>、カスタムドメインは <https://mp3-mid-psg-converter.yomiplush.dev/> です。

### Cloudflare Pages の Git 連携を使う場合

- リポジトリ: `yomiplush/mp3-mid-psg-converter`
- ビルドコマンド: `npm run build`
- 出力ディレクトリ: `dist`
- Node.js: 22
- 環境変数・シークレット: 不要

### カスタムドメイン

`mp3-mid-psg-converter.yomiplush.dev` は Cloudflare Pages のカスタムドメインとして設定済みです。`yomiplush.dev` は同じ Cloudflare アカウントのゾーンにあり、Pages がプロキシ有効の CNAME を自動構成します。

もしまだ解決できない場合は、次の順で確認してください。

```bash
dig @1.1.1.1 mp3-mid-psg-converter.yomiplush.dev A
curl -I https://mp3-mid-psg-converter.yomiplush.dev/
```

初回追加直後は DNS のネガティブキャッシュで一時的に引けないことがあります。ローカルの split DNS を経由する環境では、`sudo resolvectl flush-caches` とブラウザの DNS キャッシュ消去（`chrome://net-internals/#dns`）も試してください。

## セキュリティ / プライバシー

- 音源・MIDI はブラウザ外へ出ません。通信は静的ファイルの取得だけです。
- アプリ自身は外部フォント、CDN、解析 SDK を読み込みません。
- Cloudflare ゾーン側で Web Analytics の自動挿入が有効な場合、カスタムドメインではエッジが `static.cloudflareinsights.com` のタグを HTML に挿入します。このアプリの CSP（`script-src 'self'`）が読み込みをブロックするため、ページビュー計測は送信されません。開発者ツールに CSP 違反が 1 件表示されますが、変換処理には影響しません。
- `public/_headers` で次のヘッダーを配信します: CSP（`wasm-unsafe-eval` とローカル WASM 読み込み用の `data:` を含む）、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY`、`Permissions-Policy`。
- CSP により、このアプリのコード以外のスクリプトや外部への `connect` は実行できません。

## 制限事項

- デコードできる音声形式はブラウザの Web Audio 実装に依存します。Chrome / Firefox では MP3・WAV・FLAC・Ogg・M4A(AAC) などが一般的に使えます。Safari は Ogg Vorbis 入力に非対応の場合があります（出力の OGG エンコードは WASM なので利用可能です）。
- ファイルサイズは 100 MiB、入力は最長 600 秒。既定の変換範囲は 30 秒です。長い音源はブラウザのメモリと処理時間に影響します。
- 採譜はヒューリスティックです。主旋律とベースは単旋律を前提に Viterbi で追跡し、伴奏はコード推定から生成します。ボーカル分離（Demucs 等）、pYIN、Basic Pitch、AI モデルは使いません。
- 打楽器検出はキック / スネア / ハットの 3 種に限定した簡易検出です。

## ライセンス

MIT（[LICENSE](LICENSE)）。

### 第三者ソフトウェア

- [`wasm-media-encoders`](https://github.com/arseneyr/wasm-media-encoders)（MIT）— LAME / libogg / libvorbis を WebAssembly にしたもの。LAME は LGPL-2.0、libogg / libvorbis は BSD-3-Clause 系です。詳細と出典は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。

テスト用デモ音源 `tests/fixtures/demo-22050.wav` と正解データは、このリポジトリのテストのために合成したものです。
