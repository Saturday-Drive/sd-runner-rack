/**
 * A tiny hand-written validator toolkit (no dependencies). Every broker
 * request body and response is checked with these before use, on both sides:
 * the broker never trusts a machine, and the agent never trusts the network.
 *
 * A validator takes `unknown` and returns a Result. Errors carry a path
 * ("facts.ram_gib") so a rejected request says exactly what was wrong.
 * Unknown object keys are rejected (strict), so a typo or an injected field
 * can't silently ride along.
 */

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };
export type Validator<T> = (v: unknown, path?: string) => Result<T>;

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = <T = never>(error: string): Result<T> => ({ ok: false, error });

const at = (path: string | undefined, msg: string) => (path ? `${path}: ${msg}` : msg);

export function str(opts: { min?: number; max?: number; pattern?: RegExp } = {}): Validator<string> {
  const { min = 0, max = 1024, pattern } = opts;
  return (v, path) => {
    if (typeof v !== "string") return err(at(path, "must be a string"));
    if (v.length < min || v.length > max) return err(at(path, `length must be ${min}..${max}`));
    if (pattern && !pattern.test(v)) return err(at(path, `does not match ${pattern}`));
    return ok(v);
  };
}

export function int(opts: { min?: number; max?: number } = {}): Validator<number> {
  const { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = opts;
  return (v, path) => {
    if (typeof v !== "number" || !Number.isInteger(v)) return err(at(path, "must be an integer"));
    if (v < min || v > max) return err(at(path, `must be ${min}..${max}`));
    return ok(v);
  };
}

export function num(opts: { min?: number; max?: number } = {}): Validator<number> {
  const { min = -Infinity, max = Infinity } = opts;
  return (v, path) => {
    if (typeof v !== "number" || !Number.isFinite(v)) return err(at(path, "must be a finite number"));
    if (v < min || v > max) return err(at(path, `must be ${min}..${max}`));
    return ok(v);
  };
}

export const bool: Validator<boolean> = (v, path) =>
  typeof v === "boolean" ? ok(v) : err(at(path, "must be a boolean"));

export function literal<const L extends string | number | boolean>(...allowed: L[]): Validator<L> {
  return (v, path) =>
    (allowed as unknown[]).includes(v) ? ok(v as L) : err(at(path, `must be one of ${JSON.stringify(allowed)}`));
}

export function nullable<T>(inner: Validator<T>): Validator<T | null> {
  return (v, path) => (v === null ? ok(null) : inner(v, path));
}

export function array<T>(inner: Validator<T>, opts: { min?: number; max?: number; unique?: boolean } = {}): Validator<T[]> {
  const { min = 0, max = 1000, unique = false } = opts;
  return (v, path) => {
    if (!Array.isArray(v)) return err(at(path, "must be an array"));
    if (v.length < min || v.length > max) return err(at(path, `must have ${min}..${max} items`));
    const out: T[] = [];
    for (let i = 0; i < v.length; i++) {
      const r = inner(v[i], `${path ?? ""}[${i}]`);
      if (!r.ok) return r;
      out.push(r.value);
    }
    if (unique && new Set(out.map((x) => JSON.stringify(x))).size !== out.length) {
      return err(at(path, "items must be unique"));
    }
    return ok(out);
  };
}

type Shape = Record<string, Validator<unknown>>;
type Out<S extends Shape> = { [K in keyof S]: S[K] extends Validator<infer T> ? T : never };

/** A strict object: every key in `shape` is required, unknown keys fail. */
export function object<S extends Shape>(shape: S): Validator<Out<S>> {
  return strictObject(shape, []) as Validator<Out<S>>;
}

/**
 * Like `object`, but keys listed in `optional` may be absent (then they're
 * left out of the value). A separate function so TypeScript can't infer
 * "everything optional" for plain objects.
 */
export function objectWithOptional<S extends Shape, O extends keyof S>(
  shape: S,
  optional: readonly O[],
): Validator<Omit<Out<S>, O> & Partial<Pick<Out<S>, O>>> {
  return strictObject(shape, optional as readonly string[]) as Validator<Omit<Out<S>, O> & Partial<Pick<Out<S>, O>>>;
}

function strictObject(shape: Shape, optional: readonly string[]): Validator<Record<string, unknown>> {
  return (v, path) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return err(at(path, "must be an object"));
    const rec = v as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (!(k in shape)) return err(at(path, `unknown field "${k}"`));
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(shape)) {
      if (!(k in rec)) {
        if (optional.includes(k)) continue;
        return err(at(path, `missing field "${k}"`));
      }
      const r = val(rec[k], path ? `${path}.${k}` : k);
      if (!r.ok) return r;
      out[k] = r.value;
    }
    return ok(out);
  };
}

/** Parse JSON text and validate it; never throws. */
export function parseJson<T>(text: string, validator: Validator<T>): Result<T> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return err("invalid JSON");
  }
  return validator(data);
}
