export type VideoRelayMode = 'manual' | 'origin' | 'object'

// The address and bucket inventory are deliberately absent from member-facing options.
export type VideoRelayView = {
  mode: VideoRelayMode
  revision: number
  origin: string
  profileId: string | null
  verifiedAt: number | null
  inherited: boolean
  hasEnvironment: boolean
  addresses: { address: string; public: boolean }[]
  profiles: { id: string; name: string; verified: boolean }[]
  pendingCleanup: number
}

export type ImageOptions = {
  allow8k: boolean
  videoLinks?: true
  videoRelay?: { mode: 'origin' | 'object'; revision: number }
}
