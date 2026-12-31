# Rattle 流程计算内核

此包可以单独构建，不依赖 ONI Canvas、游戏数据库、浏览器 UI 或网络服务。运行时只需要支持 ES2022、WebAssembly、structuredClone 和 atob 的环境。已在 Node 24 验证。

## 从一张图开始

应用准备一张计算图，内核负责求解。下例中的过程每单位产出 3，至少交付 1，需要运行 1/3 个单位。显示用的浮点值与原始精确回执分别保存。

```js
import { solve, solveProperties, createFlowRuntime } from 'rattle-flow-engine';

const runtime = createFlowRuntime();
const graph = {
  drivers: [{ id: 'make', recipes: [{ id: 'r', rates: { A: 3 } }] }],
  boundaries: [{ material: 'A', minExport: 1, exportOnly: true }],
};
const result = solve(graph, {}, runtime);
if (result.state === 'result' && result.result.verification?.complete && !result.unavailable.size && !result.conflicts.length) {
  const scale = result.result.scales[0];
  console.log(scale.value, result.receipts.get(scale)?.quantity);
}
```

`solve(graph, options?, runtime?)` 默认给整张图 512 个整数搜索节点，显式设置 0 仍然有效。内核自动核验求解结果。新代码无需设置 `exactVerification`。版本 1 的 `solveFlowGraph` 和 `solveComponent` 仍要求该字段为布尔值，传入 `false` 或 `true` 都按同一规则核验，可共享同一运行时中的分量缓存。整数、全部处理、平衡断点和优先顺序均由图表达。

求解策略可以随问题规模改变。浮点试算只提供候选。中间目标取得相同的精确最优值时，下一轮仍可在所有并列方案中选择。最终目标还需核对台数等条件。检查返回的 `state`、`verification` 和各项 `determined`，保留未完成、多解和冲突的区别。旧版本依靠试算返回的某些结果现在可能需要更多预算。

## 随流量变化的属性

`solveProperties` 接收同一单位下的属性方程和已计量的权重。下例的两个来源按 1 比 3 混合得到 65，经过最低值为 70 的转换得到 70。

```js
const properties = solveProperties({
  ports: new Map([
    ['left', { key: 'left', known: 20 }],
    ['right', { key: 'right', known: 80 }],
  ]),
  relations: [
    { output: 'mix', sources: [{ id: 'left', weight: 0.25 }, { id: 'right', weight: 0.75 }] },
    { output: 'out', sources: [{ id: 'mix', weight: 1 }], minimum: 70 },
  ],
});
console.log(properties.solved.get('mix'), properties.solved.get('out'));
```

- 方程采用 `constant + Σ(coeffs[key] × value[key]) = 0`。共享 `key` 表示同一个未知量。每条关系需要一个独立的输出 ID。下界和常数偏移需要用不同的关系表达。
- 固定的输出若还需独立核对，在端口填写 `known` 和唯一的 `observation` 方程 ID。缺少唯一解时不会发布任意代表值。下界处的逆推可能保持未定。
- `solved` 只含确定的坐标。遇到 `conflicts` 查看相应方程。遇到 `refused` 或 `unavailable` 应显示暂不可核验。独立组仍可使用。输入格式有误会抛出异常。
- 调用方负责正确描述配方、单位、来源、权重及依赖。计量项的 `projected` 仅用于已经独立核验且覆盖相同物料边的流量约束。普通属性图可省略 `meters`。

当属性会改变流量约束时，使用 `runPropertyModel(initial, evaluate, maxIterations)`。每次回调根据当前图和 `pass.feedback` 建模，执行一次求解，并用 `pass.settle(observations)` 提交这一轮的观测。每条边可以贡献多项，缺失与实测为零有不同含义。

- 收到 `repeat` 或 `rebuild` 返回 `{ next: state }`。重复时供给来源保持不变，重建后重新确定来源。收到 `finish` 返回 `{ value: result }`，先排除 `held` 和 `unavailable` 指定的组，并呈现 `deferred`。没有反馈关系的图可直接返回结果。
- 默认每个布局可重试 2 次，最多重建 1 次。每次回调都能返回时，最多调用 `2 × maxIterations + 2` 次。达到预算只意味着未完成。这个上限没有承诺任意非线性系统收敛或具备唯一解。
- 同步回调只能结算一次。公开示例见 [test.mjs](test.mjs)，覆盖来源冻结、重复重建、核验失败、预算为零与独立组。

## 精确计算的边界

0.6.3 继续使用整图请求版本 1 和分量请求版本 1。分子与分母各最多 4096 位，分母必须为正。内核按原来的操作数顺序检查约分预算，保留最后一次判断余数为零的机会。超宽乘加、除余与最大公约数支持每个操作数最多 131072 位。这个限额只适用于运算过程，不能用它绕开原始数量或求解预算。

宿主可在多个计算 Worker 共用浏览器资源时调用 `prepareFlowEngine({ sharedRenderer: true })`，收缩当前 Worker 的空闲实例池。它不会让不同 Worker 共用可写内存，也不会重算正在执行的操作。不传参数时的启动方式保持兼容。

Rattle 负责多字算术、分数运算次序、基方程的精确复核、整数分支和优先队列、平衡断点的来源筛选、属性反馈与分量预算。宿主依照指令发起调用，负责把图转换为行和列、保存调用前的快照、核对回执及组织结果。Wasm 给出的一份数值提案只有通过当前步骤要求的复核，才可用于后续判断。需要从 Worker 接收结果时，必须分别处理缺少证据和已证实冲突。即使已找到数值候选，预算耗尽也不能把它标为已验证。

逐行复查时，浮点试算的二进制小数与原配方的分数可能给出不同的符号。例如十台机器精确消耗的总量可以是 1，系数先按二进制 0.1 表示再乘以 10 则略大于 1。第一轮用这个差异触发复查。原始来源、是否允许外补、整数候选和约束方向共同决定最终结果。查找同样好的其他台数组合时，还会核对每个物料的进出和费用，并检查判空使用的矩阵与所查方向是否一致。缺少这类证据时，不能仅凭找到一组台数就断定唯一。

当单一资源只能由图内供给，且只有一个末端断点时，内核可用已认证方案和资源上界排除产量严格更低的整数分支。持平的分支会保留。使用上界前必须核验候选。独立的混合整数搜索优先检查直接影响偏差成本的设备组。两项优化均沿用请求的节点预算。

两个以上的平衡断点有时能互相替代。若原连续方案已经确认，内核还可以对小型分量中的每个可变整数总量分别求精确上下界，检查是否只有一个可行整数。最多检查 4 个可变总量、80 行和 128 列，最多增加 8 次连续优化，不另开整数搜索。只有证据完整且没有其他整数向量时，才会撤销由整数备选引起的额外待定标记。配方之间的连续多解仍保留。

若已核验的上下界触及相邻整数，对封闭的单配方整数订单还有一次可选复核。它要求 2 到 4 个可变整数总量、完整的原式和可复核的台数、物料收支、成本记录、至多三个可补入口及相同的首目标。每个轴分别检查更小或更大的整数能否满足硬条件且补入不增加。每侧最多 1,024 个点。每一侧都有完整的判空回执时才可消除额外的待定标记。此复核不会改选方案，不等同于证明任意计算图有唯一解。

内核可以复用本轮胜出的整数分支的证据。重新核对原始整数配方、台数、逐边数量、各口净额和首项费用后，才可申请费用切片。若只有台数来源，特定全部处理订单还可用原始硬约束下精确相等的上下界核对台数。临时排出口逐一归零和原始收支闭合可以支持单独的补入费用上限检查。所有这些检查都不增加公开数量回执，不给近整数取整，不更改已选方案或搜索额度。

求解过程中的临时证据只适用于当时的约束。对外请以返回值中的回执为准。区间两端显示成相同的数时，请按字段的确定标记判断是否可变。已确定的外口若附带普通区间，两端都取该值。

`maxImport` 是硬上限。开启 `maximizeImport` 时，整数候选按目标顺序比较。归一化供给得分相差不超过 10⁻⁹ 时按后续目标决定。精确验算不改变这一产品规则。

在允许进出的物料上，设净补入为 `x`，正供给上限为 `T`。供给偏好只记 `max(0, x/T)`。外排贡献零分，仍可满足原约束。内核按原需求区分强制方向和双向口。每次分量求解最多展开 12 个需要比较两种符号的供给目标。超限或缺少必要的最优性证据时，该项返回 `supply-optimization-incomplete`，其他独立分量仍可结算。

`propertyPlan.checkMeteredSupply(terms, receipt)` 复核一个按二进制浮点固定的供给量。调用方先核对支路来源和当前图，将每条带符号的贡献传入一次。函数要求这些数的精确和、回执中的有理数、固定浮点值对应的有理数三者相等。`false` 表示数量不符，`undefined` 表示没有完成复核。两者均不能授权复用这次计量。此接口不能凭数量相等推断支路身份。

## 整图与分量

应用把配方、物料、整数约束和外部边界翻译成普通数据。长期运行的 Worker 启动时调用一次 `prepareFlowEngine()`，为每张画布创建一个 `createFlowRuntime()`。调用 `solveFlowGraph(request, runtime)` 时内核复制请求，按线性关系拆分分量，整张图共用一个整数搜索额度。缓存命中也照原数扣除。即使前一分量的耗费变化，后续分量的完整混合搜索在满足预算余量检查时仍可复用。运行时对象仅在原线程内使用，可查询命中率和清空缓存。

- `state === 'result'` 时分别检查 `solved`、`conflicts`、`unavailable` 和 `result.verification`。互不依赖的成功分量可以展示。`links` 把两个驱动的发布结果关联在一起，`sideLinks` 则关联驱动和附加物料。关联项失败时，同组结果一并保留为待定。
- 整图结果中可选的 `verificationIncompleteDrivers` 是一组驱动 ID。它只保留原解中明确标为未核验的过程，供界面显示原因。不可由此恢复运行量或引用被隔离组的测量。缺少这项时仍须检查 `unavailable`。
- `budget` 表示额度耗尽，`unavailable` 表示没有取得可核验的整图结果。这两种状态都不能显示成无解。精确数量按测量对象存入 `receipts`，请整体传递响应，避免 JSON 转换破坏映射。可枚举的回执只属于本轮 `solved` 中的测量项，包含边内的 `materialFlow.input` 和 `materialFlow.output`。请使用对象本身查询，关联改变后重新读取本轮响应。
- 同一整数搜索中，后续阶段可沿用已证明为空的子分支的整数分界。两侧仍要核验，允许省去父节点的线性规划。只有原约束、分组、精确锁及路径满足检查，才可沿用空分支结论。更换目标后重新验证最优值。
- 只需要求单个连通分量时可继续使用 `solveComponent`。它返回按字段和下标定位的精确数量。

## 使用

如果压缩包已有 dist，解压后直接执行 `node test.mjs` 即可。重新构建时，在本目录执行 `npm install`、`npm run build` 和 `npm test`。构建工具为 TypeScript 和 Vite。发布模块没有运行时 npm 依赖。

```js
import { solveComponent } from './dist/engine.js';

const reply = solveComponent({
  version: 1,
  graph: {
    drivers: [{
      id: 'mill',
      discrete: true,
      recipes: [{ id: 'standard', rates: { product: 2 } }],
    }],
    boundaries: [{
      material: 'product',
      minExport: 3,
      exportOnly: true,
      surplusPolicy: 'hold',
    }],
  },
  maxSearchNodes: 512,
  exactVerification: true,
});

if (reply.state === 'result' && reply.result.status === 'determined'
    && reply.result.verification?.complete === true) {
  console.log(reply.result.scales[0].value); // 2
}
```

## 属性反馈

当属性用温度表示时，一个热量口可以绑定多条热边，一条相变热边可以绑定多段公式。请分别核对热边身份和每段公式。完整的固定热量按有理数求和后舍入一次。若方程还有温度未知量，先扣除固定热口，再舍入常数。只有其余来源已经独立确定该热口用到的每个温度，且原始流量图核验了相同的热量条件，才可以略过重复计量。重建物质端口时，应把热量原始记录限定在同一轮、同一过程、同一热口及相同流量之内。

`advanceFeedback` 是可选的独立入口。每轮用已验证的流量求属性，并核对完整的属性账本。调用者保留各组的身份、实际数值和对应的来源边，将核对结果提交给内核。

```js
import { advanceFeedback } from './dist/engine.js';

const next = advanceFeedback({
  version: 1, iteration: 0, maxIterations: 2,
  changed: true, portsChanged: false, rebuilt: false,
});
// next.action 为 repeat，next.iteration 为 1
```

- 首次从 `iteration = 0`、`rebuilt = false` 开始。让 `maxIterations` 在同一次计算中保持不变。以后带回上一步返回的计数和重建标记。
- `rebuild` 要求重建端口，清除旧账本并重新计算。最多允许一次。`repeat` 要求按新的属性约束再解一次流量。
- `settled` 表示调用者报告的完整账本没有变化。`hold` 表示仍有变化而重算或重建额度已用完。`unavailable` 表示缺少必要回执。后两种情况都不能发布过期的数值。
- `changed` 只接受已完成比较的结论。缺少来源、测量或方程证据时，应单独保留该组的未完成状态。调度器不会替调用者验证输入账本或推断配方。

## 接口约定

- 每次提交一个已经建模的独立计算分量。使用固定的驱动、配方和物料 ID。量纲和单位由调用者统一。整图和分量入口都在求解与读取缓存前检查版本、预算、数据类型和内部状态隔离。速率和数量须为有限数，双向端口的输入和输出分别非负。非法系数（如 NaN、Infinity、数字字符串）会抛出 TypeError。带符号的净速率和边界值保留原值。精确来源的分子、分母须用字符串传递，来源重放和认证由内核另行检查。调用者负责配方和单位的业务含义。
- 配方 rates 正数表示产出，负数表示消耗。边界采用内核的净流入记号，正数表示输入，负数表示输出。宿主可以自行把界面上负数表示输入的约定翻译成 maxImport、minExport 等字段。
- 使用 `exactRates`、`exactFixedCount`、`exactLimit` 保存原始有理数。已录入的边界同时设置 `authoredLimit: true`。没有原始来源的旧边界沿用历史浮点编码，相关守恒行的配方精度也可能受其影响。分子和正分母都是十进制字符串。内部规划状态只能由内核建立。
- 上例每台供给 2，需求为 3，允许剩余时需要 2 台。把 surplusPolicy 改为 all 会要求消除额外剩余，该模型无整数解。平衡断点使用 balanceBreakpoint，原有方向约束仍生效。
- state 为 result 时，先检查 result.verification、result.status 和具体量的 determined。result 可能含未核验项。状态 conflict 表示求解报告了冲突，不能将缺少核验的结果作为已认证结论。
- state 为 budget 时，search 记录探索数量和额度。state 为 unavailable 时，本次运算缺少必需的回执。两种情况都不能宣告无解。多个分量共享预算时应按 remaining 扣减，遇到 budget 时结束本轮。
- receipts 按结果数组字段和下标携带精确数量。input 和 output 指向对应边的 materialFlow。它们只说明本次测量，不是可供其他请求重用的最优性证明。传输使用 structuredClone 或 Worker 消息，JSON 无法保留无穷区间端点和负零。
- 详细类型见 [契约](src/contract.ts)。本包包含已生成的 Rattle Wasm、TypeScript 适配与执行代码。默认导出的入口使用严格模式。重建 WebAssembly 和复验形式证明需要[独立仓库](https://github.com/jadevo1ce/rattle-flow-engine)的 Rattle 源码与证明工具链。内核原创代码采用 [MIT](LICENSE)，生成模块中的运行时和库保留[上游许可与声明](NOTICE.md)。
