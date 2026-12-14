#!/usr/bin/env node
// 发布两个包名：本目录的实现，和 alias/ 下的薄壳。
//
// 为什么是一个脚本而不是两次手工 npm publish：两个包名必须发同一个版本，
// 手工发就会有一天忘了改 alias 的版本号或依赖范围，然后有人装到指向旧实现的
// 薄壳。这里每次从本目录的 package.json 取版本，写进 alias，再依次发布。
//
//   node publish.mjs            # 真发
//   node publish.mjs --dry-run  # 只打印要发什么
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const dry = process.argv.includes('--dry-run')
const registry = 'https://registry.npmjs.org/'

const main = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const aliasPath = join(root, 'alias', 'package.json')
const alias = JSON.parse(readFileSync(aliasPath, 'utf8'))

// 薄壳的版本与依赖范围都跟着实现走：同一个版本，且范围恰好覆盖它。
alias.version = main.version
alias.dependencies = { ...alias.dependencies, [main.name]: `^${main.version}` }
writeFileSync(aliasPath, JSON.stringify(alias, null, 2) + '\n')

for (const dir of [root, join(root, 'alias')]) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  console.log(`\n=== ${pkg.name}@${pkg.version}`)
  const args = ['publish', '--registry', registry, '--access', 'public']
  if (dry) args.push('--dry-run')
  // Windows 上 npm 是 npm.cmd，Node 20+ 拒绝直接 spawn .cmd（EINVAL），
  // 必须过 shell；非 Windows 不走 shell，免得参数被再解释一遍。
  const win = process.platform === 'win32'
  execFileSync(win ? 'npm.cmd' : 'npm', args, {
    cwd: dir,
    stdio: 'inherit',
    shell: win,
  })
}
