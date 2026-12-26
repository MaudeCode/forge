// Every export visible to TypeScript callers must exist at runtime and reject untyped calls.
type Format = typeof import('../web/lib/format.js');
type Runtime = typeof import('#format-runtime');
type IsAny<T> = 0 extends (1 & T) ? true : false;
type Untyped<T> = IsAny<T> extends true ? true
  : T extends (...args: infer Args) => infer Result ? IsAny<Args[number]> | IsAny<Result>
  : false;
type AssertTyped<T extends Record<keyof Format, false>> = T;
export type FormatContract = AssertTyped<{
  [K in keyof Format]: K extends keyof Runtime ? Untyped<Format[K]> : true
}>;
