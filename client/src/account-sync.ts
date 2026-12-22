import type { AccountPreferences } from '../../shared/account-sync.ts'
import type { Summary } from '../../shared/types.ts'

// A link wins only if it belongs to the signed-in user. Ignore a stale or foreign saved pointer.
export function preferredProjectId(
  projects: readonly Pick<Summary, 'id'>[],
  requestedId: string,
  preferences: AccountPreferences,
) {
  return (
    projects.find(({ id }) => id === requestedId)?.id ??
    projects.find(({ id }) => id === preferences.lastProject)?.id ??
    projects[0]?.id
  )
}
