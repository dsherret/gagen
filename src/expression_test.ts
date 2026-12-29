import * as internal from "./internal.ts";
import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import {
  ComparisonCondition,
  concat,
  Condition,
  conditions,
  expr,
  type ExpressionSource,
  ExpressionValue,
  type ExprOf,
  formatLiteral,
  fromJSON,
  FunctionCallCondition,
  hashFiles,
  isAlwaysFalse,
  isAlwaysTrue,
  join,
  literal,
  mergeDuplicateSources,
  mergeMatchingDisjunctiveChildSources,
  mergeMatchingSubtreeSources,
  orConditions,
  RawCondition,
  sourcesFrom,
  toJSON,
} from "./expression.ts";

// --- helpers for constructing conditions directly ---

function cmp(
  expr: string,
  value: string,
  sources: ExpressionSource[] = [],
) {
  return new ComparisonCondition(
    expr,
    "==",
    value,
    new Set(sources),
  );
}

function neq(
  expr: string,
  value: string,
  sources: ExpressionSource[] = [],
) {
  return new ComparisonCondition(
    expr,
    "!=",
    value,
    new Set(sources),
  );
}

function fn(
  name: string,
  args: string[],
  sources: ExpressionSource[] = [],
) {
  return new FunctionCallCondition(name, args, new Set(sources));
}

// --- ExpressionValue ---

Deno.test("ExpressionValue toString wraps in ${{ }}", () => {
  const v = new ExpressionValue("github.ref");
  assertEquals(v.toString(), "${{ github.ref }}");
});

Deno.test("ExpressionValue expression getter returns raw text", () => {
  const v = new ExpressionValue("matrix.os");
  assertEquals(v.expression, "matrix.os");
});

Deno.test("ExpressionValue equals with string", () => {
  const v = new ExpressionValue("matrix.os");
  const c = v.equals("linux");
  assertEquals(c.toExpression(), "matrix.os == 'linux'");
  assertEquals(c.toString(), "${{ matrix.os == 'linux' }}");
});

Deno.test("ExpressionValue notEquals with string", () => {
  const v = new ExpressionValue("matrix.profile");
  assertEquals(
    v.notEquals("debug").toExpression(),
    "matrix.profile != 'debug'",
  );
});

Deno.test("ExpressionValue equals with number", () => {
  const v = new ExpressionValue("matrix.count");
  assertEquals(v.equals(3).toExpression(), "matrix.count == 3");
});

Deno.test("ExpressionValue equals with boolean", () => {
  const v = new ExpressionValue("matrix.use_sysroot");
  assertEquals(v.equals(true).toExpression(), "matrix.use_sysroot == true");
});

Deno.test("ExpressionValue startsWith produces function call", () => {
  const v = new ExpressionValue("github.ref");
  assertEquals(
    v.startsWith("refs/tags/").toExpression(),
    "startsWith(github.ref, 'refs/tags/')",
  );
});

Deno.test("ExpressionValue contains produces function call", () => {
  const v = new ExpressionValue("github.event.pull_request.labels");
  assertEquals(
    v.contains("ci-full").toExpression(),
    "contains(github.event.pull_request.labels, 'ci-full')",
  );
});

Deno.test("ExpressionValue chaining startsWith().not()", () => {
  const v = new ExpressionValue("github.ref");
  assertEquals(
    v.startsWith("refs/tags/").not().toExpression(),
    "!startsWith(github.ref, 'refs/tags/')",
  );
});

Deno.test("ExpressionValue chaining or().and() from values", () => {
  const os = new ExpressionValue("matrix.os");
  const profile = new ExpressionValue("matrix.profile");
  const c = os.equals("linux").or(os.equals("macos")).and(
    profile.equals("release"),
  );
  assertEquals(
    c.toExpression(),
    "(matrix.os == 'linux' || matrix.os == 'macos') && matrix.profile == 'release'",
  );
});

// --- ExpressionValue source tracking ---

Deno.test("ExpressionValue no source by default", () => {
  const v = new ExpressionValue("github.ref");
  assertEquals(v.equals("main").sources.size, 0);
});

Deno.test("ExpressionValue source flows into equals", () => {
  const src = { id: "step_1" };
  const v = new ExpressionValue("steps.check.outputs.result", src);
  assertEquals([...v[internal.allSources]], [src]);
  const c = v.equals("success");
  assertEquals(c.sources.size, 1);
  assertEquals(c.sources.has(src), true);
});

Deno.test("ExpressionValue source flows into notEquals", () => {
  const src = { id: "step_1" };
  const v = new ExpressionValue("steps.check.outputs.result", src);
  assertEquals(v.notEquals("fail").sources.has(src), true);
});

Deno.test("ExpressionValue equals another expression", () => {
  const before = new ExpressionValue("steps.before.outputs.hash");
  const after = new ExpressionValue("steps.after.outputs.hash");
  assertEquals(
    after.equals(before).toExpression(),
    "steps.after.outputs.hash == steps.before.outputs.hash",
  );
  assertEquals(
    after.notEquals(before).toExpression(),
    "steps.after.outputs.hash != steps.before.outputs.hash",
  );
  assertEquals(
    after.notEquals(before).not().toExpression(),
    "steps.after.outputs.hash == steps.before.outputs.hash",
  );
});

Deno.test("ExpressionValue compared to a ternary parenthesizes it", () => {
  const os = new ExpressionValue("matrix.os");
  const runner = os.equals("linux").then("ubuntu").else("macos");
  const c = new ExpressionValue("inputs.runner").equals(runner);
  assertEquals(
    c.toExpression(),
    "inputs.runner == (matrix.os == 'linux' && 'ubuntu' || 'macos')",
  );
  assertEquals(
    c.not().toExpression(),
    "inputs.runner != (matrix.os == 'linux' && 'ubuntu' || 'macos')",
  );
  assertEquals(c.not().not().toExpression(), c.toExpression());
  const s = { id: "s1" };
  assertEquals(
    c[internal.withSources](new Set([s])).toExpression(),
    c.toExpression(),
  );
});

Deno.test("ComparisonCondition with logical operators in string literal preserves formatting across not and withSources", () => {
  const c = new ExpressionValue("steps.x.outputs.cmd").equals("a && b");
  assertEquals(c.toExpression(), "steps.x.outputs.cmd == 'a && b'");
  assertEquals(c.not().toExpression(), "steps.x.outputs.cmd != 'a && b'");
  assertEquals(c.not().not().toExpression(), c.toExpression());
  const s = { id: "s1" };
  assertEquals(
    c[internal.withSources](new Set([s])).toExpression(),
    c.toExpression(),
  );
});

Deno.test("ComparisonCondition parenthesizes operands with top-level comparison operators", () => {
  // left-associativity and relative precedence of ==, !=, <, <=, >, >=
  assertEquals(
    expr("a").equals(expr("b == c")).toExpression(),
    "a == (b == c)",
  );
  assertEquals(
    expr("a").equals(expr("b == c")).not().toExpression(),
    "a != (b == c)",
  );
  assertEquals(
    expr("a").notEquals(expr("b != c")).toExpression(),
    "a != (b != c)",
  );
  assertEquals(
    expr("a == b").greaterThan(0).toExpression(),
    "(a == b) > 0",
  );
  assertEquals(
    expr("a == b").greaterThan(0).not().toExpression(),
    "(a == b) <= 0",
  );
  assertEquals(
    expr("a").greaterThan(expr("b == c")).toExpression(),
    "a > (b == c)",
  );
  assertEquals(
    expr("a").lessThan(expr("b < c")).toExpression(),
    "a < (b < c)",
  );
  assertEquals(
    expr("a <= b").lessThanOrEqual(expr("c >= d")).toExpression(),
    "a <= b <= (c >= d)",
  );
  assertEquals(
    expr("a == b").equals(expr("c == d")).toExpression(),
    "a == b == (c == d)",
  );
  assertEquals(
    expr("a == b").greaterThan(expr("c == d")).toExpression(),
    "(a == b) > (c == d)",
  );
  assertEquals(
    expr("a < b == c").greaterThan(0).toExpression(),
    "(a < b == c) > 0",
  );
  assertEquals(
    expr("a").equals(expr("b < c")).toExpression(),
    "a == b < c",
  );

  // logical operands (standalone `&&` and `||`) on either side
  assertEquals(
    expr("a && b").equals(true).toExpression(),
    "(a && b) == true",
  );
  assertEquals(
    expr("a").equals(expr("b && c")).toExpression(),
    "a == (b && c)",
  );
  assertEquals(
    expr("a || b").greaterThan(0).toExpression(),
    "(a || b) > 0",
  );

  // operators inside quotes, parens, or index brackets are not wrapped
  // (chosen so unskipped operators would otherwise force parens)
  assertEquals(
    expr("a").greaterThan(literal("x > y")).toExpression(),
    "a > 'x > y'",
  );
  assertEquals(
    expr("a").equals(literal("it's == ok")).toExpression(),
    "a == 'it''s == ok'",
  );
  assertEquals(
    expr("a").equals(literal("it''s == ok")).toExpression(),
    "a == 'it''''s == ok'",
  );
  assertEquals(
    expr("a").equals(expr("format('{0} == {1}', b, c)")).toExpression(),
    "a == format('{0} == {1}', b, c)",
  );
  assertEquals(
    expr("a").equals(expr("fn(b == c)")).toExpression(),
    "a == fn(b == c)",
  );
  assertEquals(
    expr("(a == b)").greaterThan(0).toExpression(),
    "(a == b) > 0",
  );
  assertEquals(
    expr("true").equals(expr("(a == b)")).toExpression(),
    "true == (a == b)",
  );
  assertEquals(
    expr("items[a == b]").greaterThan(1).toExpression(),
    "items[a == b] > 1",
  );
  assertEquals(
    expr("1").equals(expr("items[a == b]")).toExpression(),
    "1 == items[a == b]",
  );
  assertEquals(
    expr("!a").equals(expr("!b")).toExpression(),
    "!a == !b",
  );

  // top-level operators after closed groups, index brackets, or quoted strings
  assertEquals(
    expr("a").equals(expr("fn(x) == b")).toExpression(),
    "a == (fn(x) == b)",
  );
  assertEquals(
    expr("a").equals(expr("items[0] == b")).toExpression(),
    "a == (items[0] == b)",
  );
  assertEquals(
    expr("(a == b) == (c == d)").greaterThan(0).toExpression(),
    "((a == b) == (c == d)) > 0",
  );
  assertEquals(
    expr("a").equals(expr("'it''s' == 'ok'")).toExpression(),
    "a == ('it''s' == 'ok')",
  );
  assertEquals(
    expr("a").equals(expr("items[')'] == b")).toExpression(),
    "a == (items[')'] == b)",
  );

  // formatting is preserved across `withSources`
  const wrapped = expr("a == b").greaterThan(expr("c == d"));
  const s = { id: "s1" };
  assertEquals(
    wrapped[internal.withSources](new Set([s])).toExpression(),
    "(a == b) > (c == d)",
  );
});

Deno.test("ExpressionValue sources flow from both sides of a comparison", () => {
  const leftSrc = { id: "step_after" };
  const rightSrc = { id: "step_before" };
  const after = new ExpressionValue("steps.after.outputs.hash", leftSrc);
  const before = new ExpressionValue("steps.before.outputs.hash", rightSrc);
  const c = after.notEquals(before);
  assertEquals(c.sources.has(leftSrc), true);
  assertEquals(c.sources.has(rightSrc), true);
  // and survive negation and source merging
  assertEquals(c.not().sources.has(rightSrc), true);
});

Deno.test("ExpressionValue number comparisons accept an expression", () => {
  const count = new ExpressionValue("steps.count.outputs.value");
  const limit = new ExpressionValue("inputs.limit");
  assertEquals(
    count.greaterThan(limit).toExpression(),
    "steps.count.outputs.value > inputs.limit",
  );
  assertEquals(
    count.lessThanOrEqual(limit).toExpression(),
    "steps.count.outputs.value <= inputs.limit",
  );
});

Deno.test("ExpressionValue string functions accept an expression", () => {
  const src = { id: "step_1" };
  const ref = new ExpressionValue("github.ref");
  const prefix = new ExpressionValue("steps.prefix.outputs.value", src);
  const c = ref.startsWith(prefix);
  assertEquals(
    c.toExpression(),
    "startsWith(github.ref, steps.prefix.outputs.value)",
  );
  assertEquals(c.sources.has(src), true);
  assertEquals(
    ref.contains(prefix).toExpression(),
    "contains(github.ref, steps.prefix.outputs.value)",
  );
});

Deno.test("literal equals an expression does not simplify", () => {
  const value = new ExpressionValue("'linux'");
  assertEquals(
    value.equals(new ExpressionValue("matrix.os")).toExpression(),
    "'linux' == matrix.os",
  );
});

Deno.test("ExpressionValue source flows into startsWith", () => {
  const src = { id: "step_1" };
  const v = new ExpressionValue("steps.check.outputs.ref", src);
  assertEquals(v.startsWith("refs/").sources.has(src), true);
});

Deno.test("ExpressionValue source flows into contains", () => {
  const src = { id: "step_1" };
  const v = new ExpressionValue("steps.check.outputs.labels", src);
  assertEquals(v.contains("ci").sources.has(src), true);
});

Deno.test("ExpressionValue sources from two values unioned in and", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const v1 = new ExpressionValue("steps.a.outputs.x", s1);
  const v2 = new ExpressionValue("steps.b.outputs.y", s2);
  const c = v1.equals("ok").and(v2.notEquals("fail"));
  assertEquals(c.sources.size, 2);
  assertEquals(c.sources.has(s1), true);
  assertEquals(c.sources.has(s2), true);
});

Deno.test("ExpressionValue sourced and ambient mixed", () => {
  const src = { id: "job_1" };
  const sourced = new ExpressionValue("needs.pre_build.outputs.skip", src);
  const ambient = new ExpressionValue("github.ref");
  const c = sourced.notEquals("true").and(ambient.startsWith("refs/tags/"));
  assertEquals(c.sources.size, 1);
  assertEquals(c.sources.has(src), true);
});

// --- Condition: toExpression ---

Deno.test("ComparisonCondition == with string", () => {
  assertEquals(
    cmp("matrix.os", "linux").toExpression(),
    "matrix.os == 'linux'",
  );
});

Deno.test("ComparisonCondition != with string", () => {
  assertEquals(
    neq("matrix.os", "linux").toExpression(),
    "matrix.os != 'linux'",
  );
});

Deno.test("ComparisonCondition == with number", () => {
  const c = new ComparisonCondition("matrix.count", "==", 3, new Set());
  assertEquals(c.toExpression(), "matrix.count == 3");
});

Deno.test("ComparisonCondition == with boolean", () => {
  const c = new ComparisonCondition("matrix.flag", "==", true, new Set());
  assertEquals(c.toExpression(), "matrix.flag == true");
});

Deno.test("FunctionCallCondition renders correctly", () => {
  const c = fn("startsWith", ["github.ref", "'refs/tags/'"]);
  assertEquals(c.toExpression(), "startsWith(github.ref, 'refs/tags/')");
});

// --- Condition: toString ---

Deno.test("Condition toString wraps in ${{ }}", () => {
  assertEquals(cmp("a", "b").toString(), "${{ a == 'b' }}");
});

// --- Condition: and ---

Deno.test("and combines two conditions", () => {
  const c = cmp("a", "1").and(cmp("b", "2"));
  assertEquals(c.toExpression(), "a == '1' && b == '2'");
});

Deno.test("chained and is flat (left-associative)", () => {
  const c = cmp("a", "1").and(cmp("b", "2")).and(cmp("c", "3"));
  assertEquals(c.toExpression(), "a == '1' && b == '2' && c == '3'");
});

Deno.test("and(true) returns the condition unchanged", () => {
  const c = cmp("a", "1");
  assertEquals(c.and(true).toExpression(), "a == '1'");
});

Deno.test("and(false) produces false", () => {
  const c = cmp("a", "1");
  assertEquals(c.and(false).toExpression(), "false");
});

// --- Condition: or ---

Deno.test("or(false) returns the condition unchanged", () => {
  const c = cmp("a", "1");
  assertEquals(c.or(false).toExpression(), "a == '1'");
});

Deno.test("or(true) produces true", () => {
  const c = cmp("a", "1");
  assertEquals(c.or(true).toExpression(), "true");
});

Deno.test("or combines two conditions", () => {
  const c = cmp("a", "1").or(cmp("b", "2"));
  assertEquals(c.toExpression(), "a == '1' || b == '2'");
});

Deno.test("chained or is flat (left-associative)", () => {
  const c = cmp("a", "1").or(cmp("b", "2")).or(cmp("c", "3"));
  assertEquals(c.toExpression(), "a == '1' || b == '2' || c == '3'");
});

// --- Condition: mixed and/or parenthesization ---

Deno.test("or inside and gets parenthesized", () => {
  const c = cmp("a", "1").or(cmp("b", "2")).and(cmp("c", "3"));
  assertEquals(c.toExpression(), "(a == '1' || b == '2') && c == '3'");
});

Deno.test("and inside or gets parenthesized", () => {
  const c = cmp("a", "1").and(cmp("b", "2")).or(cmp("c", "3"));
  assertEquals(c.toExpression(), "(a == '1' && b == '2') || c == '3'");
});

Deno.test("or on right side of and gets parenthesized", () => {
  const c = cmp("a", "1").and(cmp("b", "2").or(cmp("c", "3")));
  assertEquals(c.toExpression(), "a == '1' && (b == '2' || c == '3')");
});

// --- Condition: not ---

Deno.test("not negates a comparison", () => {
  assertEquals(cmp("a", "1").not().toExpression(), "a != '1'");
});

Deno.test("not negates a function call", () => {
  assertEquals(
    fn("startsWith", ["github.ref", "'refs/tags/'"]).not().toExpression(),
    "!startsWith(github.ref, 'refs/tags/')",
  );
});

Deno.test("not parenthesizes logical conditions", () => {
  const c = cmp("a", "1").and(cmp("b", "2")).not();
  assertEquals(c.toExpression(), "!(a == '1' && b == '2')");
});

Deno.test("not parenthesizes or conditions", () => {
  const c = cmp("a", "1").or(cmp("b", "2")).not();
  assertEquals(c.toExpression(), "!(a == '1' || b == '2')");
});

Deno.test("double not", () => {
  const c = cmp("a", "1").not().not();
  assertEquals(c.toExpression(), "a == '1'");
});

// --- Condition: source tracking ---

Deno.test("Condition no sources by default", () => {
  assertEquals(cmp("a", "1").sources.size, 0);
});

Deno.test("Condition sources passed to constructor are preserved", () => {
  const src = { id: "s1" };
  const c = cmp("a", "1", [src]);
  assertEquals(c.sources.size, 1);
  assertEquals(c.sources.has(src), true);
});

Deno.test("Condition and unions sources", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const c = cmp("a", "1", [s1]).and(cmp("b", "2", [s2]));
  assertEquals(c.sources.size, 2);
  assertEquals(c.sources.has(s1), true);
  assertEquals(c.sources.has(s2), true);
});

Deno.test("Condition or unions sources", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const c = cmp("a", "1", [s1]).or(cmp("b", "2", [s2]));
  assertEquals(c.sources.size, 2);
  assertEquals(c.sources.has(s1), true);
  assertEquals(c.sources.has(s2), true);
});

Deno.test("Condition not preserves sources", () => {
  const s1 = { id: "s1" };
  const c = cmp("a", "1", [s1]).not();
  assertEquals(c.sources.size, 1);
  assertEquals(c.sources.has(s1), true);
});

Deno.test("Condition complex chain unions all sources", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const s3 = { id: "s3" };
  const c = cmp("a", "1", [s1])
    .and(cmp("b", "2", [s2]))
    .or(cmp("c", "3", [s3]).not());
  assertEquals(c.sources.size, 3);
});

Deno.test("Condition duplicate sources are deduplicated", () => {
  const s1 = { id: "s1" };
  const c = cmp("a", "1", [s1]).and(cmp("b", "2", [s1]));
  assertEquals(c.sources.size, 1);
});

// --- RawCondition parenthesization ---

function raw(expr: string, sources: ExpressionSource[] = []) {
  return new RawCondition(expr, new Set(sources));
}

Deno.test("raw condition without operators is not parenthesized in and", () => {
  const c = cmp("a", "1").and(raw("matrix.skip"));
  assertEquals(c.toExpression(), "a == '1' && matrix.skip");
});

Deno.test("raw condition without operators is not parenthesized in or", () => {
  const c = cmp("a", "1").or(raw("!(matrix.skip)"));
  assertEquals(c.toExpression(), "a == '1' || !(matrix.skip)");
});

Deno.test("raw condition with || is parenthesized in and", () => {
  const c = cmp("a", "1").and(raw("b || c"));
  assertEquals(c.toExpression(), "a == '1' && (b || c)");
});

Deno.test("raw condition with && is parenthesized in or", () => {
  const c = cmp("a", "1").or(raw("b && c"));
  assertEquals(c.toExpression(), "a == '1' || (b && c)");
});

// --- construction-time simplification ---

Deno.test("RawCondition('true').not() simplifies to false", () => {
  assertEquals(raw("true").not().toExpression(), "false");
});

Deno.test("RawCondition('false').not() simplifies to true", () => {
  assertEquals(raw("false").not().toExpression(), "true");
});

Deno.test("true.and(condition) simplifies to condition", () => {
  const c = raw("true").and(cmp("a", "1"));
  assertEquals(c.toExpression(), "a == '1'");
});

Deno.test("condition.and(true) simplifies to condition", () => {
  const c = cmp("a", "1").and(raw("true"));
  assertEquals(c.toExpression(), "a == '1'");
});

Deno.test("false.and(condition) simplifies to false", () => {
  const c = raw("false").and(cmp("a", "1"));
  assertEquals(c.toExpression(), "false");
});

Deno.test("condition.and(false condition) simplifies to false", () => {
  const c = cmp("a", "1").and(raw("false"));
  assertEquals(c.toExpression(), "false");
});

Deno.test("false.or(condition) simplifies to condition", () => {
  const c = raw("false").or(cmp("a", "1"));
  assertEquals(c.toExpression(), "a == '1'");
});

Deno.test("condition.or(false) simplifies to condition", () => {
  const c = cmp("a", "1").or(raw("false"));
  assertEquals(c.toExpression(), "a == '1'");
});

Deno.test("true.or(condition) simplifies to true", () => {
  const c = raw("true").or(cmp("a", "1"));
  assertEquals(c.toExpression(), "true");
});

Deno.test("condition.or(true condition) simplifies to true", () => {
  const c = cmp("a", "1").or(raw("true"));
  assertEquals(c.toExpression(), "true");
});

Deno.test("!false && condition simplifies to condition", () => {
  const c = raw("false").not().and(cmp("a", "1"));
  assertEquals(c.toExpression(), "a == '1'");
});

Deno.test("true && true simplifies to true", () => {
  assertEquals(raw("true").and(raw("true")).toExpression(), "true");
});

// --- literal comparison simplification ---

Deno.test("literal equals same value simplifies to true", () => {
  const v = new ExpressionValue("'linux'");
  assertEquals(v.equals("linux").toExpression(), "true");
});

Deno.test("literal equals different value simplifies to false", () => {
  const v = new ExpressionValue("'linux'");
  assertEquals(v.equals("windows").toExpression(), "false");
});

Deno.test("literal notEquals same value simplifies to false", () => {
  const v = new ExpressionValue("'linux'");
  assertEquals(v.notEquals("linux").toExpression(), "false");
});

Deno.test("literal notEquals different value simplifies to true", () => {
  const v = new ExpressionValue("'linux'");
  assertEquals(v.notEquals("windows").toExpression(), "true");
});

Deno.test("number literal equals simplifies", () => {
  const v = new ExpressionValue("42");
  assertEquals(v.equals(42).toExpression(), "true");
  assertEquals(v.equals(99).toExpression(), "false");
});

Deno.test("non-literal equals does not simplify", () => {
  const v = new ExpressionValue("matrix.os");
  assertEquals(v.equals("linux").toExpression(), "matrix.os == 'linux'");
});

// --- conditions.isTrue() / conditions.isFalse() ---

Deno.test("conditions.isTrue() produces true condition", () => {
  const c = conditions.isTrue();
  assertEquals(c.toExpression(), "true");
  assertEquals(isAlwaysTrue(c), true);
  assertEquals(isAlwaysFalse(c), false);
});

Deno.test("conditions.isFalse() produces false condition", () => {
  const c = conditions.isFalse();
  assertEquals(c.toExpression(), "false");
  assertEquals(isAlwaysFalse(c), true);
  assertEquals(isAlwaysTrue(c), false);
});

Deno.test("conditions.isTrue().and(condition) simplifies to condition", () => {
  const c = conditions.isTrue().and(cmp("a", "1"));
  assertEquals(c.toExpression(), "a == '1'");
});

Deno.test("conditions.isFalse().or(condition) simplifies to condition", () => {
  const c = conditions.isFalse().or(cmp("a", "1"));
  assertEquals(c.toExpression(), "a == '1'");
});

Deno.test("conditions.isTrue().not() simplifies to false", () => {
  assertEquals(conditions.isTrue().not().toExpression(), "false");
});

Deno.test("conditions.isFalse().not() simplifies to true", () => {
  assertEquals(conditions.isFalse().not().toExpression(), "true");
});

// --- literal() ---

Deno.test("literal string supports .equals()", () => {
  assertEquals(literal("linux").equals("linux").toExpression(), "true");
  assertEquals(literal("linux").equals("windows").toExpression(), "false");
});

Deno.test("literal string supports .notEquals()", () => {
  assertEquals(literal("linux").notEquals("linux").toExpression(), "false");
  assertEquals(literal("linux").notEquals("windows").toExpression(), "true");
});

Deno.test("literal number supports .equals()", () => {
  assertEquals(literal(42).equals(42).toExpression(), "true");
  assertEquals(literal(42).equals(0).toExpression(), "false");
});

Deno.test("literal boolean true returns always-true condition", () => {
  const c = literal(true);
  assertEquals(c instanceof Condition, true);
  assertEquals(c.toExpression(), "true");
  assertEquals(c.isAlwaysTrue(), true);
  assertEquals(c.isAlwaysFalse(), false);
});

Deno.test("literal boolean false returns always-false condition", () => {
  const c = literal(false);
  assertEquals(c instanceof Condition, true);
  assertEquals(c.toExpression(), "false");
  assertEquals(c.isAlwaysTrue(), false);
  assertEquals(c.isAlwaysFalse(), true);
});

Deno.test("literal string serializes as plain value", () => {
  assertEquals(literal("ubuntu-latest").toString(), "ubuntu-latest");
});

Deno.test("literal number serializes as plain value", () => {
  assertEquals(literal(42).toString(), "42");
});

// --- and/or deduplication ---

Deno.test("and deduplicates identical terms", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  // (a && b).and(b) should not repeat b
  assertEquals(a.and(b).and(b).toExpression(), "a == '1' && b == '2'");
});

Deno.test("and deduplicates when both sides share a term", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  const c = cmp("c", "3");
  // (a && b).and(b && c) → a && b && c
  assertEquals(
    a.and(b).and(b.and(c)).toExpression(),
    "a == '1' && b == '2' && c == '3'",
  );
});

Deno.test("or deduplicates identical terms", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  // (a || b).or(b) should not repeat b
  assertEquals(a.or(b).or(b).toExpression(), "a == '1' || b == '2'");
});

Deno.test("or deduplicates when both sides share a term", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  const c = cmp("c", "3");
  // (a || b).or(b || c) → a || b || c
  assertEquals(
    a.or(b).or(b.or(c)).toExpression(),
    "a == '1' || b == '2' || c == '3'",
  );
});

Deno.test("and returns left when right is fully duplicate", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  const combined = a.and(b);
  // combining with a subset should return the existing condition
  assertEquals(combined.and(a).toExpression(), "a == '1' && b == '2'");
});

Deno.test("deduplication works with function call conditions", () => {
  const isTag = fn("startsWith", ["github.ref", "'refs/tags/'"]);
  const isMain = cmp("github.ref", "refs/heads/main");
  // isTag.not().and(isMain.not()).and(isTag.not()) should not repeat isTag.not()
  assertEquals(
    isTag.not().and(isMain.not()).and(isTag.not()).toExpression(),
    "!startsWith(github.ref, 'refs/tags/') && github.ref != 'refs/heads/main'",
  );
});

// --- and/or absorption ---

Deno.test("and absorbs or containing a sibling term: (A || B) && B → B", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  assertEquals(a.or(b).and(b).toExpression(), "b == '2'");
});

Deno.test("and absorbs or on right: B && (A || B) → B", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  assertEquals(b.and(a.or(b)).toExpression(), "b == '2'");
});

Deno.test("and absorbs or with extra terms: (A || B) && B && C → B && C", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  const c = cmp("c", "3");
  assertEquals(a.or(b).and(b).and(c).toExpression(), "b == '2' && c == '3'");
});

Deno.test("and absorbs multiple or terms: (A || B) && (C || B) && B → B", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  const c = cmp("c", "3");
  assertEquals(
    a.or(b).and(c.or(b)).and(b).toExpression(),
    "b == '2'",
  );
});

Deno.test("or absorbs and containing a sibling term: (A && B) || B → B", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  assertEquals(a.and(b).or(b).toExpression(), "b == '2'");
});

Deno.test("or absorbs and on right: B || (A && B) → B", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  assertEquals(b.or(a.and(b)).toExpression(), "b == '2'");
});

Deno.test("and does not absorb when no overlap", () => {
  const a = cmp("a", "1");
  const b = cmp("b", "2");
  const c = cmp("c", "3");
  assertEquals(
    a.or(b).and(c).toExpression(),
    "(a == '1' || b == '2') && c == '3'",
  );
});

// --- expr.defineObj ---

Deno.test("expr.defineObj: string values become ExpressionValue", () => {
  const m = expr.defineObj({ os: "linux" });
  assertEquals(m.os instanceof ExpressionValue, true);
  // serializes inline, not as ${{ }}
  assertEquals(m.os.toString(), "linux");
});

Deno.test("expr.defineObj: boolean true becomes Condition", () => {
  const m = expr.defineObj({ skip: true });
  assertEquals(m.skip instanceof Condition, true);
  assertEquals(m.skip.toExpression(), "true");
});

Deno.test("expr.defineObj: boolean false becomes Condition", () => {
  const m = expr.defineObj({ skip: false });
  assertEquals(m.skip instanceof Condition, true);
  assertEquals(m.skip.toExpression(), "false");
});

Deno.test("expr.defineObj: Condition values pass through", () => {
  const cond = conditions.isBranch("main");
  const m = expr.defineObj({ skip: cond });
  assertEquals(m.skip, cond);
});

Deno.test("expr.defineObj: ExpressionValue values pass through", () => {
  const e = expr("matrix.os");
  const m = expr.defineObj({ os: e });
  assertEquals(m.os, e);
});

Deno.test("expr.defineObj: number values become ExpressionValue", () => {
  const m = expr.defineObj({ count: 42 });
  assertEquals(m.count instanceof ExpressionValue, true);
  assertEquals(m.count.toString(), "42");
});

Deno.test("expr.defineObj: .equals() simplifies literal comparisons", () => {
  const m = expr.defineObj({ os: "linux" });
  // same literal → simplifies to true
  assertEquals(m.os.equals("linux").toExpression(), "true");
  // different literal → simplifies to false
  assertEquals(m.os.equals("windows").toExpression(), "false");
  // notEquals: same → false, different → true
  assertEquals(m.os.notEquals("linux").toExpression(), "false");
  assertEquals(m.os.notEquals("windows").toExpression(), "true");
});

// --- concat ---

Deno.test("concat string + expression", () => {
  const v = concat("build-", expr("matrix.os"));
  assertEquals(v.toString(), "build-${{ matrix.os }}");
  assertEquals(v.expression, "format('build-{0}', matrix.os)");
});

Deno.test("concat expression + string", () => {
  const v = concat(expr("matrix.os"), "-latest");
  assertEquals(v.toString(), "${{ matrix.os }}-latest");
  assertEquals(v.expression, "format('{0}-latest', matrix.os)");
});

Deno.test("concat multiple expressions with strings", () => {
  const v = concat("build-", expr("matrix.os"), "-", expr("matrix.arch"));
  assertEquals(v.toString(), "build-${{ matrix.os }}-${{ matrix.arch }}");
  assertEquals(
    v.expression,
    "format('build-{0}-{1}', matrix.os, matrix.arch)",
  );
});

Deno.test("concat with no args returns empty inline value", () => {
  const v = concat();
  assertEquals(v.toString(), "");
});

Deno.test("concat with single string returns inline value", () => {
  const v = concat("hello");
  assertEquals(v.toString(), "hello");
});

Deno.test("concat with single expression returns it as-is", () => {
  const e = expr("matrix.os");
  const v = concat(e);
  assertEquals(v, e);
});

Deno.test("concat merges adjacent strings", () => {
  const v = concat("hello", " ", "world", expr("x"));
  assertEquals(v.toString(), "hello world${{ x }}");
  assertEquals(v.expression, "format('hello world{0}', x)");
});

Deno.test("concat all strings returns inline value", () => {
  const v = concat("hello", " ", "world");
  assertEquals(v.toString(), "hello world");
});

Deno.test("concat with numbers", () => {
  const v = concat("port-", 8080);
  assertEquals(v.toString(), "port-8080");
});

Deno.test("concat with number and expression", () => {
  const v = concat("v", 1, "-", expr("matrix.os"));
  assertEquals(v.toString(), "v1-${{ matrix.os }}");
  assertEquals(v.expression, "format('v1-{0}', matrix.os)");
});

Deno.test("concat escapes single quotes in format template", () => {
  const v = concat("it's-", expr("matrix.os"));
  assertEquals(v.expression, "format('it''s-{0}', matrix.os)");
  assertEquals(v.toString(), "it's-${{ matrix.os }}");
});

Deno.test("concat escapes braces in format template", () => {
  const v = concat("{prefix}-", expr("matrix.os"));
  assertEquals(v.expression, "format('{{prefix}}-{0}', matrix.os)");
  assertEquals(v.toString(), "{prefix}-${{ matrix.os }}");
});

Deno.test("concat tracks sources from all expressions", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const v1 = new ExpressionValue("steps.a.outputs.x", s1);
  const v2 = new ExpressionValue("steps.b.outputs.y", s2);
  const v = concat("prefix-", v1, "-", v2);
  assertEquals(v[internal.allSources].size, 2);
  assertEquals(v[internal.allSources].has(s1), true);
  assertEquals(v[internal.allSources].has(s2), true);
});

Deno.test("concat result works with .equals()", () => {
  const v = concat("refs/heads/", expr("matrix.branch"));
  assertEquals(
    v.equals("refs/heads/main").toExpression(),
    "format('refs/heads/{0}', matrix.branch) == 'refs/heads/main'",
  );
});

Deno.test("concat result works with .startsWith()", () => {
  const v = concat("prefix-", expr("matrix.os"));
  assertEquals(
    v.startsWith("prefix-linux").toExpression(),
    "startsWith(format('prefix-{0}', matrix.os), 'prefix-linux')",
  );
});

Deno.test("concat flattens nested concats", () => {
  const inner = concat("a-", expr("x"));
  const outer = concat(inner, "-b-", expr("y"));
  assertEquals(outer.toString(), "a-${{ x }}-b-${{ y }}");
  assertEquals(outer.expression, "format('a-{0}-b-{1}', x, y)");
});

Deno.test("concat flattens and merges adjacent strings across nesting", () => {
  const inner = concat(expr("x"), "-suffix");
  const outer = concat("prefix-", inner);
  assertEquals(outer.toString(), "prefix-${{ x }}-suffix");
  assertEquals(outer.expression, "format('prefix-{0}-suffix', x)");
});

Deno.test("concat with literal() expression", () => {
  const v = concat("prefix-", literal("foo"), "-suffix");
  assertEquals(v.toString(), "prefix-foo-suffix");
});

Deno.test("ExpressionValue.concat() method", () => {
  const v = expr("matrix.os").concat("-latest");
  assertEquals(v.toString(), "${{ matrix.os }}-latest");
  assertEquals(v.expression, "format('{0}-latest', matrix.os)");
});

Deno.test("ExpressionValue.concat() with multiple parts", () => {
  const v = literal("a-").concat(expr("matrix.os"), "-b");
  assertEquals(v.toString(), "a-${{ matrix.os }}-b");
  assertEquals(v.expression, "format('a-{0}-b', matrix.os)");
});

// --- endsWith ---

Deno.test("endsWith produces function call", () => {
  const c = expr("github.ref").endsWith("/main");
  assertEquals(c.toExpression(), "endsWith(github.ref, '/main')");
});

Deno.test("endsWith source tracking", () => {
  const s = { id: "s1" };
  const v = new ExpressionValue("steps.a.outputs.x", s);
  const c = v.endsWith("test");
  assertEquals(c.sources.size, 1);
  assertEquals(c.sources.has(s), true);
});

// --- numeric comparisons ---

Deno.test("greaterThan produces comparison", () => {
  const c = expr("matrix.count").greaterThan(5);
  assertEquals(c.toExpression(), "matrix.count > 5");
});

Deno.test("greaterThanOrEqual produces comparison", () => {
  const c = expr("matrix.count").greaterThanOrEqual(5);
  assertEquals(c.toExpression(), "matrix.count >= 5");
});

Deno.test("lessThan produces comparison", () => {
  const c = expr("matrix.count").lessThan(10);
  assertEquals(c.toExpression(), "matrix.count < 10");
});

Deno.test("lessThanOrEqual produces comparison", () => {
  const c = expr("matrix.count").lessThanOrEqual(10);
  assertEquals(c.toExpression(), "matrix.count <= 10");
});

Deno.test("greaterThan.not() produces lessThanOrEqual", () => {
  const c = expr("x").greaterThan(5).not();
  assertEquals(c.toExpression(), "x <= 5");
});

Deno.test("lessThan.not() produces greaterThanOrEqual", () => {
  const c = expr("x").lessThan(5).not();
  assertEquals(c.toExpression(), "x >= 5");
});

Deno.test("greaterThanOrEqual.not() produces lessThan", () => {
  const c = expr("x").greaterThanOrEqual(5).not();
  assertEquals(c.toExpression(), "x < 5");
});

Deno.test("lessThanOrEqual.not() produces greaterThan", () => {
  const c = expr("x").lessThanOrEqual(5).not();
  assertEquals(c.toExpression(), "x > 5");
});

Deno.test("numeric comparison source tracking", () => {
  const s = { id: "s1" };
  const v = new ExpressionValue("steps.a.outputs.count", s);
  const c = v.greaterThan(0);
  assertEquals(c.sources.size, 1);
  assertEquals(c.sources.has(s), true);
});

Deno.test("numeric comparison in and/or chain", () => {
  const c = expr("x").greaterThan(0).and(expr("x").lessThan(100));
  assertEquals(c.toExpression(), "x > 0 && x < 100");
});

// --- fromJSON ---

Deno.test("fromJSON with expression", () => {
  const v = fromJSON(expr("needs.setup.outputs.matrix"));
  assertEquals(v.toString(), "${{ fromJSON(needs.setup.outputs.matrix) }}");
  assertEquals(v.expression, "fromJSON(needs.setup.outputs.matrix)");
});

Deno.test("fromJSON with string", () => {
  const v = fromJSON('{"key": "value"}');
  assertEquals(v.toString(), '${{ fromJSON(\'{"key": "value"}\') }}');
  assertEquals(v.expression, 'fromJSON(\'{"key": "value"}\')');
});

Deno.test("fromJSON tracks sources", () => {
  const s = { id: "s1" };
  const v = new ExpressionValue("needs.setup.outputs.matrix", s);
  const result = fromJSON(v);
  assertEquals(result[internal.allSources].size, 1);
  assertEquals(result[internal.allSources].has(s), true);
});

// --- toJSON ---

Deno.test("toJSON with expression", () => {
  const v = toJSON(expr("github.event"));
  assertEquals(v.toString(), "${{ toJSON(github.event) }}");
  assertEquals(v.expression, "toJSON(github.event)");
});

Deno.test("toJSON tracks sources", () => {
  const s = { id: "s1" };
  const v = new ExpressionValue("steps.a.outputs.data", s);
  const result = toJSON(v);
  assertEquals(result[internal.allSources].size, 1);
  assertEquals(result[internal.allSources].has(s), true);
});

Deno.test("ExpressionValue.toJSON() method", () => {
  const v = expr("github.event").toJSON();
  assertEquals(v.toString(), "${{ toJSON(github.event) }}");
});

// --- hashFiles ---

Deno.test("hashFiles with single pattern", () => {
  const v = hashFiles("**/package-lock.json");
  assertEquals(v.toString(), "${{ hashFiles('**/package-lock.json') }}");
  assertEquals(v.expression, "hashFiles('**/package-lock.json')");
});

Deno.test("hashFiles with multiple patterns", () => {
  const v = hashFiles("**/package-lock.json", "**/yarn.lock");
  assertEquals(
    v.toString(),
    "${{ hashFiles('**/package-lock.json', '**/yarn.lock') }}",
  );
});

Deno.test("hashFiles with expression pattern", () => {
  const v = hashFiles(expr("matrix.lockfile"));
  assertEquals(v.toString(), "${{ hashFiles(matrix.lockfile) }}");
  assertEquals(v.expression, "hashFiles(matrix.lockfile)");
});

Deno.test("hashFiles tracks sources from expression patterns", () => {
  const s = { id: "s1" };
  const v = new ExpressionValue("steps.a.outputs.pattern", s);
  const result = hashFiles(v);
  assertEquals(result[internal.allSources].size, 1);
  assertEquals(result[internal.allSources].has(s), true);
});

Deno.test("hashFiles result works with concat for cache keys", () => {
  const hash = hashFiles("**/package-lock.json");
  const key = concat("node-", expr("runner.os"), "-", hash);
  assertEquals(
    key.toString(),
    "node-${{ runner.os }}-${{ hashFiles('**/package-lock.json') }}",
  );
});

// --- join ---

Deno.test("join with separator", () => {
  const v = join(expr("github.event.pull_request.labels.*.name"), ", ");
  assertEquals(
    v.toString(),
    "${{ join(github.event.pull_request.labels.*.name, ', ') }}",
  );
  assertEquals(
    v.expression,
    "join(github.event.pull_request.labels.*.name, ', ')",
  );
});

Deno.test("join without separator", () => {
  const v = join(expr("matrix.os"));
  assertEquals(v.toString(), "${{ join(matrix.os) }}");
  assertEquals(v.expression, "join(matrix.os)");
});

Deno.test("join tracks sources", () => {
  const s = { id: "s1" };
  const v = new ExpressionValue("steps.a.outputs.list", s);
  const result = join(v, ",");
  assertEquals(result[internal.allSources].size, 1);
  assertEquals(result[internal.allSources].has(s), true);
});

Deno.test("join with an empty separator", () => {
  assertEquals(join(expr("x"), "").expression, "join(x, '')");
});

// --- single quote escaping ---

Deno.test("formatLiteral quotes strings and doubles inner quotes", () => {
  assertEquals(formatLiteral("linux"), "'linux'");
  assertEquals(formatLiteral("it's"), "'it''s'");
  assertEquals(formatLiteral("''"), "''''''");
  assertEquals(formatLiteral(42), "42");
  assertEquals(formatLiteral(true), "true");
});

Deno.test("equals escapes single quotes in the compared value", () => {
  assertEquals(
    expr("matrix.name").equals("it's").toExpression(),
    "matrix.name == 'it''s'",
  );
});

Deno.test("notEquals escapes single quotes in the compared value", () => {
  assertEquals(
    expr("matrix.name").notEquals("it's").toExpression(),
    "matrix.name != 'it''s'",
  );
});

Deno.test("startsWith/endsWith/contains escape single quotes", () => {
  assertEquals(
    expr("x").startsWith("a'b").toExpression(),
    "startsWith(x, 'a''b')",
  );
  assertEquals(expr("x").endsWith("a'b").toExpression(), "endsWith(x, 'a''b')");
  assertEquals(expr("x").contains("a'b").toExpression(), "contains(x, 'a''b')");
});

Deno.test("literal escapes single quotes in its expression", () => {
  const v = literal("it's");
  assertEquals(v.expression, "'it''s'");
  // the plain form is unescaped since it is not inside an expression
  assertEquals(v.toString(), "it's");
});

Deno.test("literal with quotes still simplifies comparisons", () => {
  assertEquals(literal("it's").equals("it's").toExpression(), "true");
  assertEquals(literal("it's").notEquals("it's").toExpression(), "false");
  assertEquals(literal("it's").equals("its").toExpression(), "false");
});

Deno.test("join escapes single quotes in the separator", () => {
  assertEquals(join(expr("x"), "', '").expression, "join(x, ''', ''')");
});

Deno.test("fromJSON escapes single quotes in a string argument", () => {
  assertEquals(fromJSON("{'a': 1}").expression, "fromJSON('{''a'': 1}')");
});

Deno.test("hashFiles escapes single quotes in a pattern", () => {
  assertEquals(hashFiles("a'b/*.txt").expression, "hashFiles('a''b/*.txt')");
});

Deno.test("ternary values escape single quotes", () => {
  const v = cmp("a", "1").then("it's").else("its");
  assertEquals(v.expression, "a == '1' && 'it''s' || 'its'");
});

// --- literal detection ---

Deno.test("comparison of literals with different types is not simplified", () => {
  // GitHub coerces mismatched types at runtime, so this can't be decided here
  assertEquals(literal("42").equals(42).toExpression(), "'42' == 42");
  assertEquals(literal(42).equals("42").toExpression(), "42 == '42'");
  assertEquals(
    literal("true").notEquals(true).toExpression(),
    "'true' != true",
  );
});

Deno.test("string literals compare ignoring case, like GitHub does", () => {
  // "GitHub ignores case when comparing strings"
  assertEquals(literal("Linux").equals("linux").toExpression(), "true");
  assertEquals(literal("Linux").notEquals("linux").toExpression(), "false");
  assertEquals(literal("macOS").equals("MACOS").toExpression(), "true");
  assertEquals(literal("X64").equals("x64").toExpression(), "true");
  assertEquals(literal("Linux").equals("windows").toExpression(), "false");
  assertEquals(literal("Linux").notEquals("windows").toExpression(), "true");
});

Deno.test("expr.defineObj comparisons ignore case", () => {
  const m = expr.defineObj({ os: "Linux" });
  assertEquals(m.os.equals("linux").toExpression(), "true");
  assertEquals(m.os.notEquals("linux").toExpression(), "false");
});

Deno.test("case-insensitive comparison also applies to escaped quotes", () => {
  assertEquals(literal("It's").equals("IT'S").toExpression(), "true");
});

Deno.test("strings differing only by non-ASCII case are left to GitHub", () => {
  // JavaScript and GitHub don't necessarily fold non-ASCII the same way
  assertEquals(literal("Ä").equals("ä").toExpression(), "'Ä' == 'ä'");
  // pairs sharing an uppercase/case-fold mapping without matching toLowerCase()
  assertEquals(literal("Σ").equals("ς").toExpression(), "'Σ' == 'ς'");
  assertEquals(literal("σ").equals("ς").toExpression(), "'σ' == 'ς'");
  assertEquals(literal("μ").equals("µ").toExpression(), "'μ' == 'µ'");
  assertEquals(literal("ſ").equals("s").toExpression(), "'ſ' == 's'");
  assertEquals(literal("ϑ").equals("ϴ").toExpression(), "'ϑ' == 'ϴ'");
  assertEquals(literal("Σ").notEquals("ς").toExpression(), "'Σ' != 'ς'");
  // unrelated non-ASCII strings still fold to false
  assertEquals(literal("Ä").equals("ö").toExpression(), "false");
});

Deno.test("NaN and Infinity are not treated as number literals", () => {
  // neither is valid GitHub literal syntax, and NaN never equals itself
  assertEquals(
    new ExpressionValue("NaN").equals(NaN).toExpression(),
    "NaN == NaN",
  );
  assertEquals(
    new ExpressionValue("Infinity").equals(1).toExpression(),
    "Infinity == 1",
  );
});

Deno.test("boolean literal expression simplifies against a boolean", () => {
  assertEquals(new ExpressionValue("true").equals(true).toExpression(), "true");
  assertEquals(
    new ExpressionValue("true").equals(false).toExpression(),
    "false",
  );
});

Deno.test("expression that only starts and ends with a quote is not a literal", () => {
  const v = new ExpressionValue("'a' == 'b'");
  assertEquals(v.equals("c").toExpression(), "'a' == 'b' == 'c'");
});

Deno.test("empty string literal is detected as a literal", () => {
  assertEquals(literal("").equals("").toExpression(), "true");
  assertEquals(literal("").equals("x").toExpression(), "false");
});

Deno.test("a lone quote is not treated as a literal", () => {
  const v = new ExpressionValue("'");
  assertEquals(v.equals("x").toExpression(), "' == 'x'");
});

Deno.test("unbalanced trailing quotes are not treated as string literals", () => {
  assertEquals(
    new ExpressionValue("'''").equals("'").toExpression(),
    "''' == ''''",
  );
  assertEquals(
    new ExpressionValue("'a''").equals("a'").toExpression(),
    "'a'' == 'a'''",
  );
  // valid escaped quotes still simplify
  assertEquals(new ExpressionValue("''''").equals("'").toExpression(), "true");
  assertEquals(
    new ExpressionValue("'a'''").equals("a'").toExpression(),
    "true",
  );
});

// --- not: precedence and double negation ---

Deno.test("not parenthesizes raw conditions containing logical operators", () => {
  assertEquals(raw("a && b").not().toExpression(), "!(a && b)");
  assertEquals(raw("a || b").not().toExpression(), "!(a || b)");
});

Deno.test("not parenthesizes raw conditions containing comparisons", () => {
  assertEquals(raw("a == 'b'").not().toExpression(), "!(a == 'b')");
  assertEquals(raw("a > 1").not().toExpression(), "!(a > 1)");
});

Deno.test("not does not parenthesize simple raw conditions", () => {
  assertEquals(raw("matrix.skip").not().toExpression(), "!matrix.skip");
});

Deno.test("double not on a function call cancels out", () => {
  const c = fn("always", []);
  assertEquals(c.not().not().toExpression(), "always()");
  assertEquals(c.not().not().not().toExpression(), "!always()");
});

Deno.test("double not on a raw condition cancels out", () => {
  assertEquals(raw("matrix.skip").not().not().toExpression(), "matrix.skip");
});

Deno.test("double not preserves sources", () => {
  const s = { id: "s1" };
  const c = fn("always", [], [s]);
  assertEquals(c.not().not().sources.has(s), true);
});

Deno.test("NotCondition.not() preserves sources attached via withSources", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const a = new ExpressionValue("steps.a.outputs.x", s1).startsWith("v").not();
  const b = new ExpressionValue("steps.a.outputs.x", s2).startsWith("v").not();
  const merged = a.and(b);
  const unnegated = merged.not();
  assertEquals(unnegated.toExpression(), "startsWith(steps.a.outputs.x, 'v')");
  assertEquals(unnegated.sources.has(s1), true);
  assertEquals(unnegated.sources.has(s2), true);
});

Deno.test("ExpressionValue.not() parenthesizes its expression", () => {
  assertEquals(expr("matrix.skip").not().toExpression(), "!(matrix.skip)");
});

// --- comparison precedence ---

Deno.test("comparison parenthesizes a left side with logical operators", () => {
  const ternary = cmp("a", "1").then("x").else("y");
  assertEquals(
    ternary.equals("x").toExpression(),
    "(a == '1' && 'x' || 'y') == 'x'",
  );
  assertEquals(
    ternary.notEquals("x").toExpression(),
    "(a == '1' && 'x' || 'y') != 'x'",
  );
});

Deno.test("comparison leaves a simple left side alone", () => {
  assertEquals(
    concat("a-", expr("x")).equals("a-b").toExpression(),
    "format('a-{0}', x) == 'a-b'",
  );
});

// --- ternary: then / elseIf / else ---

Deno.test("ternary then/else renders as cond && value || fallback", () => {
  const v = expr("matrix.os").equals("linux").then("ubuntu-latest").else(
    "macos-latest",
  );
  assertEquals(
    v.expression,
    "matrix.os == 'linux' && 'ubuntu-latest' || 'macos-latest'",
  );
  assertEquals(
    v.toString(),
    "${{ matrix.os == 'linux' && 'ubuntu-latest' || 'macos-latest' }}",
  );
});

Deno.test("ternary with truthy number and boolean values", () => {
  // only truthy `then` values work; the falsy direction throws, see below
  assertEquals(cmp("a", "1").then(1).else(0).expression, "a == '1' && 1 || 0");
  assertEquals(
    cmp("a", "1").then(true).else(false).expression,
    "a == '1' && true || false",
  );
});

Deno.test("ternary rejects falsy then values", () => {
  // `cond && '' || 'x'` would always produce 'x'
  for (const value of [false, 0, -0, NaN, ""] as const) {
    assertThrows(
      () => cmp("a", "1").then(value),
      Error,
      "A ternary value must not be falsy",
    );
  }
});

Deno.test("ternary rejects falsy literal expression values", () => {
  assertThrows(() => cmp("a", "1").then(literal("")), Error, "must not be");
  assertThrows(() => cmp("a", "1").then(literal(0)), Error, "must not be");
  assertThrows(() => cmp("a", "1").then(literal(NaN)), Error, "must not be");
  for (
    const rawExpr of [
      "false",
      " false ",
      "null",
      " null ",
      "NaN",
      "0",
      " 0 ",
      "-0",
      "0.0",
      "-0.0",
      "0x0",
      "0o0",
      "0e0",
      "0.0e-2",
      "''",
      " '' ",
    ]
  ) {
    assertThrows(
      () => cmp("a", "1").then(expr(rawExpr)),
      Error,
      "A ternary value must not be falsy",
    );
  }
});

Deno.test("ternary rejects falsy values in elseIf branches", () => {
  for (const value of ["", NaN, expr("null"), expr("-0"), expr("0.0")]) {
    assertThrows(
      () => cmp("a", "1").then("x").elseIf(cmp("b", "2")).then(value),
      Error,
      "A ternary value must not be falsy",
    );
  }
});

Deno.test("ternary allows falsy else values and dynamic then values", () => {
  // the fallback is the last operand, so a falsy value there is fine
  assertEquals(
    cmp("a", "1").then("x").else("").expression,
    "a == '1' && 'x' || ''",
  );
  assertEquals(
    cmp("a", "1").then(true).else(false).expression.endsWith("false"),
    true,
  );
  assertEquals(
    cmp("a", "1").then("x").else(expr("null")).expression,
    "a == '1' && 'x' || null",
  );
  // truthy literals and dynamic values are allowed
  assertEquals(
    cmp("a", "1").then(expr("matrix.value")).else("x").expression,
    "a == '1' && matrix.value || 'x'",
  );
  for (
    const truthy of [
      "1",
      "0.1",
      "0x1",
      "Infinity",
      "'0'",
      "'false'",
      "'null'",
      "' '",
      "",
      "   ",
    ]
  ) {
    assertEquals(
      cmp("a", "1").then(expr(truthy)).else("x").expression,
      `a == '1' && ${truthy} || 'x'`,
    );
  }
  assertEquals(
    cmp("a", "1").then(expr("false || 'y'")).else("x").expression,
    "a == '1' && (false || 'y') || 'x'",
  );
});

Deno.test("ternary with an expression value", () => {
  const v = cmp("a", "1").then(expr("matrix.runner")).else("ubuntu-latest");
  assertEquals(v.expression, "a == '1' && matrix.runner || 'ubuntu-latest'");
});

Deno.test("ternary elseIf adds a branch", () => {
  const v = cmp("a", "1")
    .then("x")
    .elseIf(cmp("b", "2"))
    .then("y")
    .else("z");
  assertEquals(v.expression, "a == '1' && 'x' || b == '2' && 'y' || 'z'");
});

Deno.test("ternary elseIf chains multiple branches", () => {
  const v = cmp("a", "1")
    .then("x")
    .elseIf(cmp("b", "2"))
    .then("y")
    .elseIf(cmp("c", "3"))
    .then("w")
    .else("z");
  assertEquals(
    v.expression,
    "a == '1' && 'x' || b == '2' && 'y' || c == '3' && 'w' || 'z'",
  );
});

Deno.test("ternary parenthesizes an or condition", () => {
  const v = cmp("a", "1").or(cmp("b", "2")).then("x").else("y");
  assertEquals(v.expression, "(a == '1' || b == '2') && 'x' || 'y'");
});

Deno.test("ternary parenthesizes a raw or condition", () => {
  const v = raw("a || b").then("x").else("y");
  assertEquals(v.expression, "(a || b) && 'x' || 'y'");
});

Deno.test("ternary does not parenthesize an and condition", () => {
  const v = cmp("a", "1").and(cmp("b", "2")).then("x").else("y");
  assertEquals(v.expression, "a == '1' && b == '2' && 'x' || 'y'");
});

Deno.test("ternary parenthesizes a nested ternary value", () => {
  const inner = cmp("a", "1").then("x").else("y");
  const outer = cmp("b", "2").then(inner).else("z");
  assertEquals(outer.expression, "b == '2' && (a == '1' && 'x' || 'y') || 'z'");
});

Deno.test("ternary parenthesizes a nested ternary in the else branch", () => {
  const inner = cmp("a", "1").then("x").else("y");
  const outer = cmp("b", "2").then("q").else(inner);
  assertEquals(outer.expression, "b == '2' && 'q' || (a == '1' && 'x' || 'y')");
});

Deno.test("ternary does not parenthesize a concat value", () => {
  const v = cmp("a", "1").then(concat("build-", expr("matrix.os"))).else(
    "none",
  );
  assertEquals(
    v.expression,
    "a == '1' && format('build-{0}', matrix.os) || 'none'",
  );
});

Deno.test("ternary collects sources from conditions and values", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const s3 = { id: "s3" };
  const v = cmp("a", "1", [s1])
    .then(new ExpressionValue("steps.b.outputs.x", s2))
    .else(new ExpressionValue("steps.c.outputs.y", s3));
  assertEquals(v[internal.allSources].size, 3);
  assertEquals(v[internal.allSources].has(s1), true);
  assertEquals(v[internal.allSources].has(s2), true);
  assertEquals(v[internal.allSources].has(s3), true);
});

Deno.test("ternary collects sources from elseIf branches", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const v = cmp("a", "1", [s1])
    .then("x")
    .elseIf(cmp("b", "2", [s2]))
    .then("y")
    .else("z");
  assertEquals(v[internal.allSources].size, 2);
});

Deno.test("elseIf does not leak sources into the builder it came from", () => {
  const s2 = { id: "s2" };
  const builder = cmp("a", "1").then("x");
  builder.elseIf(cmp("b", "2", [s2]));
  assertEquals(builder.else("z")[internal.allSources].size, 0);
});

Deno.test("ternary can be used as a concat part", () => {
  const v = concat("os-", cmp("a", "1").then("linux").else("macos"));
  assertEquals(
    v.expression,
    "format('os-{0}', a == '1' && 'linux' || 'macos')",
  );
});

// --- conditions helpers ---

Deno.test("conditions.status functions", () => {
  assertEquals(conditions.status.always().toExpression(), "always()");
  assertEquals(conditions.status.success().toExpression(), "success()");
  assertEquals(conditions.status.failure().toExpression(), "failure()");
  assertEquals(conditions.status.cancelled().toExpression(), "cancelled()");
});

Deno.test("conditions.status.always() is not treated as always-true", () => {
  // it is a runtime function call, so it must survive simplification
  assertEquals(conditions.status.always().isAlwaysTrue(), false);
  assertEquals(
    conditions.status.always().and(cmp("a", "1")).toExpression(),
    "always() && a == '1'",
  );
});

Deno.test("status check functions are preserved when ORed with always-true", () => {
  const s = { id: "s1" };
  assertEquals(
    conditions.status.always().or(conditions.isTrue()).toExpression(),
    "always()",
  );
  assertEquals(
    conditions.isTrue().or(conditions.status.always()).toExpression(),
    "always()",
  );
  assertEquals(
    conditions.status.failure().or(conditions.isTrue()).toExpression(),
    "always()",
  );
  assertEquals(
    conditions.status.success().or(conditions.isTrue()).toExpression(),
    "always()",
  );
  assertEquals(
    conditions.status.cancelled().or(conditions.isTrue()).toExpression(),
    "always()",
  );
  const sourced = conditions.status.always().and(cmp("a", "1", [s])).or(true);
  assertEquals(sourced.toExpression(), "always()");
  assertEquals(sourced.sources.size, 0);
  // case-insensitive raw status calls are recognized
  assertEquals(
    raw("ALWAYS()").or(conditions.isTrue()).toExpression(),
    "always()",
  );
  assertEquals(
    raw("Failure()").or(conditions.isTrue()).toExpression(),
    "always()",
  );
  // status names inside string literals or property/identifier names do not match
  assertEquals(
    expr("x").equals("always()").or(conditions.isTrue()).toExpression(),
    "true",
  );
  assertEquals(
    expr("x").equals("it's always()").or(conditions.isTrue()).toExpression(),
    "true",
  );
  assertEquals(
    raw("steps.always()").or(conditions.isTrue()).toExpression(),
    "true",
  );
  assertEquals(
    raw("foo_always()").or(conditions.isTrue()).toExpression(),
    "true",
  );
});

Deno.test("absorption does not drop the only status check function", () => {
  const a = cmp("a", "1");
  assertEquals(
    conditions.status.always().and(a).or(a).toExpression(),
    "(always() && a == '1') || a == '1'",
  );
  assertEquals(
    conditions.status.failure().and(a).or(a).toExpression(),
    "(failure() && a == '1') || a == '1'",
  );
  assertEquals(
    conditions.status.success().and(a).or(a).toExpression(),
    "(success() && a == '1') || a == '1'",
  );
  assertEquals(
    conditions.status.cancelled().and(a).or(a).toExpression(),
    "(cancelled() && a == '1') || a == '1'",
  );
  assertEquals(
    conditions.status.always().or(a).and(a).toExpression(),
    "(always() || a == '1') && a == '1'",
  );
  // when another surviving term has a status check, absorption still applies
  assertEquals(
    conditions.status.always().and(a).or(conditions.status.always())
      .toExpression(),
    "always()",
  );
});

Deno.test("conditions.isTag without a tag matches any tag", () => {
  assertEquals(
    conditions.isTag().toExpression(),
    "startsWith(github.ref, 'refs/tags/')",
  );
});

Deno.test("conditions.isTag with a tag matches that tag", () => {
  assertEquals(
    conditions.isTag("v1.0.0").toExpression(),
    "github.ref == 'refs/tags/v1.0.0'",
  );
});

Deno.test("conditions.isBranch", () => {
  assertEquals(
    conditions.isBranch("main").toExpression(),
    "github.ref == 'refs/heads/main'",
  );
});

Deno.test("conditions.isEvent and isPr", () => {
  assertEquals(
    conditions.isEvent("workflow_dispatch").toExpression(),
    "github.event_name == 'workflow_dispatch'",
  );
  assertEquals(
    conditions.isPr().toExpression(),
    "github.event_name == 'pull_request'",
  );
});

Deno.test("conditions.isRepository", () => {
  assertEquals(
    conditions.isRepository("denoland/deno").toExpression(),
    "github.repository == 'denoland/deno'",
  );
});

Deno.test("conditions.isDraftPr", () => {
  assertEquals(
    conditions.isDraftPr().toExpression(),
    "github.event.pull_request.draft == true",
  );
});

Deno.test("conditions.hasPrLabel", () => {
  assertEquals(
    conditions.hasPrLabel("ci-full").toExpression(),
    "contains(github.event.pull_request.labels.*.name, 'ci-full')",
  );
});

Deno.test("conditions.isRunnerOs and isRunnerArch", () => {
  assertEquals(
    conditions.isRunnerOs("Linux").toExpression(),
    "runner.os == 'Linux'",
  );
  assertEquals(
    conditions.isRunnerArch("ARM64").toExpression(),
    "runner.arch == 'ARM64'",
  );
});

Deno.test("conditions helpers carry no sources", () => {
  assertEquals(conditions.isTag().sources.size, 0);
  assertEquals(conditions.isPr().sources.size, 0);
});

Deno.test("conditions compose into a release condition", () => {
  const c = conditions.isTag()
    .and(conditions.isRepository("denoland/deno"))
    .and(conditions.isPr().not());
  assertEquals(
    c.toExpression(),
    "startsWith(github.ref, 'refs/tags/') && " +
      "github.repository == 'denoland/deno' && " +
      "github.event_name != 'pull_request'",
  );
});

// --- isAlwaysTrue / isAlwaysFalse helpers ---

Deno.test("isAlwaysTrue/isAlwaysFalse with strings", () => {
  assertEquals(isAlwaysTrue("true"), true);
  assertEquals(isAlwaysTrue("false"), false);
  assertEquals(isAlwaysTrue("github.ref == 'main'"), false);
  assertEquals(isAlwaysFalse("false"), true);
  assertEquals(isAlwaysFalse("true"), false);
});

Deno.test("isAlwaysTrue/isAlwaysFalse with an ExpressionValue", () => {
  assertEquals(isAlwaysTrue(expr("github.ref")), false);
  assertEquals(isAlwaysFalse(expr("github.ref")), false);
  assertEquals(isAlwaysTrue(expr("true")), true);
  assertEquals(isAlwaysFalse(expr("true")), false);
  assertEquals(isAlwaysFalse(expr("false")), true);
  assertEquals(isAlwaysTrue(expr("false")), false);
});

Deno.test("isAlwaysTrue with a negated always-false condition", () => {
  assertEquals(isAlwaysTrue(conditions.isFalse().not()), true);
});

Deno.test("isPossiblyTrue reflects always-false", () => {
  assertEquals(conditions.isFalse().isPossiblyTrue(), false);
  assertEquals(conditions.isTrue().isPossiblyTrue(), true);
  assertEquals(cmp("a", "1").isPossiblyTrue(), true);
});

// --- sourcesFrom ---

Deno.test("sourcesFrom collects from values and conditions", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const set = sourcesFrom(
    new ExpressionValue("a", s1),
    cmp("b", "2", [s2]),
  );
  assertEquals(set.size, 2);
  assertEquals(set.has(s1), true);
  assertEquals(set.has(s2), true);
});

Deno.test("sourcesFrom deduplicates and tolerates missing sources", () => {
  const s1 = { id: "s1" };
  const set = sourcesFrom(
    new ExpressionValue("a", s1),
    new ExpressionValue("b", s1),
    new ExpressionValue("c"),
  );
  assertEquals(set.size, 1);
});

Deno.test("ExpressionValue built from a source set tracks every source", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const v = new ExpressionValue("a", new Set([s1, s2]));
  assertEquals(v[internal.allSources].size, 2);
  assertEquals(v.equals("x").sources.size, 2);
});

// --- flattening ---

Deno.test("flattenAnd flattens nested ands only", () => {
  const c = cmp("a", "1").and(cmp("b", "2")).and(cmp("c", "3"));
  assertEquals(c[internal.flattenAnd]().map((t) => t.toExpression()), [
    "a == '1'",
    "b == '2'",
    "c == '3'",
  ]);
  assertEquals(c[internal.flattenOr]().length, 1);
});

Deno.test("flattenOr flattens nested ors only", () => {
  const c = cmp("a", "1").or(cmp("b", "2")).or(cmp("c", "3"));
  assertEquals(c[internal.flattenOr]().map((t) => t.toExpression()), [
    "a == '1'",
    "b == '2'",
    "c == '3'",
  ]);
  assertEquals(c[internal.flattenAnd]().length, 1);
});

Deno.test("getAndTerms returns and terms but not or terms", () => {
  assertEquals(cmp("a", "1").and(cmp("b", "2"))[internal.getAndTerms](), [
    "a == '1'",
    "b == '2'",
  ]);
  assertEquals(cmp("a", "1").or(cmp("b", "2"))[internal.getAndTerms](), [
    "a == '1' || b == '2'",
  ]);
});

// --- and/or source propagation ---

Deno.test("and(false) drops sources of both sides", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const c = cmp("a", "1", [s1]).and(new RawCondition("false", new Set([s2])));
  assertEquals(c.toExpression(), "false");
  assertEquals(c.sources.size, 0);
});

Deno.test("or(true) drops sources of both sides", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const c = cmp("a", "1", [s1]).or(new RawCondition("true", new Set([s2])));
  assertEquals(c.toExpression(), "true");
  assertEquals(c.sources.size, 0);
});

Deno.test("and/or with boolean arguments preserve or drop sources based on surviving operands", () => {
  const s1 = { id: "s1" };
  assertEquals(cmp("a", "1", [s1]).and(true).sources.size, 1);
  assertEquals(cmp("a", "1", [s1]).and(false).sources.size, 0);
  assertEquals(cmp("a", "1", [s1]).or(true).sources.size, 0);
  assertEquals(cmp("a", "1", [s1]).or(false).sources.size, 1);
});

Deno.test("and keeps sources when every right term is already present", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const s3 = { id: "s3" };
  const c = raw("a", [s1]).and(raw("b", [s2])).and(raw("a", [s3]));
  assertEquals(c.toExpression(), "a && b");
  assertEquals(c.sources.size, 3);
  assertEquals(c.sources.has(s3), true);
});

Deno.test("or keeps sources when every right term is already present", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const c = cmp("a", "1", [s1]).or(cmp("a", "1", [s2]));
  assertEquals(c.toExpression(), "a == '1'");
  assertEquals(c.sources.size, 2);
});

Deno.test("withSources returns the same condition when nothing is added", () => {
  const s1 = { id: "s1" };
  const c = cmp("a", "1", [s1]);
  assertStrictEquals(c[internal.withSources](new Set([s1])), c);
  assertStrictEquals(c[internal.withSources](new Set()), c);
});

Deno.test("withSources preserves rendering for every condition kind", () => {
  const s = { id: "s1" };
  const extra = new Set([s]);
  const kinds = [
    cmp("a", "1"),
    fn("always", []),
    raw("matrix.skip"),
    cmp("a", "1").not(),
    cmp("a", "1").and(cmp("b", "2")),
  ];
  for (const c of kinds) {
    const withExtra = c[internal.withSources](extra);
    assertEquals(withExtra.toExpression(), c.toExpression());
    assertEquals(withExtra.sources.has(s), true);
  }
});

Deno.test("deduplicated and keeps sources from the dropped term", () => {
  const s1 = { id: "s1" };
  const s2 = { id: "s2" };
  const s3 = { id: "s3" };
  // b is duplicated across both sides but carries a different source
  const c = cmp("a", "1", [s1]).and(cmp("b", "2", [s2]))
    .and(cmp("b", "2", [s3]).and(cmp("c", "3")));
  assertEquals(c.toExpression(), "a == '1' && b == '2' && c == '3'");
  assertEquals(c.sources.size, 3);
});

Deno.test("absorption drops sources of absorbed terms even when multiple terms survive", () => {
  const sA = { id: "a" };
  const sB1 = { id: "b1" };
  const sB2 = { id: "b2" };
  const sB3 = { id: "b3" };
  const sC = { id: "c" };

  const a = cmp("a", "1", [sA]);
  const b = cmp("b", "2");
  const c = cmp("c", "3", [sC]);

  // && absorption leaving 2 surviving terms
  const and1 = a.or(b).and(c).and(b);
  assertEquals(and1.toExpression(), "c == '3' && b == '2'");
  assertEquals(and1.sources.has(sA), false);
  assertEquals(and1.sources.has(sC), true);

  const and2 = a.or(b).and(b.and(c));
  assertEquals(and2.toExpression(), "b == '2' && c == '3'");
  assertEquals(and2.sources.has(sA), false);
  assertEquals(and2.sources.has(sC), true);

  // symmetric || absorption leaving 2 surviving terms
  const or1 = a.and(b).or(c).or(b);
  assertEquals(or1.toExpression(), "c == '3' || b == '2'");
  assertEquals(or1.sources.has(sA), false);
  assertEquals(or1.sources.has(sC), true);

  // sources on the matching child of an absorbed compound are preserved
  const kept = a.or(cmp("b", "2", [sB1])).and(c).and(cmp("b", "2", [sB2]));
  assertEquals(kept.toExpression(), "c == '3' && b == '2'");
  assertEquals(kept.sources.has(sA), false);
  assertEquals(kept.sources.has(sB1), true);
  assertEquals(kept.sources.has(sB2), true);
  assertEquals(kept.sources.has(sC), true);

  // single surviving term still carries the matching child's sources
  const single = a.or(cmp("b", "2", [sB1])).and(cmp("b", "2", [sB2]));
  assertEquals(single.toExpression(), "b == '2'");
  assertEquals(single.sources.has(sA), false);
  assertEquals(single.sources.has(sB1), true);
  assertEquals(single.sources.has(sB2), true);

  // absorbed compound on the right side drops its source
  const rightAbsorbed = c.and(b).and(a.or(b));
  assertEquals(rightAbsorbed.toExpression(), "c == '3' && b == '2'");
  assertEquals(rightAbsorbed.sources.has(sA), false);
  assertEquals(rightAbsorbed.sources.has(sC), true);

  // per-term deduplication source merge survives later absorption
  const dedupThenAbsorb = a.and(cmp("b", "2", [sB1]))
    .and(cmp("b", "2", [sB2]))
    .or(cmp("b", "2", [sB3]));
  assertEquals(dedupThenAbsorb.toExpression(), "b == '2'");
  assertEquals(dedupThenAbsorb.sources.has(sA), false);
  assertEquals(dedupThenAbsorb.sources.has(sB1), true);
  assertEquals(dedupThenAbsorb.sources.has(sB2), true);
  assertEquals(dedupThenAbsorb.sources.has(sB3), true);

  // status-check preservation alongside an absorbed term still drops the absorbed source
  const withStatus = conditions.status.always().or(b).and(a.or(b)).and(b);
  assertEquals(withStatus.toExpression(), "(always() || b == '2') && b == '2'");
  assertEquals(withStatus.sources.has(sA), false);

  // wrapper-level sources on a non-absorbed side survive absorption on the other side
  const bc = b.and(cmp("c", "3")).not()
    .and(b.and(cmp("c", "3", [sC])).not())
    .not();
  const wrapperPreserved = a.or(b).and(bc);
  assertEquals(wrapperPreserved.toExpression(), "b == '2' && c == '3'");
  assertEquals(wrapperPreserved.sources.has(sA), false);
  assertEquals(wrapperPreserved.sources.has(sC), true);

  // deduplicating nested OR compounds preserves inner leaf sources across subsequent absorption
  const untypedC = cmp("c", "3");
  const nestedDedupThenAbsorb = b.or(untypedC)
    .and(b.or(cmp("c", "3", [sC])))
    .and(untypedC);
  assertEquals(nestedDedupThenAbsorb.toExpression(), "c == '3'");
  assertEquals(nestedDedupThenAbsorb.sources.has(sC), true);

  // wrapper-only sources on an otherwise-absorbable compound or its enclosing
  // operand prevent absorption from dropping those sources
  const rawOrWithWrapper = new ExpressionValue("b == '2' || c == '3'", sC)
    .not();
  const orWrapper = b.or(untypedC).not().and(rawOrWithWrapper).not();
  const andWithOrWrapper = orWrapper.and(untypedC);
  assertEquals(andWithOrWrapper.sources.has(sC), true);

  const rawAndWithWrapper = new ExpressionValue("c == '3' && d == '4'", sC)
    .not();
  const andWrapper = untypedC.and(cmp("d", "4")).not().and(rawAndWithWrapper)
    .not();
  const orWithAndWrapper = untypedC.or(andWrapper);
  assertEquals(orWithAndWrapper.sources.has(sC), true);

  const enclosingBase = cmp("d", "4").and(untypedC.or(cmp("e", "5")));
  const enclosingWrapper = enclosingBase.not()
    .and(new ExpressionValue(enclosingBase.toExpression(), sC).not())
    .not();
  assertEquals(enclosingWrapper.and(untypedC).sources.has(sC), true);
  assertEquals(untypedC.and(enclosingWrapper).sources.has(sC), true);
});

// --- concat edge cases ---

Deno.test("concat ignores empty string parts", () => {
  const v = concat("", expr("x"), "");
  assertEquals(v.expression, "format('{0}', x)");
  assertEquals(v.toString(), "${{ x }}");
});

Deno.test("concat of two expressions with nothing between them", () => {
  const v = concat(expr("x"), expr("y"));
  assertEquals(v.expression, "format('{0}{1}', x, y)");
  assertEquals(v.toString(), "${{ x }}${{ y }}");
});

Deno.test("concat with a single number returns an inline value", () => {
  assertEquals(concat(8080).toString(), "8080");
  // concatenation produces a string, so the number renders as a quoted one
  assertEquals(concat(8080).expression, "'8080'");
});

Deno.test("every concat path renders a lone number the same way", () => {
  const expected = concat(8080).expression;
  assertEquals(concat(8080, "").expression, expected);
  assertEquals(concat("", 8080).expression, expected);
  assertEquals(concat(concat(8080)).expression, expected);
  assertEquals(concat(80, 80).expression, expected);
});

Deno.test("concat escapes quotes coming from a literal part", () => {
  const v = concat(literal("it's-"), expr("matrix.os"));
  assertEquals(v.expression, "format('it''s-{0}', matrix.os)");
  assertEquals(v.toString(), "it's-${{ matrix.os }}");
});

Deno.test("concat repeats an expression that appears twice", () => {
  const v = concat(expr("x"), "-", expr("x"));
  assertEquals(v.expression, "format('{0}-{1}', x, x)");
});

Deno.test("concat of a concat result is stable", () => {
  const inner = concat("a-", expr("x"));
  assertEquals(concat(inner).expression, inner.expression);
  assertEquals(concat(inner, "").expression, inner.expression);
});

Deno.test("concat preserves sources through nesting", () => {
  const s1 = { id: "s1" };
  const inner = concat("a-", new ExpressionValue("steps.a.outputs.x", s1));
  const outer = concat(inner, "-b");
  assertEquals(outer[internal.allSources].size, 1);
  assertEquals(outer[internal.allSources].has(s1), true);
});

Deno.test("concat result can be negated", () => {
  const v = concat("a-", expr("x"));
  assertEquals(v.not().toExpression(), "!(format('a-{0}', x))");
});

// --- fromJSON / toJSON round trips ---

Deno.test("toJSON of fromJSON round trips the expression text", () => {
  const v = toJSON(fromJSON(expr("needs.setup.outputs.matrix")));
  assertEquals(v.expression, "toJSON(fromJSON(needs.setup.outputs.matrix))");
});

Deno.test("fromJSON of toJSON round trips the expression text", () => {
  const v = fromJSON(toJSON(expr("github.event")));
  assertEquals(v.expression, "fromJSON(toJSON(github.event))");
});

Deno.test("fromJSON of a string carries no sources", () => {
  assertEquals(fromJSON("[1, 2]")[internal.allSources].size, 0);
});

Deno.test("fromJSON result supports comparisons", () => {
  const v = fromJSON(expr("needs.setup.outputs.flag"));
  assertEquals(
    v.equals(true).toExpression(),
    "fromJSON(needs.setup.outputs.flag) == true",
  );
});

// --- hashFiles edge cases ---

Deno.test("hashFiles without patterns throws", () => {
  assertThrows(
    () => hashFiles(),
    Error,
    "hashFiles requires at least one pattern.",
  );
});

Deno.test("hashFiles mixes string and expression patterns", () => {
  const s = { id: "s1" };
  const v = hashFiles("deno.lock", new ExpressionValue("matrix.extra", s));
  assertEquals(v.expression, "hashFiles('deno.lock', matrix.extra)");
  assertEquals(v[internal.allSources].has(s), true);
});

// --- expr.defineObj error path ---

Deno.test("expr.defineObj throws for unsupported value types", () => {
  assertThrows(
    () => expr.defineObj({ bad: null }),
    Error,
    'Unsupported value type for key "bad"',
  );
  assertThrows(
    () => expr.defineObj({ bad: { nested: true } }),
    Error,
    'Unsupported value type for key "bad"',
  );
});

Deno.test("expr.defineObj keeps keys and is usable in conditions", () => {
  const m = expr.defineObj({ os: "linux", count: 2, skip: false });
  assertEquals(Object.keys(m), ["os", "count", "skip"]);
  assertEquals(m.skip.or(m.os.equals("linux")).toExpression(), "true");
});

Deno.test("ExprOf distributes over union types matching runtime values", () => {
  type AssertTrue<T extends true> = T;
  type IsExact<A, B> = (<T>() => T extends A ? 1 : 2) extends
    (<T>() => T extends B ? 1 : 2) ? true : false;

  const _boolCheck: AssertTrue<IsExact<ExprOf<boolean>, Condition>> = true;
  const _strCheck: AssertTrue<IsExact<ExprOf<string>, ExpressionValue>> = true;
  const _unionCheck: AssertTrue<
    IsExact<ExprOf<string | boolean>, Condition | ExpressionValue>
  > = true;
  const _mixedExprCheck: AssertTrue<
    IsExact<ExprOf<Condition | ExpressionValue>, Condition | ExpressionValue>
  > = true;
  const _exprOrFalseCheck: AssertTrue<
    IsExact<ExprOf<ExpressionValue | false>, Condition | ExpressionValue>
  > = true;
  const _unknownCheck: AssertTrue<
    IsExact<ExprOf<unknown>, Condition | ExpressionValue>
  > = true;
  const _neverCheck: AssertTrue<IsExact<ExprOf<never>, never>> = true;
  const _anyCheck: AssertTrue<
    // deno-lint-ignore no-explicit-any
    IsExact<ExprOf<any>, Condition | ExpressionValue>
  > = true;

  const val = true as string | boolean;
  const m = expr.defineObj({ val });
  const _defineObjCheck: AssertTrue<
    IsExact<typeof m.val, Condition | ExpressionValue>
  > = true;
  assertEquals(
    [
      _boolCheck,
      _strCheck,
      _unionCheck,
      _mixedExprCheck,
      _exprOrFalseCheck,
      _unknownCheck,
      _neverCheck,
      _anyCheck,
      _defineObjCheck,
    ],
    [true, true, true, true, true, true, true, true, true],
  );
  assertEquals(m.val instanceof Condition, true);
});

Deno.test("literal accepts union values spanning boolean and string | number", () => {
  type AssertTrue<T extends true> = T;
  type IsExact<A, B> = (<T>() => T extends A ? 1 : 2) extends
    (<T>() => T extends B ? 1 : 2) ? true : false;

  const boolResult = literal(true);
  const strResult = literal("linux");
  const numResult = literal(42);
  const unionInput = "linux" as string | number | boolean;
  const unionResult = literal(unionInput);
  const strOrBool = true as string | boolean;
  const strOrBoolResult = literal(strOrBool);

  const _boolCheck: AssertTrue<IsExact<typeof boolResult, Condition>> = true;
  const _strCheck: AssertTrue<IsExact<typeof strResult, ExpressionValue>> =
    true;
  const _numCheck: AssertTrue<IsExact<typeof numResult, ExpressionValue>> =
    true;
  const _unionCheck: AssertTrue<
    IsExact<typeof unionResult, ExpressionValue | Condition>
  > = true;
  const _strOrBoolCheck: AssertTrue<
    IsExact<typeof strOrBoolResult, ExpressionValue | Condition>
  > = true;

  assertEquals(
    [_boolCheck, _strCheck, _numCheck, _unionCheck, _strOrBoolCheck],
    [true, true, true, true, true],
  );
  assertEquals(unionResult instanceof ExpressionValue, true);
  assertEquals(strOrBoolResult instanceof Condition, true);
});

Deno.test("expr.defineObj handles __proto__ keys without mutating prototype", () => {
  const obj = expr.defineObj({ ["__proto__"]: "val", ok: true });
  assertEquals(Object.hasOwn(obj, "__proto__"), true);
  assertEquals(obj["__proto__"].expression, "'val'");
  assertEquals(obj.ok.toExpression(), "true");
  assertEquals(obj.toString(), "[object Object]");
});

Deno.test("explicit wrapper sources are preserved when the same source also appears on another child", () => {
  const setup: ExpressionSource = { id: "setup" };
  const c = expr("needs.setup.outputs.c").equals("3");
  const f = expr("github.ref").equals("refs/heads/main");
  const dWithSetup = new ExpressionValue("needs.setup.outputs.d", setup).equals(
    "4",
  );
  const e = expr("github.event_name").equals("push");

  // 1. && flattening + absorption masking
  const cf = c.and(f);
  const cfWithSetup = cf.not()
    .and(new ExpressionValue(cf.toExpression(), setup).not())
    .not();
  const andCond = cfWithSetup.and(dWithSetup.or(e)).and(e);
  assertEquals(andCond.sources.has(setup), true);

  // 2. symmetric || flattening + absorption masking
  const cfOr = c.or(f);
  const cfOrWithSetup = cfOr.not()
    .and(new ExpressionValue(cfOr.toExpression(), setup).not())
    .not();
  const orCond = cfOrWithSetup.or(dWithSetup.and(e)).or(e);
  assertEquals(orCond.sources.has(setup), true);

  // 3. duplicate-term merge masking in mergeDuplicateSources
  const sW: ExpressionSource = { id: "w" };
  const a = expr("a").equals("1");
  const b = expr("b").equals("2");
  const ab = a.or(b);
  const abWithW = ab.not()
    .and(new ExpressionValue(ab.toExpression(), sW).not())
    .not();
  const right = abWithW.and(b);
  const left = new ExpressionValue("a", sW).equals("1").or(b);
  const merged = left.and(right);
  assertEquals(merged.sources.has(sW), true);

  // 4. NotCondition.not() without wrapper sources does not turn child sources into wrapper sources
  const childSourced = new ExpressionValue("a", sW).equals("1").or(b);
  const doubleNegated = childSourced.not().not();
  const simplified = doubleNegated.and(b);
  assertEquals(simplified.toExpression(), "b == '2'");
  assertEquals(simplified.sources.has(sW), false);
});

Deno.test("deduplicatedLogical preserves sources across transitive absorption chains", () => {
  const setup: ExpressionSource = { id: "setup" };
  const a = expr("needs.setup.outputs.a").equals("1");
  const b = expr("needs.setup.outputs.b").equals("2");
  const d = expr("github.ref").equals("refs/heads/main");
  const rawAB = new RawCondition(
    "needs.setup.outputs.a == '1' || needs.setup.outputs.b == '2'",
    new Set([setup]),
  );

  const cond = b.and(rawAB.or(d)).and(a.or(b));
  assertEquals(cond.sources.has(setup), true);

  // symmetric || case
  const rawAndAB = new RawCondition(
    "needs.setup.outputs.a == '1' && needs.setup.outputs.b == '2'",
    new Set([setup]),
  );
  const orCond = b.or(rawAndAB.and(d)).or(a.and(b));
  assertEquals(orCond.sources.has(setup), true);
});

Deno.test("mergeDuplicateSources prefers structured AST over identically-rendered RawCondition", () => {
  const s1: ExpressionSource = { id: "s1" };
  const s2: ExpressionSource = { id: "s2" };
  const x = expr("matrix.x").equals("1");
  const y = new ExpressionValue("steps.check.outputs.ok", s1).equals("true");
  const structured = x.and(y);
  const rawEmpty = new RawCondition(structured.toExpression(), new Set());
  const rawSourced = new RawCondition(structured.toExpression(), new Set([s2]));

  // merging RawCondition first with structured LogicalCondition keeps AST
  const merged1 = rawEmpty.or(structured);
  assertEquals(merged1[internal.flattenAnd]().length, 2);
  assertEquals(merged1.sources.has(s1), true);

  // merging sourced RawCondition first keeps both AST and wrapper source
  const merged2 = rawSourced.or(structured);
  assertEquals(merged2[internal.flattenAnd]().length, 2);
  assertEquals(merged2.sources.has(s1), true);
  assertEquals(merged2.sources.has(s2), true);

  // nested RawCondition inside NotCondition upgrades when merged with structured
  const notRaw = new RawCondition(structured.toExpression(), new Set()).not();
  const notStruct = structured.not();
  const mergedNot = notRaw.and(notStruct).not();
  assertEquals(mergedNot[internal.flattenAnd]().length, 2);
  assertEquals(mergedNot.sources.has(s1), true);

  // NotCondition with wrapper-only sources returns target unchanged when donor adds nothing
  const notWithWrapper = mergeDuplicateSources(
    notStruct,
    new RawCondition(notStruct.toExpression(), new Set([s2])),
  );
  assertStrictEquals(
    mergeDuplicateSources(notWithWrapper, notStruct),
    notWithWrapper,
  );
  assertStrictEquals(
    mergeDuplicateSources(notWithWrapper, structured.not()),
    notWithWrapper,
  );
});

Deno.test("deduplicatedLogical drops narrower restored status-check compounds and preserves matching sources", () => {
  const sKeep: ExpressionSource = { id: "keep" };
  const sDrop: ExpressionSource = { id: "drop" };
  const x = expr("matrix.x").equals("1");
  const failure = conditions.status.failure();
  const dropped = new ExpressionValue("steps.drop.outputs.ok", sDrop).equals(
    "1",
  );

  // all permutations of chained .or() drop the strictly narrower status-check term
  const orPerms = [
    x.or(x.and(failure)).or(x.and(failure).and(dropped)),
    x.or(x.and(failure).and(dropped)).or(x.and(failure)),
    x.and(failure).or(x).or(x.and(failure).and(dropped)),
    x.and(failure).or(x.and(failure).and(dropped)).or(x),
    x.and(failure).and(dropped).or(x).or(x.and(failure)),
    x.and(failure).and(dropped).or(x.and(failure)).or(x),
  ];
  for (const cond of orPerms) {
    assertEquals(cond.sources.has(sDrop), false);
    assertEquals(cond.toExpression().includes("steps.drop"), false);
    assertEquals(cond.toExpression().includes("failure()"), true);
  }

  // symmetric chained .and() drops the strictly narrower restored status-check term
  const andPerms = [
    x.and(x.or(failure)).and(x.or(failure).or(dropped)),
    x.and(x.or(failure).or(dropped)).and(x.or(failure)),
    x.or(failure).and(x.or(failure).or(dropped)).and(x),
    x.or(failure).or(dropped).and(x.or(failure)).and(x),
  ];
  for (const cond of andPerms) {
    assertEquals(cond.sources.has(sDrop), false);
    assertEquals(cond.toExpression().includes("steps.drop"), false);
    assertEquals(cond.toExpression().includes("failure()"), true);
  }

  // matching child sources transfer onto surviving restored status-check compound
  const rawKeep = new RawCondition("steps.keep.outputs.ok == '1'", new Set());
  const typedKeep = new ExpressionValue("steps.keep.outputs.ok", sKeep).equals(
    "1",
  );
  const mergedOr = rawKeep
    .or(rawKeep.and(failure))
    .or(typedKeep.and(failure).and(dropped));
  assertEquals(mergedOr.sources.has(sKeep), true);
  assertEquals(mergedOr.sources.has(sDrop), false);

  const mergedAnd = rawKeep
    .and(rawKeep.or(failure))
    .and(typedKeep.or(failure).or(dropped));
  assertEquals(mergedAnd.sources.has(sKeep), true);
  assertEquals(mergedAnd.sources.has(sDrop), false);
});

Deno.test("mergeMatchingDisjunctiveChildSources indexes multi-donor arrays in a single pass regardless of order", () => {
  const sChk: ExpressionSource = { id: "chk" };
  const sWrap: ExpressionSource = { id: "wrap" };
  const x = expr("matrix.x").equals("1");
  const p = expr("matrix.p").equals("1");
  const w = expr("matrix.w").equals("1");
  const untypedChk = expr("steps.chk.outputs.ok").equals("true");
  const typedChk = new ExpressionValue("steps.chk.outputs.ok", sChk).equals(
    "true",
  );
  const rawOr = new RawCondition(untypedChk.or(p).toExpression(), new Set());
  const wrappedOr = untypedChk.or(p)[internal.withSources](new Set([sWrap]));
  const target = x.and(rawOr.or(w));

  for (
    const donors of [
      [typedChk, wrappedOr],
      [wrappedOr, typedChk],
    ]
  ) {
    const merged = mergeMatchingDisjunctiveChildSources(target, donors);
    assertEquals(merged.sources.has(sChk), true);
    assertEquals(merged.sources.has(sWrap), true);
  }
});

Deno.test("deduplicatedLogical transfers matching child sources onto surviving compound covers", () => {
  const sChk: ExpressionSource = { id: "chk" };
  const sDrop: ExpressionSource = { id: "drop" };
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("1");
  const z = expr("matrix.z").equals("1");
  const w = expr("matrix.w").equals("1");
  const untypedChk = expr("steps.chk.outputs.ok").equals("true");
  const typedChk = new ExpressionValue("steps.chk.outputs.ok", sChk).equals(
    "true",
  );
  const dropped = new ExpressionValue("steps.drop.outputs.v", sDrop).equals(
    "1",
  );

  // 1. plain || subset compound cover
  const condOr = x
    .or(untypedChk.and(z))
    .or(x.and(typedChk).and(z).and(dropped));
  assertEquals(
    condOr.toExpression(),
    "matrix.x == '1' || (steps.chk.outputs.ok == 'true' && matrix.z == '1')",
  );
  assertEquals(condOr.sources.has(sChk), true);
  assertEquals(condOr.sources.has(sDrop), false);

  // 2. status-check || subset compound cover (when survivingHasStatusCheck is true)
  const condStatus = x
    .or(untypedChk.and(conditions.status.failure()))
    .or(x.and(typedChk).and(conditions.status.failure()).and(dropped));
  assertEquals(
    condStatus.toExpression(),
    "matrix.x == '1' || (steps.chk.outputs.ok == 'true' && failure())",
  );
  assertEquals(condStatus.sources.has(sChk), true);
  assertEquals(condStatus.sources.has(sDrop), false);

  // 3. symmetric && subset compound cover
  const condAnd = x
    .and(untypedChk.or(z))
    .and(x.or(typedChk).or(z).or(dropped));
  assertEquals(
    condAnd.toExpression(),
    "matrix.x == '1' && (steps.chk.outputs.ok == 'true' || matrix.z == '1')",
  );
  assertEquals(condAnd.sources.has(sChk), true);
  assertEquals(condAnd.sources.has(sDrop), false);

  // 4. nested opposite-op covers for both || and && (both top-level and
  //    inside the nested opposite-op child, exercising recursive descent)
  const nestedOrTop = x
    .or(untypedChk.and(y.or(w)))
    .or(x.and(typedChk).and(y).and(dropped));
  assertEquals(
    nestedOrTop.toExpression(),
    "matrix.x == '1' || (steps.chk.outputs.ok == 'true' && (matrix.y == '1' || matrix.w == '1'))",
  );
  assertEquals(nestedOrTop.sources.has(sChk), true);
  assertEquals(nestedOrTop.sources.has(sDrop), false);

  const nestedOrInner = x
    .or(y.and(untypedChk.or(w)))
    .or(x.and(y).and(typedChk).and(dropped));
  assertEquals(
    nestedOrInner.toExpression(),
    "matrix.x == '1' || (matrix.y == '1' && (steps.chk.outputs.ok == 'true' || matrix.w == '1'))",
  );
  assertEquals(nestedOrInner.sources.has(sChk), true);
  assertEquals(nestedOrInner.sources.has(sDrop), false);

  const nestedAndTop = x
    .and(untypedChk.or(y.and(w)))
    .and(x.or(typedChk).or(y).or(dropped));
  assertEquals(
    nestedAndTop.toExpression(),
    "matrix.x == '1' && (steps.chk.outputs.ok == 'true' || (matrix.y == '1' && matrix.w == '1'))",
  );
  assertEquals(nestedAndTop.sources.has(sChk), true);
  assertEquals(nestedAndTop.sources.has(sDrop), false);

  const nestedAndInner = x
    .and(y.or(untypedChk.and(w)))
    .and(x.or(y).or(typedChk).or(dropped));
  assertEquals(
    nestedAndInner.toExpression(),
    "matrix.x == '1' && (matrix.y == '1' || (steps.chk.outputs.ok == 'true' && matrix.w == '1'))",
  );
  assertEquals(nestedAndInner.sources.has(sChk), true);
  assertEquals(nestedAndInner.sources.has(sDrop), false);

  // 5. absorbed donors with nested opposite-op children transfer leaf sources
  //    for both || and &&
  const p = expr("matrix.p").equals("1");
  const sA: ExpressionSource = { id: "a" };
  const sB: ExpressionSource = { id: "b" };
  const untypedA = expr("steps.a.outputs.ok").equals("true");
  const untypedB = expr("steps.b.outputs.ok").equals("true");
  const typedA = new ExpressionValue("steps.a.outputs.ok", sA).equals("true");
  const typedB = new ExpressionValue("steps.b.outputs.ok", sB).equals("true");

  const donorOrSingle = x.or(untypedChk).or(x.and(typedChk.or(p)));
  assertEquals(donorOrSingle.sources.has(sChk), true);

  const donorOrCompound = x
    .or(untypedChk.and(z))
    .or(x.and(typedChk.or(p)).and(z).and(dropped));
  assertEquals(donorOrCompound.sources.has(sChk), true);
  assertEquals(donorOrCompound.sources.has(sDrop), false);

  const donorOrMulti = x
    .or(y.and(untypedA.or(untypedB).or(w)))
    .or(x.and(y).and(typedA.or(typedB)).and(dropped));
  assertEquals(donorOrMulti.sources.has(sA), true);
  assertEquals(donorOrMulti.sources.has(sB), true);
  assertEquals(donorOrMulti.sources.has(sDrop), false);

  const donorAndSingle = x.and(untypedChk).and(x.or(typedChk.and(p)));
  assertEquals(donorAndSingle.sources.has(sChk), true);

  const donorAndCompound = x
    .and(untypedChk.or(z))
    .and(x.or(typedChk.and(p)).or(z).or(dropped));
  assertEquals(donorAndCompound.sources.has(sChk), true);
  assertEquals(donorAndCompound.sources.has(sDrop), false);

  const donorAndMulti = x
    .and(y.or(untypedA.and(untypedB).and(w)))
    .and(x.or(y).or(typedA.and(typedB)).or(dropped));
  assertEquals(donorAndMulti.sources.has(sA), true);
  assertEquals(donorAndMulti.sources.has(sB), true);
  assertEquals(donorAndMulti.sources.has(sDrop), false);

  // 6. multi-round RawCondition upgrade inside a surviving cover unlocks
  //    earlier absorbed donor in the per-cover fixed-point loop
  const rawOr = new RawCondition(untypedChk.or(p).toExpression(), new Set());
  for (
    const multiRound of [
      orConditions([
        x,
        y.and(rawOr.or(w)),
        x.and(y).and(typedChk).and(dropped),
        x.and(y).and(untypedChk.or(p)).and(z),
      ]),
      orConditions([
        x,
        y.and(rawOr.or(w)),
        x.and(y).and(untypedChk.or(p)).and(z),
        x.and(y).and(typedChk).and(dropped),
      ]),
    ]
  ) {
    assertEquals(multiRound.sources.has(sChk), true);
    assertEquals(multiRound.sources.has(sDrop), false);
  }
});

Deno.test("deduplicatedLogical preserves nested wrapper-only sources on dropped children", () => {
  const sChk: ExpressionSource = { id: "chk" };
  const sWrap: ExpressionSource = { id: "wrap" };
  const sDrop: ExpressionSource = { id: "drop" };
  const b = expr("matrix.b").equals("2");
  const d = expr("matrix.d").equals("4");
  const x = expr("matrix.x").equals("1");
  const untypedChk = expr("steps.chk.outputs.ok").equals("true");

  // 1. nested || wrapper inside && is not dropped by || absorption
  const rawOrWithWrapper = new ExpressionValue(
    b.or(untypedChk).toExpression(),
    sChk,
  ).not();
  const orWrapper = b.or(untypedChk).not().and(rawOrWithWrapper).not();
  const andWithOrWrapper = orWrapper.and(untypedChk);
  const orRes = andWithOrWrapper.or(untypedChk);
  assertEquals(orRes.sources.has(sChk), true);

  // 2. symmetric nested && wrapper inside || is not dropped by && absorption
  const rawAndWithWrapper = new ExpressionValue(
    b.and(untypedChk).toExpression(),
    sChk,
  ).not();
  const andWrapper = b.and(untypedChk).not().and(rawAndWithWrapper).not();
  const orWithAndWrapper = untypedChk.or(andWrapper);
  const andRes = orWithAndWrapper.and(untypedChk);
  assertEquals(andRes.sources.has(sChk), true);

  // 3. nested NotCondition wrapper inside && is not dropped by || absorption
  const notWrapper = untypedChk.and(d).not()[internal.withSources](
    new Set([sChk]),
  );
  const notRes = untypedChk.and(notWrapper).or(untypedChk);
  assertEquals(notRes.sources.has(sChk), true);

  // 4. wrapper-bearing child that matches an unwrapped surviving sibling still
  //    allows absorption and propagates the wrapper source onto the survivor
  const unwrappedNot = b.and(d).not();
  const wrappedNot = unwrappedNot[internal.withSources](new Set([sWrap]));
  const dropLeaf = new ExpressionValue("steps.drop.outputs.v", sDrop).equals(
    "1",
  );
  const absorbed = unwrappedNot.or(wrappedNot.and(x).and(dropLeaf));
  assertEquals(
    absorbed.toExpression(),
    "!(matrix.b == '2' && matrix.d == '4')",
  );
  assertEquals(absorbed.sources.has(sWrap), true);
  assertEquals(absorbed.sources.has(sDrop), false);
});

Deno.test("deduplicatedLogical transfers whole-compound RawCondition sources onto surviving compounds", () => {
  const sChk: ExpressionSource = { id: "chk" };
  const sDrop: ExpressionSource = { id: "drop" };
  const a = expr("matrix.a").equals("1");
  const d = expr("matrix.d").equals("4");
  const x = expr("matrix.x").equals("1");
  const y = expr("matrix.y").equals("2");
  const untypedChk = expr("steps.chk.outputs.ok").equals("true");
  const dropLeaf = new ExpressionValue("steps.drop.outputs.v", sDrop).equals(
    "1",
  );

  // 1. || absorption: surviving structured `a && untypedChk` inherits sources
  //    from an absorbed `RawCondition("a && untypedChk") && d && dropLeaf`
  const ab = a.and(untypedChk);
  const rawAB = new RawCondition(ab.toExpression(), new Set([sChk]));
  for (
    const res of [
      ab.or(rawAB.and(d).and(dropLeaf)),
      rawAB.and(d).and(dropLeaf).or(ab),
    ]
  ) {
    assertEquals(res.toExpression(), ab.toExpression());
    assertEquals(res.sources.has(sChk), true);
    assertEquals(res.sources.has(sDrop), false);
  }

  // 2. && absorption: surviving structured `a || untypedChk` inherits sources
  //    from an absorbed `RawCondition("a || untypedChk") || d || dropLeaf`
  const aOrChk = a.or(untypedChk);
  const rawAOrChk = new RawCondition(aOrChk.toExpression(), new Set([sChk]));
  for (
    const res of [
      aOrChk.and(rawAOrChk.or(d).or(dropLeaf)),
      rawAOrChk.or(d).or(dropLeaf).and(aOrChk),
    ]
  ) {
    assertEquals(res.toExpression(), aOrChk.toExpression());
    assertEquals(res.sources.has(sChk), true);
    assertEquals(res.sources.has(sDrop), false);
  }

  // 3. nested whole-compound match inside a surviving opposite-op child
  const nestedOr = orConditions([
    d,
    x.and(y.or(ab)),
    d.and(x).and(rawAB).and(dropLeaf),
  ]);
  assertEquals(nestedOr.sources.has(sChk), true);
  assertEquals(nestedOr.sources.has(sDrop), false);

  // 4. inner RawCondition upgrade alongside whole-compound RawCondition donor
  //    preserves both sources even when upgrading drops outer parentheses
  const sDep: ExpressionSource = { id: "dep" };
  const rawNot = expr("steps.dep.outputs.a == '1' && matrix.b == '2'").not();
  const structNot = new ExpressionValue("steps.dep.outputs.a", sDep)
    .equals("1")
    .and(expr("matrix.b").equals("2"))
    .not();
  const targetAnd = rawNot.and(untypedChk);
  const rawTargetAnd = new RawCondition(
    targetAnd.toExpression(),
    new Set([sChk]),
  );
  const upgradedOr = orConditions([
    d,
    targetAnd,
    d.and(structNot).and(untypedChk).and(dropLeaf),
    rawTargetAnd.and(x).and(dropLeaf),
  ]);
  assertEquals(upgradedOr.sources.has(sChk), true);
  assertEquals(upgradedOr.sources.has(sDep), true);
  assertEquals(upgradedOr.sources.has(sDrop), false);

  // symmetric && case with inner RawCondition("!(... && ...)") inside ||
  const targetOr = rawNot.or(untypedChk);
  const rawTargetOr = new RawCondition(
    targetOr.toExpression(),
    new Set([sChk]),
  );
  const upgradedAnd = d
    .and(targetOr)
    .and(
      d.or(structNot).or(untypedChk).or(dropLeaf)
        .and(rawTargetOr.or(x).or(dropLeaf)),
    );
  assertEquals(upgradedAnd.sources.has(sChk), true);
  assertEquals(upgradedAnd.sources.has(sDep), true);
  assertEquals(upgradedAnd.sources.has(sDrop), false);
});

Deno.test("mergeMatchingSubtreeSources transfers matching leaf sources without leaking dropped or wrapper sources", () => {
  const sChk: ExpressionSource = { id: "chk" };
  const sDrop: ExpressionSource = { id: "drop" };
  const sWrap: ExpressionSource = { id: "wrap" };
  const b = expr("matrix.b").equals("1");
  const d = expr("matrix.d").equals("1");
  const w = expr("matrix.w").equals("1");
  const x = expr("matrix.x").equals("1");
  const z = expr("matrix.z").equals("1");
  const untypedChk = expr("steps.chk.outputs.ok").equals("true");
  const typedChk = new ExpressionValue("steps.chk.outputs.ok", sChk).equals(
    "true",
  );
  const dropLeaf = new ExpressionValue("steps.drop.outputs.v", sDrop).equals(
    "1",
  );

  // 1. transfers leaf source from inside a negated compound onto surviving leaf
  const negatedDonor = b.or(typedChk.and(dropLeaf)).not();
  const merged = mergeMatchingSubtreeSources(untypedChk.or(z), negatedDonor);
  assertEquals(merged.sources.has(sChk), true);
  assertEquals(merged.sources.has(sDrop), false);

  // 2. wrapper-only source on a non-matching donor compound is not leaked onto
  //    inner leaves
  const wrappedDonor = untypedChk.and(d)[internal.withSources](
    new Set([sWrap]),
  );
  const noLeak = mergeMatchingSubtreeSources(untypedChk.or(z), wrappedDonor);
  assertEquals(noLeak.sources.has(sWrap), false);

  // 3. source-free RawCondition -> structured upgrade commits only when a
  //    missing source is actually gained inside its children
  const rawShared = new RawCondition(
    untypedChk.or(z).toExpression(),
    new Set(),
  );
  const noGain = mergeMatchingSubtreeSources(rawShared, [
    untypedChk.or(z),
    dropLeaf,
  ]);
  assertStrictEquals(noGain, rawShared);
  const withGain = mergeMatchingSubtreeSources(rawShared, [
    untypedChk.or(z),
    typedChk.and(dropLeaf),
  ]);
  assertEquals(withGain.sources.has(sChk), true);
  assertEquals(withGain.sources.has(sDrop), false);

  // 4. deduplicatedLogical transfers matching leaf sources from negated and
  //    cross-branch absorbed compounds in both || and &&
  const negOr = untypedChk.or(
    untypedChk.and(b.or(typedChk.and(dropLeaf)).not()),
  );
  assertEquals(negOr.sources.has(sChk), true);
  assertEquals(negOr.sources.has(sDrop), false);

  const crossOr = orConditions([
    x,
    x.and(typedChk).and(dropLeaf),
    untypedChk.and(w),
  ]);
  assertEquals(crossOr.sources.has(sChk), true);
  assertEquals(crossOr.sources.has(sDrop), false);

  const negAnd = untypedChk.and(
    untypedChk.or(b.and(typedChk.or(dropLeaf)).not()),
  );
  assertEquals(negAnd.sources.has(sChk), true);
  assertEquals(negAnd.sources.has(sDrop), false);

  const crossAnd = x.and(x.or(typedChk).or(dropLeaf).and(untypedChk.or(w)));
  assertEquals(crossAnd.sources.has(sChk), true);
  assertEquals(crossAnd.sources.has(sDrop), false);

  // 5. wrapped modifier sources (via internal.baseSource) only transfer the
  //    underlying base source and never augment a node that already tracks it
  const sMod: ExpressionSource = { id: "chk", [internal.baseSource]: sChk };
  const modChk = new ExpressionValue("steps.chk.outputs.ok", sMod).equals(
    "true",
  );
  const alreadyTyped = mergeMatchingSubtreeSources(typedChk, modChk);
  assertStrictEquals(alreadyTyped, typedChk);
  assertEquals(alreadyTyped.sources.has(sMod), false);

  const untypedGetsBase = mergeMatchingSubtreeSources(untypedChk, modChk);
  assertEquals(untypedGetsBase.sources.has(sChk), true);
  assertEquals(untypedGetsBase.sources.has(sMod), false);

  // 6. post-upgrade parenthesization change re-checks donorByExpr for both && and ||
  const sDep: ExpressionSource = { id: "dep" };
  const sW: ExpressionSource = { id: "w" };
  const p = expr("matrix.p").equals("1");
  const rawNot = expr("steps.dep.outputs.a == '1' && matrix.b == '1'").not();
  const structNot = new ExpressionValue("steps.dep.outputs.a", sDep)
    .equals("1")
    .and(b)
    .not();
  const postAndTarget = rawNot.and(untypedChk);
  const postAndMerged = mergeMatchingSubtreeSources(postAndTarget, [
    structNot,
    new RawCondition(structNot.and(untypedChk).toExpression(), new Set([sChk])),
  ]);
  assertEquals(postAndMerged.sources.has(sDep), true);
  assertEquals(postAndMerged.sources.has(sChk), true);

  const rawOr = new RawCondition(untypedChk.or(p).toExpression(), new Set());
  const postOrMerged = mergeMatchingSubtreeSources(rawOr.or(w), [
    typedChk.or(p),
    new RawCondition(typedChk.or(p).or(w).toExpression(), new Set([sW])),
  ]);
  assertEquals(postOrMerged.sources.has(sChk), true);
  assertEquals(postOrMerged.sources.has(sW), true);

  // 7. intermediate same-op binary subtrees on target and donor sides match
  const a = expr("matrix.a").equals("1");
  const c = expr("matrix.c").equals("1");
  const ab = a.and(untypedChk);
  const rawAB = new RawCondition(ab.toExpression(), new Set([sChk]));
  const targetSide = mergeMatchingSubtreeSources(
    ab.and(c),
    b.or(rawAB).not(),
  );
  assertEquals(targetSide.sources.has(sChk), true);

  const donorSide = mergeMatchingSubtreeSources(
    new RawCondition(ab.toExpression(), new Set()),
    a.and(typedChk).and(dropLeaf),
  );
  assertEquals(donorSide.sources.has(sChk), true);
  assertEquals(donorSide.sources.has(sDrop), false);
});

Deno.test("applyDonorSubtrees attaches donor wrapper sources even when child already tracks the same base source", () => {
  const setup: ExpressionSource = { id: "setup" };
  const aTyped = new ExpressionValue("needs.setup.outputs.a", setup).equals(
    "1",
  );
  const bUntyped = expr("needs.setup.outputs.b").equals("2");
  const x = expr("matrix.x").equals("1");

  // 1. NotCondition via deduplicatedLogical: donor RawCondition wrapper source
  //    must not be masked by child aTyped's source
  const ab = aTyped.or(bUntyped);
  const notAB = ab.not();
  const rawNotAB = new ExpressionValue(ab.toExpression(), setup).not();
  const combined = notAB.or(notAB.and(x.or(rawNotAB).not()));
  const afterAbsorbNot = combined.not().and(bUntyped);
  assertEquals(afterAbsorbNot.sources.has(setup), true);

  // 2. LogicalCondition direct match: donor wrapper source must not be masked
  //    by child aTyped's source
  const abUntyped = expr("needs.setup.outputs.a").equals("1").or(bUntyped);
  const abWithWrapper = abUntyped.not()
    .and(new ExpressionValue(abUntyped.toExpression(), setup).not())
    .not();
  const mergedLogical = mergeMatchingSubtreeSources(ab, abWithWrapper);
  const afterAbsorbLogical = mergedLogical.and(bUntyped);
  assertEquals(afterAbsorbLogical.sources.has(setup), true);

  // 3. LogicalCondition post-upgrade re-check: upgrading inner rawNot puts
  //    sDep on a child, which must not mask the post-upgrade wrapper donor
  const sDep: ExpressionSource = { id: "dep" };
  const b = expr("matrix.b").equals("1");
  const rawNot = expr("steps.dep.outputs.a == '1' && matrix.b == '1'").not();
  const structNot = new ExpressionValue("steps.dep.outputs.a", sDep)
    .equals("1")
    .and(b)
    .not();
  const untypedDepOk = expr("steps.dep.outputs.ok").equals("true");
  const postLogicalTarget = rawNot.or(untypedDepOk);
  const postLogicalMerged = mergeMatchingSubtreeSources(postLogicalTarget, [
    structNot,
    new RawCondition(
      structNot.or(untypedDepOk).toExpression(),
      new Set([sDep]),
    ),
  ]);
  assertEquals(postLogicalMerged.and(untypedDepOk).sources.has(sDep), true);

  // 4. NotCondition post-upgrade re-check: upgrading inner rawNot inside
  //    !(rawNot || untypedDepOk) alters parenthesization and must still attach
  //    sDep as a wrapper source on the outer NotCondition
  const postNotTarget = rawNot.or(untypedDepOk).not();
  const postNotMerged = mergeMatchingSubtreeSources(postNotTarget, [
    structNot,
    new RawCondition(
      structNot.or(untypedDepOk).not().toExpression(),
      new Set([sDep]),
    ),
  ]);
  assertEquals(
    postNotMerged.not().and(untypedDepOk).sources.has(sDep),
    true,
  );
});
