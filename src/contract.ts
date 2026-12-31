// Version 1. Plain data shared by the host and the standalone module.
// Keep this file free of implementation imports, including type-only imports.
export type SourceRational = Readonly<{ numerator: string; denominator: string }>;

/** Why a completed numeric solve cannot publish a unique quantity. */
export type IndeterminateReason =
  | 'multiple-solutions'
  | 'near-tie'
  | 'numeric-range-unavailable'
  | 'verification-incomplete';

export type Mat = string;

/** 配方:每单位规模对各物质的带符号速率(+产出 / −消耗)。 */
export interface Recipe {
  id: string;
  rates: Record<Mat, number>;
  /** 可重放的源公式系数。Rattle 认证守恒行时按原始 IEEE 值保留没有公式的项。 */
  exactRates?: Readonly<Record<Mat, SourceRational>>;
  /** Declared mass fractions survive legacy boundary encodings. */
  phaseOutputs?: readonly Mat[];
  /** 模型生成的精确关系（例如运输）必须保留每个非零系数的来源。 */
  requiresExactRates?: true;
  /** A matching authored rate could not be replayed from its exact input. */
  sourceRateUnavailable?: true;
  /** Existing display-side projection. Only used for non-certifying numeric solves. */
  projectionRates?: Readonly<Record<Mat, SourceRational>>;
  /** 显式平衡断点的原始双向端口速率；rates 仍是守恒使用的净额，两个 gross 值均非负。 */
  materialFlows?: Record<Mat, { input: number; output: number }>;
  /** 配方优先级 1-9(仅非默认 5):同驱动多配方时,高优先配方先吃满规模,残余溢出到低优先(字典序)。 */
  priority?: number;
}

/** 驱动节点:跑 1+ 条配方(各一个规模变量);
 *  fixedCount 钉死「总规模」(各配方规模之和,对应该节点的总台数)。 */
export interface DriverNode {
  id: string;
  recipes: Recipe[];
  fixedCount?: number;
  /** Verified authored text only. Never carried across replacement by an integer trial. */
  exactFixedCount?: SourceRational;
  /** Original decimal still present, but no verified rational was available. */
  sourceCountUnavailable?: true;
  /** fixedCount 的来源。省略表示用户固定；整数求解 diving 产生的临时固定值必须标成 solver。 */
  fixedCountOrigin?: 'user' | 'solver';
  /** 每条(驱动 ↔ 物质)边的优先级 1-9(仅存非默认 5 的)。高优先先吃满,残余落低优先(字典序)。 */
  edgePriority?: Record<Mat, number>;
  /** 离散驱动的总规模必须为整数。不同目标的优先级由求解策略规定。 */
  discrete?: boolean;
  /** 模型本身的物理容量：总规模 ≤ capCount；不作为用户可切换的运行模式。 */
  capCount?: number;
  /** A separately published transfer needs stable extrema in its own units. */
  reportRangeFor?: Mat;
}

/** 边界:挂在物质上的外部流变量(带符号净输入:+喂入 / −取出)。
 *  物质若没有边界 → 不引入外部流变量 → 硬约束 net=0(必须图内自洽)。 */
export interface Boundary {
  /** Explicit material stock handling; missing preserves the legacy calculation. */
  surplusPolicy?: 'hold' | 'all';
  material: Mat;
  /** 平衡断点：分开供需规划并结算净余缺；显式方向和供给上限仍是硬约束。 */
  balanceBreakpoint?: boolean;
  /** 断点允许结算缺口，但先最小化净外补，再利用继承的供给；显式供给上限不使用此目标。 */
  minimizeImport?: boolean;
  /** 外部最多可输入多少。仅设置本字段是普通上限，不会主动拉动计算图。 */
  maxImport?: number;
  /** 在 maxImport 硬上限内按目标顺序尽量用满。整数候选的归一化利用率差不超过 1e-9 时继续比较后续目标。 */
  maximizeImport?: boolean;
  /** 外部至少要输出多少。 */
  minExport?: number;
  /** @deprecated 兼容旧调用：正数=maxImport，负数=-minExport。 */
  fixedValue?: number;
  /** 原单位输入的完整来源：正数对应 maxImport，负数对应 -minExport；缺省保留原浮点边界。 */
  exactLimit?: SourceRational;
  /** A matching decimal and units were provided. Strict solves require exactLimit. */
  authoredLimit?: true;
  /** ext 在目标里的权重(默认 EPS),作用于**外排**(extN/盈余流出)。中间物的取整排放口设「软惩罚」
   *  (≫ 内部走线的 ε、≪ 一台离散的代价)→ LP 优先把盈余顺转化器流到叶子输出口,只在结构无处可去时从这排。 */
  penalty?: number;
  /** **进口**(extP/外部补入)的权重,默认=penalty。取整排放口设很高(≫ 一台离散)→ LP 宁可多建产者也不进口
   *  中间物(否则会图省事进口来躲开建动植物);但仍是自由口(无 fixedValue 钉死)→ 不引入会绊住单纯形的等式 pin。 */
  penaltyIn?: number;
  /** 该开口作为「物质的源」(进口)的优先级 1-9(默认 5)。与该物质的内部产者一起竞争:高优先先满足需求,
   *  低优先(如调低的进口)被惩罚 → 偏好高优先源(可撬动台数:进口调低 → 多建内部产者自给)。见 edgePriority。 */
  importPriority?: number;
  /** 该开口作为「物质的汇」(外排)的优先级 1-9(默认 5)。输出平衡断点和求解器余量口设为低优先，先供图内消费者。 */
  exportPriority?: number;
  /** @deprecated 兼容旧图：同时作为进口与外排优先级。 */
  priority?: number;
  /** **只排不进**(硬):进口 extP 上限=0 → 只能排盈余、不能进口补缺。需求超过供给即**不可行→冲突**(非软惩罚)。
   *  严格单向边界用它:禁止进口,缺口即不可行。 */
  exportOnly?: boolean;
  /** **只进不排**(硬):外排 extN 上限=0 → 只能进口补缺、不能吸收盈余。外部输入口方向反了即冲突。 */
  importOnly?: boolean;
  /** 单向约束来自玩家设置、模型规则，还是整数求解器为吸收余量临时加入。 */
  directionOrigin?: 'user' | 'model' | 'solver';
}

export interface ComputationGraph {
  drivers: DriverNode[];
  boundaries: Boundary[];
  /** Internal model ledgers that must never acquire an external or automatic surplus boundary. */
  strictClosedMaterials?: readonly Mat[];
  /** Visible all-processing nodes, including those compiled directly as closed rows. */
  mustProcessMaterials?: readonly Mat[];
}

export type SolveStatus = 'determined' | 'underdetermined' | 'conflict';

/** Public ranges include near ties. If the proven strict interval is narrower,
 * retain its two attainable endpoints separately. These ranges describe the
 * continuous choices at this integer plan only. */
export interface FlowRange {
  min: number;
  max: number;
  optimal?: { min: number; max: number };
}

export interface EdgeResult {
  driver: string;
  material: Mat;
  dir: 'in' | 'out'; // 相对驱动:消耗=in,产出=out
  value: number;     // 该聚合边流量(特解上的绝对值)
  determined: boolean;
  indeterminateReason?: IndeterminateReason;
  /** 欠定边的可行幅值区间(非负约束下 min/max);max=Infinity 表示无上界。determined 时不给。 */
  range?: FlowRange;
  /** 断点的两侧总流量，在同一最优面上分别认证；净额确定不代表两侧都确定。 */
  materialFlow?: {
    input: { value: number; determined: boolean; indeterminateReason?: IndeterminateReason; range?: FlowRange };
    output: { value: number; determined: boolean; indeterminateReason?: IndeterminateReason; range?: FlowRange };
  };
}
export interface ScaleResult {
  driver: string;
  recipe: string;
  value: number;
  determined: boolean;
  indeterminateReason?: IndeterminateReason;
  range?: FlowRange;
}
export interface ExternalResult {
  material: Mat;
  value: number;
  determined: boolean;
  fixed: boolean;
  indeterminateReason?: IndeterminateReason;
  /** 带符号净外部流区间（正=输入，负=输出）。近似并列和严格最优范围见 FlowRange。
   *  整数求解物化台数后，该区间只覆盖所选整数台数组合内的连续面。 */
  range?: FlowRange;
}

export type SolverConflictPhase = 'continuous' | 'integer-rounding';
export type SolverConstraintRef =
  | {
      id: string;
      kind: 'fixed-process-count';
      driverId: string;
      value: number;
      origin: 'user';
    }
  | {
      id: string;
      kind: 'derived-integer-count';
      driverId: string;
      value: number;
      origin: 'solver';
    }
  | {
      id: string;
      kind: 'process-capacity';
      driverId: string;
      value: number;
      origin: 'user';
    }
  | {
      id: string;
      kind: 'fixed-boundary';
      material: Mat;
      value: number;
      origin: 'user';
    }
  | {
      id: string;
      kind: 'boundary-direction';
      material: Mat;
      direction: 'import-only' | 'export-only';
      origin: 'user' | 'model' | 'solver';
    };

export interface ComponentResult {
  /** Temporary exports allowed before display filtering. Kept only when that
   * filter hides outlets, so a cached component can repeat feasibility probes. */
  activitySpills?: Mat[];
  materialSurplusIssues?: Array<{
    material: Mat;
    reason: 'must-use-conflict';
    relatedDriverIds?: string[];
  }>;
  materialSurplusBalances?: Array<{
    material: Mat;
    policy: 'hold' | 'all';
    requestedExport: number;
    actualExport: number;
    actualImport: number;
    surplus: number;
    determined: boolean;
  }>;
  status: SolveStatus;
  edges: EdgeResult[];
  scales: ScaleResult[];
  externals: ExternalResult[];
  /** Numeric certification is separate from feasibility and genuine multiple solutions. */
  verification?: {
    complete: boolean;
    issues: Array<{ reason: string; driverIds: string[]; materialIds: Mat[] }>;
  };
  /** 冲突详情：连续阶段返回最小核心(IIS)；整数阶段返回保守的相关离散驱动与硬边界集合。 */
  conflict?: {
    driverIds: string[];
    materialIds: string[];
    phase?: SolverConflictPhase;
    constraints?: SolverConstraintRef[];
  };
  /** 整数分支搜索的完成状态。预算耗尽时结果保持可见但标为未完成，绝不伪装成冲突。 */
  integerSearch?: {
    complete: boolean;
    exploredNodes: number;
    nodeBudget: number;
    reason?: 'node-budget';
  };
}

/** One already modelled component, in the caller's consistent units. */
export interface KernelRequest {
  version: 1;
  graph: ComputationGraph;
  maxSearchNodes: number;
  /** @deprecated Version 1 requires a boolean. Both values use the same verified solver. */
  exactVerification: boolean;
}

export type QuantityReceipt = Readonly<{
  value: number;
  quantity: SourceRational;
  balance?: { pin: number; net: number };
}>;

/** Keys identify positions in this result only, never reusable proof handles. */
export type ResultReceipt = {
  field: 'scales' | 'externals' | 'edges' | 'input' | 'output';
  index: number;
  receipt: QuantityReceipt;
};

type Accounting = { version: 1; used: number; remaining: number };
export type KernelResponse =
  | (Accounting & {
      state: 'result';
      result: ComponentResult;
      ambiguousDrivers: string[];
      ambiguousMaterials: string[];
      reserve: boolean;
      sameBudget: boolean;
      receipts: ResultReceipt[];
    })
  | (Accounting & { state: 'unavailable' })
  | { version: 1; state: 'budget'; search: NonNullable<ComponentResult['integerSearch']> };

/** One decision after evaluating an attribute overlay on solved flows.
 * The caller keeps the graph and the identities of the affected groups.
 * Only a port rebuild resets the feedback counter. */
export interface FeedbackRequest {
  version: 1;
  iteration: number;
  maxIterations: number;
  changed: boolean;
  portsChanged: boolean;
  rebuilt: boolean;
}

export type FeedbackResponse =
  | { version: 1; action: 'rebuild' | 'repeat' | 'settled' | 'hold'; iteration: number; rebuilt: boolean }
  | { version: 1; action: 'unavailable' };
