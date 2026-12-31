# 独立复验 Rattle 源码与证明

本说明适用于独立内核仓库和配套证明归档。两者都包含 Rattle 程序、AnTT 证明和构建脚本。仓库另有 TypeScript 宿主及公开入口测试，归档另有可逐字节对照的生成文件。内核原创代码与证明采用 [MIT](LICENSE)。生成模块中的上游运行时代码保留各自的许可，详见 [NOTICE.md](NOTICE.md)。

## 环境

使用 Linux x86-64、Bash、GNU Coreutils、Git、GNU tar 和 Node 24。准备 [Rattle 3237c1496](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56) 的发行版、对应源码、同版的 `antt` 和 `antt-core`。后端直接采用 [mikamika06/rattle-wasm eddf4828](https://github.com/mikamika06/rattle-wasm/tree/eddf482896cb6552ec5566c951a60f856d181f8c)。编译工具单独取得。

- `RATTLE_HOME` 指向含 `UPSTREAM_COMMIT` 的发行目录，默认 `/tools/rt`。将 `antt` 和 `antt-core` 放入 PATH。
- `RATTLE_UPSTREAM` 指向含 `antt/lib` 和 `rattle/logic` 的上游源码目录，默认 `/tools/upstream`。
- `RATTLE_WASM_HOME` 指向本机构建的后端目录，含 `rattle-wasm` 和 `lib/*.rtm`。只复验数学证明时可以省略。

## 从当前目录复验

```sh
bash kernel/verify.sh
export RATTLE_WASM_HOME="$HOME/.cache/rattle-wasm-eddf4828"
# 首次运行需选一个新目录。离线时可追加一个已有上游 Git 仓库路径。
bash kernel/tools/bootstrap-wasm.sh "$RATTLE_WASM_HOME"
bash kernel/tools/check-embedding.sh
```

第一条命令检查总证明库和接口证明，随后逐个用 `--proved` 构建并运行 215 个原生程序。最后一条命令复验 209 个 Wasm 模块。默认串行，设置 `RATTLE_WASM_JOBS=2` 可并行构建扩展模块。独立源码仓库可在最后一条命令后追加 `--install`，全部通过后将运行包使用的 124 个嵌入文件写入 `src/`。证明归档还会和 `src/solver/` 中的 209 个文件逐字节比较。

### 如何核对编译结果

`kernel/tools/backend.sha256` 记录上游后端和七个标准库中间文件的摘要。构建时将主文件路径写成相对路径，以便不同目录下的编译器能够重现。没有在仓库内保留编译器副本。

`kernel/tools/wasm.lock` 每行依次记录模块名及五个 SHA-256 摘要，分别对应已验证的整程序 MIR、按库生成的 MIR、上游输出、调整导出表后的模块和嵌入源码。生成 0.6.2 清单时，我们对比了锁定版后端的按库输出与[原贡献提交 4d14d69d](https://github.com/mikamika06/rattle-wasm/commit/4d14d69d61895386b4bee18cbd0f469046034a9b) 的整程序输出。两条路径的 209 个原始模块逐字节相同。日常复验直接使用上游的按库输入模式，检查证据、摘要、签名、启动结果与不支持的语句数。后端编译正确性及 TypeScript 适配由实测覆盖，仍在形式证明范围之外。

上游在 [f95a6f01](https://github.com/mikamika06/rattle-wasm/commit/f95a6f01d54891301b55f56020343a4d5b3ec087) 合入了 [PR #36](https://github.com/mikamika06/rattle-wasm/pull/36)。这一版还包含其他编译器和运行时改动。在独立构建中，新版的两种输入方式也生成了逐字节一致的 209 个模块。和 0.6.2 逐个比对时，209 个原始模块的摘要均已变化。复现 0.6.2 请使用原来锁定的上游版本。升级编译器时需要重新验证并单独发布。

单独复查余量上界、整数组顺序和复用整数分界可以运行 `bash kernel/tools/check-search-bridge.sh`。证明以正确的图映射、可行候选和不再扩大的搜索范围等为前提。跨语言传输、打包器和浏览器行为由测试覆盖。

## 核对独立包

将 `ENGINE` 设为解压后包含 `src` 和 `dist/engine.js` 的目录。第一条命令只读文件。第二条会执行包里的求解器，只用于自己的可信构建。

```sh
node kernel/tools/check-engine-wasm.mjs "$ENGINE"
node kernel/tools/search-oracle.mjs "$ENGINE"
```

第一条逐个核对包内 124 份嵌入源码，匹配实际发布模块中的 123 段 Wasm，未使用的数量辅助模块不进入运行包。第二条在独立分量接口上核对整数余量规划和预算边界。

## 0.6.3 的自动核验和整数搜索

整图和分量接口沿用版本 1。兼容字段的两个值都会执行同一核验。浮点试算可以改变搜索顺序，只有完成相应检查的结果才可确定。核验未完成时保留未完成状态。分支预算、缓存、宿主调用和旧消息兼容性由[入口测试](test.mjs)与[加速路径测试](scripts/check-accelerators.mjs)复验。

- [IntermediatePrice](kernel/proofs/src/IntermediatePrice.antt) 证明中间目标的下界恰好等于当前最优值时，该分支不能改善本轮费用。向下一轮传递的是目标等式。所有费用相同的可行台数组合仍满足它。若后来证明了严格更低的费用，先前并列的分支不可能出现在最优面上。仍在最优面上的台数并列交由完整整数树裁决。近似相等、最终目标及唯一性不能沿用费用相等的结论。
- [OrdinaryBasis](kernel/proofs/src/OrdinaryBasis.antt) 给出稀疏基方程的预算和位宽界。只尝试 24 至 96 阶、非零项不超过阶数六倍的矩阵。至多 79 阶时系数和右端绝对值小于 2 的 96 次方，80 至 96 阶时小于 2 的 78 次方。候选必须通过秩、增长界、原方程等复查。拒绝加速不消耗原定验算预算。
- [RepairTrials](kernel/proofs/src/RepairTrials.antt) 说明为什么可以省去失败修复方案的第二份错误说明。给定相同的试算顺序和已核验的结论，仅替换失败项的说明，保留下来的候选顺序、局部预算和共享预算完全相同。原图的冲突说明照常生成。试算是否真的可行仍由求解器核验。
- [OuterReceipt](kernel/proofs/src/OuterReceipt.antt) 限制混合整数提案的入口及复核。仅在搜索域相同且模块可用时尝试。含平衡断点的分量需要至少六个可变整数驱动，其他分量需要至少三个。该阈值用于减少小图逐阶段锁定整数目标的开销，并不保证每张图都更快。发布仍需验证目标、整数向量和固定台数后的结果。

- [ComponentPlanChecked](kernel/proofs/src/ComponentPlanChecked.antt) 证明跨预算复用需要的余量和两笔扣费。设 `c` 是包含根节点的实际开销。宿主只允许一次成功的内置混合搜索、各阶段列数超过有限枚举上限、没有残差步骤且验算完整的分量参与。Rattle 要求新旧额度都至少为 `2c + 80` 且至多为 `2^32`。这样每一步都能容纳上次费用复查、历史分支和 80 层工作区。命中后仍扣原来的搜索和探测开销。其他提案继续按原额度匹配。

这些命题的前提包括下界有效、求解域一致等。它们不保证任意画布在有限预算内算完，也没有覆盖整个 TypeScript 宿主或编译器。

## 0.6.1 和 0.6.2 的模块边界与属性反馈

- [EngineBoundary](kernel/proofs/src/EngineBoundary.antt) 对所有符合重试协议的调用序列做归纳。一次回调能完成且最多一次重建时，每个布局重试上限为 L，模型调用总数至多为 2L + 2。该上限不保证数值收敛。新布局从空账本开始是宿主须遵守的协议，复验时另有独立包测试。
- 同一文件检查计量项状态如何组合、共享下限时如何选择代表坐标，以及从一个未核验节点沿依赖传播的条件。传播覆盖整个可达集，若每个标记又有从起点到它的路径，结果恰好等于可达集。需要调用方提供真实且完整的依赖关系。
- [断点分层](kernel/regions/src/main.rt) 的高度满足覆盖该分量全部偏移的最小性。结合前驱层的最小基址，检查局部编号到全局编号的转换。[物料矩阵](kernel/supply/src/main.rt) 核对方向、区间跨零和边界行。[优先级](kernel/priority/src/cost.rt) 对照[二进制浮点规范](kernel/priority/specs/Cost.antt)核对计价次序。它们保留原有目标与启用条件，不把带容差的比较当作实数上的全序。
- 这些定理和 Rattle 函数合约分别检查数学条件及具体操作。游戏配方映射、TypeScript 调用顺序和浏览器运行时另由集成测试覆盖。

## 0.5.2 的实例回收

`kernel/proofs/src/IdleLease.antt` 覆盖空闲回收、活动区保护、不同工作区的独立性及交错调用。证明假定工作区互不别名。它不保证任意数量的 Worker 都能成功分配内存。

## 0.5.1 新增证明

- [SupplyBranches](kernel/proofs/src/SupplyBranches.antt) 和 [SupplyMasks](kernel/proofs/src/SupplyMasks.antt) 分开论证正上限下的利用率恒等式、方向分支的覆盖和有上限的枚举。前者用有理数表示原始系数。执行时每个分量最多展开 12 个符号未定的目标。
- [SupplyFaceOrder](kernel/proofs/src/SupplyFaceOrder.antt) 核对连续分支的逐项目标比较。[SupplyEnvelope](kernel/proofs/src/SupplyEnvelope.antt) 说明合并同分结果时怎样保留端点。区间包络不能保证每个中间值都可行。
- [TableauStationary](kernel/proofs/src/TableauStationary.antt) 给出单轮扫描保持有序基时的结果约束。其他具名复核目标见 `kernel/verify.sh`。这些局部证明不覆盖整个浏览器运行环境，也没有把整数候选的容差关系当作等价关系。

## 0.5.0 新增证明

新增的整数搜索与区间证明确认三条规则。近整数缺少排除证据时需要保留相邻两侧。固定原始列时，严格正约化成本必须来自同一个已核对的最优面。比较宽整数乘积差时，次序取决于完整差值的符号。分别见 `NearAudit.antt`、`FacePins.antt` 和 `CrossOrder.antt`。等价性以前后问题的可行域和目标一致为前提，不能由同价剪枝推出唯一性。

`SharedHeat.antt` 分开核对热边覆盖与公式项数。相变的一条热边可以包含两段公式。若宿主先删掉一项再统计，覆盖检查无法发现漏项。`HeatProjection.antt` 从完整二进制热量读数的有理和出发，区分两种舍入顺序。比较一个固定总量时只对合计舍入一次。若方程中还有温度未知量，先在有理数域减去固定热量再投影。重排保持同一结果的结论要求两种顺序均得到有效回执。

`MeteredHeat.antt` 要求独立的来源方程可行，且热量判断依赖的每个坐标都已确定。此时已验证的同一流量约束可免去一次重复计量。仍有自由坐标时保留联立方程。相变边已有完整测量时，只取一次原始收支。`InverseDuty.antt` 刻画一个热量固定口只剩一条未知支路时的可辨识性。反算的温度和单位流量热量都可能只保留近似值，调用方还需保留相同支路、相同流量及同次计算的原记录。

在 `kernel/proofs/src/` 中，`PriceNative.antt` 联系人工变量价格的两次遍历、共同分母和预算，`CutoffNative.antt` 给出阈值移位、乘法与欧氏除法的等价性。`FlowReceiptsNative.antt` 核对固定流量与传播顺序，`StepNative.antt` 证明整数步长和相邻可达倍数，`CutNative.antt` 核对供给上界的列组合。`RadixNative.antt` 独立按各位权重重建分支编号。`MixedProjectionNative.antt` 检查投影和右侧近似数的使用条件，整数性仍须有原始分数证明。

小图的第二种唯一性核验从 `OrderPolicy.antt` 开始。它区分到达相邻整数的有效端点、缺失回执和矛盾端点。只有前者能发起切片检查。`OrderSubsets.antt` 证明缺口正部和与全部子集上界等价。`OrderSlices.antt` 和 `OrderReceipts.antt` 把每轴两侧的排除证据接到离散盒的完整覆盖上。`ScaleGap.antt` 说明有整数及投影证据的限定费用如何与原比较规则相容。图到矩阵的覆盖、列身份和精确计分前提仍须逐项核对。

`ImportPositive.antt` 和 `ImportBudget.antt` 核对可交换的正口和保持原始费用的上界。`PartialDomain.antt` 限定原始硬域的零目标复查。`GroupReceipts.antt` 说明关联分量保留未完成原因时，数值回执仍被隔离。`HeatInitial.antt` 检查热量反推起点和立即返回的条件。

内部整数分支的证据也有明确的使用范围。`ImportVerdict.antt` 区分完整数量、独立重放和仅有整数中心三种来源，限制何时可改查较宽的区间。`OrderWitness.antt` 把逐口重放、交付条件和首项费用接到唯一性检查。`OrderSpillBudget.antt` 证明所有临时排出口分别归零且原方程成立时，逐口正部和可以作为原始补入复查的费用上限。该上限本身不保证唯一，也不能签发数值回执。输入图与实际分支的关联、宿主对象身份和缓存隔离由实现及定向测试检查。

连续求解可从 `LpScanRoute.antt` 的扫描顺序、`CertificatePrice.antt` 的逐列停机条件和 `LockedTrial.antt` 的方程试探顺序开始复查。`RowBalance.antt` 说明哪些有限浮点项的精确贡献为零、何时追加一次端口上限，以及怎样依据精确比较核对供需方向。无法得到符号时必须重新核验来源。`FeedbackLedger.antt` 处理流量可用性、热量项的取值和反馈入口。

整数与断点复查还涉及下列命题。

- `DriverIdOrder.antt` 检查成功的标识排序回执。`ImportTrade.antt` 限定了在哪些条件下，相同的外部补入总量足以排除逐口互换。
- `OrderLedger.antt` 连接非负整数台数、原始进出量、净量和逐口费用。`OrderMatrix.antt`、`OrderPacked.antt`、`OrderBinding.antt` 和 `OrderGuard.antt` 核对查找其他整数解所用的矩阵、范围和切片方向。只知道一个矩阵无解，无法断言它就是所需的子问题。还须逐项确认切片与原问题的关系。

核对连续结果时，可先读 `IntervalFamily.antt` 和 `SweepExample.antt` 的小方向例子，再读 `RangeStructural.antt`、`FaceAuthority.antt`、`FaceReplayAuthority.antt` 的展示条件和复核决定。`DenseAffine.antt` 针对原式上的秩、冲突和解族，`WideRowCheck.antt` 核对宽行的选择和预算。`IntegerNear.antt` 给出常规选列结束后的补充扫描。没有找到适用的切分仍需单独核对整数可行性。

`QuantityDispatch.antt` 的分数累加要求被略去的乘积在原式中为零。`LimbOrder.antt`、`RemainderClass.antt`、`RemainderReaders.antt` 和 `RemainderReceipt.antt` 给出多字运算的次序和余数判定。`RankReview.antt` 和 `RankSource.antt` 的选择结论以核对来源的前提为限。

`ImportEnvelope.antt` 证明新补入约束在给定成本比较和原式绑定条件下覆盖同价及更便宜的可行方案。显示阈值与净额为零分别判断。`RangeRenewal.antt` 说明普通区间查找何时回到原题作一次精确复核。缺乏有效区间的证据时，仍然不能用这个区间发布结果。

`HeatReplay.antt` 讨论热量方程中固定反馈供给的复用。它以本轮热量口、支路集合和来源回执正确为前提，证明逐条记账与只计一次的汇总方式一致。对显示值求和可以得到不同的余数。证明没有覆盖游戏数据库与支路标识的提取。

总证明库处理数学规格。原生构建另外检查函数契约。证明前提包括图、数组和回执字段的正确编码。复核调用同一算法时，两份输出相符只用于发现传输和状态差异。涉及不同算法的一致性时，须查看对应命题中的输入前提。Wasm 字节可复现、浏览器行为和实际开销由各自的测试检查。

## 0.4.0 新增证明

见 `kernel/proofs/src/RepeatedCut.antt` 及 `kernel/mixed/src/main.rt` 的 `repeat_cut`。对于同一组配方，总运行量要求为整数时，用任意相邻的两个整数划分两侧，每个合法方案恰好落在其中一侧。如果原约束仍然成立，而且从根到当前分支的条件相同，已证无解的一侧在增加限制后也不会有解。连续应用此规则可保留所有合法方案及任意新目标下的所有并列最优方案。

重复分界仍扣除一个父节点。余下两个节点只保证可以分别访问两个直接子节点，不能保证完成整棵树。输入与历史快照的一致性由调用代码检查。证明不包含整个应用、打包器及跨语言调用的正确性。
