# zero-memcp-client

zero-memcp 的**客户端能力包**：一份传输、一行 `mem()` 直通、两个钩子。

pi 扩展、dsh 插件、一次性导入脚本都往记忆库里写东西，也都要在每轮开始
查一次。这件事各写一遍的后果不是多几百行代码，而是**同一份数据落成几种
形状**、**同一轮被写两遍**——而形状不一致、写重了，都只在事后比对时才发现，
那时数据已经进去了。

所以这里只做三件事：

1. 传输（http / stdio）与请求形状，写一次；
2. `call` —— 原样的 `mem()`：语法不抄、动词不包，宿主传什么 cmd 都行；
3. 两个钩子 —— `record`（一轮结束落盘）、`inject`（一轮开始联想注入）。

## 它不认识谁

不认识 pi，不认识 dsh，不读配置文件，不做身份注入。宿主的事留在宿主里。
这个包只认识三样东西：一个端点（或一个子进程）、一张凭证、「写这一轮」。

## 落盘形状不在这里

**这里不拼路径。** 轮次坐标（时刻、片名）和落点（树名）交给服务端，形状由
服务端唯一的落盘规则决定：

```
<树名>/<日期>/<槽>/<轮次id>/<片名>
```

树名来自 role 的 `--land`（`proj@branch:tree`），客户端从服务端读回来用
（`mem.land()`），不自己配一份。

客户端拼路径会让两边各有一份形状，改一处忘一处，于是库里同时存在两种
布局——那正是要避免的事。

## 用法

```js
import { createClient } from 'zero-memcp-client'

const mem = createClient({
  endpoint: 'http://127.0.0.1:1729',
  token: 'tok-...',
})

// 一次写完一轮：问、答、思维链
const { dir, pieces } = await mem.putRound({
  branch: 'BlackEggAI/zero@main',
  path: 'chat',                          // 缺省用 role 的 land
  at: '2026-11-11T11:30:32.322+08:00',   // 重放时必须给
  q: '问的是什么',
  a: '答的是什么',
  thought: '思维链……',                    // 切成 t/001.md、t/002.md …
})
// dir    = 'BlackEggAI/zero@main:chat/2026-11-11/069/113032.322000-local'
// pieces = ['a.md', 'q.md', 't/001.md']
```

`putRound` 一次调用、一个 `--at`、一个轮次目录。分 N 次写有 N 次往返，
以及「写了 3 片中的 2 片」这种半成品状态——看起来成功，实际缺片。

边聊边写用单片：

```js
await mem.putPiece({ branch, path: 'chat', at, name: 'q.md', text: '问' })
await mem.putPiece({ branch, path: 'chat', at, name: 'a.md', text: '答' })
// 同一个 --at → 追加到同一个轮次目录
```

跑一行 DSL 用 `call`：

```js
await mem.call('recall $Q --scope BlackEggAI/zero@main:fact', { vars: { Q: '数据库选型' } })
```

`call` 就是 `mem()` 本身：传什么 cmd，回什么正文，不加壳、不加工。
所有动词（含以后的）都能走它——这一层不抄语法。

## 两个钩子：自动落盘、自动注入

宿主真正要接的只有两行。时序在客户端，形状在服务端：

```js
const record = mem.record({ branch, path: 'chat' })                // 挂到「这一轮结束」
const inject = mem.inject({ scopes: [fact, record, thought] })     // 挂到「这一轮开始」

await record({ q, a, thought })   // 空轮 / 重写的答返回 null，不发请求
const block = await inject(question)   // 没命中返回 ''，宿主直接跳过
```

`record` 管三件事：同一个答不写两遍（键是答的全文哈希——用前缀会让
追问那轮永远进不了库）、时刻只取一次、整表一次写完。写成功后才记键，
失败可以重试。

`inject` 按优先级一层一条请求，命中即停：服务端的 `||` 判据是「上一条
返回 2xx」，而「这层没命中」也是 2xx，一条写完会让第一层空手就短路掉
后面所有层。单层失败不阻断其它层。

命中之后它会把正文读回来（`hydrate: 1`，总字数封顶 `budget: 2000`）。
只回地址等于把「去查」又丢回给模型，而命中关系是这里算的。实测（狗粮夹具）：
空上下文 agent 拿到一张地址表全部回「不知道」，读到正文后同一批问题开始
答对。读失败静默跳过，截断会标出来；`hydrate: 0` 可关。

读哪一篇不是「第一片」而是**命中所属的轮次目录**。命中 q.md 时问题里
没有名字，命中 `t/NNN.md` 时那片推理只有过程没结论——按片读都答不出东西。
轮次目录的名字不可预测（时刻+端点），但片名形状是固定的，所以目录是
**推**出来的：去掉片名，`t/NNN.md` 再去掉一层 `t/`。于是不用 `ls` 那一轮
（多一个往返，拿回来还得再 read 一次），一次 `read <轮次目录>` 就把
问、答、全部思维链一起拿回来。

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
