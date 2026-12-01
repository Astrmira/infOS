/** 骷髅兜帽少女建模源稿的 TS 移植；Antigravity Designer，CC BY-NC-SA 4.0。 */
import { YsmModel, mix, paint, rgba, type FacePainter, type Color } from '../../src/authoring'

const HOOD_TOP = '#FBF9FF'
const HOOD_LIGHT = '#F6F4FC'
const HOOD_MID = '#ECE9F5'
const HOOD_SHADE = '#DCD8EA'
const HOOD_DEEP = '#C6C1D8'
const HOOD_INNER = '#B8B2CC'
const HAIR_BRIGHT = '#F7F4FD'
const HAIR_HIGHLIGHT = '#F2EEFA'
const HAIR_LIGHT = '#EBE6F7'
const HAIR_MID = '#E3DDF2'
const HAIR_SHADE = '#D7D0EB'
const HAIR_DEEP = '#C9C0E2'
const HAIR_SHADOW = '#B9AED8'
const DARK_BLACK = '#3E3B4D'
const DARK_SOCKET_TOP = '#3C394B'
const DARK_SOCKET_BOT = '#58546A'
const DARK_CHARCOAL = '#4D4A5D'
const DARK_MID = '#5D596E'
const DARK_PLEAT = '#434052'
const SKIN_LIGHT = '#FCF1F2'
const SKIN_MID = '#F8E7EB'
const SKIN_BLUSH = '#EECCD7'
const SKIN_SHADE = '#DDB9C5'
const EYE_LASH = '#49465B'
const EYE_IRIS_OUT_T = '#7D7996'
const EYE_IRIS_IN_T = '#8B87A4'
const EYE_IRIS_OUT_B = '#B5B1CA'
const EYE_IRIS_IN_B = '#CCC8DF'
const EYE_SCLERA_T = '#B8B3C9'
const EYE_SCLERA_B = '#F4F2FA'
const CLOTH_WHITE = '#F5F3FA'
const CLOTH_SHADE = '#E6E3F0'
const SLEEVE_GREY = '#CCC8DA'
const SOCK_WHITE = '#F3F0F8'
const SOCK_SHADE = '#E3E0ED'
const SOLE_LIGHT = '#DFDCE9'
const SOLE_SHADE = '#C9C5D6'
const EYE_INNER_X = 0.94
const EYE_WIDTH = 1.72
const EYE_BOTTOM_Y = 26.08
const EYE_HEIGHT = 1.24
const EYE_LASH_H = 0.34
const EYE_BROW_H = 0.28
const EYE_Z = -3.435

const frac = (n: number, count: number) => (count === 1 ? 0.5 : n / (count - 1))
function shade(color: Color, factor: number): Color {
  const [r, g, b, a] = rgba(color)
  const channel = (v: number) => Math.min(255, Math.trunc(Math.fround(v * Math.fround(factor))))
  return [channel(r), channel(g), channel(b), a]
}
function paintLegColumn(right: boolean): FacePainter {
  return (face, w, h) =>
    paint(w, h, (x, row) => {
      if (face === 'up') return SKIN_MID
      if (face === 'down') return SOCK_SHADE
      const y = 13 - ((row + 0.5) / h) * (13 - 4.5)
      let color: Color
      if (y > 12.15) color = mix(SKIN_MID, SKIN_SHADE, (y - 12.15) / 0.85)
      else if (y >= 9.9) color = mix(SKIN_MID, SKIN_LIGHT, ((12.15 - y) / (12.15 - 9.9)) * 0.65)
      else if (y >= 9.28) color = DARK_CHARCOAL
      else if (y >= 8.6) color = SOCK_WHITE
      else if (y >= 8 && right) color = DARK_CHARCOAL
      else
        color = mix(SOCK_WHITE, SOCK_SHADE, Math.max(0, Math.min(1, (8.6 - y) / (8.6 - 4.5))) * 0.5)
      const column = Math.floor((x * 4) / w)
      return column === 0 || column === 3 ? shade(color, 0.965) : color
    })
}
function paintUpperArm(): FacePainter {
  return (face, w, h) =>
    paint(w, h, (_, row) => {
      if (face === 'up') return CLOTH_WHITE
      if (face === 'down') return CLOTH_SHADE
      const y = 24.45 - ((row + 0.5) / h) * (24.45 - 19.5)
      if (y >= 22.15 && y <= 22.92) return CLOTH_SHADE
      if (y >= 19.5 && y <= 20.32) return SLEEVE_GREY
      return CLOTH_WHITE
    })
}
function paintForearmSleeve(): FacePainter {
  return (face, w, h) =>
    paint(w, h, (_, row) => {
      if (face === 'up') return CLOTH_WHITE
      if (face === 'down') return CLOTH_SHADE
      const y = 19.65 - ((row + 0.5) / h) * (19.65 - 12.9)
      if ((y >= 14.68 && y <= 15.32) || (y >= 13.48 && y <= 14.14)) return DARK_CHARCOAL
      if (y > 18.9) return CLOTH_WHITE
      if (y < 13.48) return mix(CLOTH_WHITE, CLOTH_SHADE, 0.35)
      return mix(CLOTH_WHITE, CLOTH_SHADE, Math.min(1, (18.9 - y) / (18.9 - 15.32)) * 0.25)
    })
}
function paintShoeLower(): FacePainter {
  return (face, w, h) =>
    paint(w, h, (_, r) => {
      const y = 2.95 - ((r + 0.5) / h) * (2.95 - 1.05)
      return (face === 'east' || face === 'west') && y >= 1.92 && y <= 2.6
        ? CLOTH_WHITE
        : DARK_CHARCOAL
    })
}
function paintPleatedSkirt(_bottom: number, _top: number): FacePainter {
  return (face, w, h) =>
    paint(w, h, (x, y) => {
      if (face === 'up' || face === 'down') return DARK_CHARCOAL
      const base = mix(DARK_MID, DARK_CHARCOAL, y / Math.max(1, h - 1))
      const pleat = Math.floor((x * 6) / w)
      if (face === 'north' || face === 'south') {
        if (pleat === 1 || pleat === 4) return mix(base, DARK_PLEAT, 0.55)
        if (pleat === 2 || pleat === 3) return mix(base, DARK_MID, 0.25)
      }
      return base
    })
}
function paintHeadSkinOnly(): FacePainter {
  return (face, w, h) =>
    paint(w, h, (c, r) => {
      if (face === 'down') return SKIN_SHADE
      if (face !== 'north') return mix(HAIR_MID, HAIR_SHADE, frac(r, h))
      const x = Math.abs(-2.85 + ((c + 0.5) / w) * 5.7),
        y = 31.95 - ((r + 0.5) / h) * 6.8
      if (y >= 28.65) return HAIR_MID
      if (y >= 27.85) return x >= 1.15 ? SKIN_SHADE : SKIN_MID
      if (y >= 26.02) return SKIN_LIGHT
      if (x >= EYE_INNER_X + EYE_WIDTH * (2 / 3) - 0.05) return SKIN_BLUSH
      return x >= EYE_INNER_X + EYE_WIDTH * (1 / 3) ? SKIN_MID : SKIN_LIGHT
    })
}
function paintEye3x2(right: boolean): FacePainter {
  const rows = [
    [EYE_SCLERA_T, EYE_IRIS_OUT_T, EYE_IRIS_IN_T],
    [EYE_SCLERA_B, EYE_IRIS_OUT_B, EYE_IRIS_IN_B],
  ]
  return (face, w, h) =>
    face === 'north'
      ? paint(
          6,
          4,
          (x, y) => rows[Math.floor(y / 2)]![right ? Math.floor(x / 2) : 2 - Math.floor(x / 2)]!,
        )
      : paint(w, h, () => [0, 0, 0, 0])
}
function paintTorsoDress(): FacePainter {
  return (face, w, h) =>
    paint(w, h, (x, r) => {
      if (face === 'up' || face === 'down') return DARK_CHARCOAL
      const y = 24.2 - ((r + 0.5) / h) * (24.2 - 16.5)
      if (face === 'north' && y >= 23.15 && Math.abs((x + 0.5) / w - 0.5) <= 0.36)
        return CLOTH_WHITE
      return mix(DARK_MID, DARK_CHARCOAL, face === 'north' ? (23.15 - y) / 6.65 : (24.2 - y) / 7.7)
    })
}
function paintHoodEyeSocket(): FacePainter {
  return (face, w, h) =>
    paint(w, h, (x, y) =>
      mix(
        DARK_SOCKET_TOP,
        DARK_SOCKET_BOT,
        face === 'north'
          ? (0.65 * y) / Math.max(1, h - 1) + (0.35 * x) / Math.max(1, w - 1)
          : frac(y, h),
      ),
    )
}
function paintHoodDomePanel(top = HOOD_TOP, bottom = HOOD_MID): FacePainter {
  return (face, w, h) =>
    paint(w, h, (_, y) => {
      if (face === 'up') return HOOD_TOP
      if (face === 'down') return HOOD_DEEP
      return mix(
        top,
        face === 'east' || face === 'west' ? mix(bottom, HOOD_SHADE, 0.4) : bottom,
        frac(y, h),
      )
    })
}
function paintHairSheet(top: string, bottom: string, stripes = true): FacePainter {
  return (face, w, h) =>
    paint(w, h, (x, y) => {
      if (face === 'up') return top
      if (face === 'down') return mix(bottom, HAIR_SHADE, 0.35)
      const color = mix(top, bottom, frac(y, h))
      if (stripes && (face === 'north' || face === 'south') && w >= 4)
        return shade(color, 1.015 - 0.045 * (Math.abs((x + 0.5) / w - 0.5) * 2) ** 1.5)
      return face === 'east' || face === 'west' ? shade(color, 0.96) : color
    })
}

function buildSeparateEyeLayer(m: YsmModel) {
  for (const [isRight, bone] of [
    [true, 'EyeRight'],
    [false, 'EyeLeft'],
  ] as const) {
    const ex0 = isRight ? -(EYE_INNER_X + EYE_WIDTH) : EYE_INNER_X
    const colW = EYE_WIDTH / 3.0
    m.addCube(bone, {
      origin: [ex0, EYE_BOTTOM_Y, EYE_Z],
      size: [EYE_WIDTH, EYE_HEIGHT, 0.03],
      painter: paintEye3x2(isRight),
      dimensions: { north: [6, 4] },
      name: `${bone}_3x2_iris_sclera`,
    })
    m.addCube(bone, {
      origin: [ex0, EYE_BOTTOM_Y + EYE_HEIGHT, EYE_Z - 0.005],
      size: [EYE_WIDTH, EYE_LASH_H, 0.03],
      solidColor: EYE_LASH,
      shareSides: true,
      name: `${bone}_lash`,
    })
    const browX0 = ex0 + colW
    m.addCube(bone, {
      origin: [browX0, EYE_BOTTOM_Y + EYE_HEIGHT + EYE_LASH_H, EYE_Z - 0.005],
      size: [colW, EYE_BROW_H, 0.03],
      solidColor: EYE_LASH,
      shareSides: true,
      name: `${bone}_brow_step`,
    })
  }
}
function buildSkullHood(m: YsmModel) {
  const Z_FRONT = -4.55
  m.addCube('SkullHood', {
    origin: [-3.5, 33.42, -3.2],
    size: [7.0, 0.58, 7.1],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_TOP),
    name: 'hood_crown_tier1',
  })
  m.addCube('SkullHood', {
    origin: [-4.05, 32.72, -3.95],
    size: [8.1, 0.78, 8.33],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_LIGHT),
    name: 'hood_crown_tier2',
  })
  m.addCube('SkullHood', {
    origin: [-4.18, 32.0, Z_FRONT],
    size: [8.36, 0.92, 9.13],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_LIGHT),
    name: 'hood_brow_top_slab',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-4.8, 31.35, -2.75],
    size: [0.82, 1.55, 7.15],
    painter: paintHoodDomePanel(HOOD_LIGHT, HOOD_MID),
    name: 'hood_upper_temple_step',
  })
  m.addCube('SkullHood', {
    origin: [-4.48, 30.48, -2.78],
    size: [8.96, 1.56, 7.36],
    painter: paintHoodDomePanel(HOOD_LIGHT, HOOD_MID),
    name: 'hood_eye_zone_core',
  })
  m.addCube('SkullHood', {
    origin: [-1.3, 30.48, Z_FRONT],
    size: [2.6, 1.56, 1.82],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_LIGHT),
    name: 'hood_nasal_bridge',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-3.38, 30.48, -4.22],
    size: [2.08, 1.54, 1.48],
    painter: paintHoodEyeSocket(),
    name: 'hood_eye_socket',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-4.3, 30.48, Z_FRONT],
    size: [0.92, 1.56, 0.35],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_LIGHT),
    name: 'hood_eye_outer_rim',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-5.14, 30.28, -2.78],
    size: [1.7, 2.38, 7.16],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_LIGHT),
    name: 'hood_eye_outer_temple',
  })
  m.addCube('SkullHood', {
    origin: [-4.35, 29.4, Z_FRONT],
    size: [8.7, 1.1, 1.8],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_LIGHT),
    name: 'hood_lower_brow_bar',
  })
  m.addCube('SkullHood', {
    origin: [-0.44, 30.08, Z_FRONT - 0.14],
    size: [0.88, 0.44, 0.18],
    gradient: [DARK_SOCKET_TOP, DARK_BLACK],
    shareSides: true,
    name: 'hood_skull_nose',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-2.82, 28.62, -3.86],
    size: [1.12, 0.8, 0.56],
    gradient: [DARK_MID, HAIR_SHADOW],
    shareSides: true,
    name: 'hood_arch_corner_shadow',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-4.88, 26.55, -3.02],
    size: [0.42, 3.76, 2.85],
    gradient: [DARK_SOCKET_TOP, DARK_CHARCOAL],
    shareSides: true,
    name: 'hood_side_recess_dark',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-4.05, 28.32, Z_FRONT],
    size: [1.25, 1.12, 1.65],
    painter: paintHoodDomePanel(HOOD_LIGHT, HOOD_MID),
    name: 'hood_arch_cheek_inner',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-5.14, 27.95, -4.35],
    size: [1.18, 2.47, 2.33],
    painter: paintHoodDomePanel(HOOD_LIGHT, HOOD_MID),
    name: 'hood_front_cheek_pillar',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-5.34, 26.45, -3.85],
    size: [0.98, 1.75, 0.83],
    painter: paintHoodDomePanel(HOOD_MID, HOOD_SHADE),
    name: 'hood_front_cheek_lower_lip',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-4.48, 25.55, -3.48],
    size: [0.94, 2.75, 1.22],
    gradient: [HOOD_SHADE, HOOD_INNER],
    shareSides: true,
    name: 'hood_inner_cheek_cushion',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-5.16, 25.6, -2.02],
    size: [0.76, 3.78, 0.88],
    painter: paintHoodDomePanel(HOOD_LIGHT, HOOD_MID),
    name: 'hood_side_under_notch_front',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-5.16, 25.6, -1.16],
    size: [0.76, 2.52, 0.86],
    painter: paintHoodDomePanel(HOOD_LIGHT, HOOD_MID),
    name: 'hood_side_under_notch_rear',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-5.16, 25.55, -0.32],
    size: [1.22, 7.23, 3.27],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_LIGHT),
    name: 'hood_rear_side_wall',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-4.84, 25.75, 2.75],
    size: [1.15, 6.75, 1.4],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_LIGHT),
    name: 'hood_rear_curve_step1',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-4.32, 25.95, 3.65],
    size: [1.15, 6.05, 1.1],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_LIGHT),
    name: 'hood_rear_curve_step2',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-4.48, 25.65, 3.35],
    size: [1.15, 2.35, 1.22],
    painter: paintHoodDomePanel(HOOD_LIGHT, HOOD_MID),
    name: 'hood_back_corner_lip',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-4.55, 25.25, -2.1],
    size: [1.1, 2.2, 5.4],
    gradient: [HOOD_SHADE, HOOD_INNER],
    shareSides: true,
    name: 'hood_inner_lining',
  })
  m.addCube('SkullHood', {
    origin: [-3.55, 26.05, 3.65],
    size: [7.1, 7.37, 1.07],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_LIGHT),
    name: 'hood_back_smooth_center',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-4.35, 26.05, 3.55],
    size: [0.9, 6.67, 1.02],
    painter: paintHoodDomePanel(HOOD_TOP, HOOD_LIGHT),
    name: 'hood_back_step_mid',
  })
  m.addMirroredCube('SkullHood', 'SkullHood', {
    origin: [-4.92, 25.95, 2.8],
    size: [0.68, 5.95, 1.36],
    painter: paintHoodDomePanel(HOOD_LIGHT, HOOD_MID),
    name: 'hood_back_step_outer',
  })
  m.addCube('SkullHood', {
    origin: [-4.55, 25.45, 2.45],
    size: [9.1, 0.72, 2.02],
    gradient: [HOOD_MID, HOOD_SHADE],
    name: 'hood_back_lower_hem',
  })
}
function buildBangsAndFrontHair(m: YsmModel) {
  m.addCube('HairBangs', {
    origin: [-1.68, 28.05, -3.76],
    size: [3.36, 1.37, 0.36],
    painter: paintHairSheet(HAIR_HIGHLIGHT, HAIR_LIGHT, false),
    name: 'bangs_main_sheet',
  })
  m.addCube('HairBangs', {
    origin: [-0.82, 27.18, -3.84],
    size: [0.84, 2.22, 0.38],
    painter: paintHairSheet(HAIR_BRIGHT, HAIR_HIGHLIGHT, false),
    name: 'bangs_center_tab_R',
  })
  m.addCube('HairBangs', {
    origin: [-0.02, 26.86, -3.91],
    size: [0.64, 2.54, 0.4],
    painter: paintHairSheet(HAIR_BRIGHT, HAIR_HIGHLIGHT, false),
    name: 'bangs_center_tab_L',
  })
  m.addMirroredCube('HairBangs', 'HairBangs', {
    origin: [-2.95, 28.05, -3.76],
    size: [0.78, 1.37, 0.36],
    painter: paintHairSheet(HAIR_LIGHT, HAIR_MID, false),
    name: 'bangs_outer_corner_tab',
  })
  function addFrontSheetSide(bone: string, sign: number) {
    function ox(xInner: number, width: number) {
      return sign < 0 ? -(xInner + width) : xInner
    }
    const dy = sign < 0 ? 0.0 : 0.35
    m.addCube(bone, {
      origin: [ox(2.66, 1.0), 21.8, -3.66],
      size: [1.0, 7.55, 0.46],
      painter: paintHairSheet(HAIR_BRIGHT, HAIR_HIGHLIGHT),
      name: `${bone}_sheet_cheek_main`,
    })
    m.addCube(bone, {
      origin: [ox(2.12, 1.32), 13.3 + dy * 0.5, -3.38],
      size: [1.32, 9.0, 0.46],
      pivot: [sign * 2.78, 22.3, -3.15],
      rotation: [2.2, 0.0, sign * -1.2],
      painter: paintHairSheet(HAIR_HIGHLIGHT, HAIR_LIGHT),
      name: `${bone}_sheet_chest_flow`,
    })
    m.addCube(bone, {
      origin: [ox(2.55, 0.85), 16.5, -3.56],
      size: [0.85, 4.4, 0.42],
      pivot: [sign * 2.95, 20.9, -3.35],
      rotation: [4.5, 0.0, sign * -1.8],
      painter: paintHairSheet(HAIR_LIGHT, HAIR_MID),
      name: `${bone}_sheet_side_wave_mid`,
    })
    m.addCube(bone, {
      origin: [ox(2.8, 0.78), 12.6, -3.38],
      size: [0.78, 4.1, 0.4],
      pivot: [sign * 3.2, 16.7, -3.18],
      rotation: [-3.0, 0.0, sign * -2.2],
      painter: paintHairSheet(HAIR_MID, HAIR_SHADE),
      name: `${bone}_sheet_side_wave_low`,
    })
    m.addCube(bone, {
      origin: [ox(2.18, 0.82), sign < 0 ? 12.1 : 12.3, -2.98],
      size: [0.82, 1.8, 0.4],
      painter: paintHairSheet(HAIR_MID, HAIR_SHADE, false),
      name: `${bone}_sheet_inner_tip`,
    })
    m.addCube(bone, {
      origin: [ox(2.9, 1.55), 18.2, -3.15],
      size: [1.55, 10.2, 0.52],
      pivot: [sign * 3.65, 28.4, -2.9],
      rotation: [2.0, 0.0, sign * -2.2],
      painter: paintHairSheet(HAIR_LIGHT, HAIR_MID),
      name: `${bone}_sheet_outer_upper`,
    })
    m.addCube(bone, {
      origin: [ox(2.65, 1.58), 12.75 - dy * 0.4, -2.86],
      size: [1.58, 6.8, 0.48],
      pivot: [sign * 3.45, 19.5, -2.62],
      rotation: [1.0, 0.0, sign * -3.2],
      painter: paintHairSheet(HAIR_LIGHT, HAIR_SHADE),
      name: `${bone}_sheet_outer_lower`,
    })
    m.addCube(bone, {
      origin: [ox(3.55, 0.72), sign > 0 ? 11.75 : 11.95, -2.55],
      size: [0.72, 2.15, 0.38],
      painter: paintHairSheet(HAIR_SHADE, HAIR_DEEP, false),
      name: `${bone}_sheet_outer_tip`,
    })
    m.addCube(bone, {
      origin: [ox(2.15, 1.8), 14.2, -2.42],
      size: [1.8, 13.8, 0.58],
      painter: paintHairSheet(HAIR_SHADE, HAIR_DEEP, false),
      name: `${bone}_sheet_inner_backing`,
    })
  }
  addFrontSheetSide('HairFrontRight', -1.0)
  addFrontSheetSide('HairFrontLeft', 1.0)
}
function buildBackHair(m: YsmModel) {
  m.addCube('HairBack', {
    origin: [-3.85, 13.25, 1.95],
    size: [7.7, 12.4, 1.28],
    pivot: [0.0, 25.65, 2.55],
    rotation: [-2.2, 0.0, 0.0],
    painter: paintHairSheet(HAIR_MID, HAIR_SHADE, false),
    name: 'hb_core_volume',
  })
  m.addMirroredCube('HairBack', 'HairBack', {
    origin: [-2.35, 13.35, 2.85],
    size: [0.98, 12.25, 0.65],
    pivot: [-1.86, 25.6, 3.18],
    rotation: [-2.8, 0.0, 0.0],
    painter: paintHairSheet(HAIR_MID, HAIR_SHADE, false),
    name: 'hb_inner_groove_channel',
  })
  m.addMirroredCube('HairBack', 'HairBack', {
    origin: [-4.32, 13.0, 2.15],
    size: [1.42, 12.6, 1.15],
    pivot: [-3.61, 25.6, 2.72],
    rotation: [-2.6, 0.0, 2.4],
    painter: paintHairSheet(HAIR_LIGHT, HAIR_MID),
    name: 'hb_outer_volume_drape',
  })
  m.addCube('HairBack', {
    origin: [-3.95, 23.0, 2.1],
    size: [7.9, 2.75, 1.12],
    painter: paintHairSheet(HAIR_MID, HAIR_SHADE, false),
    name: 'hb_hood_root_volume',
  })
  m.addCube('HairBack', {
    origin: [-1.52, 13.1, 3.18],
    size: [3.04, 12.6, 0.56],
    pivot: [0.0, 25.7, 3.46],
    rotation: [-3.2, 0.0, 0.0],
    painter: paintHairSheet(HAIR_HIGHLIGHT, HAIR_LIGHT),
    name: 'hb_center_base_sheet',
  })
  m.addCube('HairBack', {
    origin: [-0.78, 12.95, 3.36],
    size: [1.58, 12.7, 0.52],
    pivot: [0.0, 25.65, 3.62],
    rotation: [-3.5, 0.0, 0.0],
    painter: paintHairSheet(HAIR_BRIGHT, HAIR_HIGHLIGHT),
    name: 'hb_center_mid_ribbon',
  })
  m.addCube('HairBack', {
    origin: [-1.62, 12.75, 3.32],
    size: [0.95, 9.2, 0.44],
    pivot: [-1.15, 21.95, 3.54],
    rotation: [-4.2, 0.0, 1.2],
    painter: paintHairSheet(HAIR_BRIGHT, HAIR_HIGHLIGHT),
    name: 'hb_center_accent_R',
  })
  m.addCube('HairBack', {
    origin: [0.68, 13.2, 3.32],
    size: [0.92, 8.6, 0.44],
    pivot: [1.14, 21.8, 3.54],
    rotation: [-4.0, 0.0, -1.2],
    painter: paintHairSheet(HAIR_HIGHLIGHT, HAIR_LIGHT),
    name: 'hb_center_accent_L',
  })
  m.addMirroredCube('HairBackLower', 'HairBackLower', {
    origin: [-2.42, 12.65, 3.18],
    size: [1.05, 5.45, 0.56],
    pivot: [-1.9, 18.1, 3.46],
    rotation: [-4.8, 0.0, 1.8],
    painter: paintHairSheet(HAIR_HIGHLIGHT, HAIR_LIGHT),
    name: 'hb_lower_inner_bridge',
  })
  m.addMirroredCube('HairBack', 'HairBack', {
    origin: [-3.5, 18.55, 3.22],
    size: [1.5, 7.15, 0.62],
    pivot: [-2.75, 25.7, 3.53],
    rotation: [-3.8, 0.0, 4.8],
    painter: paintHairSheet(HAIR_BRIGHT, HAIR_HIGHLIGHT),
    name: 'hb_flank_upper_main',
  })
  m.addMirroredCube('HairBack', 'HairBack', {
    origin: [-3.65, 19.35, 3.48],
    size: [0.86, 6.2, 0.44],
    pivot: [-3.22, 25.55, 3.7],
    rotation: [-4.6, 0.0, 5.2],
    painter: paintHairSheet(HAIR_BRIGHT, HAIR_HIGHLIGHT),
    name: 'hb_flank_upper_layer2',
  })
  m.addMirroredCube('HairBack', 'HairBack', {
    origin: [-3.38, 16.35, 3.3],
    size: [1.08, 5.45, 0.58],
    pivot: [-2.84, 21.8, 3.59],
    rotation: [-9.8, 0.0, 4.0],
    painter: paintHairSheet(HAIR_HIGHLIGHT, HAIR_LIGHT),
    name: 'hb_side_mid_flick',
  })
  m.addMirroredCube('HairBackLower', 'HairBackLower', {
    origin: [-4.06, 12.0, 3.28],
    size: [1.58, 6.0, 0.64],
    pivot: [-3.27, 18.0, 3.6],
    rotation: [-4.2, 0.0, -3.8],
    painter: paintHairSheet(HAIR_BRIGHT, HAIR_HIGHLIGHT),
    name: 'hb_flank_lower_main',
  })
  m.addMirroredCube('HairBackLower', 'HairBackLower', {
    origin: [-3.86, 12.35, 3.22],
    size: [1.14, 5.55, 0.48],
    pivot: [-3.29, 17.9, 3.46],
    rotation: [-6.0, 0.0, -2.8],
    painter: paintHairSheet(HAIR_BRIGHT, HAIR_HIGHLIGHT),
    name: 'hb_flank_lower_petal2',
  })
  m.addMirroredCube('HairBackLower', 'HairBackLower', {
    origin: [-4.62, 12.1, 2.58],
    size: [1.32, 6.05, 0.72],
    pivot: [-3.96, 18.15, 2.94],
    rotation: [-4.5, 0.0, 2.8],
    painter: paintHairSheet(HAIR_HIGHLIGHT, HAIR_LIGHT),
    name: 'hb_outer_hip_sheet',
  })
  m.addMirroredCube('HairBackLower', 'HairBackLower', {
    origin: [-3.55, 11.15, 2.38],
    size: [1.55, 5.1, 0.98],
    pivot: [-2.78, 16.25, 2.87],
    rotation: [-4.2, 0.0, 1.5],
    painter: paintHairSheet(HAIR_LIGHT, HAIR_MID),
    name: 'hb_lower_side_volume',
  })
  m.addMirroredCube('HairBackLower', 'HairBackLower', {
    origin: [-3.05, 11.75, 3.45],
    size: [1.28, 5.2, 0.56],
    pivot: [-2.41, 16.95, 3.73],
    rotation: [-7.8, 0.0, 1.2],
    painter: paintHairSheet(HAIR_HIGHLIGHT, HAIR_LIGHT),
    name: 'hb_lower_rear_sweep',
  })
  m.addMirroredCube('HairBackLower', 'HairBackLower', {
    origin: [-3.58, 10.9, 2.88],
    size: [0.94, 1.85, 0.68],
    painter: paintHairSheet(HAIR_LIGHT, HAIR_MID, false),
    name: 'hb_tip_lowest_hip',
  })
  m.addMirroredCube('HairBackLower', 'HairBackLower', {
    origin: [-2.58, 11.45, 3.25],
    size: [0.86, 1.65, 0.52],
    painter: paintHairSheet(HAIR_HIGHLIGHT, HAIR_LIGHT, false),
    name: 'hb_tip_mid_hip',
  })
  m.addMirroredCube('HairBackLower', 'HairBackLower', {
    origin: [-4.68, 11.65, 2.68],
    size: [0.66, 1.55, 0.48],
    painter: paintHairSheet(HAIR_MID, HAIR_SHADE, false),
    name: 'hb_tip_outer_edge',
  })
  m.addCube('HairBackLower', {
    origin: [-1.48, 12.2, 3.38],
    size: [0.74, 1.4, 0.44],
    painter: paintHairSheet(HAIR_HIGHLIGHT, HAIR_LIGHT, false),
    name: 'hb_tip_center_R',
  })
  m.addCube('HairBackLower', {
    origin: [0.74, 12.35, 3.38],
    size: [0.72, 1.3, 0.44],
    painter: paintHairSheet(HAIR_HIGHLIGHT, HAIR_LIGHT, false),
    name: 'hb_tip_center_L',
  })
}
function buildChestMiniSkull(m: YsmModel) {
  m.addCube('ChestDecor', {
    origin: [-0.82, 22.18, -1.96],
    size: [1.64, 0.88, 0.36],
    gradient: [DARK_MID, DARK_BLACK],
    shareSides: true,
    name: 'chest_tie_knot',
  })
  m.addCube('ChestDecor', {
    origin: [-0.74, 21.34, -1.92],
    size: [1.48, 0.86, 0.3],
    gradient: [CLOTH_WHITE, CLOTH_SHADE],
    shareSides: true,
    name: 'chest_skull_center',
  })
  m.addMirroredCube('ChestDecor', 'ChestDecor', {
    origin: [-1.32, 21.36, -2.22],
    size: [0.62, 0.86, 0.56],
    gradient: [HOOD_TOP, CLOTH_WHITE],
    shareSides: true,
    name: 'chest_skull_cheek',
  })
  m.addCube('ChestDecor', {
    origin: [-0.72, 20.62, -2.18],
    size: [1.44, 0.76, 0.52],
    gradient: [HOOD_TOP, CLOTH_SHADE],
    shareSides: true,
    name: 'chest_skull_jaw',
  })
  m.addMirroredCube('ChestDecor', 'ChestDecor', {
    origin: [-0.72, 20.34, -2.2],
    size: [0.38, 0.38, 0.52],
    solidColor: CLOTH_WHITE,
    shareSides: true,
    name: 'chest_skull_tooth',
  })
}
function buildShoesWith3dSkull(m: YsmModel) {
  for (const [isRight, bone, x0] of [
    [true, 'RightLeg', -3.32],
    [false, 'LeftLeg', 0.02],
  ] as const) {
    m.addCube(bone, {
      origin: [x0, 4.5, -1.73],
      size: [3.3, 8.5, 3.46],
      painter: paintLegColumn(isRight),
      name: `${bone}_column`,
    })
    const sx0 = isRight ? x0 - 0.2 : x0 - 0.04
    const cx = sx0 + 1.77
    m.addCube(bone, {
      origin: [sx0, 0.0, -2.48],
      size: [3.54, 1.04, 4.44],
      gradient: [SOLE_LIGHT, SOLE_SHADE],
      name: `${bone}_shoe_sole`,
    })
    m.addCube(bone, {
      origin: [sx0 - 0.06, 1.02, -2.66],
      size: [3.66, 0.52, 4.62],
      solidColor: DARK_CHARCOAL,
      shareSides: true,
      name: `${bone}_shoe_bumper`,
    })
    m.addCube(bone, {
      origin: [sx0 - 0.04, 1.5, -2.52],
      size: [3.62, 1.48, 4.48],
      painter: paintShoeLower(),
      name: `${bone}_shoe_lower`,
    })
    m.addCube(bone, {
      origin: [sx0, 2.95, -2.28],
      size: [3.54, 1.2, 4.24],
      solidColor: DARK_CHARCOAL,
      name: `${bone}_shoe_upper`,
    })
    m.addCube(bone, {
      origin: [sx0 + 0.04, 4.15, -1.88],
      size: [3.46, 0.62, 3.8],
      solidColor: DARK_CHARCOAL,
      name: `${bone}_shoe_cuff`,
    })
    m.addCube(bone, {
      origin: [cx - 0.94, 3.04, -2.62],
      size: [1.88, 0.88, 0.42],
      gradient: [HOOD_TOP, CLOTH_WHITE],
      shareSides: true,
      name: `${bone}_skull_forehead`,
    })
    m.addCube(bone, {
      origin: [cx - 1.54, 2.16, -2.72],
      size: [0.62, 0.88, 0.34],
      gradient: [HOOD_TOP, CLOTH_WHITE],
      shareSides: true,
      name: `${bone}_skull_cheek_R`,
    })
    m.addCube(bone, {
      origin: [cx + 0.92, 2.16, -2.72],
      size: [0.62, 0.88, 0.34],
      gradient: [HOOD_TOP, CLOTH_WHITE],
      shareSides: true,
      name: `${bone}_skull_cheek_L`,
    })
    m.addCube(bone, {
      origin: [cx - 0.92, 2.66, -2.58],
      size: [0.64, 0.38, 0.14],
      solidColor: HAIR_MID,
      shareSides: true,
      name: `${bone}_skull_eye_hi_R`,
    })
    m.addCube(bone, {
      origin: [cx + 0.28, 2.66, -2.58],
      size: [0.64, 0.38, 0.14],
      solidColor: HAIR_MID,
      shareSides: true,
      name: `${bone}_skull_eye_hi_L`,
    })
    m.addCube(bone, {
      origin: [cx - 0.29, 2.56, -2.64],
      size: [0.58, 0.48, 0.22],
      solidColor: DARK_BLACK,
      shareSides: true,
      name: `${bone}_skull_bridge`,
    })
    m.addCube(bone, {
      origin: [cx - 0.92, 2.16, -2.56],
      size: [0.64, 0.52, 0.14],
      solidColor: DARK_BLACK,
      shareSides: true,
      name: `${bone}_skull_eye_R`,
    })
    m.addCube(bone, {
      origin: [cx + 0.28, 2.16, -2.56],
      size: [0.64, 0.52, 0.14],
      solidColor: DARK_BLACK,
      shareSides: true,
      name: `${bone}_skull_eye_L`,
    })
    m.addCube(bone, {
      origin: [cx - 0.3, 2.16, -2.68],
      size: [0.6, 0.4, 0.26],
      solidColor: HOOD_TOP,
      shareSides: true,
      name: `${bone}_skull_nose`,
    })
    m.addCube(bone, {
      origin: [cx - 0.94, 1.5, -2.68],
      size: [1.88, 0.66, 0.3],
      gradient: [CLOTH_WHITE, CLOTH_SHADE],
      shareSides: true,
      name: `${bone}_skull_jaw`,
    })
  }
}
export function buildSkullHoodieGirl() {
  const m = new YsmModel({
    identifier: 'geometry.model',
    width: 512,
    height: 512,
    texelsPerUnit: 3.0,
    boundsWidth: 3.0,
    boundsHeight: 3.5,
    boundsOffset: [0.0, 1.35, 0.0],
  })
  m.addBone('All', { pivot: [0.0, 0.0, 0.0] })
  m.addBone('Waist', { parent: 'All', pivot: [0.0, 13.0, 0.0] })
  m.addBone('Body', { parent: 'Waist', pivot: [0.0, 13.0, 0.0] })
  m.addBone('Skirt', { parent: 'Body', pivot: [0.0, 17.0, 0.0] })
  m.addBone('ChestDecor', { parent: 'Body', pivot: [0.0, 21.8, -1.7] })
  m.addBone('ElytraLocator', { parent: 'Body', pivot: [0.0, 23.0, 1.8] })
  m.addBone('BackpackLocator', { parent: 'Body', pivot: [0.0, 20.0, 2.0] })
  m.addBone('LeftShoulderLocator', { parent: 'Body', pivot: [4.4, 24.0, 0.0] })
  m.addBone('RightShoulderLocator', { parent: 'Body', pivot: [-4.4, 24.0, 0.0] })
  m.addBone('AllHead', { parent: 'Body', pivot: [0.0, 25.15, 0.0] })
  m.addBone('Head', { parent: 'AllHead', pivot: [0.0, 25.15, 0.0] })
  m.addBone('ViewLocator', { parent: 'Head', pivot: [0.0, 28.0, 0.0] })
  m.addBone('EyeRight', { parent: 'Head', pivot: [-1.78, 26.8, -3.43] })
  m.addBone('EyeLeft', { parent: 'Head', pivot: [1.78, 26.8, -3.43] })
  m.addBone('SkullHood', { parent: 'Head', pivot: [0.0, 29.5, 0.0] })
  m.addBone('HairBangs', { parent: 'Head', pivot: [0.0, 29.4, -3.45] })
  m.addBone('HairFrontRight', { parent: 'Head', pivot: [-2.9, 27.5, -2.2] })
  m.addBone('HairFrontLeft', { parent: 'Head', pivot: [2.9, 27.5, -2.2] })
  m.addBone('HairBack', { parent: 'Head', pivot: [0.0, 26.2, 2.8] })
  m.addBone('HairBackLower', { parent: 'HairBack', pivot: [0.0, 19.0, 3.0] })
  m.addBone('RightArm', { parent: 'Body', pivot: [-4.35, 23.5, 0.0], rotation: [0.0, 0.0, 5.8] })
  m.addBone('RightHand', { parent: 'RightArm', pivot: [-5.0, 13.8, 0.0] })
  m.addBone('RightHandLocator', { parent: 'RightHand', pivot: [-5.0, 13.4, -0.5] })
  m.addBone('LeftArm', { parent: 'Body', pivot: [4.35, 23.5, 0.0], rotation: [0.0, 0.0, -5.8] })
  m.addBone('LeftHand', { parent: 'LeftArm', pivot: [5.0, 13.8, 0.0] })
  m.addBone('LeftHandLocator', { parent: 'LeftHand', pivot: [5.0, 13.4, -0.5] })
  m.addBone('RightLeg', { parent: 'Waist', pivot: [-1.66, 13.0, 0.0] })
  m.addBone('LeftLeg', { parent: 'Waist', pivot: [1.66, 13.0, 0.0] })
  buildShoesWith3dSkull(m)
  m.addCube('Body', {
    origin: [-3.1, 16.5, -1.65],
    size: [6.2, 7.7, 3.3],
    painter: paintTorsoDress(),
    name: 'torso_core',
  })
  m.addCube('Body', {
    origin: [-1.05, 24.15, -1.05],
    size: [2.1, 1.2, 2.1],
    gradient: [SKIN_SHADE, SKIN_MID],
    name: 'neck',
  })
  m.addMirroredCube('Body', 'Body', {
    origin: [-2.45, 24.2, -1.55],
    size: [1.4, 0.95, 0.72],
    solidColor: DARK_BLACK,
    shareSides: true,
    name: 'neck_collar_shadow',
  })
  m.addCube('Skirt', {
    origin: [-3.55, 14.8, -1.95],
    size: [7.1, 2.3, 3.9],
    painter: paintPleatedSkirt(14.8, 17.1),
    name: 'skirt_upper',
  })
  m.addCube('Skirt', {
    origin: [-3.88, 12.68, -2.14],
    size: [7.76, 2.18, 4.28],
    painter: paintPleatedSkirt(12.68, 14.86),
    name: 'skirt_lower',
  })
  m.addCube('Skirt', {
    origin: [-1.55, 12.56, -2.24],
    size: [3.1, 1.9, 0.22],
    gradient: [DARK_CHARCOAL, DARK_PLEAT],
    shareSides: true,
    name: 'skirt_center_pleat_F',
  })
  m.addMirroredCube('Skirt', 'Skirt', {
    origin: [-3.75, 12.58, -2.22],
    size: [1.05, 1.75, 4.44],
    gradient: [DARK_CHARCOAL, DARK_BLACK],
    shareSides: true,
    name: 'skirt_side_pleat',
  })
  m.addMirroredCube('Skirt', 'Skirt', {
    origin: [-2.85, 12.48, -2.02],
    size: [1.32, 0.55, 4.04],
    solidColor: CLOTH_WHITE,
    shareSides: true,
    name: 'skirt_petticoat_peek',
  })
  buildChestMiniSkull(m)
  m.addMirroredCube('RightArm', 'LeftArm', {
    origin: [-5.85, 19.5, -1.78],
    size: [3.2, 5.35, 3.56],
    painter: paintUpperArm(),
    name: 'sleeve_upper',
  })
  m.addMirroredCube('RightArm', 'LeftArm', {
    origin: [-6.15, 12.9, -1.96],
    size: [3.7, 6.75, 3.92],
    painter: paintForearmSleeve(),
    name: 'sleeve_forearm',
  })
  m.addMirroredCube('RightHand', 'LeftHand', {
    origin: [-5.5, 13.05, -1.3],
    size: [2.4, 1.5, 2.6],
    solidColor: CLOTH_SHADE,
    shareSides: true,
    name: 'sleeve_inner_hand',
  })
  m.addCube('Head', {
    origin: [-2.85, 25.15, -3.4],
    size: [5.7, 6.8, 6.4],
    painter: paintHeadSkinOnly(),
    dimensions: { north: [32, 32] },
    name: 'head_base',
  })
  buildSeparateEyeLayer(m)
  buildSkullHood(m)
  buildBangsAndFrontHair(m)
  buildBackHair(m)
  return m
}
