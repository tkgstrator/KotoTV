# KotoTV

自宅のチューナーに繋がっているテレビを、外出先のスマホやテレビアプリからでも「開いたら映ってる」体験にするための配信・録画サーバーおよび Web 管理コンソールです。

- **視聴体験（ライブ・EPG・録画・追っかけ再生）**: Apple 端末などのネイティブクライアントからサーバー API 経由で利用します。
- **管理体験（Web UI）**: ブラウザ向け画面はサーバー管理コンソール（稼働監視・録画管理・ユーザー管理・設定）に特化しています。

## 目次

- [モチベーション](#モチベーション)
- [構成](#構成)
- [動作環境](#動作環境)
  - [サポートするブラウザ](#サポートするブラウザ)
- [備考・注意事項](#備考注意事項)
- [利用者向け](#利用者向け)
  - [機能](#機能)
    - [視聴](#視聴)
    - [ライブ配信方式と遅延目安](#ライブ配信方式と遅延目安)
    - [番組表（EPG）](#番組表epg)
    - [録画](#録画)
    - [管理画面](#管理画面)
    - [認証](#認証)
    - [アプリ設定](#アプリ設定)
  - [セットアップ](#セットアップ)
- [開発者向け](#開発者向け)
  - [スタック早見表](#スタック早見表)
  - [実装状況](#実装状況)
  - [クイックスタート（devcontainer）](#クイックスタートdevcontainer)
  - [ディレクトリ構成](#ディレクトリ構成)
- [ライセンス](#ライセンス)

## モチベーション

Netflix や AbemaTV のように、**アプリを開いた瞬間に映像が流れ始める**体験を地上波・BS・CS のテレビ放送にも持ち込むことが KotoTV の出発点です。

- **サッと見て、それで終わり** — テレビはタイムラインではないため、通知やランキングで呼び戻す仕組みは入れません。
- **外出先でも家と変わらず見られること** — 回線状況に合わせた画質・映像形式・ハードウェアトランスコードを裏側で処理します。
- **仕組みを意識させないこと** — チューナーの空き状況やコーデックを意識せずに使える設計を目指しています。
- **テレビの大画面まで見据えること** — Apple TV / Fire TV のリモコン操作に対応しやすいクライアント分離構成を採っています。

## 構成

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/server-architecture-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/server-architecture.png">
  <img alt="KotoTV サーバー構成図" src="docs/server-architecture.png">
</picture>

- HTML 版: [`docs/server-architecture.html`](docs/server-architecture.html)
- **チューナー / EPG（Mirakc）**: DVB や `px4_drv` 等から放送波を受信し、REST API と SSE（`/events`）でサーバーへ供給します。
- **バックエンドサーバー（`packages/server`）**: Bun + Hono + Prisma + FFmpeg で構成され、ライブ配信（4 方式）、録画・自動予約、追っかけ再生、録画後自動エンコード、認証、Webhook 通知を担います。
- **データベース（PostgreSQL 17）**: EPG キャッシュ、録画・予約・ルール、エンコードプロファイル / ジョブ、ユーザー・セッション・視聴履歴を保存します。
- **Web 管理コンソール（`packages/client`）**: React 19 + shadcn/ui 製の管理画面です。動画プレイヤーは持たず、サーバー運用と録画・ユーザー管理に専念します。
- **ネイティブクライアント**: ライブ視聴・番組表・録画視聴・追っかけ再生はサーバー API 経由でネイティブクライアントから利用します。

## 動作環境

- **Docker / Docker Compose（必須）**: 本番・実運用は Docker Compose のみサポートします。ベアメタル / 素の Linux への直接インストールはサポート対象外です。
- **Mirakc（必須）**: チューナー・EPG 管理は Mirakc に一本化しています。Mirakurun・EPGStation への直接対応および EDCB 対応はありません（Mirakc 経由の連携は可）。
- **ハードウェアエンコーダ（推奨）**: **NVIDIA NVENC** / **Intel QSV** / **VA-API**（Mesa / AMD / Intel）/ **AMD AMF** に対応します。ソフトウェアエンコード（`none`）でも動作しますが、同時視聴や高解像度配信には HW エンコーダを推奨します。
- **チューナー**: Mirakc が対応する DVB デバイス、または PX-W3U4 / PX-MLT8PE などの USB / PCIe チューナー。

### サポートするブラウザ

Web UI は**サーバー管理コンソール**として提供しています（ブラウザ上での動画再生は行いません）。

| ブラウザ | バージョン | 備考 |
| :--- | :--- | :--- |
| Chrome / Edge (Windows / macOS / Android) | 最新版 | 管理コンソール動作確認対象 |
| Safari (macOS / iOS) | 16 以降（最新版推奨） | 管理コンソール動作確認対象 |
| Firefox | 最新版 | 基本動作対象 |
| Internet Explorer | — | 非対応 |

- いずれも最新版の利用を推奨します（管理コンソールは PWA インストール対応）。
- デスクトップ向け専用 Web ラッパーアプリ版の配布予定はありません。

## 備考・注意事項

- **開発中のプロジェクト**: 動作保証できる状態ではありません。今後の開発で `.env`・`compose.yaml`・API 仕様が大きく変わる可能性があるため、アップデート時は変更点を確認してください（進捗は [実装状況](#実装状況) を参照）。
- **Web UI と視聴クライアントの分離**: Web UI（`packages/client`）は管理コンソール専用で、動画プレイヤー（`hls.js` / `mpegts.js`）は搭載していません。ライブ・録画視聴はネイティブクライアントから行います。
- **Mirakc 一本化**: Mirakurun / EPGStation への直接対応および EDCB 対応は行っていません（Mirakc 経由での連携は可能）。
- **ハードウェアエンコード推奨**: CPU エンコードでも動作自体は可能ですが、同時視聴や高解像度配信・録画後エンコードでは速度が追いつかない場合があります。
- **フィードバック歓迎**: 不具合報告・改善提案・Pull Request は Issue / PR からお知らせください。

---

## 利用者向け

### 機能

#### 視聴

視聴機能はバックエンド API として提供され、ネイティブクライアントから利用します。

- [x] チャンネル一覧（地上波 / BS / CS）
- [x] ライブ配信（HLS / 低遅延 HLS / LL-HLS / MPEG-TS 直接配信の 4 方式切替）
- [x] ライブ出力設定（`avc` / `hevc`、3 画質 `low` / `mid` / `high`、マルチ音声・デュアルモノ切替）
- [x] HW アクセラレーション（NVENC / QSV / VA-API / AMF）と同一条件セッション共有・アイドル自動停止
- [x] 録画視聴 API（VOD HLS 永続キャッシュ・シーク）、放送中番組の追っかけ再生、ユーザー別視聴履歴・レジューム位置同期
- [ ] クライアント側での `avc` / `hevc` / `vp9` 自動最適選択

#### ライブ配信方式と遅延目安

回線環境や用途に応じて **4 つの配信方式** を切り替えられます（サーバー API の既定は `hls`、クライアント側で方式指定が可能）。遅延目安はチューナー受信〜HW エンコード〜クライアント描画までの合計です。

| 方式 (`mode`) | サーバー側パイプライン | クライアント実装・対応例 | 遅延目安 | 再生開始目安 | 特徴・トレードオフ |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`hls`**（標準・API 既定） | 2 秒セグメント HLS（AVC は MPEG-TS / HEVC は fMP4、tmpfs 出力） | Apple `AVPlayer`（4.0s バッファ）ほか一般 HLS クライアント | **約 6〜10 秒** | 約 4〜5 秒 | 最も安定。不安定なモバイル回線向け |
| **`hls-low`**（低遅延） | 1 秒セグメント + `-bf 0` + 即時フラッシュ（tmpfs 出力） | Apple `AVPlayer`（1.5s バッファ + 1.06x 追従）ほか低遅延 HLS クライアント | **約 3〜5 秒** | 約 2.5〜3 秒 | 互換性・安定性・低遅延のバランス型 |
| **`ll-hls`**（超低遅延） | FFmpeg fMP4 (`pipe:1`) → インメモリ `LlHlsMuxer`<br>0.33 秒 `#EXT-X-PART` + `#EXT-X-PRELOAD-HINT` + `_HLS_msn`/`_HLS_part` ブロッキングリロード | Apple `AVPlayer` 標準 LL-HLS（`PART-HOLD-BACK` 追従） | **約 1.5〜3 秒** | 約 2.5〜3 秒 | ディスク I/O なし。AirPlay / PiP 対応と低遅延を両立 |
| **`mpegts`**（最小バッファ） | FFmpeg MPEG-TS (`pipe:1`, 1 秒 GOP, `-bf 0`) → インメモリ `MpegtsHub` HTTP 直接配信 | Apple 自前 `MPEGTSDemuxer` + `AVSampleBufferDisplayLayer`（0.35s 開始 + 1.06x 追従） | **約 0.8〜1.8 秒** | 約 1.5〜2 秒 | 最小遅延。Apple 側は AirPlay 動画転送のみ非対応 |

> ※ 遅延はネットワーク環境・エンコーダ（HW vs CPU）・端末負荷により前後します。クライアント側のバッファ追従により、一時的な通信揺らぎで遅延が膨らんでもライブ端へ戻ります。

#### 番組表（EPG）

- [x] Mirakc SSE（`GET /events`）によるリアルタイム更新 + 15 分定期同期
- [x] PostgreSQL キャッシュによる高速な番組一覧取得 API（最大 14 日間レンジ、キャッシュ鮮度切れ時の Mirakc フォールバック）
- [x] ARIB ジャンル正規化・自動録画ルール向けの条件マッチング
- [ ] クライアント共通の番組キーワード / ジャンル検索 API

#### 録画

- [x] 手動予約・放送中番組の即時録画開始＆途中停止（停止時点までを `.ts` として保存）
- [x] 自動録画ルール（キーワード / 正規表現、除外ワード、チャンネル・ジャンル・曜日・時間帯、優先度、重複回避、再放送除外、新番組のみ、前後マージン、最新 N 件保持）
- [x] チューナー競合の自動調停・再起動時のクラッシュ復旧・録画保護フラグ
- [x] 録画中の MPEG-TS パケット診断（ドロップ / エラー / スクランブル集計・警告）
- [x] サムネイル自動生成・認証付き Range ダウンロード（`.ts` / `.mp4` / `.mkv`）
- [x] 録画後自動エンコードキュー（`avc` / `hevc` / `vp9`、即時 / アイドル実行、並列数制御、元ファイル削除オプション、ベンチマーク計測）
- [x] 録画視聴 API（VOD HLS キャッシュ・追っかけ再生・マルチ音声 / デュアルモノ・レジューム位置同期）
- [x] Webhook 通知（Discord / Slack / 汎用 JSON）
- [ ] チャプタースキップ

#### 管理画面

ブラウザからアクセスするサーバー管理コンソール（`packages/client`）で、以下の運用操作を行えます。

- **ダッシュボード（`/`）**: Mirakc / FFmpeg / チューナー / PostgreSQL / ディスクの稼働状況、進行中の録画・エンコード、直近録画・今後の予約、クイック予約・Quick Connect 承認
- **録画管理（`/recordings/*`）**: 録画一覧、録画インスペクタ（メタデータ・TS 診断・音声トラック・保護切替・ダウンロード・手動エンコード・削除）、予約・失敗 / 競合一覧、自動録画ルール CRUD・プレビュー、エンコードキュー管理
- **ユーザー管理（`/users`）**: ユーザー作成・編集・無効化、接続デバイスセッション一覧・個別失効、Quick Connect（6 桁コード）承認、マイアカウント・パスワード変更
- **システム設定（`/settings`）**: サブシステム状態・診断ログ閲覧、エンコードプロファイル管理・同時実行数・ベンチマーク履歴、表示テーマ、バージョン確認・更新適用

#### 認証

既定は `AUTH_MODE=auto` です。初回起動時は最初の管理者アカウントを作成するまで API を保護し、作成後から認証を強制します（任意で `SETUP_TOKEN` による初期セットアップ保護や、`AUTH_MODE=required` / `disabled` の切替に対応）。

| 方式 | 既定 | 主な用途 | 設定ガイド |
| :--- | :--- | :--- | :--- |
| パスワードログイン | 有効 | 管理コンソール（Cookie + CSRF 保護）・クライアント（Bearer） | 初期セットアップのみ |
| Quick Connect | 有効（初期設定後） | Apple TV / モバイル端末の 6 桁コードペアリング | 管理コンソール `/users` で承認 |
| メール OTP ログイン | 無効 | メンバー向け 6 桁コード認証（Cloudflare Email Sending・自動登録オプションあり） | [メール OTP ログインの設定](docs/email-otp.md) |
| Cloudflare Access ログイン | 無効 | 専用公開ホスト経由のブラウザ認証（PKCE） | [Cloudflare Access ログインの設定](docs/access-login.md) |

#### アプリ設定

- [x] 管理コンソールの表示テーマ切替（ライト / ダーク / システム）
- [x] 管理コンソールの PWA 対応・バージョン更新通知
- [x] サーバー側のエンコードプロファイル・同時実行数・ベンチマーク設定
- [ ] tvOS / Fire TV 向けリモコン操作対応
- ※ 再生画質・コーデック・ライブ配信方式・音声トラックなどの視聴設定はネイティブクライアント側で管理します。

### セットアップ

- **GHCR 配布版（Linux amd64）** — CI 通過後に `ghcr.io/tkgstrator/kototv` へ公開します。`master` は `latest` と `sha-<短縮SHA>`、`vX.Y.Z` タグは `X.Y.Z` です。ハードウェアエンコーダ版は各タグの末尾に `-nvenc` / `-qsv` / `-vaapi` / `-nvenc-vaapi` が付きます（利用方法は [GHCR 配布版の利用](#ghcr-配布版の利用) を参照）。
- **サーバーの更新** — イメージの公開だけでは稼働中のコンテナは更新されません（自動デプロイは行いません）。以下の Compose 構成は、既定ではローカルビルドを使用します。

- 起動前に [mirakc の設定](config/mirakc/config.yml) の `tuners` を機器に、`channels` を受信地域に合わせてください。
- 既定では `/dev/dvb` を使います。別のデバイスを使う場合は [Compose の設定例](compose.example.yaml) を参考に、起動前に `services.mirakc.devices` を変更してください。

```sh
# .env.example をコピーして環境変数（POSTGRES_PASSWORD など）を設定
cp .env.example .env

# Docker Compose で mirakc + postgres + app を起動
docker compose up -d
```

- **初期セットアップ**: 起動後、ブラウザで `http://localhost:11575` を開き、最初の管理者アカウントを作成します。
- **ハードウェアエンコーダの有効化**: 用途に応じてオーバーレイを重ねて起動します（詳細は [`compose.yaml`](compose.yaml) および各ファイルを参照）。

```sh
# NVIDIA NVENC
docker compose -f compose.yaml -f compose.nvenc.yaml up -d --build

# Intel QSV
docker compose -f compose.yaml -f compose.qsv.yaml up -d --build

# VA-API (Mesa / AMD / Intel)
docker compose -f compose.yaml -f compose.vaapi.yaml up -d --build

# NVENC + VA-API 併用（RENDER_GID と HW_ACCEL_TYPE の設定が必要。下記参照）
docker compose -f compose.yaml -f compose.nvenc-vaapi.yaml up -d --build
```

- **`RENDER_GID` の設定（QSV / VA-API / NVENC + VA-API）**: アプリは非 root ユーザーで動作するため、起動前に `stat -c '%g' /dev/dri/renderD128` でレンダーノードの GID を確認し、`.env` に `RENDER_GID=<表示された値>` を追記してください。QSV / VA-API 単体では未設定でも起動しますが、GPU にアクセスできない場合があります。NVENC + VA-API では必須です。
- **レンダーノードの変更**: `.env` に QSV は `QSV_DEVICE`（未設定時は自動検出）、VA-API は `VAAPI_DEVICE`（既定 `/dev/dri/renderD128`）を設定します。`RENDER_GID` も同じノードの値にしてください。

#### NVENC と VA-API の併用

NVIDIA GPU と VA-API 対応 GPU（AMD / Intel）を両方使うホスト向けに、両方式を含む `nvenc-vaapi` を用意しています。

```sh
# イメージだけをビルドする場合（HW_ACCEL_TYPE の既定は nvenc）
docker build --build-arg HW_ACCEL=nvenc-vaapi -t kototv:nvenc-vaapi .

# Compose でビルド・起動する場合（RENDER_GID は VA-API に使うノードの GID）
RENDER_GID=$(stat -c '%g' /dev/dri/renderD128) HW_ACCEL_TYPE=nvenc \
  docker compose -f compose.yaml -f compose.nvenc-vaapi.yaml up -d --build
```

- `nvidia-container-toolkit` が必要です。`RENDER_GID` は必須で、`.env` に書いても構いません。
- `HW_ACCEL_TYPE` は `nvenc` または `vaapi` を明示してください。`.env.example` の値は `none` のため、コピーした `.env` のままではソフトウェアエンコードになります。
- VA-API に使う GPU が `/dev/dri/renderD128`（既定）でない場合は、`VAAPI_DEVICE` でノードを指定し、GID もそのノードで確認してください。

エンコーダは用途ごとに独立して決まります。負荷に応じた自動振り分けや、障害時の自動切替は行いません。

- **視聴（ライブ・録画・追っかけ再生）**: `HW_ACCEL_TYPE` の方式
- **録画後エンコード**: 管理コンソールのエンコードプロファイルで選んだ方式

#### GHCR 配布版の利用

エンコーダに合ったイメージを選び、`HW_ACCEL_TYPE` も必ず同じ方式に揃えてください。Compose では `HW_ACCEL_TYPE` の既定が `none` のため、イメージを替えるだけでは有効になりません。

| 用途 | タグの例 | `HW_ACCEL_TYPE` | デバイスアクセス |
| :--- | :--- | :--- | :--- |
| ソフトウェア | `latest` | `none` | 不要 |
| NVIDIA NVENC | `latest-nvenc` | `nvenc` | `nvidia-container-toolkit` + [`compose.nvenc.yaml`](compose.nvenc.yaml) の GPU 設定 |
| Intel QSV | `latest-qsv` | `qsv` | `/dev/dri` + レンダーノードの GID |
| VA-API（AMD / Intel） | `latest-vaapi` | `vaapi` | `/dev/dri` + レンダーノードの GID |
| NVENC + VA-API | `latest-nvenc-vaapi` | `nvenc` または `vaapi` | [`compose.nvenc-vaapi.yaml`](compose.nvenc-vaapi.yaml)（NVENC と VA-API の両方の条件が必要） |

QSV の場合は、次の内容で `compose.override.yaml` を作成します。VA-API の場合は `image` を `latest-vaapi`、`HW_ACCEL_TYPE` を `vaapi` に変更してください。

```yaml
services:
  app:
    image: ghcr.io/tkgstrator/kototv:latest-qsv
    build: !reset null # ローカルビルドを無効化
    environment:
      HW_ACCEL_TYPE: qsv
    devices:
      - /dev/dri:/dev/dri
    group_add:
      - "${RENDER_GID:?RENDER_GID を .env に設定してください}"
```

```sh
# レンダーノードの GID を確認し、.env に RENDER_GID=<表示された値> を追記
stat -c '%g' /dev/dri/renderD128

# イメージを取得して起動（更新時も同じ）
docker compose pull app
docker compose up -d
```

- **複数 GPU の場合**: 既定では `renderD128` を優先します。別のノードを使う場合は、`services.app.environment` に `QSV_DEVICE` または `VAAPI_DEVICE`（例: `/dev/dri/renderD129`）を追加し、GID もそのノードで確認してください。
- **NVENC の場合**: `compose.override.yaml` には `image`（`latest-nvenc`）と `build: !reset null` だけを記述し、`docker compose -f compose.yaml -f compose.nvenc.yaml -f compose.override.yaml up -d` で起動します。
- **NVENC + VA-API の場合**: 同様に `image`（`latest-nvenc-vaapi`）と `build: !reset null` だけを記述し、`docker compose -f compose.yaml -f compose.nvenc-vaapi.yaml -f compose.override.yaml up -d` で起動します。

#### MKV での録画後エンコード（任意）

録画後エンコードの出力形式は既定で MP4 です。`.env` に `ENCODE_CONTAINER=mkv` を指定してサーバーを再起動すると MKV になります。

- **字幕**: 放送 TS の ARIB 字幕を ASS 形式に変換して保存します。
- **音声**: すべての音声トラックを残します。
- **Apple アプリでの字幕**: 録画の再生画面で字幕トラックを選択します。表示はテキストのみで、ASS の装飾や位置は反映されません。字幕を選べるのは MKV の録画だけです。
- **注意**: 切り替え前にエンコードした MP4 は変換されません。元の TS を削除した録画の字幕は復元できません。

#### その他の設定

- **メール OTP ログイン（任意・既定無効）**: メンバーがメールの 6 桁コードでログインできるようにする場合は、[メール OTP ログインの設定](docs/email-otp.md) を参照してください。
- **Cloudflare Access ログイン（任意・既定無効）**: Cloudflare Access 経由でブラウザログインできるようにする場合は、[Cloudflare Access ログインの設定](docs/access-login.md) を参照してください。
- **その他の環境変数**: Webhook 通知（`WEBHOOK_*`）・録画後自動エンコード（`ENCODE_*`）・追っかけ再生マージン（`CHASE_*`）・認証ポリシー（`AUTH_MODE` / `SETUP_TOKEN`）等の候補は [`.env.example`](.env.example) を参照してください。なお、[`compose.yaml`](compose.yaml) は `env_file` を使わず `services.app.environment` に明記した変数のみコンテナへ渡す構成のため、未列挙の変数は `.env` に書くだけでは反映されません。利用時は `compose.override.yaml` 等で `services.app.environment` に明示指定してください。

---

## 開発者向け

### スタック早見表

| 層 | 採用 |
| :--- | :--- |
| Runtime | Bun (`bun` / `bunx`) |
| Backend / HTTP | Hono + `Bun.serve`（`hc<AppType>` RPC 型共有・Zod・`pino`） |
| DB | PostgreSQL 17 + Prisma 7（`@prisma/adapter-pg` / Prisma Migrate） |
| Transcode / Stream | FFmpeg（NVENC / QSV / VA-API / AMF / CPU）、tmpfs HLS・インメモリ LL-HLS / MPEG-TS |
| Client build | Vite + `@tanstack/router-plugin` + `@tailwindcss/vite` |
| Client UI（管理コンソール） | React 19 + TanStack Router / Query + Tailwind CSS v4 + shadcn/ui |
| Player | ネイティブクライアント側で再生（Web 管理コンソールには非搭載） |
| Test / Lint / Format | `bun test` / Playwright / Biome / commitlint |

詳細は [`CLAUDE.md`](CLAUDE.md) と [`docs/plans/roadmap.md`](docs/plans/roadmap.md) を参照してください。

### 実装状況

| Phase | 内容 | 状態 |
| :--- | :--- | :--- |
| 0 | Bun workspace + 最小 Hono / Vite / Docker 基盤 | ✔ 完了 |
| 1 | チャンネル一覧 + Mirakc 連携 | ✔ 完了 |
| 2 | ライブ配信（HLS / 低遅延 HLS / LL-HLS / MPEG-TS）+ HW エンコード | ✔ 完了 |
| 3 | EPG 番組表同期（Mirakc SSE + 定期同期 + DB キャッシュ） | ✔ 完了 |
| 4 | 録画・自動録画ルール・競合調停・TS 診断・録画後自動エンコード | ✔ 完了 |
| 5 | 録画視聴 API（VOD HLS キャッシュ・追っかけ再生・レジューム・マルチ音声） | ✔ 完了 |
| 6 ★ | 仕上げ（認証・管理コンソール特化・Webhook・PWA・Docker 最適化） | ⏳ 進行中 |

### クイックスタート（devcontainer）

```sh
# VS Code で devcontainer を起動し、コンテナ内で実行
export DATABASE_URL=postgresql://postgres:password@postgres:5432/koto
bun install
bun run --cwd packages/server db:generate
bun run --cwd packages/server db:migrate
bun run dev                                # Vite: http://localhost:5173 / Hono: http://localhost:11575
```

- **環境変数**: `.devcontainer/compose.yaml` では `DATABASE_URL` が未設定のため、初回手順の前に `DATABASE_URL` を設定します（`packages/server` の `db:generate` / `db:migrate` でも参照されるため、シェルへ `export` するか `packages/server/.env` に記載します）。
- **Mirakc 接続**: devcontainer には `mirakc` コンテナが含まれないため、実放送波を使う場合は別途 Mirakc を用意して `MIRAKC_URL` を設定します（既定: `http://mirakc:40772`）。チューナーなしで簡易動作確認する場合は `MIRAKC_MOCK_STREAM=1` を利用できます。
- **個別起動**: `bun run --cwd packages/client dev`（Vite）/ `bun run --cwd packages/server dev`（Hono）で個別に起動することも可能です。
- **検証コマンド**: `bun run typecheck` / `bun run lint` / `bun test`
- **pgadmin**: <http://localhost:8080>（`admin@example.com` / `admin`、接続先はホスト `postgres` / ポート `5432` / ユーザー `postgres` / パスワード `password` / DB `koto`）

### ディレクトリ構成

```text
.
├── packages/
│   ├── server/                     # Hono + Prisma + FFmpeg ストリーミング / 録画 / 認証
│   └── client/                     # Vite + React 19 サーバー管理コンソール SPA
├── docs/
│   ├── server-architecture.html    # サーバー構成図（HTML 版）
│   ├── email-otp.md                # メール OTP ログイン設定ガイド
│   ├── access-login.md             # Cloudflare Access ログイン設定ガイド
│   └── plans/                      # roadmap.md + フェーズごとの計画
├── config/mirakc/config.yml        # Mirakc 設定テンプレート
├── tests/                          # Playwright E2E / UX / Visual テスト
├── compose.yaml                    # mirakc + postgres + app（本番ベース）
├── compose.{nvenc,qsv,vaapi,nvenc-vaapi}.yaml  # HW エンコーダ別オーバーレイ
├── compose.example.yaml            # チューナーデバイスのオーバーレイ例
├── Dockerfile                      # multi-stage（bun + ffmpeg + HW_ACCEL 切替）
├── .env.example                    # 環境変数テンプレート
├── biome.json / .commitlintrc.yaml
├── .github/workflows/              # integration.yaml / deployment.yaml
└── CLAUDE.md                       # 開発者・AI エージェント向け入口
```

## ライセンス

MIT License — Copyright (c) 2026 tkgstrator（[`LICENSE`](LICENSE) を参照）。
