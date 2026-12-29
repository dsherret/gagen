import * as internal from "./internal.ts";

/** Something an expression can depend on, such as a step or a job. */
export type ExpressionSource = {
  readonly id: string;
  readonly [internal.baseSource]?: ExpressionSource;
};

const withoutSources = Symbol("withoutSources");

const EMPTY_SOURCES: ReadonlySet<ExpressionSource> = new Set();

/** Values that can appear in ternary `.then()` / `.else()` branches. */
export type TernaryValue = string | number | boolean | ExpressionValue;

/** Values that can be compared against: a literal or another expression. */
export type Operand = string | number | boolean | ExpressionValue;

/**
 * An expression that resolves to a value inside a GitHub Actions workflow.
 * Supports fluent comparison methods that produce Conditions.
 */
export class ExpressionValue {
  readonly #expression: string;
  readonly #allSources: ReadonlySet<ExpressionSource>;

  constructor(
    expression: string,
    source?: ExpressionSource | ReadonlySet<ExpressionSource>,
  ) {
    this.#expression = expression;
    if (source instanceof Set) {
      this.#allSources = source as ReadonlySet<ExpressionSource>;
    } else {
      this.#allSources = source
        ? new Set([source as ExpressionSource])
        : EMPTY_SOURCES;
    }
  }

  /** all expression sources referenced by this value */
  get [internal.allSources](): ReadonlySet<ExpressionSource> {
    return this.#allSources;
  }

  /** raw expression text without `${{ }}` wrapping */
  get expression(): string {
    return this.#expression;
  }

  /** `this == value`, simplified when this value is a known literal */
  equals(value: Operand): Condition {
    const sources = operandSources(this, value);
    const isEqual = literalEquality(this.#expression, value);
    if (isEqual != null) {
      return new RawCondition(isEqual ? "true" : "false", sources);
    }
    return new ComparisonCondition(this.#expression, "==", value, sources);
  }

  /** `this != value`, simplified when this value is a known literal */
  notEquals(value: Operand): Condition {
    const sources = operandSources(this, value);
    const isEqual = literalEquality(this.#expression, value);
    if (isEqual != null) {
      return new RawCondition(isEqual ? "false" : "true", sources);
    }
    return new ComparisonCondition(this.#expression, "!=", value, sources);
  }

  /** `startsWith(this, prefix)` */
  startsWith(prefix: string | ExpressionValue): Condition {
    return new FunctionCallCondition(
      "startsWith",
      [this.#expression, formatOperand(prefix)],
      operandSources(this, prefix),
    );
  }

  /** `endsWith(this, suffix)` */
  endsWith(suffix: string | ExpressionValue): Condition {
    return new FunctionCallCondition(
      "endsWith",
      [this.#expression, formatOperand(suffix)],
      operandSources(this, suffix),
    );
  }

  /** `contains(this, substring)` */
  contains(substring: string | ExpressionValue): Condition {
    return new FunctionCallCondition(
      "contains",
      [this.#expression, formatOperand(substring)],
      operandSources(this, substring),
    );
  }

  /** `!(this)`, treating this value as a boolean */
  not(): Condition {
    return new RawCondition(`!(${this.#expression})`, sourcesFrom(this));
  }

  /** concatenate this value with additional strings, numbers, or expressions */
  concat(...parts: ConcatPart[]): ExpressionValue {
    return concat(this, ...parts);
  }

  /** `this > value` */
  greaterThan(value: number | ExpressionValue): Condition {
    return new ComparisonCondition(
      this.#expression,
      ">",
      value,
      operandSources(this, value),
    );
  }

  /** `this >= value` */
  greaterThanOrEqual(value: number | ExpressionValue): Condition {
    return new ComparisonCondition(
      this.#expression,
      ">=",
      value,
      operandSources(this, value),
    );
  }

  /** `this < value` */
  lessThan(value: number | ExpressionValue): Condition {
    return new ComparisonCondition(
      this.#expression,
      "<",
      value,
      operandSources(this, value),
    );
  }

  /** `this <= value` */
  lessThanOrEqual(value: number | ExpressionValue): Condition {
    return new ComparisonCondition(
      this.#expression,
      "<=",
      value,
      operandSources(this, value),
    );
  }

  /** wrap this value in GitHub's `toJSON()` function */
  toJSON(): ExpressionValue {
    return toJSON(this);
  }

  /** wrap in `${{ }}` for use in YAML */
  toString(): string {
    return `\${{ ${this.#expression} }}`;
  }
}

/**
 * A boolean condition used in `if` fields. Supports fluent `.and()`, `.or()`,
 * `.not()` composition. Tracks all ExpressionSources referenced so that
 * dependencies can be inferred automatically.
 */
export abstract class Condition {
  readonly sources: ReadonlySet<ExpressionSource>;

  constructor(sources: ReadonlySet<ExpressionSource>) {
    this.sources = sources;
  }

  /** `this && other`, simplifying always-true/always-false operands */
  and(other: Condition | boolean): Condition {
    const right = typeof other === "boolean"
      ? new RawCondition(String(other), EMPTY_SOURCES)
      : other;
    if (this.isAlwaysTrue()) return right;
    if (right.isAlwaysTrue()) return this;
    if (this.isAlwaysFalse() || right.isAlwaysFalse()) {
      return new RawCondition("false", EMPTY_SOURCES);
    }
    return deduplicatedLogical("&&", [this, right]);
  }

  /** `this || other`, simplifying always-true/always-false operands */
  or(other: Condition | boolean): Condition {
    const right = typeof other === "boolean"
      ? new RawCondition(String(other), EMPTY_SOURCES)
      : other;
    if (this.isAlwaysFalse()) return right;
    if (right.isAlwaysFalse()) return this;
    if (this.isAlwaysTrue() || right.isAlwaysTrue()) {
      if (containsStatusCheck(this) || containsStatusCheck(right)) {
        return new FunctionCallCondition("always", [], EMPTY_SOURCES);
      }
      return new RawCondition("true", EMPTY_SOURCES);
    }
    return deduplicatedLogical("||", [this, right]);
  }

  /** `!this`, simplifying where the negation can be expressed directly */
  not(): Condition {
    return new NotCondition(this, this.sources);
  }

  /**
   * Starts a ternary expression: `condition && trueValue || falseValue`.
   *
   * ```ts
   * const runner = os.equals("linux").then("ubuntu-latest").else("macos-latest");
   * // => matrix.os == 'linux' && 'ubuntu-latest' || 'macos-latest'
   * ```
   *
   * Throws when the value is a falsy literal, which the encoding can't
   * represent.
   */
  then(value: TernaryValue): ThenBuilder {
    assertTruthyTernaryValue(value);
    return new ThenBuilder([{ condition: this, value }], this.sources);
  }

  /**
   * Returns the flat AND terms of this condition. Used by condition
   * simplification to detect absorption (A || A && B → A).
   */
  [internal.getAndTerms](): string[] {
    return [this.toExpression()];
  }

  /** returns the flat AND children of this condition as Condition objects */
  [internal.flattenAnd](): Condition[] {
    return [this];
  }

  /** returns the flat OR children of this condition as Condition objects */
  [internal.flattenOr](): Condition[] {
    return [this];
  }

  /**
   * Gets if this condition is statically known to be true, such as
   * `conditions.isTrue()` or a comparison of two equal literals. Steps and
   * jobs with such a condition serialize without an `if`.
   */
  isAlwaysTrue(): boolean {
    return false;
  }

  /**
   * Gets if this condition is statically known to be false. Steps with such a
   * condition are dropped from the generated job entirely.
   */
  isAlwaysFalse(): boolean {
    return false;
  }

  /**
   * Gets if this condition could evaluate to true at runtime, meaning it is
   * not statically known to be false. Handy for deciding in a script whether a
   * conditional step will be emitted at all.
   */
  isPossiblyTrue(): boolean {
    return !this.isAlwaysFalse();
  }

  /**
   * Returns a condition that renders identically but additionally tracks the
   * given sources. Simplification uses this when it drops a duplicate term
   * whose sources the surviving term doesn't already have.
   */
  abstract [internal.withSources](
    sources: ReadonlySet<ExpressionSource>,
  ): Condition;

  abstract [withoutSources](): Condition;

  /** render without `${{ }}` wrapping */
  abstract toExpression(): string;

  /** render wrapped in `${{ }}` for YAML `if` fields */
  toString(): string {
    return `\${{ ${this.toExpression()} }}`;
  }
}

// --- concrete condition types ---

/** comparison operators supported in GitHub Actions expressions */
export type ComparisonOp = "==" | "!=" | ">" | ">=" | "<" | "<=";

const NEGATED_OP: Record<ComparisonOp, ComparisonOp> = {
  "==": "!=",
  "!=": "==",
  ">": "<=",
  ">=": "<",
  "<": ">=",
  "<=": ">",
};

/** `left op right` where op is ==, !=, >, >=, <, or <= */
export class ComparisonCondition extends Condition {
  readonly #left: string;
  readonly #op: ComparisonOp;
  readonly #rawRight: Operand;
  /** The rendered right side: a formatted literal or a raw expression. */
  readonly #right: string;

  constructor(
    left: string,
    op: ComparisonOp,
    right: Operand,
    sources: ReadonlySet<ExpressionSource>,
  ) {
    super(sources);
    this.#left = left;
    this.#op = op;
    this.#rawRight = right;
    this.#right = formatComparisonOperand(right, op);
  }

  override not(): Condition {
    return new ComparisonCondition(
      this.#left,
      NEGATED_OP[this.#op],
      this.#rawRight,
      this.sources,
    );
  }

  override [internal.withSources](
    sources: ReadonlySet<ExpressionSource>,
  ): ComparisonCondition {
    const merged = mergeSources(this.sources, sources);
    if (merged === this.sources) return this;
    return new ComparisonCondition(
      this.#left,
      this.#op,
      this.#rawRight,
      merged,
    );
  }

  override [withoutSources](): ComparisonCondition {
    if (this.sources.size === 0) return this;
    return new ComparisonCondition(
      this.#left,
      this.#op,
      this.#rawRight,
      EMPTY_SOURCES,
    );
  }

  toExpression(): string {
    // all binary operators are left-associative, so the left operand only needs
    // parentheses when it contains a lower-precedence top-level operator
    const left =
      minTopLevelPrecedence(this.#left) < comparisonPrecedence(this.#op)
        ? `(${this.#left})`
        : this.#left;
    return `${left} ${this.#op} ${this.#right}`;
  }
}

/** `fn(arg1, arg2, ...)` */
export class FunctionCallCondition extends Condition {
  readonly #fn: string;
  readonly #args: string[];

  constructor(
    fn: string,
    args: string[],
    sources: ReadonlySet<ExpressionSource>,
  ) {
    super(sources);
    this.#fn = fn;
    this.#args = args;
  }

  override [internal.withSources](
    sources: ReadonlySet<ExpressionSource>,
  ): FunctionCallCondition {
    const merged = mergeSources(this.sources, sources);
    if (merged === this.sources) return this;
    return new FunctionCallCondition(this.#fn, this.#args, merged);
  }

  override [withoutSources](): FunctionCallCondition {
    if (this.sources.size === 0) return this;
    return new FunctionCallCondition(this.#fn, this.#args, EMPTY_SOURCES);
  }

  toExpression(): string {
    return `${this.#fn}(${this.#args.join(", ")})`;
  }
}

/** `left && right` or `left || right` */
class LogicalCondition extends Condition {
  // not private — accessible within this module for ternary parenthesization
  // and wrapper-source traversal
  readonly op: "&&" | "||";
  readonly left: Condition;
  readonly right: Condition;
  readonly wrapperSources: ReadonlySet<ExpressionSource>;

  constructor(
    op: "&&" | "||",
    left: Condition,
    right: Condition,
    sources: ReadonlySet<ExpressionSource>,
    wrapperSources: ReadonlySet<ExpressionSource> = EMPTY_SOURCES,
  ) {
    super(sources);
    this.op = op;
    this.left = left;
    this.right = right;
    this.wrapperSources = wrapperSources;
  }

  override [internal.getAndTerms](): string[] {
    if (this.op === "&&") {
      return [
        ...this.left[internal.getAndTerms](),
        ...this.right[internal.getAndTerms](),
      ];
    }
    return [this.toExpression()];
  }

  override [internal.flattenAnd](): Condition[] {
    if (this.op === "&&") {
      return [
        ...this.left[internal.flattenAnd](),
        ...this.right[internal.flattenAnd](),
      ];
    }
    return [this];
  }

  override [internal.flattenOr](): Condition[] {
    if (this.op === "||") {
      return [
        ...this.left[internal.flattenOr](),
        ...this.right[internal.flattenOr](),
      ];
    }
    return [this];
  }

  override [internal.withSources](
    sources: ReadonlySet<ExpressionSource>,
  ): LogicalCondition {
    if (sources.size === 0) return this;
    const mergedWrapper = mergeSources(this.wrapperSources, sources);
    const merged = mergeSources(this.sources, sources);
    if (mergedWrapper === this.wrapperSources && merged === this.sources) {
      return this;
    }
    return new LogicalCondition(
      this.op,
      this.left,
      this.right,
      merged,
      mergedWrapper,
    );
  }

  override [withoutSources](): LogicalCondition {
    if (this.sources.size === 0) return this;
    return new LogicalCondition(
      this.op,
      this.left[withoutSources](),
      this.right[withoutSources](),
      EMPTY_SOURCES,
    );
  }

  toExpression(): string {
    // parenthesize children that use a different operator to avoid ambiguity
    const left = this.#needsParens(this.left)
      ? `(${this.left.toExpression()})`
      : this.left.toExpression();
    const right = this.#needsParens(this.right)
      ? `(${this.right.toExpression()})`
      : this.right.toExpression();
    return `${left} ${this.op} ${right}`;
  }

  #needsParens(child: Condition): boolean {
    if (child instanceof LogicalCondition && child.op !== this.op) return true;
    if (child instanceof RawCondition) {
      // only parenthesize raw expressions that contain logical operators
      // which could cause precedence ambiguity
      return containsLogicalOperator(child.toExpression());
    }
    return false;
  }
}

/** `!inner` */
class NotCondition extends Condition {
  readonly inner: Condition;
  readonly wrapperSources: ReadonlySet<ExpressionSource>;

  constructor(
    inner: Condition,
    sources: ReadonlySet<ExpressionSource>,
    wrapperSources: ReadonlySet<ExpressionSource> = EMPTY_SOURCES,
  ) {
    super(sources);
    this.inner = inner;
    this.wrapperSources = wrapperSources;
  }

  override not(): Condition {
    // `!!x` is the same as `x`; forward only wrapper-level sources attached to
    // the negation itself so child sources do not become wrapper sources
    return this.wrapperSources.size > 0
      ? this.inner[internal.withSources](this.wrapperSources)
      : this.inner;
  }

  override [internal.withSources](
    sources: ReadonlySet<ExpressionSource>,
  ): NotCondition {
    if (sources.size === 0) return this;
    const mergedWrapper = mergeSources(this.wrapperSources, sources);
    const merged = mergeSources(this.sources, sources);
    if (mergedWrapper === this.wrapperSources && merged === this.sources) {
      return this;
    }
    return new NotCondition(this.inner, merged, mergedWrapper);
  }

  override [withoutSources](): NotCondition {
    if (this.sources.size === 0) return this;
    return new NotCondition(this.inner[withoutSources](), EMPTY_SOURCES);
  }

  toExpression(): string {
    const inner = this.inner.toExpression();
    // parenthesize compound inner expressions (comparisons need parens
    // because `!` has higher precedence than `==`/`!=` in GitHub Actions)
    const needsParens = this.inner instanceof LogicalCondition ||
      this.inner instanceof ComparisonCondition ||
      (this.inner instanceof RawCondition && containsBinaryOperator(inner));
    return needsParens ? `!(${inner})` : `!${inner}`;
  }
}

/** wraps a raw expression string as a Condition */
export class RawCondition extends Condition {
  readonly #expression: string;

  constructor(expression: string, sources: ReadonlySet<ExpressionSource>) {
    super(sources);
    this.#expression = expression;
  }

  override isAlwaysTrue(): boolean {
    return this.#expression === "true";
  }

  override isAlwaysFalse(): boolean {
    return this.#expression === "false";
  }

  override not(): Condition {
    if (this.#expression === "true") {
      return new RawCondition("false", this.sources);
    }
    if (this.#expression === "false") {
      return new RawCondition("true", this.sources);
    }
    return super.not();
  }

  override [internal.withSources](
    sources: ReadonlySet<ExpressionSource>,
  ): RawCondition {
    const merged = mergeSources(this.sources, sources);
    if (merged === this.sources) return this;
    return new RawCondition(this.#expression, merged);
  }

  override [withoutSources](): RawCondition {
    if (this.sources.size === 0) return this;
    return new RawCondition(this.#expression, EMPTY_SOURCES);
  }

  toExpression(): string {
    return this.#expression;
  }
}

/** Creates expression values, with helpers for defining them. */
export interface ExprFunction {
  /** Creates an ExpressionValue from a raw expression string. */
  (expression: string): ExpressionValue;
  /**
   * Converts an object with plain values into an object with typed
   * Condition/ExpressionValue properties. Booleans become Conditions,
   * strings/numbers become ExpressionValues that serialize inline.
   */
  defineObj<const T extends Record<string, unknown>>(obj: T): ExprMap<T>;
}

/** Creates an ExpressionValue from a raw expression string. */
export const expr: ExprFunction = Object.assign(
  (expression: string): ExpressionValue => new ExpressionValue(expression),
  { defineObj: defineExprObj },
);

const ref = expr("github.ref");
const eventName = expr("github.event_name");

/** Common condition helpers for GitHub Actions workflows. */
export const conditions = {
  /** A condition that is always true. Simplifies away in `.and()` / `.or()`. */
  isTrue: (): Condition => new RawCondition("true", EMPTY_SOURCES),
  /** A condition that is always false. Simplifies away in `.and()` / `.or()`. */
  isFalse: (): Condition => new RawCondition("false", EMPTY_SOURCES),
  /** Status check functions for use in step/job `if` fields. */
  status: {
    /** Run regardless of previous step outcome. */
    always: (): Condition =>
      new FunctionCallCondition("always", [], EMPTY_SOURCES),
    /** Run only when all previous steps succeeded (default behavior). */
    success: (): Condition =>
      new FunctionCallCondition("success", [], EMPTY_SOURCES),
    /** Run only when a previous step has failed. */
    failure: (): Condition =>
      new FunctionCallCondition("failure", [], EMPTY_SOURCES),
    /** Run only when the workflow was cancelled. */
    cancelled: (): Condition =>
      new FunctionCallCondition("cancelled", [], EMPTY_SOURCES),
  },
  /**
   * Check if the ref is a tag. Without arguments, matches any tag.
   * With a tag name, matches that specific tag.
   *
   * ```ts
   * conditions.isTag()          // startsWith(github.ref, 'refs/tags/')
   * conditions.isTag("v1.0.0")  // github.ref == 'refs/tags/v1.0.0'
   * ```
   */
  isTag: (tag?: string): Condition =>
    tag != null ? ref.equals(`refs/tags/${tag}`) : ref.startsWith("refs/tags/"),
  /**
   * Check if the ref is a specific branch.
   *
   * ```ts
   * conditions.isBranch("main")  // github.ref == 'refs/heads/main'
   * ```
   */
  isBranch: (branch: string): Condition => ref.equals(`refs/heads/${branch}`),
  /**
   * Check the event that triggered the workflow.
   *
   * ```ts
   * conditions.isEvent("pull_request")  // github.event_name == 'pull_request'
   * ```
   */
  isEvent: (event: string): Condition => eventName.equals(event),
  /**
   * Check if the event is a pull request.
   *
   * ```ts
   * conditions.isPr()  // github.event_name == 'pull_request'
   * ```
   */
  isPr: (): Condition => eventName.equals("pull_request"),
  /**
   * Check the repository (owner/name).
   *
   * ```ts
   * conditions.isRepository("denoland/deno")  // github.repository == 'denoland/deno'
   * ```
   */
  isRepository: (repo: string): Condition =>
    expr("github.repository").equals(repo),
  /**
   * Check if the pull request is a draft.
   *
   * ```ts
   * conditions.isDraftPr()  // github.event.pull_request.draft == true
   * ```
   */
  isDraftPr: (): Condition =>
    expr("github.event.pull_request.draft").equals(true),
  /**
   * Check if the pull request has a specific label.
   *
   * ```ts
   * conditions.hasPrLabel("ci-full")  // contains(github.event.pull_request.labels.*.name, 'ci-full')
   * ```
   */
  hasPrLabel: (label: string): Condition =>
    expr("github.event.pull_request.labels.*.name").contains(label),
  /**
   * Check the runner operating system.
   *
   * ```ts
   * conditions.isRunnerOs("Linux")    // runner.os == 'Linux'
   * conditions.isRunnerOs("macOS")    // runner.os == 'macOS'
   * conditions.isRunnerOs("Windows")  // runner.os == 'Windows'
   * ```
   */
  isRunnerOs: (os: "Linux" | "macOS" | "Windows"): Condition =>
    expr("runner.os").equals(os),
  /**
   * Check the runner architecture.
   *
   * ```ts
   * conditions.isRunnerArch("X86")    // runner.arch == 'X86'
   * conditions.isRunnerArch("X64")    // runner.arch == 'X64'
   * conditions.isRunnerArch("ARM")    // runner.arch == 'ARM'
   * conditions.isRunnerArch("ARM64")  // runner.arch == 'ARM64'
   * ```
   */
  isRunnerArch: (arch: "X86" | "X64" | "ARM" | "ARM64"): Condition =>
    expr("runner.arch").equals(arch),
} as const;

// --- helpers ---

/** Checks if a condition-like value always evaluates to true. */
export function isAlwaysTrue(
  c: Condition | ExpressionValue | string,
): boolean {
  if (c instanceof Condition) return c.isAlwaysTrue();
  if (c instanceof ExpressionValue) return c.expression === "true";
  return c === "true";
}

/** Checks if a condition-like value always evaluates to false. */
export function isAlwaysFalse(
  c: Condition | ExpressionValue | string,
): boolean {
  if (c instanceof Condition) return c.isAlwaysFalse();
  if (c instanceof ExpressionValue) return c.expression === "false";
  return c === "false";
}

const VALID_PROPERTY_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/**
 * Formats a GitHub Actions context property lookup, using dot notation when
 * `property` is a valid identifier and bracket index syntax otherwise.
 */
export function propertyAccess(target: string, property: string): string {
  return VALID_PROPERTY_IDENTIFIER.test(property)
    ? `${target}.${property}`
    : `${target}[${formatLiteral(property)}]`;
}

/**
 * Renders a value as a GitHub Actions literal. Strings are single quoted with
 * any embedded single quotes doubled, which is how they are escaped.
 */
export function formatLiteral(value: string | number | boolean): string {
  if (typeof value === "string") return `'${escapeSingleQuotes(value)}'`;
  return String(value);
}

/**
 * Renders a right-hand comparison operand: a literal is quoted, while an
 * expression is parenthesized when it contains a top-level binary operator of
 * equal or lower precedence (since GitHub Actions binary operators are
 * left-associative).
 */
function formatComparisonOperand(value: Operand, op: ComparisonOp): string {
  if (!(value instanceof ExpressionValue)) return formatLiteral(value);
  const expression = value.expression;
  return minTopLevelPrecedence(expression) <= comparisonPrecedence(op)
    ? `(${expression})`
    : expression;
}

/**
 * Renders a function argument: a literal is quoted, while an expression is
 * inserted as-is, parenthesized when it's a ternary or other logical
 * expression.
 */
function formatOperand(value: Operand): string {
  if (!(value instanceof ExpressionValue)) return formatLiteral(value);
  const expression = value.expression;
  return containsLogicalOperator(expression) ? `(${expression})` : expression;
}

/** The sources of an expression and, when it's an expression, its operand. */
function operandSources(
  left: ExpressionValue,
  right: Operand,
): ReadonlySet<ExpressionSource> {
  return right instanceof ExpressionValue
    ? sourcesFrom(left, right)
    : sourcesFrom(left);
}

/** Collects the sources of any number of expression values or conditions. */
export function sourcesFrom(
  ...values: (ExpressionValue | Condition)[]
): ReadonlySet<ExpressionSource> {
  const set = new Set<ExpressionSource>();
  for (const v of values) {
    if (v instanceof Condition) {
      for (const s of v.sources) set.add(s);
    } else {
      for (const s of v[internal.allSources]) set.add(s);
    }
  }
  return set;
}

function mergeSources(
  existing: ReadonlySet<ExpressionSource>,
  additional: ReadonlySet<ExpressionSource>,
): ReadonlySet<ExpressionSource> {
  for (const s of additional) {
    if (!existing.has(s)) return new Set([...existing, ...additional]);
  }
  return existing;
}

function escapeSingleQuotes(value: string): string {
  return value.replaceAll("'", "''");
}

/**
 * Statically compares a literal expression against a literal value. Returns
 * `undefined` when the result can't be known at generation time, either
 * because the expression isn't a literal or because the two sides have
 * different types (GitHub coerces those at runtime).
 */
function literalEquality(
  expression: string,
  value: Operand,
): boolean | undefined {
  if (value instanceof ExpressionValue) return undefined;
  const valueType = typeof value;
  if (literalTypeOf(expression) !== valueType) return undefined;
  if (typeof value === "string") {
    return literalStringEquality(unquoteStringLiteral(expression), value);
  }
  return expression === formatLiteral(value);
}

/**
 * Compares two plain strings the way GitHub does, which ignores case. Returns
 * `undefined` when the two differ only in the case of non-ASCII characters,
 * because JavaScript doesn't necessarily fold those the same way GitHub does
 * and letting GitHub decide at runtime is always correct.
 */
function literalStringEquality(a: string, b: string): boolean | undefined {
  if (toAsciiLowerCase(a) === toAsciiLowerCase(b)) return true;
  // round-trip through uppercase because pairs like Σ/ς, μ/µ, ſ/s, and ϑ/ϴ
  // match under .NET's OrdinalIgnoreCase without sharing a toLowerCase() form
  if (a.toLowerCase().toUpperCase() === b.toLowerCase().toUpperCase()) {
    return undefined;
  }
  return false;
}

function toAsciiLowerCase(value: string): string {
  let result = "";
  for (const char of value) {
    result += char >= "A" && char <= "Z" ? char.toLowerCase() : char;
  }
  return result;
}

/**
 * Returns the type of an expression that is a literal (quoted string, number,
 * or boolean), or `undefined` when it isn't one.
 */
function literalTypeOf(
  expression: string,
): "string" | "number" | "boolean" | undefined {
  if (expression === "true" || expression === "false") return "boolean";
  if (isQuotedStringLiteral(expression)) return "string";
  // `NaN` and `Infinity` round trip through Number() but aren't literals that
  // GitHub understands, so Number.isFinite excludes them here
  const parsed = Number(expression);
  if (expression.length > 0 && Number.isFinite(parsed)) {
    if (String(parsed) === expression) return "number";
  }
  return undefined;
}

/** unescapes a quoted string literal back to the plain text it represents */
function unquoteStringLiteral(expression: string): string {
  return expression.slice(1, -1).replaceAll("''", "'");
}

/** checks that an expression is a single quoted string and nothing more */
function isQuotedStringLiteral(expression: string): boolean {
  if (expression.length < 2) return false;
  if (!expression.startsWith("'") || !expression.endsWith("'")) return false;
  // every quote between the outer quotes must be part of a doubled escape,
  // otherwise the string ends early and more expression follows it
  for (let i = 1; i < expression.length - 1; i++) {
    if (expression[i] !== "'") continue;
    if (i + 1 >= expression.length - 1 || expression[i + 1] !== "'") {
      return false;
    }
    i++;
  }
  return true;
}

/** checks if a rendered expression contains `&&` or `||` */
function containsLogicalOperator(expression: string): boolean {
  return expression.includes("&&") || expression.includes("||");
}

function comparisonPrecedence(op: ComparisonOp): number {
  return op === "==" || op === "!=" ? 3 : 4;
}

/**
 * Returns the lowest precedence among top-level binary operators in a rendered
 * expression (outside single-quoted string literals, parentheses, and index
 * brackets): `||` (1), `&&` (2), `==`/`!=` (3), `<`/`<=`/`>`/`>=` (4), or
 * `Infinity` when none appear at top level.
 */
function minTopLevelPrecedence(expression: string): number {
  let depth = 0;
  let minPrec = Infinity;
  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    if (ch === "'") {
      i++;
      while (i < expression.length) {
        if (expression[i] === "'") {
          if (expression[i + 1] === "'") {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "(" || ch === "[") {
      depth++;
      continue;
    }
    if (ch === ")" || ch === "]") {
      if (depth > 0) depth--;
      continue;
    }
    if (depth > 0) continue;
    const next = expression[i + 1];
    if (ch === "|" && next === "|") {
      return 1;
    }
    if (ch === "&" && next === "&") {
      if (2 < minPrec) minPrec = 2;
      i++;
      continue;
    }
    if ((ch === "=" || ch === "!") && next === "=") {
      if (3 < minPrec) minPrec = 3;
      i++;
      continue;
    }
    if (ch === "<" || ch === ">") {
      if (4 < minPrec) minPrec = 4;
      if (next === "=") i++;
    }
  }
  return minPrec;
}

/**
 * Checks if a rendered expression contains any binary operator, all of which
 * bind less tightly than a unary `!`.
 */
function containsBinaryOperator(expression: string): boolean {
  if (containsLogicalOperator(expression)) return true;
  return expression.includes("==") || expression.includes("!=") ||
    expression.includes("<") || expression.includes(">");
}

/**
 * Checks whether a condition calls any GitHub Actions status check function
 * (`always()`, `success()`, `failure()`, `cancelled()`). In GitHub Actions,
 * omitting all status check functions causes the runner to implicitly wrap
 * the condition in `success() && (...)`, so simplifications must keep at
 * least one status check call whenever one was present.
 */
export function containsStatusCheck(condition: Condition): boolean {
  const withoutStrings = condition.toExpression().replace(
    /'(?:''|[^'])*'/g,
    "''",
  );
  return /(?:^|[^A-Za-z0-9_.-])(?:always|success|failure|cancelled)\s*\(/i.test(
    withoutStrings,
  );
}

/**
 * Combines conditions with `||` in a single pass so absorption and status-check
 * preservation see all branches together without order-dependent prefix drops.
 */
export function orConditions(conditions: readonly Condition[]): Condition {
  const nonFalse = conditions.filter((c) => !c.isAlwaysFalse());
  const active = nonFalse.length > 0 ? nonFalse : [conditions[0]];
  if (active.length === 1) return active[0];
  if (active.some((c) => c.isAlwaysTrue())) {
    if (active.some(containsStatusCheck)) {
      return new FunctionCallCondition("always", [], EMPTY_SOURCES);
    }
    return new RawCondition("true", EMPTY_SOURCES);
  }
  return deduplicatedLogical("||", active);
}

/**
 * Builds a logical condition (&&/||), deduplicating terms across all operands.
 * For example, `(A && B).and(B && C)` produces `A && B && C` instead of
 * `A && B && B && C`.
 */
function deduplicatedLogical(
  op: "&&" | "||",
  operands: readonly Condition[],
): Condition {
  const operandTerms = operands.map((operand) =>
    op === "&&" ? operand[internal.flattenAnd]() : operand[internal.flattenOr]()
  );
  const operandWrappers = operands.map((operand) =>
    wrapperSourcesOf(operand, op)
  );

  const termIndexByExpr = new Map<string, number>();
  const allTerms: Condition[] = [];
  const fromOperandWithWrapper: boolean[] = [];
  let uniqueCountAfterFirst = 0;
  for (let k = 0; k < operandTerms.length; k++) {
    const hasWrapper = operandWrappers[k].size > 0;
    for (const term of operandTerms[k]) {
      const expr = term.toExpression();
      const existing = termIndexByExpr.get(expr);
      if (existing !== undefined) {
        allTerms[existing] = mergeDuplicateSources(allTerms[existing], term);
        if (hasWrapper) fromOperandWithWrapper[existing] = true;
      } else {
        termIndexByExpr.set(expr, allTerms.length);
        allTerms.push(term);
        fromOperandWithWrapper.push(hasWrapper);
        if (k > 0) uniqueCountAfterFirst++;
      }
    }
  }

  // absorption: for &&, drop any OR compound whose child appears as a
  // non-absorbed sibling term (e.g. (A || B) && B → B). Symmetrically for ||.
  // Skip absorbing a term when wrapper-only sources on that term or its
  // enclosing operand cannot be attributed between surviving and dropped
  // children.
  const oppOp: "&&" | "||" = op === "&&" ? "||" : "&&";
  const childLists = allTerms.map((term) =>
    op === "&&" ? term[internal.flattenOr]() : term[internal.flattenAnd]()
  );
  const isAbsorbed = childLists.map((children, i) =>
    children.length > 1 &&
    children.some((c) => termIndexByExpr.has(c.toExpression())) &&
    !hasWrapperOnlySources(allTerms[i], oppOp) &&
    !fromOperandWithWrapper[i]
  );
  // iterate to a fixed point so a term is only absorbed when at least one
  // matching sibling survives rather than also being absorbed in the same pass,
  // and every child with nested wrapper-only sources matches a surviving sibling
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < allTerms.length; i++) {
      if (!isAbsorbed[i]) continue;
      const hasSurvivingMatch = childLists[i].some((c) => {
        const idx = termIndexByExpr.get(c.toExpression());
        return idx !== undefined && !isAbsorbed[idx];
      });
      const dropsNestedWrapper = childLists[i].some((c) => {
        if (!hasAnyWrapperOnlySources(c)) return false;
        const idx = termIndexByExpr.get(c.toExpression());
        return idx === undefined || isAbsorbed[idx];
      });
      if (!hasSurvivingMatch || dropsNestedWrapper) {
        isAbsorbed[i] = false;
        changed = true;
      }
    }
  }
  const survivingHasStatusCheck = allTerms.some(
    (term, i) => !isAbsorbed[i] && containsStatusCheck(term),
  );
  const kept = allTerms.map(
    (term, i) =>
      !isAbsorbed[i] ||
      (!survivingHasStatusCheck && containsStatusCheck(term)),
  );
  const restoredStatusIndices: number[] = [];
  if (!survivingHasStatusCheck) {
    for (let i = 0; i < allTerms.length; i++) {
      if (isAbsorbed[i] && containsStatusCheck(allTerms[i])) {
        restoredStatusIndices.push(i);
      }
    }
    if (restoredStatusIndices.length > 1) {
      // when restoring status-check compounds, drop any restored compound
      // covered by a narrower-child-set restored status-check compound
      const restoredChildSets = new Map<number, Set<string>>();
      for (const idx of restoredStatusIndices) {
        restoredChildSets.set(
          idx,
          new Set(childLists[idx].map((c) => c.toExpression())),
        );
      }
      for (const j of restoredStatusIndices) {
        const jSet = restoredChildSets.get(j)!;
        for (const i of restoredStatusIndices) {
          if (i === j) continue;
          const iSet = restoredChildSets.get(i)!;
          if (
            (iSet.size < jSet.size || (iSet.size === jSet.size && i < j)) &&
            isExprSubset(iSet, jSet)
          ) {
            kept[j] = false;
            break;
          }
        }
      }
    }
  }
  const hasAnyKept = kept.some(Boolean);
  if (hasAnyKept && kept.some((k) => !k)) {
    // if an absorbed compound contains children matching a surviving sibling
    // (single term, subset compound, or nested opposite-op cover), carry those
    // matching child sources onto the surviving terms
    const childSets = childLists.map((children) =>
      new Set(children.map((c) => c.toExpression()))
    );
    const donorGroups: {
      terms: ReadonlySet<string>;
      donors: readonly Condition[];
    }[] = [];
    for (let i = 0; i < allTerms.length; i++) {
      if (kept[i]) continue;
      donorGroups.push({ terms: childSets[i], donors: [allTerms[i]] });
      for (
        const branch of expandCompoundDonorBranches(allTerms[i], oppOp, 64)
      ) {
        donorGroups.push({
          terms: new Set(branch.map((d) => d.toExpression())),
          donors: branch,
        });
      }
    }

    // run exact subset and whole-compound matches first so parenthesization
    // stays invariant across all matching donors before nested upgrades descend
    for (let coverIdx = 0; coverIdx < allTerms.length; coverIdx++) {
      if (!kept[coverIdx]) continue;
      const coverExpr = allTerms[coverIdx].toExpression();
      const matchingDonors: Condition[] = [];
      for (const group of donorGroups) {
        if (
          isExprSubset(childSets[coverIdx], group.terms) ||
          group.terms.has(coverExpr)
        ) {
          matchingDonors.push(...group.donors);
        }
      }
      if (matchingDonors.length > 0) {
        allTerms[coverIdx] = mergeMatchingChildSources(
          allTerms[coverIdx],
          matchingDonors,
          oppOp,
        );
      }
    }

    // propagate matching sources onto each surviving cover independently to a
    // fixed point via nested opposite-op implication (e.g. `chk && (y || w)`
    // covering `x && chk && y` in `||`, or `chk || (y && w)` covering
    // `x || chk || y` in `&&`)
    for (let coverIdx = 0; coverIdx < allTerms.length; coverIdx++) {
      if (!kept[coverIdx]) continue;
      while (true) {
        const matchingDonors: Condition[] = [];
        for (const group of donorGroups) {
          if (
            compoundCovers(allTerms[coverIdx], group.terms, oppOp, {
              remaining: 64,
            })
          ) {
            matchingDonors.push(...group.donors);
          }
        }
        if (matchingDonors.length === 0) break;
        const updated = mergeMatchingDisjunctiveChildSources(
          allTerms[coverIdx],
          matchingDonors,
          oppOp,
        );
        if (updated === allTerms[coverIdx]) break;
        allTerms[coverIdx] = updated;
      }
    }

    const absorbedTerms = allTerms.filter((_, i) => !kept[i]);
    const subtreeDonors = collectDonorSubtrees(absorbedTerms);
    if (subtreeDonors.size > 0) {
      for (let coverIdx = 0; coverIdx < allTerms.length; coverIdx++) {
        if (!kept[coverIdx]) continue;
        allTerms[coverIdx] = applyDonorSubtrees(
          allTerms[coverIdx],
          subtreeDonors,
        );
      }
    }
  }
  const terms = hasAnyKept ? allTerms.filter((_, i) => kept[i]) : allTerms;
  const absorbedAny = terms.length < allTerms.length;

  // when nothing was absorbed and every right term already appeared on the
  // left, keep the left shape while preserving any merged per-term or wrapper
  // sources
  if (
    operands.length === 2 &&
    uniqueCountAfterFirst === 0 && !absorbedAny &&
    allTerms.length === operandTerms[0].length
  ) {
    const termsUnchanged = allTerms.every((t, i) => t === operandTerms[0][i]);
    if (termsUnchanged) {
      return operandWrappers[1].size > 0
        ? operands[0][internal.withSources](operandWrappers[1])
        : operands[0];
    }
  }

  let result = terms.reduce((acc, term) =>
    new LogicalCondition(op, acc, term, sourcesFrom(acc, term))
  );
  for (let k = 0; k < operandTerms.length; k++) {
    if (operandWrappers[k].size === 0) continue;
    const operandHasAbsorbed = hasAnyKept &&
      operandTerms[k].some((t) =>
        !kept[termIndexByExpr.get(t.toExpression())!]
      );
    if (!operandHasAbsorbed) {
      result = result[internal.withSources](operandWrappers[k]);
    }
  }
  return result;
}

/**
 * Merges sources from `donor` onto `target` when both render identically,
 * preferring structured AST nodes over opaque `RawCondition`s and descending
 * into matching logical and negated children so sources stay attached to leaf
 * nodes instead of only outer wrappers.
 */
export function mergeDuplicateSources(
  target: Condition,
  donor: Condition,
): Condition {
  if (target === donor) return target;
  if (target instanceof RawCondition && !(donor instanceof RawCondition)) {
    return mergeDuplicateSources(donor, target);
  }
  if (
    target instanceof LogicalCondition &&
    donor instanceof LogicalCondition &&
    target.op === donor.op
  ) {
    const op = target.op;
    const targetChildren = op === "&&"
      ? target[internal.flattenAnd]()
      : target[internal.flattenOr]();
    const donorChildren = op === "&&"
      ? donor[internal.flattenAnd]()
      : donor[internal.flattenOr]();
    if (donorChildren.length > targetChildren.length) {
      return mergeDuplicateSources(donor, target);
    }
    const donorByExpr = new Map<string, Condition>();
    for (const dc of donorChildren) {
      const expr = dc.toExpression();
      const prev = donorByExpr.get(expr);
      donorByExpr.set(expr, prev ? mergeDuplicateSources(prev, dc) : dc);
    }
    const matchedDonorExprs = new Set<string>();
    let anyChanged = false;
    const mergedChildren = targetChildren.map((tc) => {
      const expr = tc.toExpression();
      const dc = donorByExpr.get(expr);
      if (!dc) return tc;
      matchedDonorExprs.add(expr);
      const updated = mergeDuplicateSources(tc, dc);
      if (updated !== tc) anyChanged = true;
      return updated;
    });
    const targetWrapper = wrapperSourcesOf(target, op);
    let extraWrapper = mergeSources(targetWrapper, wrapperSourcesOf(donor, op));
    for (const [expr, dc] of donorByExpr) {
      if (!matchedDonorExprs.has(expr) && dc.sources.size > 0) {
        extraWrapper = mergeSources(extraWrapper, dc.sources);
      }
    }
    if (anyChanged) {
      return rebuildLogical(op, mergedChildren, extraWrapper);
    }
    return extraWrapper !== targetWrapper
      ? target[internal.withSources](extraWrapper)
      : target;
  }
  if (
    target instanceof NotCondition &&
    donor instanceof NotCondition &&
    target.inner.toExpression() === donor.inner.toExpression()
  ) {
    const updatedInner = mergeDuplicateSources(target.inner, donor.inner);
    const wrapper = mergeSources(target.wrapperSources, donor.wrapperSources);
    if (
      updatedInner === target.inner &&
      wrapper === target.wrapperSources
    ) {
      return target;
    }
    const merged = mergeSources(updatedInner.sources, wrapper);
    return new NotCondition(updatedInner, merged, wrapper);
  }
  if (donor.sources.size === 0) return target;
  return target[internal.withSources](donor.sources);
}

/**
 * Merges sources of matching AND-children from an absorbed `donor` onto
 * `target` without copying sources of non-matching children that were dropped.
 */
export function mergeMatchingAndChildSources(
  target: Condition,
  donor: Condition | readonly Condition[],
): Condition {
  return mergeMatchingChildSources(target, donor, "&&");
}

/**
 * Merges sources of matching `donorOp`-children (`"&&"` or `"||"`) from an
 * absorbed `donor` (or donor array) into `target`, descending through nested
 * logical AND/OR nodes so a covering compound (e.g. `x && (untypedCheck || y)`
 * or `x || (untypedCheck && y)`) inherits typed sources from an absorbed donor
 * without copying sources of dropped terms.
 */
export function mergeMatchingDisjunctiveChildSources(
  target: Condition,
  donor: Condition | readonly Condition[],
  donorOp: "&&" | "||" = "&&",
): Condition {
  const donorByExpr = new Map<string, Condition>();
  const donorList = donor instanceof Condition ? [donor] : donor;
  for (const item of donorList) {
    const donorChildren = donorOp === "&&"
      ? item[internal.flattenAnd]()
      : item[internal.flattenOr]();
    for (const dc of donorChildren) {
      const expr = dc.toExpression();
      const prev = donorByExpr.get(expr);
      donorByExpr.set(expr, prev ? mergeDuplicateSources(prev, dc) : dc);
    }
  }
  const mergeNode = (node: Condition): Condition => {
    const exact = donorByExpr.get(node.toExpression());
    let updated = exact ? mergeDuplicateSources(node, exact) : node;
    if (updated instanceof LogicalCondition) {
      const op = updated.op;
      const children = op === "&&"
        ? updated[internal.flattenAnd]()
        : updated[internal.flattenOr]();
      let anyChanged = false;
      const mergedChildren = children.map((child) => {
        const next = mergeNode(child);
        if (next !== child) anyChanged = true;
        return next;
      });
      if (anyChanged) {
        updated = rebuildLogical(
          op,
          mergedChildren,
          wrapperSourcesOf(updated, op),
        );
      }
    }
    return updated;
  };
  return mergeNode(target);
}

/**
 * Merges sources from any sub-condition in `donor` onto matching nodes in
 * `target` (by `.toExpression()`), descending through logical and negated
 * subtrees so surviving untyped expressions inherit typed sources from
 * dropped or cancelled branches without copying sources of unrelated terms.
 */
export function mergeMatchingSubtreeSources(
  target: Condition,
  donor: Condition | readonly Condition[],
): Condition {
  const donorList = donor instanceof Condition ? [donor] : donor;
  const donorByExpr = collectDonorSubtrees(donorList);
  if (donorByExpr.size === 0) return target;
  return applyDonorSubtrees(target, donorByExpr);
}

function collectDonorSubtrees(
  donors: readonly Condition[],
): Map<string, Condition> {
  const donorByExpr = new Map<string, Condition>();
  if (donors.every((d) => d.sources.size === 0)) return donorByExpr;
  const indexNode = (node: Condition) => {
    if (
      node.sources.size > 0 ||
      node instanceof LogicalCondition ||
      node instanceof NotCondition
    ) {
      const expr = node.toExpression();
      const prev = donorByExpr.get(expr);
      donorByExpr.set(expr, prev ? mergeDuplicateSources(prev, node) : node);
    }
    if (node instanceof LogicalCondition) {
      indexNode(node.left);
      indexNode(node.right);
    } else if (node instanceof NotCondition) {
      indexNode(node.inner);
    }
  };
  for (const donor of donors) indexNode(donor);
  return donorByExpr;
}

function applyDonorSubtrees(
  target: Condition,
  donorByExpr: ReadonlyMap<string, Condition>,
): Condition {
  const logicalOwnSources = (
    node: LogicalCondition,
    exact: Condition | undefined,
  ): ReadonlySet<ExpressionSource> =>
    exact instanceof LogicalCondition && exact.op === node.op
      ? wrapperSourcesOf(exact, exact.op)
      : exact instanceof RawCondition
      ? exact.sources
      : EMPTY_SOURCES;

  const notOwnSources = (
    exact: Condition | undefined,
  ): ReadonlySet<ExpressionSource> =>
    exact instanceof NotCondition
      ? exact.wrapperSources
      : exact instanceof RawCondition
      ? exact.sources
      : EMPTY_SOURCES;

  const mergeNode = (node: Condition): Condition => {
    const exact = donorByExpr.get(node.toExpression());
    if (node instanceof RawCondition) {
      if (exact && !(exact instanceof RawCondition)) {
        // upgrade an opaque RawCondition to its structured twin only when
        // descending into it transfers at least one missing base source
        const skeleton = exact[withoutSources]();
        const seeded = node.sources.size > 0
          ? skeleton[internal.withSources](node.sources)
          : skeleton;
        const candidate = mergeNode(seeded);
        return missingBaseSources(node.sources, candidate.sources).size > 0
          ? candidate
          : node;
      }
      if (!exact) return node;
      const missing = missingBaseSources(node.sources, exact.sources);
      return missing.size > 0 ? node[internal.withSources](missing) : node;
    }
    if (node instanceof LogicalCondition) {
      const missing = missingBaseSources(
        wrapperSourcesOf(node, node.op),
        logicalOwnSources(node, exact),
      );
      const updated: LogicalCondition = missing.size > 0
        ? node[internal.withSources](missing)
        : node;
      const nextLeft = mergeNode(updated.left);
      const nextRight = mergeNode(updated.right);
      if (nextLeft !== updated.left || nextRight !== updated.right) {
        const rebuilt = new LogicalCondition(
          updated.op,
          nextLeft,
          nextRight,
          mergeSources(
            sourcesFrom(nextLeft, nextRight),
            updated.wrapperSources,
          ),
          updated.wrapperSources,
        );
        // re-check donorByExpr if an inner upgrade altered outer parenthesization
        const postExpr = rebuilt.toExpression();
        if (postExpr !== updated.toExpression()) {
          const postMissing = missingBaseSources(
            wrapperSourcesOf(rebuilt, rebuilt.op),
            logicalOwnSources(rebuilt, donorByExpr.get(postExpr)),
          );
          if (postMissing.size > 0) {
            return rebuilt[internal.withSources](postMissing);
          }
        }
        return rebuilt;
      }
      return updated;
    }
    if (node instanceof NotCondition) {
      const missing = missingBaseSources(
        node.wrapperSources,
        notOwnSources(exact),
      );
      const updated: NotCondition = missing.size > 0
        ? node[internal.withSources](missing)
        : node;
      const updatedInner = mergeNode(updated.inner);
      if (updatedInner !== updated.inner) {
        const merged = mergeSources(
          updatedInner.sources,
          updated.wrapperSources,
        );
        const rebuilt = new NotCondition(
          updatedInner,
          merged,
          updated.wrapperSources,
        );
        const postExpr = rebuilt.toExpression();
        if (postExpr !== updated.toExpression()) {
          const postMissing = missingBaseSources(
            rebuilt.wrapperSources,
            notOwnSources(donorByExpr.get(postExpr)),
          );
          if (postMissing.size > 0) {
            return rebuilt[internal.withSources](postMissing);
          }
        }
        return rebuilt;
      }
      return updated;
    }
    if (!exact) return node;
    const missing = missingBaseSources(node.sources, exact.sources);
    return missing.size > 0 ? node[internal.withSources](missing) : node;
  };
  return mergeNode(target);
}

function missingBaseSources(
  existing: ReadonlySet<ExpressionSource>,
  donor: ReadonlySet<ExpressionSource>,
): ReadonlySet<ExpressionSource> {
  if (donor.size === 0) return EMPTY_SOURCES;
  const existingBases = new Set<ExpressionSource>();
  for (const s of existing) existingBases.add(baseSourceOf(s));
  let missing: Set<ExpressionSource> | undefined;
  for (const s of donor) {
    const base = baseSourceOf(s);
    if (!existingBases.has(base)) {
      existingBases.add(base);
      (missing ??= new Set()).add(base);
    }
  }
  return missing ?? EMPTY_SOURCES;
}

function baseSourceOf(source: ExpressionSource): ExpressionSource {
  let cur = source;
  while (cur[internal.baseSource] != null && cur[internal.baseSource] !== cur) {
    cur = cur[internal.baseSource];
  }
  return cur;
}

function mergeMatchingChildSources(
  target: Condition,
  donor: Condition | readonly Condition[],
  op: "&&" | "||",
): Condition {
  const donorList = donor instanceof Condition ? [donor] : donor;
  const donorByExpr = new Map<string, Condition>();
  for (const item of donorList) {
    const donorChildren = op === "&&"
      ? item[internal.flattenAnd]()
      : item[internal.flattenOr]();
    for (const dc of donorChildren) {
      const expr = dc.toExpression();
      const prev = donorByExpr.get(expr);
      donorByExpr.set(expr, prev ? mergeDuplicateSources(prev, dc) : dc);
    }
  }
  const targetChildren = op === "&&"
    ? target[internal.flattenAnd]()
    : target[internal.flattenOr]();
  const exact = targetChildren.length > 1
    ? donorByExpr.get(target.toExpression())
    : undefined;
  const base = exact ? mergeDuplicateSources(target, exact) : target;
  let anyChanged = false;
  const mergedChildren = targetChildren.map((tc) => {
    const dc = donorByExpr.get(tc.toExpression());
    if (!dc) return tc;
    const updated = mergeDuplicateSources(tc, dc);
    if (updated !== tc) anyChanged = true;
    return updated;
  });
  if (!anyChanged) return base;
  return rebuildLogical(op, mergedChildren, wrapperSourcesOf(base, op));
}

function isExprSubset(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): boolean {
  for (const expr of a) {
    if (!b.has(expr)) return false;
  }
  return true;
}

function expandCompoundDonorBranches(
  cond: Condition,
  oppOp: "&&" | "||",
  maxBranches: number,
): Condition[][] {
  const innerOp: "&&" | "||" = oppOp === "&&" ? "||" : "&&";
  const flattenOuter = (c: Condition) =>
    oppOp === "&&" ? c[internal.flattenAnd]() : c[internal.flattenOr]();
  const flattenInner = (c: Condition) =>
    innerOp === "||" ? c[internal.flattenOr]() : c[internal.flattenAnd]();

  const outerTerms = flattenOuter(cond);
  if (!outerTerms.some((c) => flattenInner(c).length > 1)) return [];
  let acc: Condition[][] = [[]];
  for (const term of outerTerms) {
    const innerBranches = flattenInner(term);
    if (
      innerBranches.length <= 1 ||
      hasWrapperOnlySources(term, innerOp) ||
      innerBranches.some((b) => hasWrapperOnlySources(b, oppOp))
    ) {
      for (const prefix of acc) prefix.push(term);
      continue;
    }
    if (acc.length * innerBranches.length > maxBranches) {
      for (const prefix of acc) prefix.push(term);
      continue;
    }
    const next: Condition[][] = [];
    let remaining = acc.length * innerBranches.length;
    for (const prefix of acc) {
      for (const branch of innerBranches) {
        remaining--;
        const subExpanded = expandCompoundDonorBranches(
          branch,
          oppOp,
          Math.max(1, maxBranches - next.length - remaining),
        );
        if (
          subExpanded.length > 0 &&
          next.length + subExpanded.length + remaining <= maxBranches
        ) {
          for (const sub of subExpanded) next.push([...prefix, ...sub]);
        } else {
          next.push([...prefix, ...flattenOuter(branch)]);
        }
      }
    }
    acc = next;
  }
  return acc.length > 1 ? acc : [];
}

function compoundCovers(
  cover: Condition,
  donorTerms: ReadonlySet<string>,
  oppOp: "&&" | "||",
  budget: { remaining: number },
): boolean {
  if (donorTerms.has(cover.toExpression())) return true;
  const children = oppOp === "&&"
    ? cover[internal.flattenAnd]()
    : cover[internal.flattenOr]();
  for (const child of children) {
    if (donorTerms.has(child.toExpression())) continue;
    const nested = oppOp === "&&"
      ? child[internal.flattenOr]()
      : child[internal.flattenAnd]();
    if (nested.length <= 1 || budget.remaining <= 0) return false;
    budget.remaining--;
    if (
      !nested.some((branch) =>
        compoundCovers(branch, donorTerms, oppOp, budget)
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Collects explicit unattributed wrapper sources attached at the `op`-level of
 * `condition` (across flattened same-`op` logical nodes).
 */
export function wrapperSourcesOf(
  condition: Condition,
  op: "&&" | "||",
): ReadonlySet<ExpressionSource> {
  if (!(condition instanceof LogicalCondition) || condition.op !== op) {
    return EMPTY_SOURCES;
  }
  return collectLogicalWrapperSources(condition, op);
}

/**
 * Checks whether `condition` carries any unattributed wrapper sources at its
 * `op`-level.
 */
export function hasWrapperOnlySources(
  condition: Condition,
  op: "&&" | "||",
): boolean {
  return wrapperSourcesOf(condition, op).size > 0;
}

/**
 * Checks whether `condition` or any nested `LogicalCondition` / `NotCondition`
 * carries explicit unattributed wrapper sources.
 */
export function hasAnyWrapperOnlySources(condition: Condition): boolean {
  if (condition instanceof LogicalCondition) {
    return condition.wrapperSources.size > 0 ||
      hasAnyWrapperOnlySources(condition.left) ||
      hasAnyWrapperOnlySources(condition.right);
  }
  if (condition instanceof NotCondition) {
    return condition.wrapperSources.size > 0 ||
      hasAnyWrapperOnlySources(condition.inner);
  }
  return false;
}

function collectLogicalWrapperSources(
  condition: LogicalCondition,
  op: "&&" | "||",
): ReadonlySet<ExpressionSource> {
  const leftW = condition.left instanceof LogicalCondition &&
      condition.left.op === op
    ? collectLogicalWrapperSources(condition.left, op)
    : EMPTY_SOURCES;
  const rightW = condition.right instanceof LogicalCondition &&
      condition.right.op === op
    ? collectLogicalWrapperSources(condition.right, op)
    : EMPTY_SOURCES;
  return mergeSources(
    mergeSources(condition.wrapperSources, leftW),
    rightW,
  );
}

function rebuildLogical(
  op: "&&" | "||",
  children: Condition[],
  extraSources?: ReadonlySet<ExpressionSource>,
): Condition {
  let rebuilt = children[0];
  for (let i = 1; i < children.length; i++) {
    rebuilt = new LogicalCondition(
      op,
      rebuilt,
      children[i],
      sourcesFrom(rebuilt, children[i]),
    );
  }
  return extraSources != null && extraSources.size > 0
    ? rebuilt[internal.withSources](extraSources)
    : rebuilt;
}

// --- ternary expression builders ---

/**
 * Intermediate builder after `.then(value)`. Call `.else()` to produce the
 * final `ExpressionValue`, or `.elseIf()` to add another branch.
 */
export class ThenBuilder {
  readonly #branches: TernaryBranch[];
  readonly #sources: Set<ExpressionSource>;

  constructor(
    branches: { condition: Condition; value: TernaryValue }[],
    sources: ReadonlySet<ExpressionSource>,
  ) {
    this.#branches = branches;
    this.#sources = collectTernarySources(branches);
    for (const s of sources) this.#sources.add(s);
  }

  /** Add another conditional branch. */
  elseIf(condition: Condition): ElseIfBuilder {
    return new ElseIfBuilder(this.#branches, this.#sources, condition);
  }

  /**
   * Finalize the ternary with a default value.
   *
   * ```ts
   * os.equals("linux").then("ubuntu-latest").else("macos-latest")
   * // => matrix.os == 'linux' && 'ubuntu-latest' || 'macos-latest'
   * ```
   */
  else(value: TernaryValue): ExpressionValue {
    const sources = new Set(this.#sources);
    if (value instanceof ExpressionValue) {
      for (const s of value[internal.allSources]) sources.add(s);
    }

    const parts: string[] = [];
    for (const { condition, value: val } of this.#branches) {
      const condExpr = needsParensForTernary(condition)
        ? `(${condition.toExpression()})`
        : condition.toExpression();
      parts.push(`${condExpr} && ${formatTernaryValue(val)}`);
    }
    parts.push(formatTernaryValue(value));

    return new ExpressionValue(parts.join(" || "), sources);
  }
}

/**
 * Intermediate builder after `.elseIf(condition)`. Call `.then()` to provide
 * the value for this branch.
 */
export class ElseIfBuilder {
  readonly #branches: TernaryBranch[];
  readonly #sources: Set<ExpressionSource>;
  readonly #condition: Condition;

  constructor(
    branches: { condition: Condition; value: TernaryValue }[],
    sources: ReadonlySet<ExpressionSource>,
    condition: Condition,
  ) {
    this.#branches = branches;
    // copy so that adding this branch's sources doesn't leak back into the
    // builder this was created from
    this.#sources = new Set(sources);
    for (const s of condition.sources) this.#sources.add(s);
    this.#condition = condition;
  }

  /**
   * Provide the value for this branch. Throws when the value is a falsy
   * literal, which the encoding can't represent.
   */
  then(value: TernaryValue): ThenBuilder {
    assertTruthyTernaryValue(value);
    return new ThenBuilder(
      [...this.#branches, { condition: this.#condition, value }],
      this.#sources,
    );
  }
}

interface TernaryBranch {
  condition: Condition;
  value: TernaryValue;
}

function collectTernarySources(
  branches: TernaryBranch[],
): Set<ExpressionSource> {
  const set = new Set<ExpressionSource>();
  for (const { condition, value } of branches) {
    for (const s of condition.sources) set.add(s);
    if (value instanceof ExpressionValue) {
      for (const s of value[internal.allSources]) set.add(s);
    }
  }
  return set;
}

/**
 * A ternary renders as `cond && value || fallback`, which only works when the
 * value is truthy: GitHub's `&&` yields its falsy operand, so a falsy value
 * makes the whole expression fall through to the fallback no matter what the
 * condition says. Dynamic values can't be checked, but literals can.
 */
function assertTruthyTernaryValue(value: TernaryValue): void {
  if (!isStaticallyFalsy(value)) return;
  throw new Error(
    `A ternary value must not be falsy, but got ${
      formatTernaryValue(value)
    }. ` +
      "GitHub evaluates `condition && value || fallback`, so a falsy value " +
      "always falls through to the fallback.",
  );
}

function isStaticallyFalsy(value: TernaryValue): boolean {
  if (value instanceof ExpressionValue) {
    const trimmed = value.expression.trim();
    return (
      trimmed === "''" ||
      trimmed === "false" ||
      trimmed === "null" ||
      trimmed === "NaN" ||
      (trimmed.length > 0 && Number(trimmed) === 0)
    );
  }
  return value === false || value === 0 || value === "" || Number.isNaN(value);
}

// whether a condition needs parentheses when used as `cond && value`
function needsParensForTernary(condition: Condition): boolean {
  if (condition instanceof LogicalCondition && condition.op === "||") {
    return true;
  }
  if (condition instanceof RawCondition) {
    return condition.toExpression().includes("||");
  }
  return false;
}

function formatTernaryValue(value: TernaryValue): string {
  if (!(value instanceof ExpressionValue)) return formatLiteral(value);
  // a value that is itself a ternary (or any other logical expression) has to
  // be parenthesized so it doesn't merge into the surrounding `&&`/`||` chain
  return containsLogicalOperator(value.expression)
    ? `(${value.expression})`
    : value.expression;
}

// --- string concatenation ---

/** a part of a concatenation: plain string, number, or expression */
export type ConcatPart = string | number | ExpressionValue;

/**
 * Concatenates strings, numbers, and expressions into a single value.
 * Expression parts are wrapped in `${{ }}` when serialized for YAML,
 * and use the `format()` function when used inside expression contexts.
 *
 * ```ts
 * const name = concat("build-", expr("matrix.os"));
 * name.toString()  // => "build-${{ matrix.os }}"
 * name.expression  // => "format('build-{0}', matrix.os)"
 *
 * const full = concat("build-", expr("matrix.os"), "-", expr("matrix.arch"));
 * full.toString()  // => "build-${{ matrix.os }}-${{ matrix.arch }}"
 * ```
 */
export function concat(...parts: ConcatPart[]): ExpressionValue {
  if (parts.length === 0) {
    return new InlineValue("");
  }
  if (parts.length === 1) {
    const p = parts[0];
    if (p instanceof ExpressionValue) return p;
    // concatenation produces a string, so a lone number renders as one too,
    // matching what the multi-part path below does
    return new InlineValue(String(p));
  }

  // flatten nested ConcatValues, inline literals, and convert numbers to strings
  const flat: (string | ExpressionValue)[] = [];
  for (const part of parts) {
    if (part instanceof ConcatValue) {
      flat.push(...part[internal.concatParts]);
    } else if (part instanceof InlineValue) {
      flat.push(part.toString());
    } else if (typeof part === "number") {
      flat.push(String(part));
    } else {
      flat.push(part);
    }
  }

  // merge adjacent string parts
  const merged: (string | ExpressionValue)[] = [];
  for (const part of flat) {
    const last = merged.length > 0 ? merged[merged.length - 1] : undefined;
    if (typeof part === "string" && typeof last === "string") {
      merged[merged.length - 1] = last + part;
    } else {
      merged.push(part);
    }
  }

  // degenerate cases after merging
  if (merged.length === 1) {
    const p = merged[0];
    if (typeof p === "string") return new InlineValue(p);
    return p;
  }

  // collect sources from all expression parts
  const sources = new Set<ExpressionSource>();
  for (const part of merged) {
    if (part instanceof ExpressionValue) {
      for (const s of part[internal.allSources]) sources.add(s);
    }
  }

  // build format() expression for use inside ${{ }} contexts
  const templateParts: string[] = [];
  const args: string[] = [];
  let argIndex = 0;
  for (const part of merged) {
    if (part instanceof ExpressionValue) {
      templateParts.push(`{${argIndex++}}`);
      args.push(part.expression);
    } else {
      // escape single quotes and braces for GitHub Actions format()
      templateParts.push(
        escapeSingleQuotes(part).replaceAll("{", "{{").replaceAll("}", "}}"),
      );
    }
  }
  const formatExpr = `format('${templateParts.join("")}', ${args.join(", ")})`;

  return new ConcatValue(formatExpr, merged, sources);
}

class ConcatValue extends ExpressionValue {
  readonly #parts: readonly (string | ExpressionValue)[];

  constructor(
    formatExpr: string,
    parts: (string | ExpressionValue)[],
    sources: ReadonlySet<ExpressionSource>,
  ) {
    super(formatExpr, sources);
    this.#parts = Object.freeze([...parts]);
  }

  /** the individual parts of this concatenation (for flattening nested concats) */
  get [internal.concatParts](): readonly (
    | string
    | ExpressionValue
  )[] {
    return this.#parts;
  }

  override toString(): string {
    return this.#parts
      .map((p) => (p instanceof ExpressionValue ? p.toString() : p))
      .join("");
  }
}

// --- JSON functions ---

/**
 * Parses a JSON string into an object/value. Wraps in `fromJSON()` in GitHub
 * Actions expression contexts.
 *
 * ```ts
 * const matrix = fromJSON(expr("needs.setup.outputs.matrix"));
 * matrix.toString()  // => "${{ fromJSON(needs.setup.outputs.matrix) }}"
 * ```
 */
export function fromJSON(value: string | ExpressionValue): ExpressionValue {
  if (typeof value === "string") {
    return new ExpressionValue(`fromJSON(${formatLiteral(value)})`);
  }
  const sources = new Set<ExpressionSource>();
  for (const s of value[internal.allSources]) sources.add(s);
  return new ExpressionValue(`fromJSON(${value.expression})`, sources);
}

/**
 * Serializes a value to JSON. Wraps in `toJSON()` in GitHub Actions expression
 * contexts.
 *
 * ```ts
 * const json = toJSON(expr("github.event"));
 * json.toString()  // => "${{ toJSON(github.event) }}"
 * ```
 */
export function toJSON(value: ExpressionValue): ExpressionValue {
  const sources = new Set<ExpressionSource>();
  for (const s of value[internal.allSources]) sources.add(s);
  return new ExpressionValue(`toJSON(${value.expression})`, sources);
}

// --- hashFiles ---

/** Computes a hash of files matching the given glob patterns. */
export function hashFiles(
  ...patterns: (string | ExpressionValue)[]
): ExpressionValue {
  if (patterns.length === 0) {
    throw new Error("hashFiles requires at least one pattern.");
  }
  const sources = new Set<ExpressionSource>();
  const args: string[] = [];
  for (const p of patterns) {
    if (p instanceof ExpressionValue) {
      for (const s of p[internal.allSources]) sources.add(s);
      args.push(p.expression);
    } else {
      args.push(formatLiteral(p));
    }
  }
  return new ExpressionValue(
    `hashFiles(${args.join(", ")})`,
    sources.size > 0 ? sources : undefined,
  );
}

// --- join ---

/**
 * Joins an array expression with an optional separator. Wraps in `join()` in
 * GitHub Actions expression contexts.
 *
 * ```ts
 * const labels = join(expr("github.event.pull_request.labels.*.name"), ", ");
 * labels.toString()  // => "${{ join(github.event.pull_request.labels.*.name, ', ') }}"
 * ```
 */
export function join(
  value: ExpressionValue,
  separator?: string,
): ExpressionValue {
  const sources = new Set<ExpressionSource>();
  for (const s of value[internal.allSources]) sources.add(s);
  const args = separator != null
    ? `${value.expression}, ${formatLiteral(separator)}`
    : value.expression;
  return new ExpressionValue(
    `join(${args})`,
    sources.size > 0 ? sources : undefined,
  );
}

// --- inline value (serializes as plain value, not ${{ }}) ---

/** Creates an ExpressionValue or Condition from a literal value. */
export function literal(value: boolean): Condition;
export function literal(value: string | number): ExpressionValue;
export function literal(
  value: string | number | boolean,
): ExpressionValue | Condition;
export function literal(
  value: string | number | boolean,
): ExpressionValue | Condition {
  if (typeof value === "boolean") {
    return new RawCondition(String(value), EMPTY_SOURCES);
  }
  return new InlineValue(value);
}

class InlineValue extends ExpressionValue {
  readonly #plainValue: string;

  constructor(value: string | number) {
    super(formatLiteral(value));
    this.#plainValue = String(value);
  }

  override toString(): string {
    return this.#plainValue;
  }
}

// --- defineExprObj: lift plain values into expression/condition types ---

/** Maps a property type to Condition (for booleans/conditions) or ExpressionValue (for values). */
export type ExprOf<T> = T extends boolean | Condition ? Condition
  : boolean extends T ? Condition | ExpressionValue
  : Condition extends T ? Condition | ExpressionValue
  : ExpressionValue;

/** Maps all properties of an object to their expression/condition form. */
export type ExprMap<T extends Record<string, unknown>> = {
  readonly [K in keyof T & string]: ExprOf<T[K]>;
};

/** The implementation of `expr.defineObj`. */
export function defineExprObj<const T extends Record<string, unknown>>(
  obj: T,
): ExprMap<T> {
  const result: Record<string, Condition | ExpressionValue> = {};
  for (const [key, value] of Object.entries(obj)) {
    let lifted: Condition | ExpressionValue;
    if (value instanceof Condition) {
      lifted = value;
    } else if (value instanceof ExpressionValue) {
      lifted = value;
    } else if (typeof value === "boolean") {
      lifted = new RawCondition(String(value), EMPTY_SOURCES);
    } else if (typeof value === "string") {
      lifted = new InlineValue(value);
    } else if (typeof value === "number") {
      lifted = new InlineValue(value);
    } else {
      throw new Error(`Unsupported value type for key "${key}"`);
    }
    Object.defineProperty(result, key, {
      value: lifted,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return result as ExprMap<T>;
}
