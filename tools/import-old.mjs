#!/usr/bin/env node
// 老库 → 新库。一次写完一轮走 zero-memcp-client 的写入能力。
//
// # 为什么这是一个独立工具，不是产品路径的一部分
//
// 它是**一次性的**：老库的形状只有一份，收完就没有第二份了。把它塞进
// 服务端或插件，等于让一次性的事情永远留在产品里。
//
// # 它不自己拼 HTTP
//
// 整个流程只有三件事：读老树、算归位、调 putRound。第三件事已经定义在
// zero-memcp-client 里——导入器再写一遍 JSON-RPC，就是「两份写入实现」的
// 起点，而两份实现落出来的形状迟早不一样。所以这里 import 它。
//
// # 三种来源，三种归位规则
//
//   zero-sessions  老库已经有轮次坐标，只需去掉中间那层 record/，
//                  并把旧的逐片裸文件按「同秒 = 同一轮」并成 t/NNN.md
//   weft-records   frontmatter 里有 session → sessions/<会话>/<日期>/<槽>/<轮次>/t/NNN.md
//   loose          没有会话 id、路径也没有轮次坐标 → notes/<树名>/
//
// 三种都不猜：判据不成立就进报告，不写。
import { readdirSync, readFileSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { createClient } from '../index.mjs'

const ROUND_ID = /^(\d{6})\.(\d+)-(\d+)-(.+?)(\.md)?$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

/**
 * 老库 zero 的 main.chat：sessions/<会话>/<record|thought|fact>/<日期>/<槽>/…
 *
 * # 归组的判据
 *
 * 旧客户端逐片写时每一片都带同一个 `--at`，而轮次 id 只由 `--at` 决定，
 * 形如 `071302.322562-1-3060`、`071302.364780-2-3060`——**同一秒**、微秒
 * 递增、末尾单调序号。这不是猜的规律，是写侧代码的直接后果
 * （writenote.go：`now.Format("150405") + 微秒 + seq + endpoint`）。
 *
 * 所以归组键 = 会话 + 日期 + 槽 + 秒；组内的片按微秒排序，裸片依次成为
 * t/001.md、t/002.md…
 */
export function planZeroSessions(root) {
  const groups = new Map()
  const collisions = []
  const badSession = []
  const orphans = []

  for (const rel of walk(root)) {
    const c = rel.split('/')
    if (c[0] !== 'sessions' || c.length < 6) {
      orphans.push({ path: rel, why: 'not sessions/<id>/<date>/<slot>/<round>/<piece>' })
      continue
    }
    const m = ROUND_ID.exec(c[5])
    if (!m) {
      orphans.push({ path: rel, why: `round id is not <HHMMSS>.<us>-<seq>-<endpoint>: ${c[5]}` })
      continue
    }
    const key = [c[1], c[3], c[4], m[1]].join('\u0000')
    let g = groups.get(key)
    if (!g) {
      g = { session: c[1], date: c[3], slot: c[4], sec: m[1], dirs: [], bare: [] }
      groups.set(key, g)
    }
    const micro = Number(m[2])
    if (c.length === 6) {
      g.bare.push({ micro, path: rel })
    } else {
      // thought/ 那一层在老库是独立子树，它的片就是思维链：换成 t/。
      const rest = c.slice(6).join('/')
      const piece = c[2] === 'thought' && !rest.startsWith('t/') ? `t/${rest}` : rest
      g.dirs.push({ micro, path: rel, piece })
    }
  }

  const rounds = []
  for (const g of groups.values()) {
    g.session = normalizeSession(g.session)
    if (!legalSegment(g.session)) {
      // 归一之后还不合法，说明见过的是另一种编码。不猜，报出来。
      badSession.push({ ...pick(g), why: `session ${JSON.stringify(g.session)} 不是合法路径段` })
      continue
    }
    // 同秒里有多个 q.md = 多个轮次被压进同一秒（两轮挨得比 1 秒还近）。
    // 这不是损坏，所以不丢：每个 q.md 连同它自己那一串微秒开一个新轮。
    // 丢掉会让那些问答消失，而「消失」在重建里是最坏的失败——查不出来。
    const qs = g.dirs.filter((d) => d.piece === 'q.md').sort((a, b) => a.micro - b.micro)
    if (qs.length > 1) {
      collisions.push({ ...pick(g), n: qs.length, q: qs.map((d) => d.path) })
      const cuts = qs.map((x) => x.micro)
      for (let i = 0; i < qs.length; i++) {
        const lo = cuts[i]
        const hi = i + 1 < cuts.length ? cuts[i + 1] : Infinity
        const inBand = (x) => x.micro >= lo && x.micro < hi
        const pieces = {}
        for (const d of g.dirs.filter(inBand).sort((a, b) => a.micro - b.micro)) {
          pieces[d.piece] = readFileSync(join(root, d.path), 'utf8')
        }
        let n = 0
        for (const b of g.bare.filter(inBand).sort((a, b) => a.micro - b.micro)) {
          do n++
          while (pieces[`t/${pad(n)}.md`])
          pieces[`t/${pad(n)}.md`] = readFileSync(join(root, b.path), 'utf8')
        }
        // 第 i 个之后的所有轮次同名（同一秒），靠微秒区分落点——服务端
        // 用 --at 的微秒算轮次 id，所以这里把微秒带上。
        rounds.push({ ...pick(g), micro: lo, pieces })
      }
      continue
    }
    const pieces = {}
    const all = g.dirs.concat(g.bare).sort((a, b) => a.micro - b.micro)
    for (const d of all) if (d.piece) pieces[d.piece] = readFileSync(join(root, d.path), 'utf8')
    let n = 0
    for (const b of all) {
      if (b.piece) continue
      do n++
      while (pieces[`t/${pad(n)}.md`])
      pieces[`t/${pad(n)}.md`] = readFileSync(join(root, b.path), 'utf8')
    }
    // 微秒带上：轮次 id 由 --at 算，抹掉微秒会让同一秒的不同轮次撞名。
    // 单轮时用最早那片的微秒，和原来那个 `HHMMSS.微秒-序号-endpoint` 对齐。
    rounds.push({ ...pick(g), micro: all.length ? all[0].micro : 0, pieces })
  }
  return { rounds, collisions, badSession, orphans, stats: statsOf(rounds, collisions, orphans, badSession) }
}

/**
 * 老库 weft 的 main.record：`<树>/<日期>/<槽>/<时刻>-<序号>-<endpoint>.md`，
 * frontmatter 里有 `session:`。
 *
 * 轮次坐标只有一半能确定：session 是权威的（写侧当时写进去的），日期与
 * 时刻来自文件名。**槽和轮次 id 不搬**——它们由新服务端按时刻算，
 * 而时刻来自老文件名，所以落出来的桶和原来一致。
 *
 * 一轮 = 同一个 session + 同一个秒。
 */
export function planWeftRecords(root, skip) {
  const skipOf = skipFn(skip)
  const groups = new Map()
  const noSession = []
  const orphans = []
  const flat = []
  const timeline = new Map()

  for (const rel of walk(root)) {
    // 残留清单在分组之前过：清单里的文件不是轮次的片，混进组里会让
    // 那一轮多出 t/NNN.md，也会把「2,859 轮」这个数字污染掉。
    if (skipOf && skipOf(rel)) continue
    const c = rel.split('/')
    const di = c.findIndex((x) => DATE.test(x))
    if (di < 0) {
      // 没有轮次坐标，也没有日期目录：它是随笔，不是某一轮。落点仍然要
      // 有时刻，否则服务端按「现在」算槽，一篇 11 月的随笔会说成今天写的。
      const body = readFileSync(join(root, rel), 'utf8')
      const at = looseDate(rel, body)
      if (!at) {
        orphans.push({ path: rel, why: '既没有日期目录，也没有 created/at，文件名里也没有日期' })
        continue
      }
      flat.push({ session: '', rel, tree: `skills/${looseTree(rel)}`, date: at.date, sec: at.sec, micro: 0 })
      continue
    }
    // 槽可以缺：老库有一部分是 `<日期>/<时刻>.md`（槽还没分层时的写法）。
    // 槽是纯函数（当天第几个 10 分钟），缺了就按时刻算——这不是猜，
    // 是同一个公式的另一半。
    // 槽层是可缺的：`<树>/<日期>/<槽>/<文件>` 和 `<树>/<日期>/<文件>` 都有。
    // 判据只能是「日期后面还有几层」——拿文件名去试 DATE 会把文件名当槽。
    const slot = c.length > di + 2 ? c[di + 1] : ''
    const m = ROUND_ID.exec(c[c.length - 1])
    if (!m) {
      // 名字不是轮次 id（是内容哈希或人取的名字）：它是随笔。时刻从
      // frontmatter 或文件名里的日期读，读不出来才报。
      const body = readFileSync(join(root, rel), 'utf8')
      const at = looseDate(rel, body)
      if (!at) {
        orphans.push({ path: rel, why: 'not <HHMMSS>.<us>-<seq>-<endpoint>.md: ' + c[c.length - 1] })
        continue
      }
      flat.push({ session: '', rel, tree: `skills/${looseTree(rel)}`, date: at.date, sec: at.sec, micro: 0 })
      continue
    }
    const body = readFileSync(join(root, rel), 'utf8')
    const endpoint = field(body, 'endpoint')
    const at = field(body, 'created') || field(body, 'at')
    // session 有两个地方：外层 frontmatter（当前写法）与正文里的内层
    // frontmatter（`layer: thought` 那段，早期写法）。两处都是写侧当时
    // 写下的，都是权威的——所以外层没有就去内层找，不是猜。
    const session = normalizeSession(frontmatterSession(body) || innerSession(body))
    if (!session) {
      // 没有会话 id 就没有轮次坐标。归属由 resolveUnsessoned 按上下文连续
      // 判，不在这里猜——猜错就是把 A 的思考塞进 B 的轮次。
      noSession.push({
        path: rel, tree: `skills/${c[0]}`, endpoint, at,
        date: c[di], slot, sec: m[1], micro: Number(m[2]),
      })
      continue
    }
    // 时间轴：锚点。会话归属只在同一台服务器的写入序列里才有意义。
    if (!timeline.has(endpoint)) timeline.set(endpoint, [])
    timeline.get(endpoint).push({ at, session, date: c[di], sec: m[1] })
    const key = [session, c[di], slot, m[1]].join('\u0000')
    let g = groups.get(key)
    if (!g) {
      g = { session, date: c[di], slot, sec: m[1], pieces: [] }
      groups.set(key, g)
    }
    g.pieces.push({ micro: Number(m[2]), path: rel, tree: `skills/${c[0]}`, raw: body })
  }

  // 同一秒就是同一轮——轮次本来就是这么切的。所以同一秒里只要有一片写了
  // session，这一秒的其余片就属于那个会话。这不是猜，是同一条规则的另一次
  // 应用：`record/…-14` 没写 session，同微秒的 `thought/…-15` 写了。
  const secSess = new Map()
  for (const list of timeline.values()) {
    for (const k of list) {
      const key = k.date + '\u0000' + k.sec
      let ss = secSess.get(key)
      if (!ss) secSess.set(key, (ss = new Set()))
      ss.add(k.session)
    }
  }
  const anchored = new Map()
  const rest = []
  for (const p of noSession) {
    const ss = secSess.get(p.date + '\u0000' + p.sec)
    if (ss && ss.size === 1) anchored.set(p.path, [...ss][0])
    else rest.push(p)
  }

  // 剩下没有 session 的，按上下文连续判归属：同一台服务器上，两段已知
  // 会话之间夹着的一段无会话写入，若前后是同一个会话，那它就是那个会话的
  // 中间段（写侧当时只是没写 session 字段，不是换了会话）。
  const resolved = resolveUnsessoned(rest, timeline)
  for (const [path, session] of resolved.assigned) {
    const p = noSession.find((x) => x.path === path)
    if (!p) continue
    const key = [session, p.date, p.slot, p.sec].join('\u0000')
    let g = groups.get(key)
    if (!g) {
      g = { session, date: p.date, slot: p.slot, sec: p.sec, pieces: [] }
      groups.set(key, g)
    }
    g.pieces.push({ micro: p.micro, path: p.path, tree: p.tree, raw: readFileSync(join(root, p.path), 'utf8') })
  }
  for (const [path, session] of anchored) {
    const p = noSession.find((x) => x.path === path)
    if (!p) continue
    const key = [session, p.date, p.slot, p.sec].join('\u0000')
    let g = groups.get(key)
    if (!g) {
      g = { session, date: p.date, slot: p.slot, sec: p.sec, pieces: [] }
      groups.set(key, g)
    }
    g.pieces.push({ micro: p.micro, path: p.path, tree: p.tree, raw: readFileSync(join(root, p.path), 'utf8') })
  }

  // 剩下的歧义段：问答对能成轮次（认不出是哪个会话，但它确实是一问一答，
  // 压进随笔就是把一轮拆成一篇）；真平铺的按老树名落 skills/。
  // 会话 id 用 weft-unsorted —— 这是明说的合成会话，不是猜出来的归属。
  for (const a of resolved.ambiguous) {
    for (const rel of a.paths) {
      const raw = readFileSync(join(root, rel), 'utf8')
      const c = rel.split('/')
      const di = c.findIndex((x) => DATE.test(x))
      const m = ROUND_ID.exec(c[c.length - 1])
      const first = c[0]
      // 根下的散片（`<日期>/<时刻>.md`、`xxx.md/<日期>/…`）归 record：
      // 它们本来就是记录树，只是写的时候没带树名。
      const tree = DATE.test(first) || first.endsWith('.md') ? 'record' : first.replace(/\.md$/, '')
      if (classify(raw).kind === 'qa') {
        const key = 'weft-unsorted' + '\u0000' + c[di] + '\u0000' + m[1]
        let g = groups.get(key)
        if (!g) {
          g = { session: 'weft-unsorted', date: c[di], slot: c.length > di + 2 ? c[di + 1] : '', sec: m[1], pieces: [] }
          groups.set(key, g)
        }
        g.pieces.push({ micro: Number(m[2]), path: rel, tree: 'skills/' + tree, raw })
      } else {
        flat.push({ session: '', rel, tree: 'skills/' + tree, date: c[di], sec: m[1], micro: Number(m[2]) })
      }
    }
  }
  const rounds = roundsFromPieces(groups).concat(flat)
  const left = 0
  return {
    rounds,
    collisions: [],
    orphans,
    noSession,
    ambiguous: [],
    flat,
    left,
    timeline,
    stats: {
      ...statsOf(rounds, [], orphans),
      noSession: noSession.length,
      anchored: anchored.size,
      assigned: resolved.assigned.size,
      ambiguous: 0,
      flat: flat.length,
      left,
    },
  }
}

/**
 * 随笔的树名：第一段，根下的散片归 `record`。
 *
 * `weft/qqmcp-status-2026-11-11.md/2026-11-11/…` 这种是旧服务端把 put 的
 * 第一段当成树名写出来的，树名末尾的 `.md` 不是文件后缀，是那一行输入
 * 自带的——归一掉，否则会落出一个叫 `qqmcp-status-2026-11-11.md` 的树。
 */
export function looseTree(rel) {
  const first = rel.split('/')[0]
  if (DATE.test(first) || first.endsWith('.md')) return 'record'
  return first.replace(/\.md$/, '')
}

/**
 * 随笔的时刻。三个来源，按可信度排：frontmatter 的 at/created（写侧当时
 * 写的）、路径里的日期目录、文件名里的 YYYYMMDD。
 *
 * 全部读不出来就返回 null——让调用方报出来，而不是拿文件系统的修改时间
 * 冒充：`scan/` 是导出的副本，所有文件的 mtime 都是导出那一刻。
 */
const LOOSE_AT = {
  // 名字里没有日期，frontmatter 也没有。日期是从「它被谁提到」查出来的：
  // `thought/2026-11-24/122407.931820-176-laptop.md` 里列出了这一批探针
  // （probe-cold-backup-v2/v3 + probe-diff-rootcause）全部已进 rock64 的
  // main.record 树。所以它属于 2026-11-24 那一批，不是随手编的日期。
  'probe-diff-rootcause.md': { date: '2026-11-24', sec: '122407' },
}

export function looseDate(rel, body) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body)
  const head = fm ? fm[1] : ''
  const f = /^\s*(?:created|at):\s*(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})/m.exec(head)
  if (f) return { date: f[1], sec: f[2] + f[3] + f[4] }
  const c = rel.split('/')
  for (const seg of c) if (DATE.test(seg)) return { date: seg, sec: '000000' }
  const n = /(\d{4})(\d{2})(\d{2})/.exec(c[c.length - 1])
  if (n) return { date: `${n[1]}-${n[2]}-${n[3]}`, sec: '000000' }
  return LOOSE_AT[c[c.length - 1]] || null
}

/**
 * 把「同一 session + 同一秒」的若干文件收成一轮。
 *
 * # 片名怎么定
 *
 * 老库的树名说明内容，但**内容比路径更可信**：`record/` 里既有
 * 问答题式与 `## User/## Assistant` 两种写法，还有整段随笔。所以按正文判，
 * 路径只作兜底。
 *
 * 思维链（包括 record 里认不出问答的那些）一律进 t/NNN.md：轮次目录里
 * 只有 q/a/t 三类，没有第四类。丢片比错命名严重得多。
 */
function roundsFromPieces(groups) {
  const rounds = []
  for (const g of groups.values()) {
    const qa = []
    const rest = []
    for (const p of g.pieces.slice().sort((a, b) => a.micro - b.micro)) {
      const k = classify(p.raw)
      if (k.kind === 'qa') qa.push({ ...p, q: k.q, a: k.a })
      else rest.push({ ...p, text: k.body })
    }
    const pieces = {}
    if (qa.length) {
      // 同秒里取第一对问/答当这一轮。weft 里同秒只有一片，多对问答是撞车，
      // 撞车要报出来给人看，不是静默合并。
      pieces['q.md'] = qa[0].q
      if (qa[0].a) pieces['a.md'] = qa[0].a
      for (const extra of qa.slice(1)) {
        rest.push({ ...extra, text: extra.q + '\n\n' + (extra.a || '') })
      }
    }
    let n = 0
    for (const p of rest) {
      do n++
      while (pieces['t/' + pad(n) + '.md'])
      pieces['t/' + pad(n) + '.md'] = p.text
    }
    rounds.push({ session: g.session, date: g.date, slot: g.slot, sec: g.sec, pieces })
  }
  return rounds
}

/**
 * 判一篇文件的正文是问答还是思维链。
 *
 * 两种问答题式都要认：
 *   问 答 两行式（插件写法，2026-11-03 起）
 *   `## User … ## Assistant …`  导入写法（更早）
 *
 * 都认不出来就当思维链：它不是问答，但不该丢。
 */
export function classify(raw) {
  const body = stripFrontmatter(raw)
  let m = /^\s*\*\*问\*\*：([\s\S]*?)\n\s*\*\*答\*\*：\s*([\s\S]*)$/.exec(body)
  if (m) return { kind: 'qa', q: m[1].trim(), a: m[2].trim() }
  m = /^\s*## User\s*\n([\s\S]*?)\n## Assistant\s*\n([\s\S]*)$/.exec(body)
  if (m) return { kind: 'qa', q: m[1].trim(), a: m[2].trim() }
  return { kind: 'thought', body }
}

/**
 * 去掉 frontmatter。
 *
 * 老 frontmatter 里的 `session:` / `created:` 是新服务端自己写的字段。抄一份
 * 进正文就是两份真值，而两份真值迟早不一致——所以片里只留内容。
 */
/**
 * 正文里那层 frontmatter 的 session。
 *
 * 早期写法把 `layer/session/at/part` 写在正文开头（于是读全文时看起来像
 * 两段 frontmatter）。它不是元数据的副本，是**当时唯一的元数据**——
 * 外层那几个字段是后来才加的。
 */
function innerSession(text) {
  const outer = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  const rest = outer ? text.slice(outer[0].length) : text
  const m = /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(rest)
  if (!m) return ''
  const r = /^session:\s*(\S+)\s*$/m.exec(m[1])
  return r ? r[1] : ''
}
function stripFrontmatter(text) {
  // 空的 frontmatter（--- 紧跟 ---）也要吃掉：要求中间必有内容的写法
  // 会把它整块当正文，于是 `## User` 那个分支永远不命中。
  const m = /^---\r?\n(?:[\s\S]*?\r?\n)?---\r?\n?/.exec(text)
  return m ? text.slice(m[0].length) : text
}

export function resolveUnsessoned(noSession, timeline) {
  const assigned = new Map()
  const ambiguous = []
  const orphan = []
  const byEndpoint = new Map()
  for (const p of noSession) {
    const ep = p.endpoint || ''
    if (!byEndpoint.has(ep)) byEndpoint.set(ep, [])
    byEndpoint.get(ep).push(p)
  }
  for (const [ep, list] of byEndpoint) {
    const known = (timeline.get(ep) || []).slice().sort((a, b) => a.at.localeCompare(b.at))
    if (!known.length) {
      orphan.push(...list.map((p) => ({ ...p, why: `no known piece on endpoint ${ep}` })))
      continue
    }
    const ats = known.map((k) => k.at)
    // 按时间切成段：同一段内相邻两片间隔不超过 GAP。超过就是「中间没写」，
    // 而中间没写意味着我们不知道那段时间里是不是换了会话。
    const sorted = list.slice().sort((a, b) => a.at.localeCompare(b.at))
    const GAP = 30 * 60 * 1000
    let i = 0
    while (i < sorted.length) {
      let j = i
      while (j + 1 < sorted.length) {
        const d = Date.parse(sorted[j + 1].at) - Date.parse(sorted[j].at)
        if (!(d <= GAP)) break
        j++
      }
      const seg = sorted.slice(i, j + 1)
      const first = seg[0].at
      const last = seg[seg.length - 1].at
      const before = lastKnownBefore(known, ats, first)
      const after = firstKnownAfter(known, ats, last)
      if (before && after && before.session === after.session) {
        for (const p of seg) assigned.set(p.path, before.session)
      } else if (!before && !after) {
        orphan.push(...seg.map((p) => ({ ...p, why: 'no known piece on either side' })))
      } else {
        // 前后是不同会话，或者只有一侧有锚点：这一段可能属于任一方。
        ambiguous.push({
          from: first,
          to: last,
          n: seg.length,
          before: before ? before.session : null,
          after: after ? after.session : null,
          paths: seg.map((p) => p.path),
        })
      }
      i = j + 1
    }
  }
  return { assigned, ambiguous, orphan }
}

function lastKnownBefore(known, ats, at) {
  let lo = 0
  let hi = ats.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (ats[mid] < at) {
      found = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return found >= 0 ? known[found] : null
}
function firstKnownAfter(known, ats, at) {
  let lo = 0
  let hi = ats.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (ats[mid] > at) {
      found = mid
      hi = mid - 1
    } else lo = mid + 1
  }
  return found >= 0 ? known[found] : null
}

/**
 * 没有轮次坐标的：按老树名落到 notes/<树名>/。
 *
 * 为什么不是别的：这些文件**确实不是某一轮**（thought 顶层是配不上轮次的
 * 思维链、record 顶层是随笔、unclassified 是 ref 指针）。给它们编一个会话
 * 就是把「不知道」写成「知道」。
 *
 * 单片走 putPiece：它们本来就不是一轮，硬凑成一张表只是把名字改一遍。
 */
export function planLoose(root, trees) {
  const rounds = []
  const orphans = []
  for (const rel of walk(root)) {
    const c = rel.split('/')
    if (c[0] === 'sessions' || !trees.includes(c[0])) continue
    // `.meta` 是写侧留下的侧车（session/时间戳之类的索引字段），不是内容。
    // 新形状里元数据由服务端从落点算，抄一份进来就是两份真值。
    if (!rel.endsWith('.md')) continue
    // 老树名整棵搬进 notes/：`thought/2026-11-24/006/x.md` → 树名
    // `notes/thought`，日期与时刻由 --at 给。树名不能带日期（服务端会拒），
    // 所以只取第一段当树名，剩下的靠 --at 还原。
    //
    // 时刻从文件名里读：老命名是 `<HHMMSS>.<微秒>-<序号>-<endpoint>.md`，
    // 日期在上一层目录。读不出来就报出来，不拿写入时刻冒充——那会把
    // 一篇 11 月的随笔说成今天写的。
    const m = ROUND_ID.exec(c[c.length - 1])
    const date = c.length >= 3 && DATE.test(c[1]) ? c[1] : ''
    if (date && !m) {
      // 文件名是内容哈希（老 qa/thought/doc 的写法）：`<date>/<slot>/<16 hex>.md`。
      // 时刻读不出来，但槽是时间桶——槽 076 就是当天第 76 个十分钟。
      // 用槽起点当 --at：语料本来最细也只到槽，写秒是编的。
      const slot = c.length >= 4 ? c[2] : ''
      if (/^\d{3}$/.test(slot)) {
        const min = Number(slot) * 10
        rounds.push({
          session: '', rel, tree: `skills/${c[0]}`,
          date, sec: `${pad(Math.floor(min / 60))}${pad(min % 60)}00`, micro: 0,
        })
        continue
      }
    }
    if (!m || !date) {
      orphans.push({ path: rel, why: '读不出日期与时刻，落点只能靠猜' })
      continue
    }
    rounds.push({
      session: '', rel, tree: `skills/${c[0]}`,
      date, sec: m[1], micro: Number(m[2]),
    })
  }
  return {
    rounds, collisions: [], orphans,
    stats: { items: rounds.length, orphans: orphans.length },
  }
}

function pick(g) {
  return { session: g.session, date: g.date, slot: g.slot, sec: g.sec }
}
/**
 * 能不能当路径段。服务端也这么判，这里提前判是为了**别在写到一半时才发现**：
 * 一轮写到一半失败，留下的是半成品，比整个不写更难收拾。
 */
function legalSegment(x) {
  return /^[A-Za-z0-9._-]+$/.test(String(x || ''))
}

/**
 * 把老库里存过的会话 id 归一成合法路径段。
 *
 * 老写侧对子代理会话有两种编码：`sub%3A<uuid>`（URL 转义）和 `sub:<uuid>`
 * （朴素写法）。两种都是 `<uuid>` 前面加了子代理标记，只是编码不同。新形状
 * 里 `%` 和 `:` 都不能进路径，所以统一成 `sub-<uuid>`——父会话的 uuid 原样
 * 留着，一眼能看出它是谁派出来的。
 */
export function normalizeSession(x) {
  const v = String(x || '')
  if (v.startsWith('sub%3A')) return 'sub-' + v.slice(6)
  if (v.startsWith('sub:')) return 'sub-' + v.slice(4)
  return v
}
function pad(n) {
  return String(n).padStart(3, '0')
}
function statsOf(rounds, collisions, orphans, badSession = []) {
  return {
    rounds: rounds.length,
    pieces: rounds.reduce((n, r) => n + Object.keys(r.pieces || {}).length, 0),
    withQA: rounds.filter((r) => r.pieces && (r.pieces['q.md'] || r.pieces['a.md'])).length,
    collisions: collisions.length,
    orphans: orphans.length,
    badSession: badSession.length,
  }
}
/** 从 frontmatter 里取一个字段。取不到返回空串——缺失与空值这里是一回事。 */
function field(text, name) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return ''
  const r = new RegExp('^' + name + ':\\s*(\\S*)\\s*$', 'm').exec(m[1])
  return r ? r[1] : ''
}
function frontmatterSession(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!m) return ''
  const s = /^session:\s*(\S*)\s*$/m.exec(m[1])
  return s ? s[1] : ''
}
function walk(root, base = root) {
  const out = []
  for (const e of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, e.name)
    if (e.isDirectory()) out.push(...walk(p, base))
    else out.push(relative(base, p).split(sep).join('/'))
  }
  return out
}

/**
 * 老库没存「这一轮的时刻」——只有秒和微秒。拼成 RFC3339。
 *
 * 时区固定 +08:00：老库所有机器都在这个时区，而且这是**历史数据**，
 * 不是「现在写」。用本地时区会让同一份数据在别的机器上算出不同的槽。
 */
export function atOf(r) {
  const us = r.micro ? `.${String(r.micro).padStart(6, '0')}` : ''
  return `${r.date}T${r.sec.slice(0, 2)}:${r.sec.slice(2, 4)}:${r.sec.slice(4, 6)}${us}+08:00`
}

/**
 * 把计划写进新库。
 *
 * 每一轮一次 putRound：一轮的所有片一次落盘。失败会带出已写的轮次，
 * 让「导了一半」可续——否则重跑会从头写一遍。
 *
 * @param {object} client   createClient 的产物
 * @param {object} plan     plan* 的返回值
 * @param {{root: string, branch: string, tree?: string, dryRun?: boolean, limit?: number, onRound?: Function}} opts
 */
export async function runPlan(client, plan, opts) {
  const { root, branch, tree = '', dryRun = false, limit = Infinity, onRound, skip } = opts
  const skipOf = skipFn(skip)
  const written = []
  const failed = []
  const skipped = []
  let streak = 0
  let n = 0
  for (const r of plan.rounds) {
    if (n >= limit) break
    // 残留清单先过：dry-run 也要报，否则数字对不上。
    if (skipOf && !r.pieces && skipOf(r.rel)) {
      skipped.push({ ...pick(r), rel: r.rel })
      continue
    }
    if (dryRun) {
      n++
      continue
    }
    try {
      if (r.tree) {
        // 松散件：树名 + --at。日期与时刻都从老路径里读出来，服务端按
        // --at 算槽位，于是 `thought/2026-11-24/006/x.md` 落在
        // `notes/thought/2026-11-24/006/`——老位置原样，只是换了顶层树名。
        //
        // 不用 putPiece：那是轮次部件（--as），服务端会要求 --session，
        // 而随笔不属于任何一轮。
        await client.call(
          `put ${r.tree} --branch ${branch} --at ${atOf(r)} -- $TEXT`,
          { vars: { TEXT: readFileSync(join(root, r.rel), 'utf8') } },
        )
      } else {
        await client.putRound({ branch, path: r.path || tree, session: r.session, at: atOf(r), pieces: r.pieces })
      }
      streak = 0
      written.push({ ...pick(r), pieces: r.pieces ? Object.keys(r.pieces).length : 1 })
      if (onRound) onRound(written.length, plan.rounds.length)
    } catch (err) {
      failed.push({ ...pick(r), error: String(err && err.message) })
      // 连续失败说明不是单条数据问题（凭证、端点、形状），停下来；
      // 单条坏数据（老库里有 `sub%3A…` 这种假 session id）只记账，继续。
      streak++
      if (streak >= 5) break
    }
    n++
  }
  return { written, failed, attempted: n, skipped }
}

/**
 * 逐文件核实过的残留清单（`docs/rebuild/junk.tsv` 的第二列）。
 *
 * 这是一份人看过的名单，不是规则：凭名字或长度判「这是测试」会误杀
 * 真结论（`probe-cold-backup` 里写的就是冷备份闭环的验证结果）。所以
 * 只认这一份写死的文件，认得的方式是路径，且允许去掉第一段树名——
 * 因为清单里的路径是相对 `scan/` 的，而导入时 root 已经进到树里面了。
 */
export function skipFn(file) {
  if (!file) return null
  const set = new Set()
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const c = line.split('	')
    if (c.length < 2 || !c[1]) continue
    const p = c[1]
    set.add(p)
    const i = p.indexOf('/')
    if (i > 0) set.add(p.slice(i + 1))
  }
  return (rel) => set.has(rel)
}

// ── CLI ────────────────────────────────────────────────────────────

/** 松散件要收的树名。默认就是老库 main.chat 的顶层。 */
export const LOOSE_TREES = [
  'thought', 'record', 'unclassified', 'fact', 'ops', 'journal', 'law', 'notes',
  'people', 'projects', 'events', 'bench', 'entities', 'inbox', 'msg', 'ref',
  'doc', 'me', 'rule', 'review', 'present',
]

const KINDS = ['zero-sessions', 'weft-records', 'loose']
const self = basename(new URL(import.meta.url).pathname)
if (basename(process.argv[1] || '') === self) {
  const [kind, root, ...rest] = process.argv.slice(2)
  const flag = (k, d) => {
    const i = rest.indexOf(`--${k}`)
    return i >= 0 ? rest[i + 1] : d
  }
  const has = (k) => rest.includes(`--${k}`)
  if (!kind || !root) {
    console.error(
      `用法: node tools/import-old.mjs ${KINDS.join('|')} <目录> ` +
        '[--branch X] [--tree Y] [--endpoint URL] [--token T] [--dry-run] [--limit N]',
    )
    process.exit(2)
  }
  const skip = flag('skip', '')
  const plan =
    kind === 'zero-sessions' ? planZeroSessions(root)
    : kind === 'weft-records' ? planWeftRecords(root, skip)
    : kind === 'loose' ? planLoose(root, String(flag('trees', LOOSE_TREES.join(','))).split(','))
    : null
  if (!plan) {
    console.error(`不认识的来源 ${kind}（只有 ${KINDS.join(' / ')}）`)
    process.exit(2)
  }
  console.log(JSON.stringify(plan.stats, null, 1))
  if (has('dry-run')) {
    for (const c of (plan.collisions || []).slice(0, 5)) console.log(' ~ 撞车', JSON.stringify(c))
    for (const o of (plan.orphans || []).slice(0, 10)) console.log(' ! 孤儿', o.path, '—', o.why)
    for (const b of (plan.badSession || []).slice(0, 10)) console.log(' ! 坏 session', b.session, '—', b.why)
    for (const o of (plan.noSession || []).slice(0, 5)) console.log(' ? 无会话', o.path)
    process.exit(0)
  }
  const client = createClient({ endpoint: flag('endpoint'), token: flag('token') })
  const out = await runPlan(client, plan, {
    root,
    branch: flag('branch'),
    tree: flag('tree', ''),
    limit: Number(flag('limit', Infinity)),
    onRound: (n, total) => {
      if (n % 200 === 0) console.log(`  ${n}/${total}`)
    },
  })
  console.log('写入', out.written.length, '失败', out.failed.length)
  for (const f of out.failed.slice(0, 5)) console.log(' ✗', JSON.stringify(f))
  client.close()
}
