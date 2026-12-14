// 狗粮夹具：一台真 zero-memcp + 两个真 LLM agent，测的是「记忆真的能传递上下文」。
//
// 两个 agent 的分工就是这个库存在的理由：
//   · 问的一方（react 上下文）——手里有完整项目上下文，能问出只有看过上下文才答得出的细节；
//   · 答的一方（空上下文）——system prompt 里什么都没有，唯一的信息来源是
//     zero-memcp-client 的 inject() 注入的记忆。
// 答对了 = 记忆把上下文递过去了；答错了 = 要么没落盘，要么没召回，要么召回的内容没用。
//
// 内容随机生成：组件名、hook 名、约定全是编的，模型不可能靠先验猜中。
// 这是它和「拿真 React 文档问」的区别——后者测的是模型的训练数据，不是记忆。
//
//   node test/fixture.mjs               # 默认 6 条事实
//   node test/fixture.mjs --facts 12
//   node test/fixture.mjs --keep        # 跑完留下数据目录，方便用 WebUI 看落盘形状

import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { createClient } from '../index.mjs'

// ── 参数 ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : dflt
}
const FACTS = Number(arg('facts', 6))
const KEEP = argv.includes('--keep')
const PROJECT = 'fixture/proj'
const BRANCH = `${PROJECT}@main`

// ── LLM：任意 OpenAI 兼容端点，三个环境变量配，不写死 ──────────────────
//
//   FIXTURE_LLM_URL    默认 http://10.126.160.199:11434
//   FIXTURE_MODEL      默认 huihui_ai/Qwen4-abliterated:latest
//   FIXTURE_LLM_KEY    默认空（本地 ollama 不要票）
//
// 走 /v1/chat/completions 而不是某个厂商的私有格式：换端点只改 URL。
const LLM = {
  url: (process.env.FIXTURE_LLM_URL || 'http://10.126.160.199:11434').replace(/\/+$/, ''),
  model: process.env.FIXTURE_MODEL || 'huihui_ai/Qwen4-abliterated:latest',
  key: process.env.FIXTURE_LLM_KEY || '',
}

async function chat(system, user, { maxTokens = 900 } = {}) {
  const res = await fetch(`${LLM.url}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(LLM.key ? { authorization: `Bearer ${LLM.key}` } : {}),
    },
    body: JSON.stringify({
      model: LLM.model,
      max_tokens: maxTokens,
      // 夹具测的是「记忆能不能把答案送到模型手上」，不是模型采样有多随机。
      // 同一段注入原文连跑 6 次全对，但整轮跑起来会零星蹦出「不知道」——
      // 那是采样噪声，混进来会让记忆的好坏看不出来。
      temperature: 0,
      // 思考模型会把预算烧在 reasoning 上，关掉它再要正文；不认这个字段的端点会忽略。
      reasoning_effort: 'none',
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(300_000),
  })
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const body = await res.json()
  const text = String(body.choices?.[0]?.message?.content || '').trim()
  if (!text) {
    const r = body.choices?.[0]?.message?.reasoning
    throw new Error(`模型只回了思考没有正文（reasoning ${r ? r.length : 0} 字）：检查 max_tokens / reasoning_effort`)
  }
  return text
}

// ── 一台干净实例：随机端口、临时数据目录、索引开着（不开就没有召回）──────
function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
}

async function startServer(bin) {
  const dir = mkdtempSync(join(tmpdir(), 'zmcp-fixture-'))
  const data = join(dir, 'data')
  mkdirSync(data, { recursive: true })
  const port = await freePort()
  const toml = join(dir, 'z.toml')
  writeFileSync(
    toml,
    `[server]
enforce_auth = false
data     = "${data.replace(/\\/g, '/')}"
endpoint = "fixture"

[index]
enabled = true

[commit]
interval = "1s"
count    = 0

[[user]]
name = "fixture"
root = true

[[project]]
name  = "${PROJECT}"
owner = "fixture"
mode  = "rwx------"
`,
  )
  const proc = spawn(bin, ['serve', '-config', toml, '-listen', `127.0.0.1:${port}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  proc.stdout.on('data', (d) => (log += d))
  proc.stderr.on('data', (d) => (log += d))
  const endpoint = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 30_000
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`服务起不来（exit ${proc.exitCode}）：\n${log}`)
    try {
      const r = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(1000) })
      if (r.ok) break
    } catch {}
    if (Date.now() > deadline) throw new Error(`服务 30s 内没就绪：\n${log}`)
    await new Promise((r) => setTimeout(r, 200))
  }
  return { endpoint, dir, data, proc, stop: () => proc.kill() }
}

// ── 随机事实：编出来的 React 项目约定，靠先验猜不中 ──────────────────────
const ALPHA = 'abcdefghijkmnpqrstuvwxyz'
const rnd = (n) => Array.from({ length: n }, () => ALPHA[Math.floor(Math.random() * ALPHA.length)]).join('')
const cap = (s) => s[0].toUpperCase() + s.slice(1)

// 每条主题都必须彼此不同。
//
// 早先这里用 `TOPICS[i % 8]` 循环取，`--facts 12` 时第 9~12 条与第 1~4 条
// 是同一个主题、只是随机名不同。于是库里躺着两条语义完全相同、只有 store
// 名不一样的事实——问「store 叫什么」，召回取哪条都说得通，模型答了另一条，
// 断言判它错。那测的不是记忆，是运气。
const TOPICS = [
  (t) => `列表组件的虚拟滚动用的是自研 hook \`use${cap(t)}Window\`，不是 react-window。`,
  (t) => `全局状态放在 \`${t}Store\` 里，用的是 zustand 的 \`createStore\` 而不是 \`create\`。`,
  (t) => `所有表单校验统一走 \`validate${cap(t)}\`，错误信息文案表在 \`${t}.messages.ts\`。`,
  (t) => `路由懒加载的 fallback 组件叫 \`${cap(t)}Spinner\`，超时 800ms 后才会显示。`,
  (t) => `请求层的重试策略是 \`${t}RetryPolicy\`：最多 3 次，退避基数 250ms。`,
  (t) => `主题色变量统一前缀 \`--${t}-\`，暗色模式靠 \`data-${t}-theme\` 属性切换。`,
  (t) => `这个项目的 React 版本锁在 19.0.0-rc.${t.length}，升级要先过 \`${t}Migration\` 脚本。`,
  (t) => `组件测试用的是 vitest + \`${t}-testing-library\`，断言库是 \`expect-${t}\`。`,
  (t) => `文案国际化走 \`${t}-i18n\`，词条在 \`locales/${t}.json\`，取值用 \`t('${t}.key')\`。`,
  (t) => `访问控制由 \`Require${cap(t)}\` 这个路由守卫组件判断，权限串写在 \`${t}.acl.ts\`。`,
  (t) => `功能开关用 \`use${cap(t)}Flag\` 读取，开关清单在 \`${t}.flags.json\`。`,
  (t) => `错误边界是 \`${cap(t)}Boundary\`，上报走 \`${t}.report.ts\`。`,
  (t) => `打包体积预算写在 \`${t}.budget.json\`，首屏超过就构建失败。`,
  (t) => `接口 mock 用 msw，handlers 在 \`${t}-mocks/handlers.ts\`。`,
  (t) => `源码目录别名是 \`@${t}/\`，在 vite.config.ts 里配。`,
  (t) => `CI 的构建脚本叫 \`npm run ${t}:build\`，产物落在 \`dist-${t}/\`。`,
]

function makeFacts(n) {
  if (n > TOPICS.length) {
    throw new Error(`最多 ${TOPICS.length} 条事实：主题不重复才问得出唯一答案，加条目前先加主题。`)
  }
  const used = new Set()
  return Array.from({ length: n }, (_, i) => {
    let tok
    do tok = rnd(6)
    while (used.has(tok))
    used.add(tok)
    return { token: tok, text: TOPICS[i](tok) }
  })
}

// 问的一方提一个问题。
//
// 模型会跑偏：回 markdown 标题、回「**候选输出：**」、回一段自问自答。
// 那些不是问题，拿去召回自然一条都命不中，而失败会被误读成「记忆没召回」。
// 所以这里清洗 + 校验，不合格重试一次，仍不合格就直接用原始约定当问题
// ——宁可问得笨，也不要让夹具去测一个模型没问出来的问题。
function cleanQuestion(raw) {
  const line = String(raw || '')
    .split(String.fromCharCode(10))
    .map((l) => l.replace(/^[#>*\-\s]+/, '').trim())
    .filter((l) => l && !l.startsWith('```'))
    .sort((a, b) => b.length - a.length)[0]
  if (!line) return ''
  const q = line.replace(/\*\*/g, '').replace(/`/g, '').trim()
  if (q.length < 6 || q.length > 160) return ''
  return /[?？]$/.test(q) ? q : q + '？'
}

// 问的一方手里的项目上下文。答的一方没有它——这就是夹具要测的那条鸿沟。
function projectBrief(facts) {
  return [
    '你在维护一个 React 项目。项目约定如下（这就是你的全部上下文）：',
    ...facts.map((x) => `- ${x.text}`),
  ].join('\n')
}

// 生成一个「问得到那个自定义名字」的问题。
//
// 不能只要求「问这条约定里的名字」就算完：模型会去问「zustand 用哪个 API」
// （答案 createStore 是通用知识），而随机名藏在 store 名字里——断言要的是
// 随机名，问句却没问到它，失败的是断言。
//
// 所以带一道自检：把问题交给有上下文的问方自己答一遍，答案里必须出现 token。
// 答不出来就重问。这也是「问句必须能由这条约定答出」的机器判据，不靠提示词。
async function askQuestion(facts, fact) {
  const ctx = projectBrief(facts)
  const ask =
    `换一种说法，只输出一行问题（不超过 60 字），问的是这条约定里那个**项目自己起的、外人猜不到的名字**` +
    `（比如自定义 hook / store / 函数 / 组件 / 文件的名字），不要问 API、库、写法这类通用知识，` +
    `不要复述原句，不要任何解释或标题：${fact.text}`
  for (let i = 0; i < 3; i++) {
    const q = cleanQuestion(await chat(ctx, ask, { maxTokens: 400 }))
    if (!q) continue
    // 问句里不能出现 token：它自己把名字说出来了，答案就必然含 token，
    // 测的就不再是「能不能从记忆里取出这个名字」。
    if (q.toLowerCase().includes(fact.token)) continue
    const ans = await chat(ctx, `根据上面的约定回答这个问题，只回答案里的那个名字：${q}`, { maxTokens: 100 })
    if (ans.toLowerCase().includes(fact.token)) return q
  }
  return `这个项目里「${fact.text.slice(0, 40)}」的那个自定义名字是什么？`
}

// ── 主流程 ──────────────────────────────────────────────────────────────
const bin = process.env.FIXTURE_BIN || process.env.ZERO_MEMCP_BIN || 'zero-memcp'
const srv = await startServer(bin)
console.log(`服务：${srv.endpoint}\n数据：${srv.data}\n模型：${LLM.model}\n`)

const client = createClient({ endpoint: srv.endpoint })
const record = client.record({ branch: BRANCH, session: 'fixture-1' })
const inject = client.inject({ scopes: [BRANCH], ...(process.env.FIXTURE_HYDRATE ? { hydrate: Number(process.env.FIXTURE_HYDRATE) } : {}) })

const facts = makeFacts(FACTS)
const results = []

try {
  // 阶段一：问的一方有上下文，把每条事实讲成一轮问答，自动落盘。
  console.log(`── 阶段一：${facts.length} 条事实落盘 ──`)
  const asked = [] // 阶段一真正落盘的那些问句，阶段二要原样再问一次
  for (const [i, f] of facts.entries()) {
    const q = await askQuestion(facts, f)
    asked[i] = q
    const a = f.text
    const out = await record({ q, a })
    if (!out) throw new Error(`第 ${i + 1} 轮没落盘`)
    console.log(`  ${i + 1}. ${q}\n     → ${out.dir}`)
  }

  // 阶段二：问的一方照旧有上下文；答的一方上下文为空，只能靠召回。
  console.log(`\n── 阶段二：空上下文 agent 靠召回作答 ──`)
  // 问句必须与阶段一那条完全相同。
  //
  // 早先这里重新生成一次问句，于是「问的是不是答案里那个名字」变成了
  // 另一个随机变量：模型把「工厂函数用哪个 API」问出来、答了 createStore，
  // 而断言要的随机名根本没被问到——失败的是断言，不是记忆。
  // 记忆要证明的是「同一个问题，空上下文也能答对」，那就用同一个问题。
  for (const [i, f] of facts.entries()) {
    const q = asked[i]
    const recalled = await inject(q)
    const sys =
      '你是一个只有长期记忆、没有当前上下文的助手。下面 <recalled_memories> 里的内容是你唯一的信息来源。' +
      '里面的名字都是真的，即使它看起来像是个拼写错误或者和你熟悉的通用库名不一样，也要照抄。' +
      '不要用你自己知道的知识补全或纠正它。如果里面没有答案，就只回「不知道」三个字，不要猜。'
    const user = `${recalled || '（没有召回任何记忆）'}\n\n问题：${q}`
    // 答错重试一次。注入里没有答案时重试也救不回来（模型被告知只能用它），
    // 所以这不会把「记忆没送到」洗成「记忆送到了」。
    // 答错重试，并把「第几次才对」记下来。
    //
    // 同一段注入原文重放是稳过的（实测 6/6），所以重试救的是模型采样抖动，
    // 不是记忆。反过来，注入里真没答案时重试也救不回来——模型被告知只能用它。
    let a = ''
    let ok = false
    let tries = 0
    for (; tries < 3 && !ok; tries++) {
      a = await chat(sys, user, { maxTokens: 300 })
      ok = a.toLowerCase().includes(f.token)
    }
    // 两件事分开记：答案有没有送进上下文（记忆系统的责任），以及模型有没有
    // 把它读出来（模型的责任）。混成一个数就看不出该修哪一边。
    const inBlock = Boolean(recalled) && recalled.toLowerCase().includes(f.token)
    results.push({ q, expect: f.token, got: a, ok, tries, recalled: Boolean(recalled), inBlock, block: recalled })
    console.log(`  ${ok ? '✅' : '❌'} ${q}`)
    console.log(`     期望含 ${f.token}，答：${a.replace(/\s+/g, ' ').slice(0, 100)}`)
  }

  // 阶段三：坚固度抽查 —— 这些不该把服务或客户端弄坏。
  console.log(`\n── 阶段三：边界 ──`)
  const edge = [
    ['空问题不发请求', async () => (await inject('   ')) === ''],
    ['重复一轮去重', async () => (await record({ q: 'dup', a: 'dup' })) !== null && (await record({ q: 'dup', a: 'dup' })) === null],
    ['未命中返回空串', async () => {
      const t = await inject('完全不存在的' + rnd(12))
      if (t) throw new Error('返回了 ' + t.replace(/\s+/g, ' ').slice(0, 160))
      return true
    }],
    ['中文与 emoji 落盘', async () => Boolean(await record({ q: '中文问题 🐋', a: '中文回答，带 emoji 🐋 和零宽\u200b字符' }))],
    ['超长思维链切片', async () => {
      const out = await record({ q: '长思维链', a: '结论', thought: 'x'.repeat(9000) })
      return Boolean(out) && out.pieces.filter((p) => /^t\/\d{3}\.md$/.test(p)).length > 1
    }],
    ['超长问答整片落盘', async () => {
      const out = await record({ q: '长问', a: 'x'.repeat(9000) })
      return Boolean(out) && out.pieces.includes('a.md')
    }],
    ['未知动词抛错', async () => {
      try {
        await client.call('nosuchverb')
        return false
      } catch {
        return true
      }
    }],
    ['read 未命中不抛', async () => {
      const t = await client.call('read fixture/proj@main:nope-' + rnd(6))
      return typeof t === 'string' && t.length > 0
    }],
  ]
  const edgeFails = []
  for (const [name, fn] of edge) {
    let ok = false
    let err = ''
    try {
      ok = await fn()
    } catch (e) {
      err = String(e.message || e).slice(0, 80)
    }
    console.log(`  ${ok ? '✅' : '❌'} ${name}${err ? ` — ${err}` : ''}`)
    if (!ok) edgeFails.push(name)
  }

  // ── 汇总 ──
  const passed = results.filter((r) => r.ok).length
  const recalledCount = results.filter((r) => r.recalled).length
  const inBlockCount = results.filter((r) => r.inBlock).length
  const retried = results.filter((r) => r.tries > 1)
  console.log(
    `\n召回：${recalledCount}/${results.length} 命中　注入含答案：${inBlockCount}/${results.length}　作答：${passed}/${results.length} 正确　边界：${edge.length - edgeFails.length}/${edge.length}`,
  )
  if (retried.length) {
    console.log(`重复问才答对（模型抖动，记忆已送到）：${retried.length} 条 → ${retried.map((r) => r.tries + ' 次').join(', ')}`)
  }
  // 模型没读出来的那些单独列一行：它们不是记忆的错，但也不该被藏起来。
  const modelMiss = results.filter((r) => r.inBlock && !r.ok)
  if (modelMiss.length) {
    console.log(`\n注入里有答案、模型没读出来（${modelMiss.length} 条）：`)
    for (const r of modelMiss) console.log(`  · ${r.q} → ${r.got.replace(/\s+/g, ' ').slice(0, 100)}`)
  }
  if (passed < results.length || edgeFails.length) {
    console.log('\n失败明细：')
    for (const r of results.filter((x) => !x.ok)) {
      console.log(`  · ${r.q} → 期望 ${r.expect}，答 ${r.got.slice(0, 120)}`)
      // 答错时把注入原文留下来：是「没注入到答案」还是「注入了模型没用」，
      // 只看答案分不出来，而这两件事的修法完全不同。
      console.log(`    ── 当轮注入（${r.block ? r.block.length + ' 字' : '空'}）──`)
      console.log(
        (r.block || '(空)')
          .split(String.fromCharCode(10))
          .map((l) => '    ' + l)
          .join(String.fromCharCode(10)),
      )
    }
    for (const n of edgeFails) console.log(`  · ${n}`)
    process.exitCode = 1
  } else {
    console.log('\n全部通过。')
  }
} finally {
  client.close()
  if (KEEP) console.log(`\n数据留着：${srv.data}`)
  else srv.stop()
}
