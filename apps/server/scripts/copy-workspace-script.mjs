import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const from = join(root, 'scripts', 'create-workspace.ps1')
const to = join(root, 'dist', 'scripts', 'create-workspace.ps1')
mkdirSync(dirname(to), { recursive: true })
copyFileSync(from, to)
