// 没有框架，没有夹具：跑 `node test.mjs`，第一个断言挂掉就是失败。
//
// 覆盖的是「会悄悄错」的那几段：请求形状（正文不能拼进 cmd）、
// 整表的形状、片名与切片、以及报错要说清是哪个参数。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createClient, callMem, putRound, putPiece, roundPieces, chunkThinking, roundDirOf } from './index.mjs'

// ── 一张表怎么摊成片 ────────────────────────────────────────────────
{
  const p = roundPieces({ q: '问', a: '答', thought: '想', session: 's' })
  assert.deepEqual(Object.keys(p), ['q.md', 'a.md', 't/001.md'])
  assert.equal(p['q.md'], '问')

  // 空内容不出片：空的 a.md 会让「这一轮答了什么」有一个空答案，
  // 而空答案与没有答案在检索里是两件事。
  assert.deepEqual(Object.keys(roundPieces({ q: '问' })), ['q.md'])
  assert.deepEqual(roundPieces({}), {})

  // 长思维链切片，编号从 001 起、零填充三位。
  const many = roundPieces({ thought: 'x'.repeat(9000), limit: 4000 })
  assert.deepEqual(Object.keys(many), ['t/001.md', 't/002.md', 't/003.md'])

  // pieces 与 q/a/thought 合并，同名以 pieces 为准。
  const withExtra = roundPieces({ q: '问', pieces: { 'src.md': '出处', 'q.md': '覆盖' } })
  assert.equal(withExtra['src.md'], '出处')
  assert.equal(withExtra['q.md'], '覆盖')
}

// ── 切片只在空行或换行处切 ──────────────────────────────────────────
{
  assert.deepEqual(chunkThinking('', 100), [])
  assert.deepEqual(chunkThinking('短', 100), ['短'])
  const two = chunkThinking('a'.repeat(60) + '\n\n' + 'b'.repeat(60), 100)
  assert.equal(two.length, 2)
  assert.equal(two[0], 'a'.repeat(60))
}

// ── 对着一台假 zero-memcp 走一遍 ────────────────────────────────────
// 真服务不在的时候这条也能跑：要验的是请求的形状（JSON-RPC tools/call、
// name=mem、整表走 args、Bearer 头），不是服务端的实现。
const seen = []
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    const json = body ? JSON.parse(body) : null
    seen.push({ url: req.url, auth: req.headers.authorization, json })
    res.setHeader('content-type', 'application/json')
    if (json?.params?.arguments?.cmd === 'boom') {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, error: { message: '地址不存在' } }))
      return
    }
    if (json?.params?.arguments?.cmd?.includes('iserror')) {
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: json.id,
          result: { isError: true, content: [{ type: 'text', text: '动词拒绝了' }] },
        }),
      )
      return
    }
    const n = Object.keys(json?.params?.arguments?.args || {}).length
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: json.id,
        result: {
          content: [
            {
              type: 'text',
              text:
                n > 0
                  ? `ok ${n} pieces in A/b@main:sessions/s-1/2026-11-11/069/113032.322000-local`
                  : 'ok A/b@main:notes/2026-11-11/135/223126.005818-local.md',
            },
          ],
        },
      }),
    )
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const endpoint = `http://127.0.0.1:${server.address().port}`
const client = createClient({ endpoint, token: 'tok-1', identityName: 'weft' })

// 整表写入：cmd 里只有语法，片名与正文都在 args 里。
const round = await client.putRound({
  branch: 'A/b@main',
  path: 'record',
  session: 's-1',
  at: '2026-11-11T11:30:32.322+08:00',
  q: '问的是什么',
  a: '答的是什么',
  thought: '想',
})
assert.equal(round.dir, 'A/b@main:sessions/s-1/2026-11-11/069/113032.322000-local')
assert.deepEqual(round.pieces, ['a.md', 'q.md', 't/001.md'])

const req1 = seen.at(-1)
assert.equal(req1.url, '/mcp')
assert.equal(req1.json.method, 'tools/call')
assert.equal(req1.json.params.name, 'mem')
assert.equal(req1.auth, 'Bearer tok-1')
assert.equal(
  req1.json.params.arguments.cmd,
  'put record/ --branch A/b@main --session s-1 --at 2026-11-11T11:30:32.322+08:00',
)
// 正文一个字都不在 cmd 里：分号、换行、`--at` 字样都只是数据。
assert.deepEqual(req1.json.params.arguments.args, {
  'q.md': '问的是什么',
  'a.md': '答的是什么',
  't/001.md': '想',
})

// 单片写入：--as 说片名，正文走 vars。没给 path 就是分支根，不补斜杠。
const one = await client.putPiece({
  branch: 'A/b@main',
  session: 's-1',
  name: 'q.md',
  text: '单片',
  at: '2026-11-11T11:30:32.322+08:00',
})
assert.equal(one.dir, 'A/b@main:notes/2026-11-11/135/223126.005818-local.md')
const req2 = seen.at(-1)
assert.equal(
  req2.json.params.arguments.cmd,
  'put --branch A/b@main --session s-1 --as q.md --at 2026-11-11T11:30:32.322+08:00',
)
assert.equal(req2.json.params.arguments.vars.TEXT, '单片')

// 服务端的拒绝原样穿给调用方，不包成「调用失败」。
await assert.rejects(() => client.call('boom'), /地址不存在/)
await assert.rejects(() => client.call('iserror'), /动词拒绝了/)

// ── 缺参数要报出是哪个参数 ──────────────────────────────────────────
{
  const t = dummyTransport(client)
  await assert.rejects(() => putRound(t, { session: 's', q: '问' }), /branch is required/)
  await assert.rejects(() => putRound(t, { branch: 'A@b', q: '问' }), /session is required/)
  await assert.rejects(() => putRound(t, { branch: 'A@b', session: 's' }), /nothing to write/)
  await assert.rejects(() => putPiece(t, { branch: 'A@b', session: 's', name: 'q.md' }), /no text/)
  await assert.rejects(() => putPiece(t, { branch: 'A@b', session: 's', text: 'x' }), /name is required/)
}

// ── 回复解析：读不出轮次目录不算失败 ────────────────────────────────
{
  assert.equal(roundDirOf('ok 4 pieces in X@y:z'), 'X@y:z')
  assert.equal(roundDirOf('ok A/b@main:notes/x.md (…)'), null)
  assert.equal(roundDirOf(''), null)
}

// 一个只会收下请求、不真连服务端的传输，用来测参数校验。
function dummyTransport() {
  return { call: async () => 'ok 1 pieces in A/b@main:sessions/s/x', close() {} }
}

server.close()
console.log('ok — 传输形状、整表、单片、切片、报错')

// ── stdio：同一份 cmd 走两条路，语义必须一样 ────────────────────────
// 假子进程是 test/fake-memcp.mjs 这个真文件：把它内联成字符串就得在
// 字符串里再写一层转义，而转义写错时的症状是子进程退出，不是断言失败。
{
  const { createTransport } = await import('./transport.mjs')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')

  const here = dirname(fileURLToPath(import.meta.url))
  const fake = join(here, 'test', 'fake-memcp.mjs')

  const cfg = {
    transport: 'stdio',
    stdioCommand: process.execPath,
    stdioArgs: [fake],
    endpoint: 'http://127.0.0.1:1',
    token: '',
  }
  const t = createTransport(cfg, { authHeaders: () => ({}), debug: () => {} })
  const got = await t.call({ cmd: 'status' }, { timeoutMs: 5000 })
  assert.equal(got, 'stdio:status', `stdio 应把正文原样送回，实际 ${JSON.stringify(got)}`)
  t.close()

  // 写错的 transport 要当场报错，不能静默回落到 http：
  // 那会让「配了 stdio」的部署仍去打端口，症状是连不上一个根本没在跑的服务。
  assert.throws(
    () => createTransport({ ...cfg, transport: 'stdioo' }, { authHeaders: () => ({}) }),
    /transport 只能是 stdio 或 http/,
    '写错的 transport 必须报错',
  )
}
console.log('ok — stdio 子进程、写错的 mode 当场报错')

server.close()
