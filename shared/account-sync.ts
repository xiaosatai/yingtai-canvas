import type { Drawing } from './types.ts'

export const themes = ['system', 'pine', 'blue', 'amber', 'graphite', 'midnight'] as const
export type Theme = (typeof themes)[number]

export type AccountPreferences = { lastProject?: string; theme?: Theme; drawing?: Drawing }
export type AccountPreferencePatch = { [K in keyof AccountPreferences]?: AccountPreferences[K] | null }
