import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { StackSimple } from '@phosphor-icons/react'
import { defaultBranding, type Branding } from '../../shared/branding.ts'
import { api } from './api.ts'

const BrandContext = createContext<{ brand: Branding; publish: (brand: Branding) => void } | null>(null)
export function useBrand() {
  return useContext(BrandContext)!
}

export function BrandProvider({ children }: { children: ReactNode }) {
  const [brand, setBrand] = useState(defaultBranding)
  useEffect(() => {
    let active = true
    function refresh() {
      if (document.hidden) return
      void api<Branding>('/branding')
        .then((value) => {
          if (active) setBrand((old) => (value.revision > old.revision ? value : old))
        })
        .catch(() => {
          /* A failed brand lookup should never block a board. */
        })
    }
    refresh()
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])
  useEffect(() => {
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
    if (icon) icon.href = brand.logo ?? 'data:,'
  }, [brand.logo])
  return <BrandContext.Provider value={{ brand, publish: setBrand }}>{children}</BrandContext.Provider>
}

export function BrandMark({ name, logo }: Pick<Branding, 'name' | 'logo'>) {
  const [failed, fail] = useState<string>()
  return (
    <>
      {logo && logo !== failed ? (
        <img src={logo} alt="" draggable={false} onError={() => fail(logo)} />
      ) : (
        <StackSimple aria-hidden weight="fill" />
      )}
      <strong dir="auto">{name}</strong>
    </>
  )
}
