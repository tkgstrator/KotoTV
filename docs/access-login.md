# Cloudflare Access ログインの設定

アプリから開いたブラウザで Cloudflare Access の認証を通し、KotoTV にログインする機能です。**既定では無効**です。パスワード、Quick Connect、[メール OTP](email-otp.md) はこれまでどおり使えます。

- Access のポリシー（例: Family）で許可された人は、事前登録なしでログインできます。
- 同じメールアドレスの有効なメンバーがいれば、そのメンバーとしてログインします。
- いなければ、通常のメンバーを自動で作成します。名前が似ていても、メールアドレス未設定の既存ユーザーとは紐付けません。既存メンバーに使ってもらう場合は、**先に管理画面でメールアドレスを設定してください**。
- 無効化されたユーザーと管理者はログインできません。
- 初期設定が終わっていない場合、有効な管理者がいない場合、`AUTH_MODE=disabled` の場合は使えません。

## 構成

| ホスト | 公開範囲 | 用途 |
|--------|----------|------|
| `https://login.qleap.jp` | インターネット（Access で保護） | `GET /api/auth/access/authorize` **だけ** |
| `https://tv.qleap.jp` | WARP 経由のみ | それ以外のすべて（`/api/auth/access/exchange` を含む） |

サーバーは、ログイン用ホストに届いた他のパスとメソッドを、静的ファイルも含めてすべて 404 にします。逆に、他のホストでは `authorize` が 404 になります。判定には `Host` だけを使い、`X-Forwarded-Host` は `TRUST_PROXY=true` でも無視します。これは最後の防御なので、以下の Cloudflare 側の設定も必ず行ってください。

## 1. Cloudflare 側の設定

- **Access アプリケーション（Self-hosted）**
  - 対象は `login.qleap.jp` の**ホスト全体**にします。パスを限定すると、他のパスが Access を通らずに公開されます。
  - ポリシーは、許可する人を指定した **Allow** だけにします。**Bypass** と **Service Auth** は追加しないでください（サービストークンはサーバー側でも拒否します）。
  - **Application Audience (AUD) Tag** を控えます。アプリケーションを作り直すと値が変わります。
- **Tunnel の ingress**
  - ログイン用ホストは、必要なパスだけをサーバーに渡し、残りは 404 にします。
  - `httpHostHeader` は設定しないでください。`Host` が変わると、サーバーがログイン用ホストを判別できません。

  ```yaml
  ingress:
    - hostname: login.qleap.jp
      path: ^/api/auth/access/authorize$
      service: http://app:11575
    - hostname: login.qleap.jp
      service: http_status:404
    # 既存のルールはこの下に続ける
    - service: http_status:404
  ```

- **WAF カスタムルール（Block）**
  - `/cdn-cgi/` は Access 自身が使うため、除外します。

  ```txt
  http.host eq "login.qleap.jp"
  and not starts_with(http.request.uri.path, "/cdn-cgi/")
  and not (http.request.method eq "GET" and http.request.uri.path eq "/api/auth/access/authorize")
  ```

- **キャッシュとリダイレクト**：ログイン用ホストにキャッシュルールやリダイレクトルールを適用しないでください。
- **`tv.qleap.jp`**：公開 DNS や公開 Tunnel には追加せず、WARP 経由のみのままにします。

## 2. サーバーの環境変数

`.env` に設定し、`docker compose up -d` でコンテナを作り直します。

| 変数 | 内容 |
|------|------|
| `CF_ACCESS_TEAM_DOMAIN` | チームドメイン（例: `family.cloudflareaccess.com`） |
| `CF_ACCESS_AUD` | Access アプリケーションの AUD タグ（64 桁の 16 進数） |
| `CF_ACCESS_AUTHORIZE_URL` | `https://login.qleap.jp/api/auth/access/authorize` |

- 3 つすべてが空なら無効です。**一部だけ設定した場合や形式が正しくない場合、サーバーは起動しません。**
- 署名鍵の取得のため、サーバーからチームドメインへ HTTPS（443）で接続できる必要があります。鍵の更新には自動で追従します。
- サーバーの時計を NTP で合わせてください。30 秒を超えて遅れていると、発行直後のトークンを拒否します。

## 3. ログインの流れ

`GET /api/auth/status` の `accessLoginEnabled` が `true` なら使えます。URL は `accessAuthorizeUrl` で、無効なときは `null` です。

1. アプリが `verifier` と `state` を作ります。どちらも 32 バイトの乱数で、パディングなしの base64url（43 文字）にします。
2. ブラウザで `accessAuthorizeUrl` を次のクエリ付きで開きます。
   - `code_challenge`：`verifier` の S256
   - `code_challenge_method=S256`
   - `state`
   - `redirect_uri=kototv://auth/callback`（固定）
3. Access の認証後、サーバーが `Cf-Access-Jwt-Assertion` を検証し、`kototv://auth/callback?code=...&state=...` へ 302 でリダイレクトします。
4. アプリが `state` の一致を確認し、WARP 側の `POST /api/auth/access/exchange` に `code`、`codeVerifier`、`deviceName`、`platform`、`clientName` を送ります。応答の JSON は通常のログインと同じですが、Cookie は設定しません。以降は `token` を Bearer トークンとして使います。

- コードは 1 回限りです。有効期限は、発行から 90 秒と Access トークンの期限の早い方です。
- `verifier` が違う場合も、コードは無効になります。
- DB にはコードのハッシュだけを保存します。期限切れのものは 1 時間ごとに削除します。
- 管理者がメールアドレスの変更、無効化、削除などを行うと、関係するアドレスの未使用コードは無効になります。

| 応答 | `authorize` | `exchange` |
|------|-------------|------------|
| 400 | クエリが不正（リダイレクトしない） | 本文が不正 |
| 401 | Access のトークンがない、または無効 | コードが無効、期限切れ、使用済み、または `verifier` が違う |
| 403 | ─ | 無効化されたユーザーまたは管理者 |
| 404 | ホストまたはメソッドが違う | ログイン用ホストに送っている |
| 503 | 機能が無効、または署名鍵を取得できない | 機能が無効 |

## アクセスを取り消すとき

Access のポリシーから外しても、**発行済みの KotoTV セッションは残ります**。ユーザー管理画面でそのユーザーを無効化してください。削除しただけでは、ポリシーで許可されている限り、次のログインで新しいメンバーが作成されます。

## 参考

- [Validate JWTs（Cloudflare）](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
- [Application token（Cloudflare）](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/)
