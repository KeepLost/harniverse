/** Lossless-JSON validation and detached snapshots for durable session data. @module @deepseek-ai/dsh-session/json */

/**
 * A value that round-trips losslessly through JSON: `null`, a boolean, a finite
 * number other than negative zero, a string, an array of such values, or a
 * plain object whose values are such values. Arrays may carry only their dense
 * indexed elements; extra own properties would be discarded by JSON. TypeScript
 * cannot distinguish `-0` from `number`, so {@link isJsonValue} and
 * {@link snapshotJsonValue} enforce these details at runtime. Use this type for
 * a payload that must survive session-log persistence and replay byte-identically
 * — e.g. a tool's private presentation `meta`.
 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

/**
 * Prototypes proven to carry a realm's native `Array` or `Object` constructor,
 * by identity. The proof is permanent — a native function's `prototype` is
 * non-writable, and the `constructor` property of an intrinsic prototype is
 * non-writable and non-configurable — so the expensive native-source check
 * runs once per prototype instead of once per visited container.
 */
const nativeConstructorPrototypes = new WeakMap<object, 'Array' | 'Object'>()

/** Whether a realm-owned intrinsic prototype is backed by its native constructor. */
function hasIntrinsicConstructor(prototype: object, name: 'Array' | 'Object'): boolean {
  if (nativeConstructorPrototypes.get(prototype) === name) return true
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'constructor')
  const constructor: unknown = descriptor?.value
  if (typeof constructor !== 'function') return false
  try {
    const proven = constructor.name === name
      && constructor.prototype === prototype
      && Function.prototype.toString.call(constructor) === `function ${name}() { [native code] }`
    if (proven) nativeConstructorPrototypes.set(prototype, name)
    return proven
  } catch {
    return false
  }
}

/** Whether a candidate is one realm's intrinsic `Object.prototype`. */
function isIntrinsicObjectPrototype(value: object): boolean {
  return Object.getPrototypeOf(value) === null && hasIntrinsicConstructor(value, 'Object')
}

/** Whether an array uses one realm's intrinsic `Array.prototype`, not a subclass or forged prototype. */
function hasPlainArrayPrototype(value: unknown[]): boolean {
  const prototype: unknown = Object.getPrototypeOf(value)
  if (!Array.isArray(prototype) || !hasIntrinsicConstructor(prototype, 'Array')) return false
  const objectPrototype: unknown = Object.getPrototypeOf(prototype)
  return typeof objectPrototype === 'object'
    && objectPrototype !== null
    && isIntrinsicObjectPrototype(objectPrototype)
}

/** Whether an object is a plain or null-prototype record from any JavaScript realm. */
function hasPlainObjectPrototype(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === null
    || typeof prototype === 'object' && isIntrinsicObjectPrototype(prototype)
}

/** Whether a scalar is lossless JSON: anything but a non-finite number or negative zero. */
function isLosslessNumber(value: number): boolean {
  return Number.isFinite(value) && !Object.is(value, -0)
}

/** Return every JSON-visible object key, or reject own data JSON would discard. */
function enumerableStringKeys(value: object): string[] | undefined {
  const keys = Object.keys(value)
  // `ownKeys` also lists symbols and non-enumerable strings: equal counts mean
  // every own key is already one of the enumerable string keys.
  if (keys.length !== Reflect.ownKeys(value).length) return undefined
  return keys
}

/**
 * The nesting depth up to which the walk recurses. Ordinary payloads nest a
 * handful of levels and take the recursive fast path; a deeper subtree is
 * handed to the iterative walker, so valid nesting stays bounded by memory
 * rather than by the JavaScript call stack.
 */
const FAST_DEPTH_LIMIT = 64

/** The outcome of one recursive walk: the first rejection latches until the walk ends. */
interface WalkState {
  failed: boolean
  ancestors: Set<object>
}

/** A plain assignment on a fresh object defers to `Object.prototype` for these own keys; they keep the defining path. */
let definingKeys: Set<string | symbol> = new Set()

/**
 * Refresh the set of `Object.prototype` own keys that a plain assignment
 * cannot reproduce: accessors (`__proto__`) and non-writable data
 * properties. Only a detaching walk places copies, so only
 * {@link snapshotJsonValue} needs a current set.
 */
function refreshDefiningKeys(): void {
  definingKeys = new Set(Reflect.ownKeys(Object.prototype).filter((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, key)
    return descriptor !== undefined && !('value' in descriptor && descriptor.writable === true)
  }))
}

/** Place a copied child on its parent's copy the way a defining assignment would. */
function place(target: object, key: string | number, item: unknown): void {
  if (typeof key === 'string' && definingKeys.has(key)) {
    Object.defineProperty(target, key, { value: item, enumerable: true, configurable: true, writable: true })
  } else {
    (target as Record<string | number, unknown>)[key] = item
  }
}

/**
 * Validate and copy one container: every child is read exactly once here, so
 * a stateful getter cannot change between validation and copying. A subtree
 * past the depth limit is delegated to {@link walkIterative}. A rejection
 * latches `state.failed` and returns at once, so the remaining children are
 * not read.
 * @returns the copy (or `true` when not detaching), or `undefined` when rejected.
 */
function visitContainer(value: object, depth: number, detach: boolean, state: WalkState): unknown {
  // Only containers reach the depth limit: scalars never recurse.
  if (depth >= FAST_DEPTH_LIMIT) {
    const subtree = walkIterative(value, detach)
    if (subtree === undefined) {
      state.failed = true
      return undefined
    }
    return subtree
  }
  if (state.ancestors.has(value)) {
    state.failed = true
    return undefined
  }
  state.ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      if (!hasPlainArrayPrototype(value) || Reflect.ownKeys(value).length !== value.length + 1) {
        state.failed = true
        return undefined
      }
      const target = detach ? new Array<JsonValue>(value.length) : undefined
      const items = value as unknown[]
      for (let index = 0; index < value.length; index++) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) {
          state.failed = true
          return undefined
        }
        const raw = items[index]
        const child = copy(raw, depth + 1, detach, state)
        if (state.failed) return undefined
        if (detach) place(target as object, index, child)
      }
      return detach ? target : true
    }
    if (!hasPlainObjectPrototype(value) || enumerableStringKeys(value) === undefined) {
      state.failed = true
      return undefined
    }
    const keys = enumerableStringKeys(value) as string[]
    const target = detach ? {} as { [key: string]: JsonValue } : undefined
    const source = value as Record<string, unknown>
    for (const key of keys) {
      const raw = source[key]
      const child = copy(raw, depth + 1, detach, state)
      if (state.failed) return undefined
      if (detach) place(target as object, key, child)
    }
    return detach ? target : true
  } finally {
    state.ancestors.delete(value)
  }
}

/**
 * Validate and copy one value: scalars in place, containers through
 * {@link visitContainer}.
 */
function copy(value: unknown, depth: number, detach: boolean, state: WalkState): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return detach ? value : true
  if (typeof value === 'number') {
    if (!isLosslessNumber(value)) {
      state.failed = true
      return undefined
    }
    return detach ? value : true
  }
  if (typeof value !== 'object') {
    state.failed = true
    return undefined
  }
  return visitContainer(value, depth, detach, state)
}

type SnapshotDestination =
  | { kind: 'root' }
  | { kind: 'array'; target: JsonValue[]; index: number }
  | { kind: 'object'; target: { [key: string]: JsonValue }; key: string }

type JsonWalkTask =
  | { kind: 'visit'; value: object; destination?: SnapshotDestination }
  | { kind: 'array-item'; source: unknown[]; index: number; target?: JsonValue[] }
  | { kind: 'object-property'; source: Record<string, unknown>; key: string; target?: { [key: string]: JsonValue } }
  | { kind: 'leave'; source: object }

/**
 * Validate lossless JSON iteratively, optionally materializing a detached
 * snapshot. Only containers are scheduled as tasks; a scalar child is
 * validated and placed at the step that reads it. The recursive walk hands
 * this walker every subtree past {@link FAST_DEPTH_LIMIT}.
 */
function walkIterative(value: object, detach: boolean): JsonValue | true | undefined {
  const ancestors = new Set<object>()
  let root: JsonValue | undefined
  const assign = (destination: SnapshotDestination | undefined, item: JsonValue): void => {
    if (destination === undefined) return
    if (destination.kind === 'root') {
      root = item
    } else if (destination.kind === 'array') {
      destination.target[destination.index] = item
    } else {
      place(destination.target, destination.key, item)
    }
  }
  const tasks: JsonWalkTask[] = [{
    kind: 'visit',
    value,
    ...(detach ? { destination: { kind: 'root' } as const } : {}),
  }]
  /** Validate one child read from its parent; a container is scheduled, a scalar is placed. */
  const offer = (child: unknown, destination: SnapshotDestination | undefined): boolean => {
    if (child === null || typeof child === 'boolean' || typeof child === 'string') {
      assign(destination, child)
      return true
    }
    if (typeof child === 'number') {
      if (!isLosslessNumber(child)) return false
      assign(destination, child)
      return true
    }
    if (typeof child !== 'object') return false
    tasks.push({ kind: 'visit', value: child, ...(destination === undefined ? {} : { destination }) })
    return true
  }

  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    if (task.kind === 'leave') {
      ancestors.delete(task.source)
      continue
    }
    if (task.kind === 'array-item') {
      if (!Object.prototype.hasOwnProperty.call(task.source, task.index)) return undefined
      if (!offer(task.source[task.index], task.target === undefined ? undefined : { kind: 'array', target: task.target, index: task.index })) return undefined
      continue
    }
    if (task.kind === 'object-property') {
      if (!offer(task.source[task.key], task.target === undefined ? undefined : { kind: 'object', target: task.target, key: task.key })) return undefined
      continue
    }

    const current = task.value
    if (ancestors.has(current)) return undefined

    if (Array.isArray(current)) {
      if (!hasPlainArrayPrototype(current)) return undefined
      const length = current.length
      if (Reflect.ownKeys(current).length !== length + 1) return undefined
      const target = detach ? [] as JsonValue[] : undefined
      if (target !== undefined) assign(task.destination, target)
      ancestors.add(current)
      tasks.push({ kind: 'leave', source: current })
      for (let index = length - 1; index >= 0; index--) {
        tasks.push({ kind: 'array-item', source: current, index, ...(target === undefined ? {} : { target }) })
      }
      continue
    }

    if (!hasPlainObjectPrototype(current)) return undefined
    const keys = enumerableStringKeys(current)
    if (keys === undefined) return undefined
    const target = detach ? {} as { [key: string]: JsonValue } : undefined
    if (target !== undefined) assign(task.destination, target)
    ancestors.add(current)
    tasks.push({ kind: 'leave', source: current })
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index]
      /* v8 ignore next -- the loop is bounded by the captured key count. */
      if (key === undefined) return undefined
      tasks.push({ kind: 'object-property', source: current as Record<string, unknown>, key, ...(target === undefined ? {} : { target }) })
    }
  }
  return detach ? root : true
}

/**
 * Validate and detach lossless JSON in one read per property, so a stateful
 * getter cannot change between validation and copying. Traversal is bounded
 * by available memory rather than the JavaScript call stack. Accepts ordinary
 * arrays, plain or null-prototype objects, and JSON scalars; rejects sparse,
 * cyclic, exotic, negative-zero, and non-finite values. Getter throws
 * propagate.
 *
 * @param value - the candidate value to validate and detach.
 * @returns the detached snapshot, or `undefined` when the value is not
 *   losslessly JSON-serializable.
 */
export function snapshotJsonValue<T>(value: T): T | undefined {
  refreshDefiningKeys()
  return copy(value, 0, true, { failed: false, ancestors: new Set() }) as T | undefined
}

/**
 * Test the same lossless JSON boundary as {@link snapshotJsonValue} without
 * detaching it. Only own enumerable string properties participate; `toJSON`
 * is ignored and getters run, so persistence boundaries use the snapshotter.
 * @param value - the candidate event data to test.
 * @returns whether `value` survives JSON round-trip losslessly.
 */
export function isJsonValue(value: unknown): boolean {
  return copy(value, 0, false, { failed: false, ancestors: new Set() }) === true
}
