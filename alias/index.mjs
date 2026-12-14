// @open-mcp-ai/zero-memcp-client 是 zero-memcp-client 的别名。
//
// 为什么是薄壳而不是拷贝：两个包名只有一份实现，才不会漂移。做成拷贝的话
// （59 KB 对 1.6 KB，省的不是空间），修了一个名字下的 bug，另一个名字下还在，
// 而两边看起来都是「官方客户端」，没人知道该信哪个。
//
// 每个导出都直接来自真身包，所以两个名字拿到的是同一个模块实例。
export * from 'zero-memcp-client'
