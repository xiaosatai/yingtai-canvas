export const REGION_TONES = ['slate', 'blue', 'teal', 'amber', 'rose', 'violet'] as const
export const REGION_NAME_LIMIT = 80

export type RegionTone = (typeof REGION_TONES)[number]
export type RegionMeta = { id: string; name: string; tone: RegionTone; collapsed?: boolean }

export const isRegionCollapsed = (item: { region?: RegionMeta }) => item.region?.collapsed === true
