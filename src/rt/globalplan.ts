import type { Polynomial, Term } from '../globalTypes';
import { wasm } from './globalplan.generated';
import { runtime } from './runtime';
import { receiptWord } from './replayReceipt';

const rt = runtime('globalplan', wasm, 65536, 'point_axis', 'point_step',
  'review_point_axis', 'review_point_step');

// Avoid any Wasm i32 coercion of a corrupt or missing first reply.
function command(code: unknown): number {
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code > 0xffff_ffff || Object.is(code,-0))
    throw new Error('Invalid global command');
  return code;
}

export function plan(impossible: boolean, dominated: boolean, canSplit: boolean) {
  if (typeof impossible !== 'boolean' || typeof dominated !== 'boolean' || typeof canSplit !== 'boolean') return;
  return rt.call(({fn}) => {
    const args = [+impossible,+dominated,+canSplit] as const;
    const action = command(fn.plan(...args));
    if (fn.accept_plan(...args,action) !== 1) throw new Error('Invalid global plan receipt');
    return action as 0 | 1 | 2 | 3;
  });
}

export function conclude(unresolved: boolean, incumbent: boolean) {
  if (typeof unresolved !== 'boolean' || typeof incumbent !== 'boolean') return;
  return rt.call(({fn}) => {
    const args = [+unresolved,+incumbent] as const;
    const status = command(fn.conclude(...args));
    if (fn.accept_finish(...args,status) !== 1) throw new Error('Invalid global conclusion receipt');
    return (['unknown','optimal','infeasible'] as const)[status];
  });
}

function lineScan(key: 'line_pivot' | 'line_vertex', input: Uint8Array, constant: boolean) {
  const pivot = key === 'line_pivot';
  if (!rt.enabled || !ArrayBuffer.isView(input) || !(input instanceof Uint8Array)
    || input.length > (pivot ? 64 : 16)) return;
  let data: Uint8Array;
  try { data = new Uint8Array(input); } catch { return; } // Detached view.
  if (data.some(value => value > (pivot ? 1 : 3))) return;
  return rt.call(api => {
    if (pivot ? !api.fn.line_pivot : !api.fn.line_vertex) return;
    const { ptr, buffer } = api.workspace(data.length);
    new Uint8Array(buffer, Number(ptr), data.length).set(data);
    const count = BigInt(data.length);
    const code = pivot ? api.fn.line_pivot(ptr, count, +constant) : api.fn.line_vertex(ptr, count);
    const intact = () => {
      const stored = new Uint8Array(api.memory.buffer, Number(ptr), data.length);
      if (input.length !== data.length || data.some((v, i) => v !== stored[i] || v !== input[i]))
        throw new Error('Modified line plan input');
    };
    intact();
    const replay = pivot ? api.fn.review_line_pivot(ptr,count,+constant) : api.fn.review_line_vertex(ptr,count);
    intact();
    return receiptWord('line scan',code,replay);
  });
}

/** A live pivot index, 64 for an identity or 65 for a nonzero constant. */
export function linePivot(live: Uint8Array, constant: boolean): number | undefined {
  if (typeof constant !== 'boolean') return;
  return lineScan('line_pivot', live, constant);
}

export function lineVertex(signs: Uint8Array): number | undefined {
  return lineScan('line_vertex', signs, false);
}

const sign = (x: number) => x === -1 || x === 0 || x === 1;

/** No isolated roots, linear, double, two rational, or two irrational roots, respectively. */
export function lineRoots(quadratic: boolean, linear: boolean, delta: -1 | 0 | 1, square: boolean): number | undefined {
  if (typeof quadratic !== 'boolean' || typeof linear !== 'boolean' || !sign(delta) || typeof square !== 'boolean') return;
  return rt.call(({ fn }) => {
    if (!fn.line_roots) return;
    const args = [+quadratic,+linear,delta,+square] as const;
    return receiptWord('line roots',fn.line_roots(...args),fn.review_line_roots(...args));
  });
}

export function lineAccept(feasible: boolean, incumbent: boolean, order: -1 | 0 | 1, earlier: boolean): boolean | undefined {
  if (typeof feasible !== 'boolean' || typeof incumbent !== 'boolean' || !sign(order) || typeof earlier !== 'boolean') return;
  return rt.call(({ fn }) => {
    if (!fn.line_accept) return;
    const args = [+feasible,+incumbent,order,+earlier] as const;
    return receiptWord('line acceptance',fn.line_accept(...args),fn.review_line_accept(...args)) === 1;
  });
}

// A sample can improve the incumbent, but cannot close a box by itself.
// 1 line reduction, 2 preferred corner, 3 clamped corner, 4/5 endpoints,
// 6 midpoint, 7 dominated, 8 decided by reduction, 9 consider splitting.
export function visit(phase: number, improve: boolean, empty = false, verified = false) {
  if (!Number.isInteger(phase) || phase < 0 || phase > 6 ||
    typeof improve !== 'boolean' || typeof empty !== 'boolean' || typeof verified !== 'boolean' ||
    ((empty || verified) && phase !== 1) || (empty && verified)) return;
  return rt.call(({fn}) => {
    const args = [phase,+improve,+empty,+verified] as const;
    const code = command(fn.box_visit(...args));
    if (fn.accept_visit(...args,code) !== 1) throw new Error('Invalid box visit receipt');
    return code;
  });
}

export function settle(used: number, limit: number, size: number, pending: boolean, better: boolean) {
  if (!Number.isInteger(used) || !Number.isInteger(limit) || !Number.isInteger(size) ||
    used < 0 || used > limit || limit > 65536 || size < 0 || size > used+1 ||
    typeof pending !== 'boolean' || typeof better !== 'boolean' ||
    (size && (used !== limit || !pending)) || (better && !pending)) return;
  return rt.call(({fn}) => {
    const args = [used,limit,size,+pending,+better] as const;
    const code = command(fn.box_settle(...args));
    if (fn.accept_settle(...args,code) !== 1) throw new Error('Invalid box settlement');
    return code;
  });
}

// The first nonzero linear term determines just the trial coordinate.
// Signs are in objective and then original term order, including ties.
export function preference(signs: Uint8Array) {
  if (!rt.enabled || !(signs instanceof Uint8Array) || signs.length > 8192) return;
  let input: Uint8Array;
  try { input = new Uint8Array(signs); } catch { return; }
  if (input.some(sign => sign > 2)) return;
  return rt.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(input.length);
    new Uint8Array(buffer,Number(ptr),input.length).set(input);
    const code = fn.preference(ptr,BigInt(input.length));
    const intact = () => {
      const after = new Uint8Array(memory.buffer,Number(ptr),input.length);
      if (input.length !== signs.length || input.some((x,i) => x !== after[i] || x !== signs[i]))
        throw new Error('Modified preference input');
    };
    intact();
    const replay = fn.review_preference(ptr,BigInt(input.length));
    intact();
    return receiptWord('preference',code,replay);
  });
}

export function cuts(op: string, positive: boolean, negative: boolean) {
  const relation = op === '=' ? 0 : op === '<=' ? 1 : op === '>=' ? 2 : -1;
  if (relation < 0 || typeof positive !== 'boolean' || typeof negative !== 'boolean' || (positive && negative)) return;
  return rt.call(({fn}) => {
    const args = [relation,+positive,+negative] as const;
    return receiptWord('cuts',fn.cuts(...args),fn.review_cuts(...args));
  });
}

export function repeatCut(pass: number, changed: boolean) {
  if (!Number.isInteger(pass) || pass < 1 || pass > 4 || typeof changed !== 'boolean') return;
  return rt.call(({fn}) => receiptWord('cut pass',fn.repeat_cut(pass,+changed),fn.review_repeat_cut(pass,+changed)) === 1);
}

export function tighter(lower: boolean, positive: boolean, delta: number) {
  if (typeof lower !== 'boolean' || typeof positive !== 'boolean' || !sign(delta)) return;
  return rt.call(({fn}) => {
    const args = [+lower,+positive,+(delta < 0),+(delta > 0)] as const;
    return receiptWord('tightening',fn.tighter(...args),fn.review_tighter(...args)) === 1;
  });
}

// Select the C and A endpoints for -C/A. Validate the two bits
// independently before either endpoint can affect the box.
export function corner(lower: boolean, positive: boolean, left: boolean, right: boolean) {
  if (typeof lower !== 'boolean' || typeof positive !== 'boolean' ||
      typeof left !== 'boolean' || typeof right !== 'boolean' || (left && !right)) return;
  return rt.call(({fn}) => {
    const args = [+lower,+positive,+left,+right] as const;
    return receiptWord('corner',fn.corner(...args),fn.review_corner(...args));
  });
}

// Positive product grids use sign codes 0 zero, 1 positive, 2 negative.
// The receipt must select the exact search direction, including flat ties.
const gridSign = (x: number) => x === 0 || x === 1 || x === 2;
export function gridMode(a: number, b: number, direct: boolean) {
  if (!gridSign(a) || !gridSign(b) || typeof direct !== 'boolean') return;
  return rt.call(({fn}) => {
    if (!fn.grid_mode) return;
    const args = [a,b,+direct] as const;
    return receiptWord('grid mode',fn.grid_mode(...args),fn.review_grid_mode(...args));
  });
}

// delta is sign(price(right) - price(left)) on the original t axis.
export function gridSelect(x: boolean, y: boolean, left: boolean, delta: number) {
  if (typeof x !== 'boolean' || typeof y !== 'boolean' || typeof left !== 'boolean' || !gridSign(delta)) return;
  return rt.call(({fn}) => {
    if (!fn.grid_select) return;
    const args = [+x,+y,+left,delta] as const;
    return receiptWord('grid choice',fn.grid_select(...args),fn.review_grid_select(...args));
  });
}

export function gridProbe(i: number, hit: boolean, last: boolean) {
  if (!Number.isInteger(i) || i < 0 || i > 3 || typeof hit !== 'boolean' || typeof last !== 'boolean') return;
  return rt.call(({fn}) => {
    if (!fn.grid_probe) return;
    const args = [i,+hit,+last] as const;
    return receiptWord('grid probe',fn.grid_probe(...args),fn.review_grid_probe(...args));
  });
}

type CutRows = readonly [Polynomial, Polynomial];

// Use the same immutable source for both cut_order and cut_factors. The
// former checks all original terms once per pass, even on a cache hit.
function cutSource(terms: Polynomial) {
  const count = terms.length;
  // Long rows send only the count. The kernel must acknowledge the skip.
  const tags = new Uint8Array(count <= 64 ? 2*count : 0);
  const source: Term[] = [], axes: CutRows[] = [];
  for (let t=0; t<tags.length/2; t++) {
    const term = terms[t];
    if (!Array.isArray(term) || term.length !== 3) return;
    const k = term[0], i = term[1], j = term[2];
    if (typeof k !== 'bigint' || !Number.isInteger(i) || i < -1 || i >= 64 ||
        !Number.isInteger(j) || j < -1 || j >= 64) return;
    source.push(Object.freeze([k,i,j] as const));
    tags[2*t] = i+1;
    tags[2*t+1] = j+1;
  }
  function intact(data?: Uint8Array) {
    if (terms.length !== count) return false;
    for (let t=0; t<source.length; t++) {
      const term = terms[t], original = source[t];
      if (!Array.isArray(term) || term.length !== 3 || term[0] !== original[0] ||
          term[1] !== original[1] || term[2] !== original[2] ||
          (data && (data[2*t] !== tags[2*t] || data[2*t+1] !== tags[2*t+1]))) return false;
    }
    return true;
  }
  function factor(tag: number): CutRows | undefined {
    if (!rt.enabled || !Number.isInteger(tag) || tag < 1 || tag > 64 || !tags.length) return;
    const cached = axes[tag];
    if (cached) return cached;
    const parts = rt.call(({fn,workspace,memory}) => {
      const {ptr,buffer} = workspace(4*count);
      const start = Number(ptr), n = BigInt(count);
      const args = [tag,ptr,n,ptr+BigInt(tags.length),n] as const;
      const packet = new Uint8Array(buffer,start,4*count);
      packet.set(tags);
      packet.fill(0xff,tags.length);
      const read = () => {
        const data = new Uint8Array(memory.buffer,start,4*count);
        if (!intact(data)) throw new Error('Modified cut source');
        return data.subarray(tags.length);
      };
      const code = fn.cut_factors(...args);
      const output = read(), slots = output.slice();
      output.fill(0xfe);
      const size = receiptWord('cut factors',code,fn.review_cut_factors(...args));
      const replay = read();
      if (!size) return;
      if (size > count || slots.some((v,i) => v !== replay[i])) throw new Error('Invalid cut factors');
      // A slots contain (remaining tag, source index). C slots contain
      // only the original index and are consumed from the opposite end.
      const a: Term[] = [], c: Term[] = [];
      for (let i=0; i<2*size; i+=2) {
        const sourceIndex = slots[i+1];
        if (sourceIndex >= count || slots[i] > 64) throw new Error('Invalid coefficient slot');
        a.push(Object.freeze([source[sourceIndex][0],slots[i]-1,-1] as const));
      }
      for (let i=2*count-2; i>=2*size; i-=2) {
        if (slots[i] >= count || slots[i+1]) throw new Error('Invalid remainder slot');
        c.push(source[slots[i]]);
      }
      return Object.freeze([Object.freeze(a),Object.freeze(c)] as const);
    });
    if (parts) axes[tag] = parts;
    return parts;
  }
  return {tags,intact,factor};
}

type CutSource = NonNullable<ReturnType<typeof cutSource>>;

// Positions are interleaved left/right. Zero denotes a constant or a
// duplicate in the order vector. Return null only for a verified long
// row, undefined for an invalid input or a missing or damaged receipt.
function readCutOrder(terms: Polynomial, cache?: WeakMap<Polynomial,CutSource>) {
  if (!rt.enabled || !Array.isArray(terms) || terms.length > 8192) return;
  let row = cache?.get(terms);
  if (row) {
    if (!row.intact()) return;
  } else {
    row = cutSource(terms);
    if (!row) return;
    cache?.set(terms,row);
  }
  const {tags,intact,factor} = row, size = tags.length, count = terms.length;
  return rt.call(({fn,workspace,memory}) => {
    const inputSize = 2 * size + 65;
    const {ptr,buffer} = workspace(inputSize);
    const start = Number(ptr), n = BigInt(size);
    const input = new Uint8Array(buffer,start,inputSize);
    input.set(tags);
    input.fill(0,size,size + 65);
    input.fill(255,size + 65);
    const args = [count,ptr,n,ptr+n,65n,ptr+n+65n,n] as const;
    const read = () => {
      const output = new Uint8Array(memory.buffer,start,inputSize);
      if (!intact(output)) throw new Error('Modified cut order source');
      return output;
    };
    const code = fn.cut_order(...args);
    const packet = read();
    const marks = packet.slice(size,size + 65), order = packet.slice(size + 65);
    packet.fill(0,size,size + 65);
    packet.fill(255,size + 65);
    const status = receiptWord('cut row',code,fn.review_cut_order(...args));
    const after = read();
    if (status === 2) return null;
    if (status !== 1 || marks.some((x,i) => after[size+i] !== x)
        || order.some((x,i) => after[size+65+i] !== x)) throw new Error('Invalid cut order');
    return {order,marks,factor};
  });
}

export function cutOrder(terms: Polynomial) {
  const row = readCutOrder(terms);
  return row && {order:row.order, marks:row.marks};
}

// Only the static decomposition is reusable, and only within one search.
// A live box may fix an axis or change either range between two visits.
export function cutFactorizer() {
  const cache = new WeakMap<Polynomial,CutSource>();
  return (terms: Polynomial) => readCutOrder(terms,cache);
}

// 1 fixed, 2 square, 3 affine. Even a zero coefficient can mark a square.
export function cutAxis(mark: number, fixed: boolean) {
  if ((mark !== 1 && mark !== 2) || typeof fixed !== 'boolean') return;
  return rt.call(({fn}) => receiptWord('cut axis',fn.cut_axis(mark,+fixed),fn.review_cut_axis(mark,+fixed)));
}

// 1 crossed, 2 unchanged pass so far, 3 a cut was accepted in this pass.
export function cutTail(order: number, dirty: boolean, lower: boolean, upper: boolean) {
  if (!sign(order) || typeof dirty !== 'boolean' || typeof lower !== 'boolean' || typeof upper !== 'boolean') return;
  return rt.call(({fn}) => {
    const args = [order,+dirty,+lower,+upper] as const;
    return receiptWord('cut tail',fn.cut_tail(...args),fn.review_cut_tail(...args));
  });
}

// Witness replay can precede the first paid visit, even while a parent
// solver holds the box planner. Separate lazy instances keep its arithmetic
// and node accounting independent of that parent's workspace and latch.
const axisChannel = rt.isolated('dedicated','point_axis');
const pointChannel = rt.isolated('dedicated','point_step');
const axisReview = rt.isolated('dedicated','review_point_axis');
const pointReview = rt.isolated('dedicated','review_point_step');

export function pointAxis(integer: boolean, fractional: boolean, narrow: boolean, unit: number) {
  if (!sign(unit) || typeof integer !== 'boolean' || typeof fractional !== 'boolean' ||
      typeof narrow !== 'boolean') return;
  return axisChannel?.call(({fn}) => {
    const args = [+integer,+fractional,+narrow,unit] as const;
    const code = fn.point_axis(...args);
    return receiptWord('point axis',code,axisReview?.call(api => api.fn.review_point_axis(...args)));
  });
}

export const pointRoute = { short:1, blocks:2, scaled:3, wide:4, take:5, reject:6, missing:7 } as const;

// Each dedicated endpoint has its own failure latch. An unavailable
// confirmation cannot turn a rejected point into another candidate.
export function pointStep(rows: number, stage: number, reply: number, required: boolean) {
  if (!Number.isInteger(rows) || rows < 0 || rows > 528 || typeof required !== 'boolean' ||
      !Number.isInteger(stage) || stage < 0 || stage > 4 ||
      !Number.isInteger(reply) || reply < 0 || reply > 3) return;
  const short = rows >= 1 && rows <= 3;
  if ((!stage && reply) || (stage === 1 && !short) || (stage !== 1 && reply === 3)) return;
  return pointChannel?.call(({fn}) => {
    const args = [rows,stage,reply,+required] as const;
    const code = fn.point_step(...args);
    return receiptWord('point step',code,pointReview?.call(api => api.fn.review_point_step(...args)));
  });
}

export function lineDomain(tags: Uint8Array) {
  if (!rt.enabled || !(tags instanceof Uint8Array) || tags.length > 64) return;
  let input: Uint8Array;
  try { input = new Uint8Array(tags); } catch { return; }
  for (const tag of input) if (tag > 7) return;
  return rt.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(input.length);
    new Uint8Array(buffer,Number(ptr),input.length).set(input);
    const code = fn.line_domain(ptr,BigInt(input.length));
    const intact = () => {
      const after = new Uint8Array(memory.buffer,Number(ptr),input.length);
      if (tags.length !== input.length || input.some((x,i) => x !== after[i] || x !== tags[i]))
        throw new Error('Modified line domain');
    };
    intact();
    const replay = fn.review_line_domain(ptr,BigInt(input.length));
    intact();
    return receiptWord('line domain',code,replay) === 1;
  });
}

// Witness validation runs before paying a node. A nested solve during
// a box action must still validate that witness and try to pop its
// own queue before declining the busy search channel. All arithmetic
// instructions share a single mandatory failure latch.
const arithmetic = runtime('globalplan.arithmetic',wasm);

// Native scalar policies. Arguments are observations on the original
// bigint operands. The action and register order both come from Wasm.
const workStages = {
  normalize:0, admit:1, plus:2, compare:3, denominator:4, row:5, half:6, planes:7, divide:8, quotient:9,
} as const;
export function workStep(stage: keyof typeof workStages,
  a: boolean, b = false, c = false, d = false) {
  if (typeof stage !== 'string' || !Object.hasOwn(workStages,stage) ||
      typeof a !== 'boolean' || typeof b !== 'boolean' || typeof c !== 'boolean' || typeof d !== 'boolean') return;
  // Plane eligibility belongs to the current (paid) search box.
  const owner = stage === 'planes' ? rt : arithmetic;
  return owner.call(({fn}) => {
    const args = [workStages[stage],+a,+b,+c,+d] as const;
    const reply = command(fn.work_step(...args));
    if (fn.accept_work(...args,reply) !== 1) throw new Error('Invalid arithmetic decision');
    return reply;
  });
}

const programs = { normalize:0, combine:1, grid:2, coordinate:3, common:4 } as const;
export type WorkProgram = keyof typeof programs;
export function workPacket(program: WorkProgram) {
  if (typeof program !== 'string' || !Object.hasOwn(programs,program)) return;
  const kind = programs[program];
  return arithmetic.call(({fn}) => {
    const words: number[] = [];
    for (let i = 0; i < 3; i++) {
      const page = fn.work_packet(kind,i);
      if (!Array.isArray(page) || page.length !== 3) throw new Error('Missing arithmetic page');
      for (let j = 0; j < 3; j++) {
        const entry = Object.getOwnPropertyDescriptor(page,j);
        if (!entry || !('value' in entry)) throw new Error('Missing arithmetic instruction');
        words.push(command(entry.value));
      }
    }
    // Verify the complete sequence before any checked integer operation.
    if (fn.accept_packet(kind,...words) !== 1) throw new Error('Invalid arithmetic program');
    return Object.freeze(words);
  });
}

export function pointBound(mode: number, upper: boolean, delta: number) {
  if (!Number.isInteger(mode) || mode < 1 || mode > 3 || typeof upper !== 'boolean' || !sign(delta)) return;
  return arithmetic.call(({fn}) => {
    const args = [mode,+upper,delta] as const;
    return receiptWord('point endpoint',fn.point_bound(...args),fn.review_point_bound(...args)) === 1;
  });
}

export function cutSide(choice: number, pass: number) {
  if (!Number.isInteger(choice) || choice < 1 || choice > 6 || (pass !== 1 && pass !== 2)) return;
  return rt.call(({fn}) => {
    const code = command(fn.cut_side(choice,pass));
    if (!code || fn.accept_side(choice,pass,code) !== 1) throw new Error('Invalid cut endpoint');
    return code;
  });
}

export function probeAxis(stage: number, dir: number, integer: boolean, positive: boolean, negative: boolean) {
  if (!Number.isInteger(stage) || stage < 2 || stage > 6 || !Number.isInteger(dir) || dir < 0 || dir > 2 ||
      typeof integer !== 'boolean' || typeof positive !== 'boolean' || typeof negative !== 'boolean' ||
      (positive && negative)) return;
  return rt.call(({fn}) => {
    const args = [stage,dir,+integer,+positive,+negative] as const;
    const code = command(fn.probe_axis(...args));
    if (!code || fn.accept_probe(...args,code) !== 1) throw new Error('Invalid probe endpoint');
    return code;
  });
}

export function splitState(depth: number, limit: number, integer: boolean) {
  if (!Number.isInteger(depth) || depth < 0 || depth > 65536 ||
      !Number.isInteger(limit) || limit < 0 || limit > 40 || typeof integer !== 'boolean') return;
  return rt.call(({fn}) => {
    const state = fn.split_state(depth,limit,+integer);
    if (!Array.isArray(state) || state.length !== 2) throw new Error('Invalid split state');
    const next = command(Object.getOwnPropertyDescriptor(state,0)?.value);
    const scale = command(Object.getOwnPropertyDescriptor(state,1)?.value);
    if (fn.accept_split(depth,limit,+integer,next,scale) !== 1) throw new Error('Invalid split receipt');
    if (scale) return [next,scale] as const;
  });
}
