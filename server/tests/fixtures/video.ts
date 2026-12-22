import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const run = promisify(execFile)

/** Color bars for unit tests; the UI fixture animates an original bundled print locally. */
export async function sampleVideo(print = false): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'studio-sample-video-'))
  try {
    const file = join(dir, 'sample.mp4')
    await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        ...(print
          ? [
              '-i',
              fileURLToPath(new URL('../../samples/sample-sun.webp', import.meta.url)),
              '-vf',
              "zoompan=z='min(1+on*0.0015,1.25)':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=144:s=1280x720:fps=24",
            ]
          : ['-f', 'lavfi', '-i', 'testsrc2=size=96x54:rate=12:duration=0.75']),
        '-an',
        '-threads',
        '1',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-pix_fmt',
        'yuv420p',
        file,
      ],
      { timeout: 10_000, windowsHide: true, maxBuffer: 64 * 1024 },
    )
    return await readFile(file)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
