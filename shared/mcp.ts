export type AgentKey = {
  id: string
  name: string
  access: 'read' | 'edit' | 'full'
  admin?: boolean
  created: number
  expires: number
  lastUsed: number | null
}

export type AgentIssue = { key: AgentKey; token: string }
export type AgentChanges = { watching: boolean; revision: number; base: number; jobsVersion?: number }
