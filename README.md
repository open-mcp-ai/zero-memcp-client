# zero-memcp-client

zero-memcp 的**客户端能力包**：一份传输层、一个写入原语。

pi 扩展、dsh 插件、一次性导入脚本都往记忆库里写东西。这件事各写一遍的
后果不是多几百行代码，而是**同一份数据落成几种形状**——而形状不一致只有
在事后比对时才发现，那时数据已经进去了。

所以这里只做一件事：把「写入」定义一次，所有人调用它。

## 它不认识谁

不认识 pi，不认识 dsh，不读配置文件，不做身份注入。宿主的事留在宿主里。
这个包只认识三样东西：一个端点（或一个子进程）、一张凭证、「写这一轮」。

## 落盘形状不在这里

**这里不拼路径。** 轮次坐标（会话、时刻、片名）交给服务端，形状由服务端
唯一的落盘规则决定：

```
sessions/<会话id>/<日期>/<槽>/<轮次id>/<片名>
```

客户端拼路径会让两边各有一份形状，改一处忘一处，于是库里同时存在两种
布局——那正是要避免的事。

## 用法

```js
import { createClient } from '@open-mcp-ai/zero-memcp-client'

const mem = createClient({
  endpoint: 'http://127.0.0.1:1729',
  token: 'tok-...',
})

// 一次写完一轮：问、答、思维链
const { dir, pieces } = await mem.putRound({
  branch: 'BlackEggAI/zero@main',
  session: '01a243ea-6196-723a-8dec-7cf98b2440ae',
  at: '2026-11-11T11:30:32.322+08:00',   // 重放时必须给
  q: '问的是什么',
  a: '答的是什么',
  thought: '思维链……',                    // 切成 t/001.md、t/002.md …
})
// dir    = 'BlackEggAI/zero@main:sessions/<会话>/2026-11-11/069/113032.322000-local'
// pieces = ['a.md', 'q.md', 't/001.md']
```

`putRound` 一次调用、一个 `--at`、一个轮次目录。分 N 次写有 N 次往返，
以及「写了 3 片中的 2 片」这种半成品状态——看起来成功，实际缺片。

边聊边写用单片：

```js
await mem.putPiece({ branch, session, at, name: 'q.md', text: '问' })
await mem.putPiece({ branch, session, at, name: 'a.md', text: '答' })
// 同一个 --at → 追加到同一个轮次目录
```

跑一行 DSL 用 `call`：

```js
await mem.call('recall $Q --scope BlackEggAI/zero@main:fact', { vars: { Q: '数据库选型' } })
```

## 正文永远不拼进 cmd

`cmd` 是语法，值是数据。一旦允许两者拼在一起，切分器迟早会把数据当命令读。
所以：

- 写记忆：正文走 `vars` / `args`
- 读记忆：查询词走 `vars`

`putRound` 把整张 `{片名: 正文}` 表放进 `args`，`cmd` 里一个引用都不写——
服务端认这个形状（`TableIsPayload`），片名与正文都只是数据。

## 两种传输

```js
createClient({ endpoint: 'http://hub:1729' })          // http
createClient({ transport: 'stdio' })                   // 拉子进程
```

stdio 是 pi / dsh 这类宿主拉插件的默认形状：不占端口、不需要宿主管凭证、
headless 也能用。http 不能删：服务在另一台机器上时没有子进程可拉。

两条路之后的语义完全一样——同一个 MCP 端点、同一个 `tools/call` 形状，
差别只在「消息怎么到那儿」。

## 测试

```sh
node test.mjs
```

没有框架，没有夹具。覆盖的是「会悄悄错」的那几段：请求形状（正文不能拼进
cmd）、整表的形状、片名与切片、缺参数要报出是哪个参数、以及 stdio 与 http
的语义一致。
