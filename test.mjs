// 没有框架，没有夹具：跑 `node test.mjs`，第一个断言挂掉就是失败。
//
// 覆盖的是「会悄悄错」的那几段：请求形状（正文不能拼进 cmd）、
// 整表的形状、片名与切片、以及报错要说清是哪个参数。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createClient, parseLandSpec, usableRoles, createTransport, callMem, putRound, putPiece, roundPieces, chunkThinking, roundDirOf } from './index.mjs'

// ── 一张表怎么摊成片 ────────────────────────────────────────────────
{
  const p = roundPieces({ q: '问', a: '答', thought: '想' })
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
// 落点由服务端给（role 的 --land），客户端读回来用。
let IDENTITY_LAND = 'A/b@main:chat'
// 这个身份能声明哪些 role（服务端算的，客户端只读）。
let IDENTITY_ROLES = ['zero-chat', 'zero-readonly']
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    res.setHeader('content-type', 'application/json')
    // /identity：落点从这条读（GET，没有 body）。
    if (req.url === '/identity') {
      seen.push({ url: req.url, auth: req.headers.authorization, json: null })
      res.end(JSON.stringify({ blocks: [], inject: false, land: IDENTITY_LAND, roles: IDENTITY_ROLES }))
      return
    }
    const json = body ? JSON.parse(body) : null
    seen.push({ url: req.url, auth: req.headers.authorization, json })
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
    // 联想：没带 --scope 的落空，带了的按 scope 名回一段可辨认的正文。
    if (json?.params?.arguments?.cmd?.startsWith('recall')) {
      const sc = json.params.arguments.vars?.S
      const text =
        !sc || sc === 'proj@fact' || sc === 'proj@record'
          ? `no matches${sc ? ' under scope ' + sc : ''}`
          : sc === 'proj@q'
            ? 'proj@q:s/2026-11-11/069/t/q.md (0.71)'
            : sc === 'proj@t'
              ? 'proj@q:s/2026-11-11/069/t/t/001.md (0.71)'
            : 'proj@thought:x.md (0.71)\n    ↳ 命中：推演'
      res.end(
        JSON.stringify({ jsonrpc: '2.0', id: json.id, result: { content: [{ type: 'text', text }] } }),
      )
      return
    }
    // hydrate：命中后按地址读回正文。
    if (json?.params?.arguments?.cmd === 'read $A') {
      const a = json.params.arguments.vars?.A || ''
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: json.id,
          result: { content: [{ type: 'text', text: `正文：${a}` }] },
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
                  ? `ok ${n} pieces in A/b@main:chat/2026-11-11/069/113032.322000-local`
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
  at: '2026-11-11T11:30:32.322+08:00',
  q: '问的是什么',
  a: '答的是什么',
  thought: '想',
})
assert.equal(round.dir, 'A/b@main:chat/2026-11-11/069/113032.322000-local')
assert.deepEqual(round.pieces, ['a.md', 'q.md', 't/001.md'])

const req1 = seen.at(-1)
assert.equal(req1.url, '/mcp')
assert.equal(req1.json.method, 'tools/call')
assert.equal(req1.json.params.name, 'mem')
assert.equal(req1.auth, 'Bearer tok-1')
assert.equal(
  req1.json.params.arguments.cmd,
  'put record/ --branch A/b@main --at 2026-11-11T11:30:32.322+08:00',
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
  name: 'q.md',
  text: '单片',
  at: '2026-11-11T11:30:32.322+08:00',
})
assert.equal(one.dir, 'A/b@main:notes/2026-11-11/135/223126.005818-local.md')
const req2 = seen.at(-1)
assert.equal(
  req2.json.params.arguments.cmd,
  'put --branch A/b@main --as q.md --at 2026-11-11T11:30:32.322+08:00',
)
assert.equal(req2.json.params.arguments.vars.TEXT, '单片')

// 服务端的拒绝原样穿给调用方，不包成「调用失败」。
await assert.rejects(() => client.call('boom'), /地址不存在/)
await assert.rejects(() => client.call('iserror'), /动词拒绝了/)

// ── 落盘钩子：一轮一次、去重、空轮不写 ───────────
{
  const record = client.record({ branch: 'A/b@main', path: 'record' })
  const out = await record({ q: '问', a: '答', thought: '想' })
  assert.ok(out.dir, '落盘钩子要给出轮次目录')
  assert.match(seen.at(-1).json.params.arguments.cmd, /^put record\/ --branch A\/b@main --at /)

  // 同一条答不写第二遍：答的全文哈希就是键。
  const n = seen.length
  assert.equal(await record({ q: '问', a: '答', thought: '想' }), null)
  assert.equal(seen.length, n, '重复的轮次不能再发一次请求')

  // 同一个问配不同的答要写（追问很常见）——前缀判重会把这一轮吃掉。
  assert.ok(await record({ q: '问', a: '答二' }))

  // 没有可写的片就不发请求。
  const m = seen.length
  assert.equal(await record({}), null)
  assert.equal(seen.length, m, '空轮次不该发请求')

  // thought:false 时思维链不进库。
  const noThought = client.record({ branch: 'A/b@main', thought: false })
  await noThought({ q: '问', a: '答三', thought: '这段不该出现' })
  assert.deepEqual(Object.keys(seen.at(-1).json.params.arguments.args), ['q.md', 'a.md'])
}

// ── 注入钩子：一层一条、命中即停、全落空返回空串 ───────
{
  const inject = client.inject({ scopes: ['proj@fact', 'proj@record', 'proj@thought'] })
  const before = seen.length
  const text = await inject('数据库选型')
  assert.match(text, /^<recalled_memories>/)
  assert.match(text, /推演/)

  // 三次 recall（fact 空、record 空、thought 命中）+ 一次 read（hydrate）。
  const calls = seen.slice(before).filter((c) => c.json.params.arguments.cmd.startsWith('recall'))
  assert.equal(calls.length, 3, '应该一层一条，命中即停')
  assert.deepEqual(
    calls.map((c) => c.json.params.arguments.vars),
    [
      { Q: '数据库选型', S: 'proj@fact' },
      { Q: '数据库选型', S: 'proj@record' },
      { Q: '数据库选型', S: 'proj@thought' },
    ],
  )
  // 查询词永远走 vars，不拼进 cmd。
  assert.equal(calls[0].json.params.arguments.cmd, 'recall $Q --scope $S')

  // 命中后要把正文读回来——只给地址等于把「去查」又丢回给模型。
  const reads = seen.slice(before).filter((c) => c.json.params.arguments.cmd === 'read $A')
  assert.equal(reads.length, 1, '命中后应该读回正文')
  assert.deepEqual(reads[0].json.params.arguments.vars, { A: 'proj@thought:x.md' })
  assert.match(text, /正文：proj@thought:x\.md/)

  // 命中轮次里的任何一片，都读它**所在的轮次目录**：
  // 一次 read 拿回问+答+全部思维链（服务端拼好的），而按片读只拿到一片——
  // 命中的是推理片就只有过程没结论，命中的是 q.md 就只有问题没有答案。
  const qHit = client.inject({ scopes: ['proj@q'] })
  const n3 = seen.length
  await qHit('数据库选型')
  assert.deepEqual(
    seen
      .slice(n3)
      .filter((c) => c.json.params.arguments.cmd === 'read $A')
      .map((c) => c.json.params.arguments.vars.A),
    ['proj@q:s/2026-11-11/069/t'],
    'q.md 命中要换成它所在的轮次目录，而不是那片自己',
  )

  // 命中思维链同理：t/001.md 也要换成轮次目录（去掉片名再去掉 t/）。
  const tHit = client.inject({ scopes: ['proj@t'] })
  const n4 = seen.length
  await tHit('数据库选型')
  assert.deepEqual(
    seen
      .slice(n4)
      .filter((c) => c.json.params.arguments.cmd === 'read $A')
      .map((c) => c.json.params.arguments.vars.A),
    ['proj@q:s/2026-11-11/069/t'],
    't/NNN.md 命中要换成它所在的轮次目录',
  )

  // hydrate:0 关掉展开。
  const off = client.inject({ scopes: ['proj@thought'], hydrate: 0 })
  const n2 = seen.length
  await off('数据库选型')
  assert.equal(
    seen.slice(n2).filter((c) => c.json.params.arguments.cmd === 'read $A').length,
    0,
    'hydrate:0 时不该读正文',
  )

  // 全部落空：返回空串，宿主直接跳过注入。
  const none = client.inject({ scopes: ['proj@fact'] })
  assert.equal(await none('无中生有'), '')

  // 没给范围就不带 scope 查一条。
  await client.inject({})('无中生有')
  assert.equal(seen.at(-1).json.params.arguments.cmd, 'recall $Q')
  assert.deepEqual(seen.at(-1).json.params.arguments.vars, { Q: '无中生有' })

  // 空问题不查：一次白往返也不该发。
  const k = seen.length
  assert.equal(await client.inject({ scopes: ['proj@fact'] })('  '), '')
  assert.equal(seen.length, k)
}

// ── 缺参数要报出是哪个参数 ──────────────────────────────────────────
{
  const t = dummyTransport(client)
  await assert.rejects(() => putRound(t, { q: '问' }), /branch is required/)
    await assert.rejects(() => putRound(t, { branch: 'A@b' }), /nothing to write/)
  await assert.rejects(() => putPiece(t, { branch: 'A@b', name: 'q.md' }), /no text/)
  await assert.rejects(() => putPiece(t, { branch: 'A@b', text: 'x' }), /name is required/)
}

// ── 回复解析：读不出轮次目录不算失败 ────────────────────────────────
{
  assert.equal(roundDirOf('ok 4 pieces in X@y:z'), 'X@y:z')
  assert.equal(roundDirOf('ok A/b@main:notes/x.md (…)'), null)
  assert.equal(roundDirOf(''), null)
}

// 一个只会收下请求、不真连服务端的传输，用来测参数校验。
function dummyTransport() {
  return { call: async () => 'ok 1 pieces in A/b@main:chat/x', close() {} }
}

// ── 落点：从 /identity 读，不猜 ──────────────────────────────────
{
  // 没有 branch/path 的 record 用 role 的 land 补上。
  IDENTITY_LAND = 'A/b@main:chat'
  const rec = createClient({ endpoint, token: 'tok-1' }).record({})
  await rec({ q: '问', a: '落点来自 land' })
  const cmd = seen.at(-1).json.params.arguments.cmd
  assert.match(cmd, /^put chat\/ --branch A\/b@main --at /, cmd)

  // land 为空：没有落点就不猜，不发 put。
  // 数的是 /mcp 的调用（读 /identity 本身也算一次请求）。
  IDENTITY_LAND = ''
  const puts = () => seen.filter((x) => x.url === '/mcp').length
  const before = puts()
  const rec2 = createClient({ endpoint, token: 'tok-1' }).record({})
  assert.equal(await rec2({ q: '问', a: '没有落点' }), null)
  assert.equal(puts(), before, '没落点就不该发 put（猜一个会写出没人要的树）')

  // 可用的 role 名单也从 /identity 读；读不到就是空数组，不猜。
  assert.deepEqual(await usableRoles(createTransport({ endpoint, token: 'tok-1' }, { authHeaders: () => ({}) }), { endpoint, token: 'tok-1' }, () => ({})), ['zero-chat', 'zero-readonly'])
  IDENTITY_ROLES = []
  assert.deepEqual(await usableRoles(createTransport({ endpoint, token: 'tok-1' }, { authHeaders: () => ({}) }), { endpoint, token: 'tok-1' }, () => ({})), [])
  IDENTITY_ROLES = ['zero-chat', 'zero-readonly']

  // 形状不对的 land 也当没有。
  assert.equal(parseLandSpec('nonsense'), null)
  assert.equal(parseLandSpec('A/b@main'), null, '没有 :tree 就不是落点')
  assert.deepEqual(parseLandSpec('A/b@main:chat/deep'), {
    project: 'A/b',
    branch: 'main',
    tree: 'chat/deep',
    spec: 'A/b@main:chat/deep',
  })

  console.log('ok — 落点：从 /identity 读，没有就不猜')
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
