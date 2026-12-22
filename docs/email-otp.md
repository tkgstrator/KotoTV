# メール OTP ログインの設定

メンバーが、メールで届く 6 桁のコードを使ってログインできるようにする機能です。送信には Cloudflare Email Sending を使います。**既定では無効**で、設定しなければメールは一切送信されません。

- 対象は、管理者がメールアドレスを設定した**有効なメンバー**だけです（[自動登録](#自動登録任意)を有効にした場合を除く）。管理者はこれまでどおりパスワードでログインします。
- コードの有効期限は 5 分です。
- 再送信には 60 秒の間隔が必要です。
- メールは HTML とテキストの両方の形式で送ります。HTML を表示できない環境でも、テキストでコードを確認できます。
- ロゴ画像はメールに添付します。外部から読み込む画像やリンク、開封・クリックの計測は含みません。

## 1. Cloudflare 側の準備

- **送信ドメインを登録する**
  - ダッシュボードの **Compute > Email Service > Email Sending** で **Onboard Domain** を選び、送信元のドメイン（既定では `qleap.jp`）を追加します。
  - ドメインは同じアカウントの Cloudflare DNS で管理されている必要があります。
  - MX / SPF / DKIM のレコードは自動で追加されます。DMARC は、未設定の場合だけ `p=reject` で追加されます。同じドメインから他のサービスでもメールを送っている場合は、事前に影響を確認してください。
  - 反映には通常 5〜15 分、最長で 24 時間かかります。
- **Email preview をオフにする（重要）**
  - オンのままだと、ログインコードを含むメール本文が Cloudflare に約 7 日間保存され、Activity log から閲覧できます。
  - 新しく登録したドメインでは**自動的にオン**になります。最初のコードを送る前に、送信ドメインの設定で **Enable email preview** をオフにしてください。
  - API で変更する場合は、送信サブドメインの `preview_enabled` を `false` にします（[Update a sending subdomain](https://developers.cloudflare.com/api/resources/email_sending/subresources/subdomains/methods/edit/)）。
  - KotoTV サーバーはこの設定を確認も変更もしません。`EMAIL_OTP_CF_API_TOKEN` にドメイン設定用の権限を追加しないでください。
- **専用の API トークンを作る**
  - アカウント権限 **Email Sending: Edit** だけを付け、対象を該当アカウントに限定します（API リファレンスでの表記は `Email Sending Write`）。
  - 他の用途のトークンや Global API Key は使わないでください。
- **プランと制限を確認する**
  - Workers Free で送信できるのは、アカウントで確認済みの宛先アドレスだけです。家族のアドレスを宛先として確認しておくか、Workers Paid を利用してください。
  - 1 日の送信上限はアカウントごとに決まり、新しいアカウントでは低めです。確認済みの宛先は上限に含まれません。
  - 送信頻度にも制限があり、超えると送信に失敗します（HTTP 429）。
  - 最新の値は [Cloudflare の Limits](https://developers.cloudflare.com/email-service/platform/limits/) を参照してください。

## 2. サーバーの環境変数

`.env` に設定し、`docker compose up -d` でコンテナを作り直します。

| 変数 | 必須 | 内容 |
|------|------|------|
| `EMAIL_OTP_CF_ACCOUNT_ID` | ○ | Cloudflare のアカウント ID（32 桁の 16 進数） |
| `EMAIL_OTP_CF_API_TOKEN` | ○ | 上で作成した専用の API トークン |
| `EMAIL_OTP_HMAC_KEY` | ○ | コードのハッシュ化に使う鍵。32 バイト以上の乱数（16 進数なら 64 文字以上、または base64） |
| `EMAIL_OTP_FROM` | ─ | 送信元アドレス。既定は `noreply@qleap.jp`。表示名は `KotoTV` で固定 |
| `EMAIL_OTP_AUTO_PROVISION` | ─ | `true` で[自動登録](#自動登録任意)を有効にする。既定は `false` |

鍵は次のコマンドで生成できます。

```sh
openssl rand -hex 32
```

- 必須の 3 つがすべて空なら、機能は無効になります。
- **一部だけ設定した場合や形式が正しくない場合、サーバーは起動しません。** エラーには変数名だけが表示され、値は表示されません。
- トークンと鍵はコミットしたり、チャットや Issue に貼ったりしないでください。漏れた場合は Cloudflare でトークンを失効させ、両方を作り直してください。
- `EMAIL_OTP_HMAC_KEY` を変更すると、発行済みで未使用のコードは使えなくなります。

## 3. メンバーにメールアドレスを設定する

1. 管理者で管理コンソールにログインし、**ユーザー管理**（`/users`）を開きます。
2. 対象メンバーの編集画面で、サインイン用メールアドレスを入力して保存します。

- メンバーがまだいない場合は、先にユーザーを作成してから編集します。
- 管理者をメンバーに変更する場合は、変更を保存してからメールアドレスを設定します。

### 自動登録（任意）

`EMAIL_OTP_AUTO_PROVISION=true` にすると、未登録のメールアドレスにもコードを送り、検証に成功した時点で通常のメンバーを作成します。

- **サーバーに接続でき、メールを受け取れる人なら誰でもメンバーになれます。** 許可リストはありません。サーバーは WARP の内側など、信頼できる範囲だけに公開してください。
- 作成されるのは常に通常のメンバーで、パスワードではログインできません。表示名は「メンバー」なので、必要に応じて管理画面で変更してください。
- 無効化されたユーザーと管理者のアドレスには送りません。また、名前が似ていても、メールアドレス未設定の既存ユーザーとは紐付けません。
- 送信回数の上限は、24 時間でアドレスごとに 10 通、未登録アドレスへの合計で 50 通です。合計の上限に達しても、登録済みメンバーへの送信は止まりません。
- 未登録のアドレスは、上限の管理のため最長で約 25 時間 DB に保存し、その後削除します。
- 参加を取り消すときは、削除ではなく**無効化**してください。削除すると、同じアドレスで再登録できます。
- 確認済みでない宛先にも送るため、Workers Paid が必要です。
- 利用できるかどうかは、`GET /api/auth/status` の `emailOtpAutoProvision` で確認できます。

## 4. ログインの流れ

| API | 役割 |
|-----|------|
| `POST /api/auth/email-otp/request` | メールアドレスを受け取り、コードを送信する |
| `POST /api/auth/email-otp/verify` | コードを検証し、ログインを完了する |

- **WARP**：外出先から WARP 経由で接続している場合は、WARP を接続したままログインします。メール OTP は KotoTV へのログインであり、WARP の代わりにはなりません。WARP の端末登録で Cloudflare から届くコードとは別のものです。
- **サーバーからの通信**：送信のため、サーバーから `api.cloudflare.com` へ HTTPS（443）で接続できる必要があります。

## メールが届かないとき

- **まずは Quick Connect を使う**：ログイン済みの端末や管理コンソールで承認すれば、メールなしでログインできます。
- 迷惑メールフォルダを確認し、60 秒以上待ってから再送信してください。
- 管理者は次の点を確認してください。
  - 対象が有効なメンバーで、メールアドレスが正しく設定されていること（自動登録が有効なら未登録でも可）
  - Cloudflare の Email Sending の Activity log に、バウンスや抑止リスト（suppression list）による拒否がないこと
  - 送信ドメインの登録が完了し、送信上限に達していないこと
  - API トークンが有効で、Email Sending の権限があること

## 参考

- [Send emails（Cloudflare）](https://developers.cloudflare.com/email-service/get-started/send-emails/)
- [Email preview の設定（Cloudflare）](https://developers.cloudflare.com/email-service/configuration/domains/#email-preview)
- [Email Sending API リファレンス](https://developers.cloudflare.com/api/resources/email_sending/methods/send/)
