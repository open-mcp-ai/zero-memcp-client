// zero-memcp-client：zero-memcp 的公共客户端能力包。
//
// # 它解决什么问题
//
// 「往记忆库写一条记忆」这件事，pi 扩展、dsh 插件、一次性导入脚本各写了
// 一遍：拼 JSON-RPC、挑传输、解 error/isError、把正文塞进 vars、算轮次
// 坐标、切思维链。五份实现的后果不是多几百行，而是**同一份数据落成五种
// 形状**——而形状不一致只有在事后比对时才发现，那时数据已经进去了。
//
// 所以这里只做一件事：把「写入」定义一次，所有人调用它。
//
// # 它不认识谁
//
// 不认识 pi，不认识 dsh，不认识配置文件格式，不认识身份注入。宿主的事
// 留在宿主里。这个包只认识：一个端点（或一个子进程）、一张凭证、以及
// 「写这一轮」这个动作。
//
// # 落盘形状是服务端的，不是这里的
//
// 这里**不拼路径**。轮次坐标（时刻、片名）和落点（树名）交给服务端，
// 形状由服务端的唯一落盘规则决定：
//
//	<树名>/<日期>/<槽>/<轮次id>/<片名>
//
// 客户端拼路径的后果是两边各有一份形状，改一处忘一处，于是库里同时存在
// 两种布局——这正是要避免的那件事。
//
// # 落点从哪来
//
// 服务端不认「会话」，也不替你选落点。落点写在 role 里（`--land
// proj@branch:tree`），`whoami` 把这一条报回来，这里读它。
// 没角色凭证读不到 land 时，调用方自己给 branch/path——两条路都行，
// 但绝不由这个包猜。

import { createHash } from 'node:crypto'

import { createTransport } from './transport.mjs'

export { createTransport }

const MEM_TOOL = 'mem'

/** 一片正文的默认上限。切片是为了每片能被单独检索，不是服务端有限制。 */
export const PIECE_LIMIT = 4000

/**
 * 造一个客户端。一个 cfg 一个客户端（连接要复用：stdio 一次 spawn 几百毫秒）。
 *
 * @param {object} cfg
 * @param {string} [cfg.endpoint]      http 模式：http://host:port
 * @param {'http'|'stdio'} [cfg.transport]
 * @param {string} [cfg.stdioCommand]  自定义命令（开发者构建 / 测试假服务）
 * @param {string[]} [cfg.stdioArgs]
 * @param {string} [cfg.token]
 * @param {() => Record<string,string>} [cfg.authHeaders]
 *                                    每请求算一次头（凭证可能换）。给了就盖过 token。
 * @param {(tag: string, data?: object) => void} [cfg.debug]
 */
export function createClient(cfg = {}) {
  const authHeaders =
    cfg.authHeaders || (() => (cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}))
  const transport = createTransport(cfg, {
    authHeaders,
    debug: cfg.debug || (() => {}),
  })
  // 落点读一次就记住：它是凭证的部署事实，不是每轮都会变的东西。
  // 读失败记成 null（不是 undefined），于是不会每次调用都重试一遍。
  let landCache
  const land = async () => {
    if (landCache !== undefined) return landCache
    landCache = await fetchLand(transport, cfg, authHeaders)
    return landCache
  }
  return {
    /** 原样调 mem。返回值就是服务端的正文投影，不加壳。 */
    call: (cmd, opts) => callMem(transport, cmd, opts),
    /** 这个凭证的 role 声明的落点（{project,branch,tree,spec}）或 null。 */
    land,
    /** 一次写完一轮（推荐入口）。 */
    putRound: (round, opts) => putRound(transport, round, opts),
    /** 一次写一片（边聊边写时用；同一 --at 会追加到同一轮目录）。 */
    putPiece: (piece, opts) => putPiece(transport, piece, opts),
    /**
     * 自动落盘钩子：把它挂到「这一轮结束」上。
     *
     * 返回的函数收一轮 {q,a,thought}，去重、取时刻、切片、整表一次写完。
     */
    record: (hookOpts) => createRecorder(transport, { ...hookOpts, land }),
    /**
     * 自动注入钩子：把它挂到「这一轮开始」上。
     *
     * 返回的函数收这一轮的问题，返回要注入的那段文本；没命中返回 ''——
     * 空串就是「不要注入任何东西」，宿主不必再判空。
     */
    inject: (hookOpts) => createInjector(transport, hookOpts),
    /** 关掉底层连接（stdio 要显式关，http 是空操作）。 */
    close: () => transport.close(),
  }
}

/**
 * 落盘钩子。
 *
 * # 为什么钩子而不是「再包一层 put」
 *
 * 每轮落盘要做的事，和「怎么写一轮」是两件事：前者是时序（什么时候算一轮结束、
 * 同一条为什么不能写两遍），后者是形状（片名、时刻、整表）。形状在 putRound
 * 里，时序在这里——分开放，宿主只挂一行，不必知道片名怎么算。
 *
 * # 去重键是答的全文哈希
 *
 * 不是前缀：同一个问句配不同的答很常见（追问），前缀判重会让第二轮永远进不了库。
 * 写成功之后才记这个键——先记后写，一次失败就等于这一轮永远丢了。
 *
 * @param {object} transport
 * @param {object} opts
 * @param {string} [opts.branch]      写进哪条版本线。缺省取 role 的 land。
 * @param {string} [opts.path]        分支里的哪个目录（缺省同样取 land 的树）
 * @param {() => Promise<object|null>} [opts.land] 取落点（createClient 内部用）
 * @param {boolean} [opts.thought]    是否连思维链一起写（缺省 true）
 * @param {number} [opts.limit]       思维链每片上限
 * @param {number} [opts.keep]        记住多少条去重键（缺省 256）
 * @param {number} [opts.timeoutMs]
 * @returns {(turn: {q?: string, a?: string, thought?: string}) => Promise<{text: string, pieces: string[], dir: string|null} | null>}
 *          返回 null = 这一轮没有可写的东西，或已经写过。
 */
export function createRecorder(transport, opts = {}) {
  const seen = new Set()
  const keep = opts.keep ?? 256
  return async function record(turn = {}) {
    const l = !opts.branch || !opts.path ? await opts.land?.() : null
    const branch = opts.branch || (l ? `${l.project}@${l.branch}` : '')
    // 没有落点（配置没写、role 也没配 land）就不写：猜一个落点会往一棵
    // 没人指定过的树里写数据。与 dsh 侧「没声明落点就不落盘」同一条。
    if (!branch) return null
    const round = {
      branch,
      path: opts.path || (l ? l.tree : opts.path),
      at: new Date().toISOString(),
      q: turn.q,
      a: turn.a,
      thought: opts.thought === false ? '' : turn.thought,
      limit: opts.limit,
    }
    if (!Object.keys(roundPieces(round)).length) return null
    const key = createHash('sha256').update(String(turn.a || '')).digest('hex')
    if (seen.has(key)) return null
    const out = await putRound(transport, round, { timeoutMs: opts.timeoutMs })
    seen.add(key)
    if (seen.size > keep) seen.delete(seen.values().next().value)
    return out
  }
}

/**
 * 注入钩子。
 *
 * # 为什么一层一条请求
 *
 * 分层记忆的价值是「哪一层命中的」——事实层是结论，记录层是原话，想法层是
 * 推演，可信度不同。一条 `recall A || recall B` 写完看起来省事，但服务端的
 * `||` 判据是「上一条返回 2xx」，而「这一层没命中」也是 2xx，于是第一层空手
 * 就短路掉所有层，分层退化成「永远只查第一层」。
 *
 * 一层一条还带一个好处：单层失败不阻断其它层。宁可少一层，不要整轮召回全丢。
 *
 * # 没命中的判据是正文开头
 *
 * `no matches …` 是服务端给的措辞。这里直接比它，因为返回值只有文本——
 * 要机器可判的那一份（_meta.memcp/found）得改 zero-memcp 本体，不是在这里
 * 再解析一遍。
 *
 * # 命中之后要把正文读回来
 *
 * 只回地址等于把「去查」又丢回给模型：它得自己 read 一遍，而命中关系
 * 是这里算的，这里已经知道是哪几篇了。实测（2026-12-14，狗粮夹具）：
 * 空上下文 agent 拿到一张地址表，全部回「不知道」；把前两篇正文读进
 * 上下文后，同一批问题开始答对。
 *
 * 四条约束：
 *   1. 只读前 `hydrate` 篇（默认 2），总字数封顶 `budget`（默认 2000）。
 *      命中多不等于相关，塞满反而把真正的问题挤掉。
 *   2. 读失败静默跳过：记忆服务读不到某一篇不该让整轮对话失败。
 *   3. 截断要留痕，不假装那就是全文。
 *   4. 可以关：`hydrate: 0`。
 *
 * @param {object} transport
 * @param {object} opts
 * @param {string[]} opts.scopes  按优先级排的检索范围；空 = 不限范围查一条
 * @param {number} [opts.hydrate] 命中后读前几篇正文，缺省 1；0 关掉
 * @param {number} [opts.budget]  展开正文的总字数上限，缺省 2000
 * @param {number} [opts.timeoutMs]
 * @returns {(text: string) => Promise<string>} 命中返回要注入的文本，没命中 ''
 */
export function createInjector(transport, opts = {}) {
  const scopes = (opts.scopes || []).filter(Boolean)
  // 缺省 1：席位已经按分数排过，第一个命中就是这次查询真命中的东西。
  //
  // 实测（2026-12-14，狗粮夹具）：hydrate 1 与 2 在 12 条 / 16 条上
  // 「注入含答案」都是满分、作答也满分，而 read 次数后者是前者两倍。
  // 多读的那篇没有信息量，只占预算——真需要第两份证据时宿主传 2。
  const hydrateN = opts.hydrate ?? 1
  const budget = opts.budget ?? 2000
  return async function inject(text) {
    const q = String(text || '').trim()
    if (!q) return ''
    const tried = []
    for (const scope of scopes.length ? scopes : ['']) {
      let body = ''
      try {
        body = String(
          await callMem(
            transport,
            scope ? 'recall $Q --scope $S' : 'recall $Q',
            { vars: scope ? { Q: q, S: scope } : { Q: q }, timeoutMs: opts.timeoutMs },
          ),
        ).trim()
      } catch (err) {
        tried.push({ scope, hit: false, error: String(err?.message || err) })
        continue
      }
      const hit = Boolean(body) && !body.startsWith('no matches')
      tried.push({ scope, hit })
      if (hit) {
        const expanded = hydrateN > 0 ? await hydrateRecall(transport, body, hydrateN, budget, opts.timeoutMs) : ''
        return renderRecall(body, tried, expanded)
      }
    }
    return ''
  }
}

/**
 * 从召回输出里取地址。
 *
 * 输出形状（服务端给的）：
 *
 *	proj@branch:chat/2026-11-11/069/113032-x/q.md (0.02)
 *	    ↳ same turn x1: proj@branch:chat/2026-11-11/069/113032-x/a.md
 *
 * 按行取第一个 token，不按整篇扫正则——正文里出现一个像地址的字符串
 * 不该让它被当成地址去读。
 */
function extractAddrs(body) {
  const out = []
  const seen = new Set()
  const push = (a) => {
    const s = String(a || '').trim()
    if (!s || seen.has(s) || !safeAddr(s)) return
    seen.add(s)
    out.push(s)
  }
  for (const line of String(body || '').split('\n')) {
    const t = line.trim()
    // 首行形状：<addr> (score) [...]
    const m = /^(\S+)\s+\(\d/.exec(t)
    if (m) push(m[1])
    // 折叠行：↳ same turn x1: <addr>, <addr>  /  ↳ 同轮问答结论: <addr>
    const arrow = /(?:x\d+|结论):\s*(.+)$/.exec(t)
    if (arrow) for (const part of arrow[1].split(',')) push(part)
  }
  return out
}

/** 只放行形状干净的地址，挡住拼进 DSL 的任何可能。 */
function safeAddr(a) {
  const s = String(a || '')
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*(?:@[A-Za-z0-9._-]+)?(?::[A-Za-z0-9._/-]+)?$/.test(s)) return false
  return !s.split(/[\/:]/).includes('..')
}

/**
 * 把命中地址换成「它的轮次目录」。
 *
 * 一次 `read <轮次目录>` 就把问、答、全部思维链一起拿回来（服务端拼好的），
 * 而按片读只拿到一片：命中的是思维链时那片只有过程没结论，拿到手只能答
 * 不知道；命中的是 q.md 时问题里根本没有名字。
 *
 * 为什么不 `ls` 那一轮再挑：目录名不可预测（时刻+端点），但片名形状
 * 是固定的，所以轮次目录从片名反推就够了——`ls` 多一个往返，拿回来
 * 还得再 read 一次。召回输出里的 `↳ 同轮：<目录>` 也证实了这个推法。
 *
 * 认不出来（不是轮次部件）的地址原样保留：库里还有扁平件。
 */
function roundOf(addr) {
  const s = String(addr || '')
  if (s.endsWith('/q.md') || s.endsWith('/a.md') || s.endsWith('/src.md')) {
    return s.slice(0, s.lastIndexOf('/'))
  }
  // t/NNN.md 是两段：去掉片名再去掉 t/。
  if (/\/t\/[^/]+\.md$/.test(s)) return s.replace(/\/t\/[^/]+\.md$/, '')
  return s
}

/**
 * 把命中的前几篇正文读回来。
 *
 * 读轮次目录而不是命中那片：同样一次往返，拿到的是整轮（问+答+思维链）。
 * 实测一轮 275 字，比“只读 a.md”多几十字，换来的是「推理片命中也能看见
 * 结论」——而那正是空上下文 agent 唯一缺的东西。
 *
 * 并发发出去：串行 N 篇就是 N 个往返，而它们之间没有顺序。
 * 读失败一律跳过：某一轮读不到不是这一轮的错。
 * 去掉尾部出处行：同一批命中来自同一份库，每篇重复一遍只是噪声。
 */
async function hydrateRecall(transport, body, limit, budget, timeoutMs) {
  const picked = extractAddrs(body)
  const targets = []
  const seen = new Set()
  for (const a of picked) {
    const t = roundOf(a)
    if (seen.has(t)) continue
    seen.add(t)
    targets.push(t)
    if (targets.length >= limit) break
  }
  if (!targets.length) return ''
  const texts = await Promise.all(
    targets.map((addr) =>
      callMem(transport, 'read $A', { vars: { A: addr }, timeoutMs })
        .then((t) => String(t || '').replace(/\n-- [^\n]*$/, '').trim())
        .catch(() => ''),
    ),
  )
  const parts = []
  let used = 0
  for (const [i, text] of texts.entries()) {
    const room = budget - used
    if (room < 300) break
    if (!text || text.includes('not found')) continue
    const cut = text.length > room
    const slice = cut ? text.slice(0, room) + `\n…（还有 ${text.length - room} 字未展开）` : text
    used += slice.length
    parts.push(`### ${targets[i]}\n${slice}`)
  }
  if (!parts.length) return ''
  return ['<relevant_memories>', '下面几篇是按本轮提问自动取回的关联记忆正文，已经放进上下文了，不需要再 read。', '', ...parts, '</relevant_memories>'].join('\n')
}

/**
 * 注入文本。
 *
 * 带上「查了哪几层」：不说清来源，模型会把一段推演当成结论用。
 */
function renderRecall(body, tried, expanded = '') {
  const order = tried.map((t) => t.scope).filter(Boolean).join(' → ')
  const head =
    tried.length > 1 && order
      ? `按优先级依次查了 ${order}，下面是第一个命中的层。事实层是结论，记录层是原话，想法层是推演——可信度不同，别混用。`
      : '以下是与本轮相关的记忆。'
  return [
    '<recalled_memories>',
    head,
    '需要完整内容时用 mem 的 read 展开地址；与本轮无关就忽略。',
    '',
    body,
    ...(expanded ? ['', expanded] : []),
    '</recalled_memories>',
  ].join('\n')
}

/**
 * 调一次 mem 工具。
 *
 * 正文只走 vars / args，永远不拼进 cmd：cmd 是语法，值是数据。一旦允许
 * 两者拼在一起，切分器迟早会把数据当命令读。
 *
 * @param {object} transport  createTransport 的产物
 * @param {string} cmd
 * @param {{vars?: object, args?: object|any[], timeoutMs?: number, signal?: AbortSignal}} [opts]
 * @returns {Promise<string>} 服务端正文
 */
export async function callMem(transport, cmd, { vars, args, timeoutMs = 15000, signal } = {}) {
  const rpcArgs = { cmd }
  if (vars && Object.keys(vars).length) rpcArgs.vars = vars
  // 对象的 `length` 是 undefined，所以不能只判 args.length：那会让对象
  // 形状被静默丢掉，而调用方以为传了。
  const argsGiven = Array.isArray(args)
    ? args.length > 0
    : args && typeof args === 'object' && Object.keys(args).length > 0
  if (argsGiven) rpcArgs.args = args
  return transport.call(rpcArgs, { timeoutMs, signal })
}

/**
 * 写一轮：问、答、以及任意片思维链，一次调用全部落盘。
 *
 * # 为什么一次而不是 N 次
 *
 * 一轮记忆 = q.md + a.md + N 片思维链，是**一份**数据分成的几个文件。
 * 分 N 次写它有三个代价：N 次往返、N 次落点解析，以及「写了 3 片中的
 * 2 片」这种半成品状态——看起来成功，实际缺片，而缺的那片没人会去查。
 *
 * # 服务端两种写法，这里用整表
 *
 * 服务端认得 `put <路径> $BODY`（BODY 是一张 {文件名: 正文} 的表）和
 * `--as <片名>` 逐片写。这里用整表：一次调用、一个 `--at`、一个轮次目录。
 *
 * @param {object} transport
 * @param {object} round
 * @param {string} round.branch   写进哪条版本线（`proj@branch`）。必填——
 *                                猜分支就是写进另一条线且不报错。
 * @param {string} [round.path]   写到哪棵树（缺省=分支根）。role 的 --land
 *                                给的就是这个值。
 * @param {string} [round.at]     这一轮的时刻（RFC3339）。重放时必须给，
 *                                否则整段历史都会被标成重放那一天。
 * @param {string} [round.q]      问
 * @param {string} [round.a]      答
 * @param {string} [round.thought] 思维链（会被切成 t/001.md、t/002.md …）
 * @param {Record<string,string>} [round.pieces] 额外的片（片名 → 正文），
 *                                与 q/a/thought 合并；同名以 pieces 为准。
 * @param {number} [round.limit]  思维链每片的上限
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{text: string, pieces: string[], dir: string|null}>}
 */
export async function putRound(transport, round, { timeoutMs = 60000 } = {}) {
  const pieces = roundPieces(round)
  const names = Object.keys(pieces)
  if (!names.length) {
    throw new Error('putRound: nothing to write (q, a, thought and pieces are all empty)')
  }
  if (!round.branch) {
    throw new Error(
      'putRound: branch is required — guessing it writes into another version line and reports ok',
    )
  }

  const head = ['put']
  const where = pathArg(round.path)
  if (where) head.push(where)
  head.push(`--branch ${round.branch}`)
  if (round.at) head.push(`--at ${round.at}`)
  const cmd = head.join(' ')

  // 整表走 args：cmd 里一个引用都不写，表本身就是这一轮的正文。
  // 片名与正文都不进 cmd，于是正文里的分号、换行、`--at` 字样都只是数据。
  const text = await callMem(transport, cmd, { args: pieces, timeoutMs })
  return { text, pieces: Object.keys(pieces).sort(), dir: roundDirOf(text) }
}

/**
 * 写一片。同一个 `--at` 会追加到同一个轮次目录——这是「边聊边写」的形状，
 * 也是「一轮分几次写」的形状。整轮一次写完用 putRound。
 *
 * @param {object} transport
 * @param {object} piece
 * @param {string} piece.branch
 * @param {string} [piece.path]
 * @param {string} piece.name     轮次目录里的相对名：q.md / a.md / t/001.md
 * @param {string} piece.text
 * @param {string} [piece.at]
 */
export async function putPiece(transport, piece, { timeoutMs = 60000 } = {}) {
  const name = normalizePieceName(piece?.name || '')
  const text = String(piece?.text ?? '').trim()
  if (!name) throw new Error('putPiece: name is required (q.md, a.md, t/001.md …)')
  if (!text) throw new Error(`putPiece: ${name} has no text — an empty piece is not a piece`)
  if (!piece.branch) throw new Error('putPiece: branch is required')

  const head = ['put']
  const where = pathArg(piece.path)
  if (where) head.push(where)
  head.push(`--branch ${piece.branch}`, `--as ${name}`)
  if (piece.at) head.push(`--at ${piece.at}`)

  const out = await callMem(transport, head.join(' '), {
    vars: { TEXT: text },
    timeoutMs,
  })
  return { text: out, dir: roundDirOf(out) || pieceDirOf(out) }
}

/**
 * 把一轮的内容摊成 {片名: 正文}。
 *
 * 空内容不出片：写一个空的 a.md 会让「这一轮答了什么」这个问题有一个
 * 空答案，而空答案与没有答案在检索里是两件事。
 *
 * @returns {Record<string,string>}
 */
export function roundPieces(round) {
  const out = {}
  const q = String(round?.q ?? '').trim()
  const a = String(round?.a ?? '').trim()
  if (q) out['q.md'] = q
  if (a) out['a.md'] = a
  chunkThinking(String(round?.thought ?? ''), round?.limit ?? PIECE_LIMIT).forEach((c, i) => {
    out[`t/${String(i + 1).padStart(3, '0')}.md`] = c
  })
  for (const [name, body] of Object.entries(round?.pieces || {})) {
    const t = String(body ?? '').trim()
    if (t) out[normalizePieceName(name)] = t
  }
  return out
}

/**
 * 位置参数里的落点目录。
 *
 * 空 = 不写（分支根）。非空就补一个尾斜杠：`put A/b@main:record` 与
 * `put A/b@main:record/` 在服务端是同一件事，但只有后者一眼看得出
 * 「这是目录不是文件名」。
 */
function pathArg(path) {
  const p = String(path ?? '').trim()
  if (!p || p === '/') return ''
  return p.endsWith('/') ? p : `${p}/`
}

/**
 * 片名归一：去掉开头的 `/` 与 `./`，别的都不动。
 *
 * 服务端会校验（必须留在轮次目录里）。这里只归一「同一个片名的两种写法」，
 * 不做安全判断——把安全判断写两遍，两遍就会漂。
 */
function normalizePieceName(name) {
  return String(name).replace(/^\.?\//, '')
}

/**
 * 思维链切片。
 *
 * 切片是为了每片都能被单独检索（一片 = 一个向量），而不是因为服务端有
 * 单文件上限。切点尽量选在空行处，实在没有就硬切——硬切只影响一片的
 * 边界，丢片会丢内容。
 */
export function chunkThinking(text, limit = PIECE_LIMIT) {
  const t = String(text || '').trim()
  if (!t) return []
  if (t.length <= limit) return [t]
  const out = []
  let rest = t
  while (rest.length > limit) {
    const win = rest.slice(0, limit)
    let cut = win.lastIndexOf('\n\n')
    if (cut < limit / 2) cut = win.lastIndexOf('\n')
    if (cut < limit / 2) cut = limit
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) out.push(rest)
  return out
}

/**
 * 从 put 的回复里取出轮次目录。
 *
 * 服务端回的第一行是汇总：
 *
 *	ok 4 pieces in proj@branch:<树名>/<日期>/<槽>/<轮次id>
 *
 * 取不到就返回 null，不猜。这个值是给人看与写日志用的，落点本身由
 * 服务端决定——所以读不出来不算失败。
 */
export function roundDirOf(text) {
  const m = /^\s*ok\s+\d+\s+pieces?\s+in\s+(\S+)/m.exec(String(text || ''))
  return m ? m[1] : null
}

/**
 * 单片写入时回复里那一行 `ok <地址> (…)` 的地址部分。
 *
 * 与 roundDirOf 分开是因为单片写的回复没有汇总行，而且它可能是随笔
 * （没有轮次目录），此时「地址」仍然要能拿到。
 */
export function pieceDirOf(text) {
  const line = String(text || '').split('\n')[0].trim()
  if (!line.startsWith('ok ')) return null
  const addr = line.slice(3).split(' ')[0]
  return addr || null
}

/**
 * 读落点。两个来源，一个形状。
 *
 *   /identity  {"land": "proj@branch:tree", …}   有 endpoint 时走这条
 *   whoami 的 `Land: proj@branch:tree` 行        没有 endpoint（stdio）时走这条
 *
 * 两者同源（role 的 --land），所以哪个都行。`/identity` 优先：它本来就
 * 是「这个身份是什么」的唯一入口，落点是同一件事的一部分。
 *
 * 读不到就是 null——**不猜**：猜出来的落点会把数据写进一棵没人指定过的
 * 树里，而库里会长出一棵树。
 */
async function fetchIdentity(transport, cfg, authHeaders) {
  if (cfg?.endpoint && (cfg.transport || 'http') === 'http') {
    try {
      const res = await fetch(`${cfg.endpoint}/identity`, {
        headers: authHeaders ? authHeaders() : {},
        signal: AbortSignal.timeout(5000),
      })
      if (res.ok) return await res.json()
    } catch {
      // 落到 whoami：一条读不到不该让落盘整个不可用。
    }
  }
  return null
}

async function fetchLand(transport, cfg, authHeaders) {
  const body = await fetchIdentity(transport, cfg, authHeaders)
  if (body) {
    // 服务端答了就是答了：land 为空串也是答案（这个 role 没配落点），
    // 不再追问 whoami——那会让「没落点」变成两次往返。
    return parseLandSpec(body?.land)
  }
  try {
    return parseLand(String(await callMem(transport, 'whoami')))
  } catch {
    return null
  }
}

/**
 * 这个身份能声明哪些 role。
 *
 * 读 `/identity` 的 `roles` 字段——那是服务端算出来的「绑给这张凭证的
 * 档案」。客户端不能自己列：role 定义在服务端，而且 `role ls` 是 root
 * 的动词，受限凭证调不动。
 *
 * 读不到就是空数组，**不猜**：猜出来的名单会让用户去挂一个不存在的 role，
 * 而错误要到下一次写入才出现。
 */
export async function usableRoles(transport, cfg, authHeaders) {
  const body = await fetchIdentity(transport, cfg, authHeaders)
  return Array.isArray(body?.roles) ? body.roles.map(String) : []
}

/** 从 whoami 的输出里读出落点（`Land: <spec>` 那一行）。 */
export function parseLand(whoamiText) {
  const m = /^Land:\s*(\S+)\s*$/m.exec(String(whoamiText || ''))
  return m ? parseLandSpec(m[1]) : null
}

/** `proj@branch:tree` → {project, branch, tree, spec}；形状不对返回 null。 */
export function parseLandSpec(spec) {
  const s = String(spec || '').trim()
  if (!s) return null
  const at = s.indexOf('@')
  const colon = s.indexOf(':', at + 1)
  if (at <= 0 || colon <= at + 1) return null
  const project = s.slice(0, at)
  const branch = s.slice(at + 1, colon)
  const tree = s.slice(colon + 1).replace(/^\/+|\/+$/g, '')
  if (!project || !branch || !tree) return null
  return { project, branch, tree, spec: s }
}
