# Rattle Flow Engine

[English](README.md) · [接口与示例](API.zh-CN.md) · [数学证明与复验](PROOFS.zh-CN.md) · [下载 0.6.3](https://github.com/jadevo1ce/rattle-flow-engine/releases/tag/v0.6.3)

把配方、固定数量和交付要求写成一张图，算出各个工序的规模、物料缺口和剩余量。它可在 Node.js、浏览器或 Web Worker 中使用。调用方负责把自己的数据和单位翻译成计算图。包中不包含画布界面、游戏数据库或网络服务。

**完整应用示例** · [缺氧计算画布（ONI Canvas）](https://github.com/jadevo1ce/onicanvas)把游戏配方和用户输入翻译成计算图，交给 Web Worker 中的内核求解，再把结果标在画布上。可以按[接入说明](https://github.com/jadevo1ce/onicanvas/blob/main/docs/flow-engine.zh-CN.md)打开[电解器画布](https://github.com/jadevo1ce/onicanvas/blob/main/docs/examples/electrolyzer.canvas.json)，或运行[示例代码](https://github.com/jadevo1ce/onicanvas/blob/main/src/examples/electrolyzer.check.ts)。将供水量从每秒 1,000 克减到 500 克，氧气产量会从每秒 888 克降到 444 克。示例逐项核对水、氧气和氢气的精确值。画布在独立仓库维护，采用 AGPL-3.0-only。

## 试一张图

一台机器每周期产出两件，订单至少要交付三件。允许剩余时需要几台机器？用整数设备求解，结果为两台。把订单改成只交付两件，再跑一次就只需要一台。

```sh
npm install https://github.com/jadevo1ce/rattle-flow-engine/releases/download/v0.6.3/rattle-flow-engine-0.6.3.tgz
```

```js
import { solve } from 'rattle-flow-engine';

const graph = {
  drivers: [{
    id: 'mill', discrete: true,
    recipes: [{ id: 'standard', rates: { product: 2 } }],
  }],
  boundaries: [{ material: 'product', minExport: 3, exportOnly: true, surplusPolicy: 'hold' }],
};
const answer = solve(graph);
if (answer.state === 'result' && answer.result.verification?.complete &&
    !answer.unavailable.size && !answer.conflicts.length) {
  console.log(answer.result.scales[0].value); // 2
}
```

- 配方速率为正表示产出，为负表示消耗。固定工序规模用 `fixedCount`，整台设备用 `discrete`。同种物料在所有配方中使用同一单位。
- 在物料边界设置 `balanceBreakpoint` 可以改变余量的结算位置。全部处理用 `surplusPolicy: 'all'`，它要求扣除明确交付后没有额外余量。具体方向和配方条件见[类型定义](src/contract.ts)。
- `solveProperties` 可计算混合值和上下游属性关系。`runPropertyModel` 允许调用方根据本轮的流量和测量结果继续建模。迭代有上限。
- 内核自动核验。新代码直接用 `solve(graph)`。版本 1 兼容字段 `exactVerification` 的两个布尔值适用同一规则。原配方和边界有精确来源时，请把分数和数值一起传入。
- 求解有预算。遇到 `budget` 或 `unavailable` 应保留“未完成”的含义。整图有结果时，独立分量仍可能有冲突或无法核验。逐项检查 `determined` 再决定显示哪些数值。

## 编译与复验

使用发行包不需要安装 Rattle。它提供单一 ES 模块、类型声明和第三方声明。运行环境需支持 ES2022、WebAssembly、`atob` 和 `structuredClone`。

Git 仓库收录源码、证明和构建脚本。Wasm 嵌入文件由发行包恢复或本地重建。命令和工具链版本见[构建说明](BUILDING.md)。以下命令在干净的源码目录中运行。

```sh
pnpm install --frozen-lockfile
node scripts/restore-wasm.mjs
pnpm build
pnpm test
```

已经下载发行包时，可将本地文件路径作为恢复脚本的参数。脚本先核对整个压缩包的 SHA-256，再检查这次构建需要的每个模块。完整的本地重建见[复验指南](PROOFS.zh-CN.md)。

Rattle 程序执行数值运算和多项决策，TypeScript 宿主保留图的组织、部分求解调度、回执处理和接口适配。数学证明覆盖具体定理及其前提。Wasm 编译、导出表、宿主与跨语言调用还依赖测试。

## 授权

内核原创代码及证明采用 [MIT](LICENSE)。生成模块包含上游的运行时代码，分发时请保留 [NOTICE.md](NOTICE.md) 和 [notices](notices/) 中的声明。只复制构建产物时请一并保留 `dist/NOTICE.txt`。
