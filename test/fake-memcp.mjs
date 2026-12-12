#!/usr/bin/env node
// 假 zero-memcp daemon stdio：按行读 JSON-RPC，回一个 tools/call 结果。
//
// 它存在是为了让「换传输不该改变语义」这条断言能在没有真服务时跑完：
// 同一个 cmd 走 http 与走 stdio，拿到的正文必须相同。
import { createInterface } from 'node:readline'

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\n')
    return
  }
  if (m.id === undefined) return
  process.stdout.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: m.id,
      result: { content: [{ type: 'text', text: 'stdio:' + m.params.arguments.cmd }] },
    }) + '\n',
  )
})
