export type Branding = {
  name: string
  logo: string | null
  revision: number
}

export const defaultBranding: Branding = { name: '映台画布', logo: null, revision: 0 }
export const maxLogoBytes = 1024 * 1024
export const maxBrandChars = 24
export const logoTypes = ['image/png', 'image/jpeg', 'image/webp']

export function nameProblem(name: string) {
  if (!name.trim()) return '请填写站点名称'
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)) return '名称不能包含换行或不可见控制字符'
  if (Array.from(name.trim()).length > maxBrandChars) return `站点名称最多 ${maxBrandChars} 个字符`
  return ''
}
