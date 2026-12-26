// A small example for a trusted operator at a terminal. Do not embed this
// decision in an agent or automatically confirm a preview supplied to you.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

export function inspect(args) {
  const [cli, file, recipe] = args
  if (!cli || !file || !isAbsolute(cli) || !isAbsolute(file)) throw Error('Use absolute CLI and plan paths.')
  const { plan, digest } = JSON.parse(readFileSync(file, 'utf8'))
  const hash = bytes => createHash('sha256').update(bytes).digest('hex')
  if (!plan || hash(JSON.stringify(plan)) !== digest || plan.version !== 1 ||
      !['explore', 'revise', 'promote'].includes(plan.action) ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(plan.operation) ||
      !(Date.parse(plan.expiresAt) > Date.now())) throw Error('Invalid, expired or altered plan.')
  const draw = plan.action === 'explore'
  if (args.length !== (draw ? 3 : 2)) throw Error('Supply a recipe path only for explore.')
  const flags = ['approve', '--operation', plan.operation]
  if (draw) {
    if (!isAbsolute(recipe) || hash(readFileSync(recipe)) !== plan.recipeHash) throw Error('Check the recipe path and bytes.')
    flags.push('--recipe', recipe)
  }
  return { cli, flags, plan, digest }
}

async function main() {
  const { cli, flags } = inspect(process.argv.slice(2))
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw Error('Approval requires an interactive terminal.')
  // The CLI reads the plan from its private home, pairs, checks the live
  // target and presents the authoritative proposal in the terminal.
  const result = spawnSync(cli, flags, { stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main() } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
