import { wasm } from './fanorient.generated';
import { rattleOnly } from './execution';
import { runtime } from './runtime';
import { compareProducts, multiplyInteger as mul } from './extendedInteger';

const rt = runtime('fanorient', wasm);
type Vector = readonly bigint[];
type Matrix = readonly Vector[];

function valid(A: Matrix, b: Vector) {
  if (!Array.isArray(A) || !Array.isArray(b) || A.length < 1 || A.length > 24 ||
      A.length !== b.length || !Array.isArray(A[0])) return false;
  const n = A[0].length;
  if (!n || n > 32) return false;
  for (let i = 0; i < A.length; i++) {
    const row = A[i];
    if (typeof b[i] !== 'bigint' || !Array.isArray(row) || row.length !== n) return false;
    for (const x of row) if (typeof x !== 'bigint') return false;
  }
  return true;
}

// Comparison implementation only. Collect all isolated positive columns before marking any rows. A
// second positive in a marked row cannot propagate to another row.
function directions(A: Matrix, b: Vector) {
  const anchors = new Set<number>();
  for (let i = 0; i < A.length; i++) {
    if (b[i]) continue;
    const row = A[i];
    let positive = -1, negatives = 0;
    for (let j = 0; j < row.length; j++) {
      if (row[j] > 0n) {
        if (positive >= 0) { positive = -1; break; }
        positive = j;
      } else if (row[j] < 0n) negatives++;
    }
    if (positive >= 0 && negatives >= 2) anchors.add(positive);
  }
  return A.map((row,i) => !b[i] && row.some((x,j) => x > 0n && anchors.has(j)));
}

export function exactFanOrient(A: Matrix, b: Vector): boolean[] | undefined {
  if (rattleOnly) return plan(A,b);
  if (valid(A,b)) return directions(A,b);
}

function plan(matrix: Matrix, rhs: Vector, price?: Vector): boolean[] | undefined {
  if (!rt.enabled || !valid(matrix,rhs)) return;
  if (price !== undefined) {
    if (!Array.isArray(price) || price.length !== matrix[0].length) return;
    for (let j = 0; j < price.length; j++) if (typeof price[j] !== 'bigint') return;
  }
  // Keep comparison operands fixed across all queries even when a
  // callback can reach the caller's original table.
  const A = matrix.map(row => [...row]), b = [...rhs];
  const c = price && [...price];
  return rt.call(({fn,workspace,memory}) => {
    const m = A.length, n = A[0].length, size = m*(n+1);
    const {ptr,buffer} = workspace(size+m+(c ? n+88 : 0));
    const start = Number(ptr), input = new Uint8Array(size);
    let at = 0;
    for (let i = 0; i < m; i++) {
      for (const x of A[i]) input[at++] = x < 0n ? 2 : x > 0n ? 1 : 0;
      input[at++] = b[i] ? 1 : 0;
    }
    const bytes = new Uint8Array(buffer,start,size+m);
    bytes.set(input);
    bytes.fill(0xff,size);
    const code = fn.fan_orient(ptr,BigInt(size),BigInt(m),BigInt(n),ptr+BigInt(size),BigInt(m));
    if (code === 0) return;
    if (code !== 1) throw new Error('Invalid fan_orient status');
    const result = new Uint8Array(memory.buffer,start,size+m).slice();
    for (let i = 0; i < size; i++) {
      if (result[i] !== input[i]) throw new Error('Changed fan_orient input');
    }
    if (typeof fn.fan_review_mask !== 'function') return;
    const reviewed = fn.fan_review_mask(ptr,BigInt(size),BigInt(m),BigInt(n),ptr+BigInt(size),BigInt(m));
    if (reviewed !== 1) throw new Error('Invalid fan_orient direction');
    const afterMask = new Uint8Array(memory.buffer,start,size+m);
    for (let i = 0; i < result.length; i++) {
      if (result[i] !== afterMask[i]) throw new Error('Changed fan_review_mask packet');
    }
    const flips: boolean[] = [];
    for (let i = 0; i < m; i++) {
      if (result[size+i] > 1) throw new Error('Invalid fan_orient bit');
      flips.push(result[size+i] === 1);
    }
    function stable() {
      if (matrix.length !== m || rhs.length !== m) invalid();
      for (let i = 0; i < m; i++) {
        if (b[i] !== rhs[i] || matrix[i].length !== n) invalid();
        for (let j = 0; j < n; j++) if (A[i][j] !== matrix[i][j]) invalid();
      }
      if (c && price) {
        if (price.length !== n) invalid();
        for (let j = 0; j < n; j++) if (c[j] !== price[j]) invalid();
      }
    }
    if (!c) {
      stable();
      return flips;
    }
    if (typeof fn.fan_prefer !== 'function' || typeof fn.fan_review_order !== 'function') return;

    // Reuse the same lease. Pack signed RHS and objective entries, never
    // narrowing magnitudes. The verified row flags belong to this input.
    const packet = new Uint8Array(size+m+n);
    at = 0;
    for (let i = 0; i < m; i++) {
      for (let j = 0; j < n; j++) packet[at++] = input[i*(n+1)+j];
      packet[at++] = sign(b[i]);
      packet[at++] = Number(flips[i]);
    }
    for (const x of c) packet[at++] = sign(x);
    const out = start + ((packet.length+7) & ~7), priorAt = out + 40;
    const length = BigInt(packet.length), height = BigInt(m), width = BigInt(n);
    let packetView = new Uint8Array(memory.buffer,start,packet.length);
    packetView.set(packet);
    let words = new DataView(packetView.buffer,out,80);
    // The module can grow memory on either call. Reacquire both views
    // before reading any field after such a move.
    function verifyInput() {
      const buffer = memory.buffer;
      if (buffer !== packetView.buffer) {
        packetView = new Uint8Array(buffer,start,packet.length);
        words = new DataView(buffer,out,80);
      }
      for (let j = 0; j < packet.length; j++)
        if (packetView[j] !== packet[j]) throw new Error('Changed fan_prefer input');
    }
    // Both ten-word replies use a hidden i32 return address. Read the
    // primary before reusing that address. The second aligned block
    // carries only the last checked question. Wasm words are little endian.
    let previous: number[] = [], reply = new Array<number>(10), answer = 0;
    for (let step = 0; step <= 6*m*m; step++) {
      for (let i = 0; i < 10; i++) words.setUint32(i*4,0xffffffff,true);
      const turn = previous[1] ?? 0;
      if (fn.fan_prefer(out,ptr,length,height,width,BigInt(turn),answer) !== undefined) invalid();
      verifyInput();
      for (let i = 0; i < 10; i++) reply[i] = words.getUint32(i*4,true);
      if (reply[0] === 0 && reply.every(x => x === 0)) return;

      // The reviewer receives no proposed action. It recovers its own
      // cursor from the last question's row and ordered output columns.
      for (let i = 0; i < 10; i++) words.setUint32(i*4,0xffffffff,true);
      for (let i = 0; i < previous.length; i++) words.setUint32(40+i*4,previous[i],true);
      if (fn.fan_review_order(out,ptr,length,height,width,BigInt(priorAt),
          BigInt(previous.length),answer) !== undefined) invalid();
      verifyInput();
      for (let i = 0; i < previous.length; i++) if (words.getUint32(40+i*4,true) !== previous[i]) invalid();
      for (let i = 0; i < 10; i++) if (words.getUint32(i*4,true) !== reply[i]) invalid();
      if (reply[0] === 1 || reply[0] === 2) {
        stable();
        return reply[0] === 2 ? flips : flips.fill(false);
      }
      if (reply[0] < 3 || reply[0] > 5) invalid();
      answer = compare(A,b,reply);
      const spare = previous;
      previous = reply;
      reply = spare;
    }
    return invalid();
  });
}

const sign = (x: bigint) => x < 0n ? 2 : x > 0n ? 1 : 0;
function invalid(): never { throw new Error('Invalid fan_prefer receipt'); }

function compare(A: Matrix, b: Vector, query: number[]) {
  const [kind,,s,p,x,y,i,r,source,inlet] = query;
  const row = A[i], seed = A[s];
  if (kind === 3) return 2 + compareProducts(row[x],seed[p],row[p],seed[x]);
  if (kind === 4) return 2 + compareProducts(row[p],seed[y],seed[p],row[y]);
  return 2 + compareProducts(mul(seed[p],row[r]),mul(b[inlet],A[source][p]),b[source],A[inlet][r]);
}

// Compatibility implementation. Strict calls always use fan_review_order.
function* replay(A: Matrix, b: Vector, c: Vector, flags: readonly boolean[]): Generator<number[],boolean,number> {
  const m = A.length, linked = A.map((_,i) => i).filter(i => flags[i]);
  if (linked.length < 3 || !c.some(x => x > 0n)) return false;
  for (let j = 0; j < c.length; j++)
    if (c[j] < 0n || (c[j] && A.some(row => row[j] < 0n))) return false;
  const pins = new Map<number,number>();
  for (let i = 0; i < m; i++) if (b[i]) {
    const row = A[i], j = row.findIndex(x => x > 0n);
    if (b[i] < 0n || j < 0 || pins.has(j) || row.some((x,k) => k !== j && x)) return false;
    pins.set(j,i);
  }
  for (const s of linked) {
    const seed = A[s], p = seed.findIndex(x => x > 0n), source = pins.get(p);
    if (source === undefined || seed.filter(x => x > 0n).length !== 1 || A.some(row => row[p] < 0n) ||
        linked.some(i => A[i][p] <= 0n)) continue;
    const outputs = seed.flatMap((v,j) => v < 0n ? [j] : []);
    if (outputs.length !== 2) continue;
    for (let k = 0; k < 2; k++) {
      const x = outputs[k], y = outputs[1-k];
      if (pins.has(x)) continue;
      const base = (2*s+k)*3*m+1;
      let same = true;
      for (let i = 0; i < m; i++) if (!b[i]) {
        if ((yield [3,base+i,s,p,x,y,i,0,0,0]) !== 2) { same = false; break; }
      }
      if (!same) continue;
      for (const i of linked) {
        if ((yield [4,base+m+i,s,p,x,y,i,0,0,0]) !== 3) continue;
        const row = A[i], r = row.findIndex((v,j) => v > 0n && j !== p), inlet = pins.get(r);
        if (inlet === undefined || row.some((v,j) => v && j !== p && j !== x && j !== y && j !== r)) continue;
        if ((yield [5,base+2*m+i,s,p,x,y,i,r,source,inlet]) === 1) return true;
      }
    }
  }
  return false;
}

/** One sign byte per coefficient, then a nonzero RHS flag for each row. */
export function fanOrientPlan(A: Matrix, b: Vector) {
  return plan(A,b);
}

/** Return the checked signs for a single child attempt. Keeping the
 * original row order gives an all-false mask, distinct from a decline. */
export function fanOrder(A: Matrix, b: Vector, c: Vector) {
  if (Array.isArray(c)) return plan(A,b,c);
}

export function exactFanOrder(A: Matrix, b: Vector, c: Vector) {
  if (rattleOnly) return fanOrder(A,b,c);
  if (!valid(A,b) || !Array.isArray(c) || c.length !== A[0].length) return;
  for (let j = 0; j < c.length; j++) if (typeof c[j] !== 'bigint') return;
  const flips = directions(A,b), audit = replay(A,b,c,flips);
  let q = audit.next();
  while (!q.done) q = audit.next(compare(A,b,q.value));
  return q.value ? flips : flips.fill(false);
}
