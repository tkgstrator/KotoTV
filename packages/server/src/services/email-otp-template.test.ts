import { describe, expect, test } from 'bun:test'
import { EMAIL_OTP_LOGO, renderEmailOtpHtml } from '@server/services/email-otp-template'

const CODE = '042917'
const html = renderEmailOtpHtml(CODE)
const withoutStyles = html.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/ style="[^"]*"/g, '')

describe('email OTP logo attachment', () => {
  test('matches the inline attachment contract of the Cloudflare REST API', () => {
    expect(Object.keys(EMAIL_OTP_LOGO).sort()).toEqual(['content', 'content_id', 'disposition', 'filename', 'type'])
    expect(EMAIL_OTP_LOGO).toMatchObject({ disposition: 'inline', type: 'image/png' })
    expect(html.match(/cid:[^"]+/g)).toEqual([`cid:${EMAIL_OTP_LOGO.content_id}`])
  })

  test('is a real 128x128 PNG', () => {
    const bytes = Buffer.from(EMAIL_OTP_LOGO.content, 'base64')
    expect(bytes.toString('base64')).toBe(EMAIL_OTP_LOGO.content)
    expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([128, 128])
  })
})

describe('renderEmailOtpHtml', () => {
  test('keeps the code as one contiguous run of text, with or without styles', () => {
    expect(html.split(CODE)).toHaveLength(2)
    expect(withoutStyles).toContain(`<div class="code">${CODE}</div>`)
    // A background that survives without CSS would hide the code behind default black text.
    expect(withoutStyles).not.toMatch(/bgcolor|background/i)
    expect(html).toContain('user-select:all')
    expect(html).not.toContain('482619')
  })

  test('has the approved Japanese copy and leaves the sender and subject to the headers', () => {
    const text = withoutStyles.replace(/<[^>]+>/g, '')
    for (const copy of [
      'アプリに次の6桁を入力してください。',
      '有効期限は発行から5分間です。',
      'このコードは誰にも教えないでください。',
      '心当たりがなければ、削除してください。'
    ]) {
      expect(text).toContain(copy)
    }
    expect(html).not.toMatch(/noreply|qleap|お知らせ/)
  })

  test('has no links, scripts, forms or remote resources', () => {
    expect(html).not.toMatch(/https?:|url\(|@import|<(?:a|script|link|form|iframe|object|svg)\b|\son\w+=/i)
    expect(html.match(/<img\b/g)).toHaveLength(1)
  })

  test('animates only finitely, never the code, and stops for reduced motion', () => {
    const names = [...html.matchAll(/animation:([^;}]+)/g)].map((m) => m[1])
    expect(names).toEqual(['wave 4s ease-out both', 'logo 1s ease-out', 'none!important'])
    expect(html).not.toContain('infinite')
    expect(html).toContain(
      '@media (prefers-reduced-motion:reduce){.hero:before,.hero:after,.logo{animation:none!important}}'
    )
  })
})
