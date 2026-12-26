import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'

// Many local builds share the same version. Compare runtime
// sources rather than trusting the version number or installation path.
export function browserBuild() {
  const hash = createHash('sha256')
  for (const folder of ['src', 'bridge']) {
    const dir = new URL('../' + folder + '/', import.meta.url)
    for (const file of readdirSync(dir).filter(name => name.endsWith('.mjs')).sort()) {
      const bytes = readFileSync(new URL(file, dir))
      hash.update(folder + '/' + file + '\0' + bytes.length + '\0').update(bytes)
    }
  }
  return hash.digest('hex')
}
