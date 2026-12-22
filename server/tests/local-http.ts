import type { Express } from 'express'
import { once } from 'node:events'
import { randomInt } from 'node:crypto'

// A customized Windows ephemeral port range may include ports the Fetch standard forbids.
// Bind atomically in a high range and retry only local listener contention, not HTTP assertions.
export async function testServer(app: Express) {
  for (let attempt = 0; ; attempt++) {
    const server = app.listen(randomInt(20000, 48000), '127.0.0.1')
    try {
      await once(server, 'listening')
      return server
    } catch (e) {
      if (attempt >= 9 || (e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e
    }
  }
}
