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
// 这里**不拼路径**。轮次坐标（会话、时刻、片名）交给服务端，形状由
// 服务端的唯一落盘规则决定：
//
//	sessions/<会话id>/<日期>/<槽>/<轮次id>/<片名>
//
// 客户端拼路径的后果是两边各有一份形状，改一处忘一处，于是库里同时存在
// 两种布局——这正是要避免的那件事。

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
  return {
    /** 跑一行 DSL。返回值是服务端的正文投影。 */
    call: (cmd, opts) => callMem(transport, cmd, opts),
    /** 一次写完一轮（推荐入口）。 */
    putRound: (round, opts) => putRound(transport, round, opts),
    /** 一次写一片（边聊边写时用；同一 --at 会追加到同一轮目录）。 */
    putPiece: (piece, opts) => putPiece(transport, piece, opts),
    /** 关掉底层连接（stdio 要显式关，http 是空操作）。 */
    close: () => transport.close(),
  }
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
 * @param {string} [round.path]   写到分支里的哪个目录（缺省=分支根）。
 * @param {string} round.session  会话 id。轮次必须有会话，服务端会拒空值。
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
  if (!round.session) {
    // 服务端也会拒，拒在这里省一次往返，而且报错能指出是哪个参数。
    throw new Error('putRound: session is required — every round belongs to a session')
  }

  const head = ['put']
  const where = pathArg(round.path)
  if (where) head.push(where)
  head.push(`--branch ${round.branch}`, `--session ${round.session}`)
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
 * @param {string} piece.session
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
  if (!piece.session) throw new Error('putPiece: session is required')

  const head = ['put']
  const where = pathArg(piece.path)
  if (where) head.push(where)
  head.push(`--branch ${piece.branch}`, `--session ${piece.session}`, `--as ${name}`)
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
 *	ok 4 pieces in proj@branch:sessions/<会话>/<日期>/<槽>/<轮次id>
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
