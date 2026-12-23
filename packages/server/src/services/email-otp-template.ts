// HTML part of the sign-in code mail. Self-contained on purpose: the only resource is the inline logo
// attachment, and there are no links, scripts or remote requests that could carry tracking.

import { readFileSync } from 'node:fs'

const LOGO_CONTENT_ID = 'kototv-logo'

/** Inline attachment in the shape of the Cloudflare Email Sending REST API (snake_case `content_id`). */
export const EMAIL_OTP_LOGO = {
  content: readFileSync(new URL('../assets/email-otp-logo.png', import.meta.url)).toString('base64'),
  content_id: LOGO_CONTENT_ID,
  disposition: 'inline',
  filename: 'kototv-logo.png',
  type: 'image/png'
} as const

const GLOW =
  'radial-gradient(ellipse at 50% 48%,#711123,transparent 66%),linear-gradient(175deg,#100f14 20%,#340914 54%,#101013 80%)'

// Still waves for clients that keep inline gradients but drop the enhancements below (e.g. Gmail).
const STILL_WAVES = [
  'radial-gradient(ellipse 85% 62% at 30% 118%,transparent 98%,rgba(255,59,80,.8) 99%,transparent 100%)',
  'radial-gradient(ellipse 85% 62% at 72% 122%,transparent 98%,rgba(255,59,80,.45) 99%,transparent 100%)'
].join(',')

const FONT = "font-family:-apple-system,BlinkMacSystemFont,'Hiragino Sans','Yu Gothic',Meiryo,sans-serif"
const MONO = 'font-family:ui-monospace,monospace'

// Everything the mail needs is inline; clients may drop either style block without losing content.
// Backgrounds are never set through bgcolor attributes: those outlive stripped CSS and would leave the
// code as default black text on a black card.
const BASE_CSS = `
:root{color-scheme:light dark;supported-color-schemes:light dark}
.code{font-size:clamp(33px,10vw,48px)!important}
.code a{color:inherit!important;text-decoration:none!important}`

// The waves and logo settle within 4 seconds and never loop.
const ENHANCED_CSS = `
@supports (translate:0 0){
.hero{position:relative;overflow:hidden;background-image:${GLOW}!important}
.hero:before,.hero:after{content:"";position:absolute;width:145%;height:100px;border-radius:50%;left:-23%;top:43%;border-top:1px solid #ff3b50;box-shadow:0 -8px 22px #ff002848,0 -3px 0 #ff002833,0 -11px 0 #f925431c,0 -20px 0 #f9254312;transform:rotate(-9deg);animation:wave 4s ease-out both}
.hero:after{transform:rotate(10deg);opacity:.6;animation-direction:reverse}
.logo{position:relative;z-index:1;animation:logo 1s ease-out}
.brand{position:relative;z-index:2}
}
@keyframes wave{from{translate:-9% 10px}to{translate:0 0}}
@keyframes logo{from{transform:scale(.87)}to{transform:scale(1)}}
@media (prefers-reduced-motion:reduce){.hero:before,.hero:after,.logo{animation:none!important}}`

/** Render the mail body. `code` must already be validated as six ASCII digits; it is not escaped here. */
export function renderEmailOtpHtml(code: string): string {
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<meta name="format-detection" content="telephone=no,date=no,address=no,email=no,url=no">
<title>KotoTV ログインコード</title>
<style>${BASE_CSS}
</style>
<style>${ENHANCED_CSS}
</style>
</head>
<body style="margin:0;padding:0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td align="center" style="padding:16px 8px">
<table role="presentation" width="488" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:488px;background-color:#101013;border-radius:18px;border-collapse:separate;overflow:hidden">
<tr><td align="center" style="padding:0;background-color:#1c0b12;background-image:${STILL_WAVES},${GLOW};border-radius:18px 18px 0 0">
<div class="hero" style="padding:30px 0 21px;border-radius:18px 18px 0 0">
<img class="logo" src="cid:${LOGO_CONTENT_ID}" width="64" height="64" alt="" style="display:block;width:64px;height:64px;margin:0 auto;border:0;border-radius:15px;box-shadow:0 4px 20px rgba(6,4,5,.53)">
<div class="brand" style="margin-top:9px;${FONT};font-size:21px;font-weight:bold;line-height:1.2;letter-spacing:-.6px;color:#f8f8fa">KotoTV</div>
</div>
</td></tr>
<tr><td align="center" style="padding:9px 16px 0;${FONT};color:#f8f8fa">
<h1 style="margin:0 0 7px;font-size:20px;font-weight:bold;line-height:1.45;color:#f8f8fa">ログインコード</h1>
<p style="margin:0;font-size:13px;line-height:1.8;color:#c6c6cc">アプリに次の6桁を入力してください。</p>
<div class="code" style="margin:14px 0 6px;padding-left:.15em;${MONO};font-size:40px;font-weight:650;line-height:1.5;letter-spacing:.15em;font-variant-numeric:tabular-nums;white-space:nowrap;color:#f8f8fa;-webkit-user-select:all;user-select:all">${code}</div>
<p style="margin:0;font-size:13px;line-height:1.8;color:#c6c6cc">有効期限は発行から<b style="color:#ff8590">5分間</b>です。</p>
</td></tr>
<tr><td style="padding:26px 24px 23px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td align="center" style="border-top:1px solid #323239;padding-top:17px;${FONT};font-size:12px;line-height:1.9;color:#aaaab2">このコードは誰にも教えないでください。<br>心当たりがなければ、削除してください。</td></tr>
</table>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`
}
