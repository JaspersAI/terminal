import type { Phase } from './phase.ts'

export interface OrbVibration {
  active: boolean
  scaleOffset: number
  glossX: number
  glossY: number
  haloScale: number
  haloOpacity: number
  waveScale: number
  waveOpacity: number
  rimGlow: number
}

const IDLE_VIBRATION: OrbVibration = {
  active: false,
  scaleOffset: 0,
  glossX: 32,
  glossY: 26,
  haloScale: 1,
  haloOpacity: 0,
  waveScale: 1,
  waveOpacity: 0,
  rimGlow: 0.2,
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

export function orbIsRadiating(phase: Phase): boolean {
  return phase === 'recording'
}

export function orbBaseScale(phase: Phase, hovering: boolean): number {
  if (phase === 'recording') return 1.14
  if (phase === 'opening') return 0.94
  return hovering ? 1.08 : 1
}

/**
 * Computes the Orb's luminous light vibration for a given frame (`elapsedMs`) and microphone energy
 * (`audioLevel` in `0..1`). Only when actively listening (`phase === 'recording'`) does the Orb
 * radiate across its outer aura waves, sphere scale, and inner specular highlight; all other phases
 * rest without radiation.
 */
export function orbVibration(phase: Phase, elapsedMs: number, audioLevel = 0): OrbVibration {
  if (!orbIsRadiating(phase)) return IDLE_VIBRATION

  const t = Math.max(0, elapsedMs) / 1000
  const level = clamp01(audioLevel)

  // Three incommensurate harmonics create a living, non-mechanical light vibration while listening.
  const primary = 0.5 + 0.5 * Math.sin(t * 7.2)
  const shimmer = 0.5 + 0.5 * Math.sin(t * 13.5 + 1.1)
  const ripple = 0.5 + 0.5 * Math.cos(t * 4.6 + 0.6)
  const energy = Math.min(1, 0.34 + 0.26 * primary + 0.16 * shimmer + 0.65 * level)

  return {
    active: true,
    scaleOffset: Number((0.025 * primary + 0.015 * shimmer + 0.08 * level).toFixed(4)),
    glossX: Number((32 + Math.sin(t * 4.8) * (7 + level * 6) + Math.cos(t * 9.3) * 2.5).toFixed(2)),
    glossY: Number((26 + Math.cos(t * 3.9) * (6 + level * 5) + Math.sin(t * 8.1) * 2).toFixed(2)),
    haloScale: Number((1.08 + 0.12 * energy + 0.05 * primary + 0.1 * level).toFixed(4)),
    haloOpacity: Number(Math.min(0.92, 0.42 + 0.34 * energy + 0.16 * level).toFixed(3)),
    waveScale: Number((1.16 + 0.18 * ripple + 0.08 * shimmer + 0.14 * level).toFixed(4)),
    waveOpacity: Number(Math.min(0.78, 0.22 + 0.28 * (1 - ripple * 0.5) + 0.22 * level).toFixed(3)),
    rimGlow: Number(Math.min(0.85, 0.34 + 0.26 * energy + 0.2 * level).toFixed(3)),
  }
}

export interface OrbBadgePlacement {
  /** Whether the badge sits above or below the Orb so it stays inside the viewport. */
  side: 'above' | 'below'
  /** Horizontal offset in px relative to the Orb's center so the badge does not clip off-screen. */
  shiftX: number
}

/**
 * Places a compact status/error badge directly above the Orb (or below when near the top bar) and
 * clamps it horizontally within the viewport so dragged Orbs near any edge keep feedback readable.
 */
export function orbBadgePlacement(options: {
  orbX: number
  orbY: number
  orbSize: number
  viewportWidth: number
  badgeWidth?: number
  minTopClearance?: number
  edgePad?: number
}): OrbBadgePlacement {
  const { orbX, orbY, orbSize, viewportWidth, badgeWidth = 220, minTopClearance = 84, edgePad = 12 } = options
  const side: 'above' | 'below' = orbY >= minTopClearance ? 'above' : 'below'
  const centerX = orbX + orbSize / 2
  const half = badgeWidth / 2
  const minCenter = edgePad + half
  const maxCenter = Math.max(minCenter, viewportWidth - edgePad - half)
  const clampedCenter = Math.max(minCenter, Math.min(maxCenter, centerX))
  return { side, shiftX: Math.round(clampedCenter - centerX) }
}
