/**
 * ARIB STD-B10 Part 2 Annex H (Table H-1) — content_nibble_level_1 / level_2 lookup.
 * lv1 = 0..11, 15 (lv1 = 14 / 0xE is extended nibble and must be ignored).
 * lv2 is strictly 0-indexed per ARIB STD-B10 Table H-1.
 */

export const ARIB_LV1: Record<number, string> = {
  0: 'ニュース/報道',
  1: 'スポーツ',
  2: '情報/ワイドショー',
  3: 'ドラマ',
  4: '音楽',
  5: 'バラエティ',
  6: '映画',
  7: 'アニメ/特撮',
  8: 'ドキュメンタリー/教養',
  9: '劇場/公演',
  10: '趣味/教育',
  11: '福祉',
  15: 'その他'
}

export const ARIB_LV2: Record<number, Record<number, string>> = {
  0: {
    0: '定時・総合',
    1: '天気',
    2: '特集・ドキュメント',
    3: '政治・国会',
    4: '経済・市況',
    5: '海外・国際',
    6: '解説',
    7: '討論・会談',
    8: '報道特番',
    9: 'ローカル・地域',
    10: '交通',
    15: 'その他'
  },
  1: {
    0: 'スポーツニュース',
    1: '野球',
    2: 'サッカー',
    3: 'ゴルフ',
    4: 'その他の球技',
    5: '相撲・格闘技',
    6: 'オリンピック・国際大会',
    7: 'マラソン・陸上・水泳',
    8: 'モータースポーツ',
    9: 'マリン・ウィンタースポーツ',
    10: '競馬・公営競技',
    15: 'その他'
  },
  2: {
    0: '芸能・ワイドショー',
    1: 'ファッション',
    2: '暮らし・住まい',
    3: 'グルメ・料理',
    4: 'ショッピング・通販',
    5: '健康・医療',
    6: 'イベント',
    7: '番組紹介・お知らせ',
    15: 'その他'
  },
  3: {
    0: '国内ドラマ',
    1: '海外ドラマ',
    2: '時代劇',
    15: 'その他'
  },
  4: {
    0: '国内ロック・ポップス',
    1: '海外ロック・ポップス',
    2: 'クラシック・オペラ',
    3: 'ジャズ・フュージョン',
    4: '歌謡曲・演歌',
    5: 'ライブ・コンサート',
    6: 'ランキング・リクエスト',
    7: 'カラオケ・のど自慢',
    8: '民謡・邦楽',
    9: '童謡・キッズ',
    10: '民族音楽・ワールドミュージック',
    15: 'その他'
  },
  5: {
    0: 'クイズ',
    1: 'ゲーム',
    2: 'トークバラエティ',
    3: 'お笑い・コメディ',
    4: '音楽バラエティ',
    5: '旅バラエティ',
    6: '料理バラエティ',
    15: 'その他'
  },
  6: {
    0: '洋画',
    1: '邦画',
    2: 'アニメ',
    15: 'その他'
  },
  7: {
    0: '国内アニメ',
    1: '海外アニメ',
    2: '特撮',
    15: 'その他'
  },
  8: {
    0: '社会・時事',
    1: '歴史・紀行',
    2: '自然・動物・環境',
    3: '宇宙・科学・医学',
    4: 'カルチャー・伝統文化',
    5: '文学・文芸',
    6: 'スポーツ教養',
    7: 'ドキュメンタリー全般',
    8: 'インタビュー・討論',
    15: 'その他'
  },
  9: {
    0: '現代劇・新劇',
    1: 'ミュージカル',
    2: 'ダンス・バレエ',
    3: '落語・演芸',
    4: '歌舞伎・古典',
    15: 'その他'
  },
  10: {
    0: '旅・釣り・アウトドア',
    1: '園芸・ペット・手芸',
    2: '音楽・美術・工芸',
    3: '囲碁・将棋',
    4: '麻雀・パチンコ',
    5: '車・オートバイ',
    6: 'コンピュータ・TVゲーム',
    7: '会話・語学',
    8: '幼児・小学生',
    9: '中学生・高校生',
    10: '大学生・受験',
    11: '生涯教育・資格',
    12: '教育問題',
    15: 'その他'
  },
  11: {
    0: '高齢者',
    1: '障害者',
    2: '社会福祉',
    3: 'ボランティア',
    4: '手話',
    5: '文字(字幕)',
    6: '音声解説',
    15: 'その他'
  },
  15: {
    15: 'その他'
  }
}

const MAJOR_LABEL_TO_LV1 = new Map<string, number>(Object.entries(ARIB_LV1).map(([k, v]) => [v, Number(k)]))

/** Returns the ARIB major genre label, or null for lv1=14 (extended nibble) or unknown codes. */
export function aribMajorGenre(lv1: number): string | null {
  if (lv1 === 14) return null
  return ARIB_LV1[lv1] ?? null
}

/** Returns the ARIB sub-genre label, or null when lv1=14, lv2=15 ('その他'), or unknown. */
export function aribSubGenre(lv1: number, lv2: number): string | null {
  if (lv1 === 14 || lv2 === 15) return null
  return ARIB_LV2[lv1]?.[lv2] ?? null
}

/**
 * Convert an ARIB (lv1, lv2) pair to a display genre string.
 * Prefers the specific sub-genre when available (excluding 'その他'); falls back
 * to the major category label, and finally 'その他'.
 */
export function aribGenreToString(lv1: number, lv2: number): string {
  if (lv1 === 14) return 'その他'
  const sub = aribSubGenre(lv1, lv2)
  if (sub) return sub
  return ARIB_LV1[lv1] ?? 'その他'
}

/**
 * Extract deduplicated genre labels from mirakc's content nibble array,
 * skipping lv1=14 (0xE extended descriptor). Includes both sub-genre and major
 * genre labels so filtering and display remain consistent.
 */
export function extractProgramGenres(rawGenres?: Array<{ lv1: number; lv2: number }>): string[] {
  if (!rawGenres || rawGenres.length === 0) return []
  const labels: string[] = []
  for (const g of rawGenres) {
    if (g.lv1 === 14) continue
    labels.push(aribGenreToString(g.lv1, g.lv2))
  }
  return [...new Set(labels)]
}

/**
 * Expand a recording rule's `genres` array so numeric ARIB lv1 codes (e.g. '7'),
 * major category labels (e.g. 'アニメ/特撮'), and sub-genre labels (e.g. '国内アニメ')
 * all match against Program.genres seamlessly.
 */
export function expandGenreFilter(ruleGenres: string[]): string[] {
  if (ruleGenres.length === 0) return []
  const expanded = new Set<string>()

  const addLv1Family = (lv1: number) => {
    const major = ARIB_LV1[lv1]
    if (major) expanded.add(major)
    const subs = ARIB_LV2[lv1]
    if (subs) {
      for (const [lv2Key, label] of Object.entries(subs)) {
        if (Number(lv2Key) !== 15) expanded.add(label)
      }
    }
  }

  for (const raw of ruleGenres) {
    const token = raw.trim()
    if (!token) continue
    expanded.add(token)

    // Numeric ARIB lv1 code (e.g. '7' from RuleForm.tsx)
    if (/^\d{1,2}$/.test(token)) {
      const code = Number.parseInt(token, 10)
      if (code in ARIB_LV1) {
        addLv1Family(code)
      }
      continue
    }

    // Major category label (e.g. 'アニメ/特撮' from rule presets)
    const majorLv1 = MAJOR_LABEL_TO_LV1.get(token)
    if (majorLv1 !== undefined) {
      addLv1Family(majorLv1)
    }
  }

  return [...expanded]
}
