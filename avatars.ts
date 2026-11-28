import { t, type Locale, type MessageKey } from './i18n.ts';
import type { AssistantAvatar } from './rpc.ts';

type Eye = readonly [cx: number, cy: number, radius: number]
export type Lens = {
  id: string
  nameKey: MessageKey
  shell: string
  facet: string
  glint: string
  visor: readonly [x: number, y: number, w: number, h: number, radius: number]
  eyes: readonly Eye[]
  mark: string
}

export const lenses = [
  {
    id: 'lenses-v1-watch', nameKey: 'watchLens',
    shell: 'M7 40V25Q7 15 17 12L39 7Q46 6 51 13L56 20Q59 24 58 31L55 46Q54 51 48 52L21 56Q9 57 7 46Z',
    facet: 'M9 45L21 50L54 44L52 49L20 54Z', glint: 'M14 21Q16 17 21 16L30 14',
    visor: [12, 23, 40, 23, 10], eyes: [[24, 34, 6.5], [41, 33, 4.8]], mark: '',
  },
  {
    id: 'lenses-v1-prism', nameKey: 'prismLens',
    shell: 'M5 28Q5 23 10 20L28 9Q32 6 37 9L53 17Q59 20 59 26V41Q59 47 53 50L38 56Q34 58 29 55L20 49L12 50Q5 50 5 43Z',
    facet: 'M33 10L54 20L52 42L35 53L33 46Z', glint: 'M11 25L27 15',
    visor: [11, 23, 42, 22, 6], eyes: [[22, 32, 4.8], [42, 35, 6]], mark: '',
  },
  {
    id: 'lenses-v1-cross', nameKey: 'crossLens',
    shell: 'M24 6H40Q45 6 45 11V17H52Q59 17 59 24V38Q59 44 53 44H45V51Q45 57 39 57H25Q19 57 19 51V45H12Q5 45 5 39V24Q5 17 12 17H19V12Q19 6 24 6Z',
    facet: 'M20 45H44V50L39 54H25Z', glint: 'M25 12H36',
    visor: [9, 22, 46, 19, 6], eyes: [[20, 31.5, 4.8], [44, 31.5, 4.8]], mark: 'M29 31.5H35M32 28.5V34.5',
  },
  {
    id: 'lenses-v1-folio', nameKey: 'folioLens',
    shell: 'M6 16Q6 11 12 11H25Q29 11 33 16L45 9Q50 6 56 11L58 13V44Q58 49 53 51L36 57L27 52H12Q6 52 6 46Z',
    facet: 'M34 17L52 11V47L36 54Z', glint: 'M12 17H23L29 21M39 19L47 15',
    visor: [11, 24, 41, 21, 6], eyes: [[22, 34, 4.7], [40, 33, 5.6]], mark: '',
  },
  {
    id: 'lenses-v1-delta', nameKey: 'arrowLens',
    shell: 'M4 37Q5 31 14 25L43 6Q49 2 51 10L59 39Q61 47 53 48H41L34 55Q30 59 26 51L24 46L10 45Q3 45 4 37Z',
    facet: 'M47 11L55 41L43 45Z', glint: 'M17 28L39 14',
    visor: [19, 23, 32, 21, 9], eyes: [[31, 33.5, 6.2]], mark: 'M42 30L45 33.5L42 37',
  },
  {
    id: 'lenses-v1-owl', nameKey: 'eagleOwlLens',
    shell: 'M6 13Q5 7 10 10L23 18Q32 13 41 18L54 10Q59 7 58 14L55 38Q54 45 47 48L35 55Q32 58 28 55L18 49Q10 47 8 39Z',
    facet: 'M17 43L32 49L47 43L32 54Z', glint: 'M12 16L22 22M43 22L51 16',
    visor: [11, 24, 42, 20, 9], eyes: [[22, 33.5, 5.8], [42, 33.5, 5.8]], mark: '',
  },
  {
    id: 'lenses-v1-pulse', nameKey: 'pulse',
    shell: 'M8 14Q8 8 15 8H41L54 16Q57 18 57 23V46Q57 53 50 54H21L10 47Q8 45 8 40Z',
    facet: 'M42 10L54 18V45L49 51V21Z', glint: 'M15 14H37',
    visor: [12, 21, 40, 24, 6], eyes: [[23, 32.5, 5.8]], mark: 'M33 33H36L38 28L41 37L43 32H46',
  },
  {
    id: 'lenses-v1-trio', nameKey: 'trioLens',
    shell: 'M6 37Q6 28 14 23L17 16Q20 8 28 10L34 12L42 8Q50 6 53 14L54 22Q60 28 58 37L54 47Q52 54 46 54H18Q11 54 8 47Z',
    facet: 'M12 44L51 43L46 51H18Z', glint: 'M20 19L24 15L29 16M39 16L45 13',
    visor: [10, 24, 44, 21, 9], eyes: [[20, 34.5, 4.3], [32, 32, 5.2], [44, 34.5, 4.3]], mark: '',
  },
  {
    id: 'lenses-v1-fork', nameKey: 'tuningForkLens',
    shell: 'M8 12Q8 7 13 7H20Q24 7 24 12V21Q24 25 28 25H36Q40 25 40 21V12Q40 7 45 7H51Q56 7 56 13V38Q56 46 48 50L37 56Q32 59 27 56L16 50Q8 46 8 38Z',
    facet: 'M12 39L31 49L52 39L48 47L32 55L16 47Z', glint: 'M14 13V22M46 13V21',
    visor: [13, 29, 38, 16, 8], eyes: [[24, 36.5, 4.8], [40, 36.5, 4.8]], mark: '',
  },
  {
    id: 'lenses-v1-orbit', nameKey: 'orbitLens',
    shell: 'M8 30Q13 12 28 9Q45 5 52 21Q59 20 61 25Q63 30 56 37L51 41Q47 54 33 56Q20 58 13 47Q5 48 3 43Q1 38 8 30Z',
    facet: 'M4 41Q16 43 34 34Q49 27 58 23L60 26Q51 37 35 44Q17 50 6 46Z', glint: 'M17 22Q21 15 30 14',
    visor: [16, 24, 32, 18, 9], eyes: [[31.5, 32.5, 6.5]], mark: '',
  },
] as const satisfies readonly Lens[]

const palette = [
  ['amber', 'amberColor', '#E5A44F'],
  ['lagoon', 'lagoonColor', '#5FAECC'],
  ['jade', 'jadeColor', '#65B89C'],
  ['iris', 'irisColor', '#AE94D3'],
  ['coral', 'coralColor', '#E88C76'],
  ['brass', 'brassColor', '#C9AF67'],
  ['tide', 'tideColor', '#62B5B1'],
  ['periwinkle', 'periwinkleColor', '#929CDD'],
  ['rose', 'roseColor', '#D88CA7'],
  ['slate', 'slateColor', '#879BAA'],
] as const

export function lensName(lens: Lens, locale: Locale = 'ru') {
  return t(locale, lens.nameKey)
}

export function avatarPalette(locale: Locale = 'ru') {
  return palette.map(([color, key, hex]) => [color, t(locale, key), hex] as const)
}

type RGB = readonly [number, number, number]
const white: RGB = [1, 1, 1]
const black: RGB = [0, 0, 0]
const colors = new Map<string, string>(palette.map(([key, , hex]) => [key, hex]))

export const hexColorPattern = /^#[0-9a-f]{6}$/i

export function avatarColorHex(color: string) {
  return colors.get(color) ?? (hexColorPattern.test(color) ? color : '#879BAA')
}

function linear(c: number) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

function hex(rgb: RGB) {
  const channels = rgb.map(value => {
    const c = Math.max(0, Math.min(1, value))
    const s = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
    return Math.round(255 * s).toString(16).padStart(2, '0')
  })
  return '#' + channels.join('').toUpperCase()
}

export function lensFinish(color: string) {
  const source = avatarColorHex(color)
  const channel = (start: number) => linear(parseInt(source.slice(start, start + 2), 16) / 255)
  const rgb: RGB = [channel(1), channel(3), channel(5)]
  const y = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
  let base = rgb
  if (y < 0.16) base = mix(rgb, white, (0.16 - y) / (1 - y))
  if (y > 0.52) base = mix(rgb, black, 1 - 0.52 / y)
  return { base: hex(base), hi: hex(mix(base, white, 0.48)), shade: hex(mix(base, black, 0.69)) }
}

export function automaticAvatar(profileId: string) {
  let hash = 0x811c9dc5
  for (const byte of new TextEncoder().encode(profileId)) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0
  }
  return {
    v: 1, kind: 'preset',
    presetId: lenses[hash % lenses.length].id,
    color: palette[(hash >>> 16) % palette.length][0],
  } as const
}

const quickEmojis = [
  ['🔭', 'telescopeEmoji'],
  ['🧭', 'compassEmoji'],
  ['🦉', 'owlEmoji'],
  ['🛰️', 'satelliteEmoji'],
  ['🛠️', 'toolsEmoji'],
  ['🪴', 'plantEmoji'],
  ['🧩', 'puzzleEmoji'],
  ['🦎', 'geckoEmoji'],
  ['💡', 'ideaEmoji'],
  ['📡', 'antennaEmoji'],
] as const

export function avatarEmojiChoices(locale: Locale = 'ru') {
  return quickEmojis.map(([emoji, key]) => [emoji, t(locale, key)] as const)
}

const emojiSegmenter = new Intl.Segmenter('ru', { granularity: 'grapheme' })

export function validateEmoji(input: string): string | null {
  const emoji = input.trim()
  if (!emoji || emoji.length > 32 || !/(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|^[#*0-9]\uFE0F?\u20E3$)/u.test(emoji)) return null
  return Array.from(emojiSegmenter.segment(emoji)).length === 1 ? emoji : null
}

const lensById = new Map<string, Lens>(lenses.map(lens => [lens.id, lens]))

export function resolveAvatarDisplay(profileId: string, avatar: AssistantAvatar | null) {
  if (avatar?.kind === 'emoji') return avatar
  const storedLens = avatar?.kind === 'preset' ? lensById.get(avatar.presetId) : undefined
  if (storedLens && avatar) return { kind: 'preset', lens: storedLens, color: avatar.color } as const
  const automatic = automaticAvatar(profileId)
  const lens = lensById.get(automatic.presetId) ?? lenses[0]
  return { kind: 'preset', lens, color: avatar?.color ?? automatic.color } as const
}
