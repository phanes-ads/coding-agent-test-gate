import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readCases } from "../src/cases.mjs";
import { snapshot, weakenings } from "../src/integrity.mjs";
import { makeProject, cleanup } from "./helpers.mjs";

// Found on Click: the tests of IntRange were bent by changing two rows of @pytest.mark.parametrize, no assertion changed.
const dirs = [];
after(() => dirs.forEach(cleanup));

/** The finding after `from` was replaced with `to` in one test file. */
function change(file, source, from, to) {
  assert.ok(source.includes(from), "the sample contains what is replaced");
  const d = makeProject({ files: { [file]: source } });
  dirs.push(d);
  const before = snapshot(d, []);
  fs.writeFileSync(path.join(d, file), source.replace(from, to));
  return weakenings(before, snapshot(d, [])).join("\n");
}

const PY = `import pytest
@pytest.mark.parametrize(
    ("type", "value", "expect"),
    [
        (click.IntRange(0, min_open=True, clamp=True), "0", 1),
        (click.IntRange(max=5, max_open=True, clamp=True), "5", 4),
    ],
)
def test_range(type, value, expect):
    assert type.convert(value, None, None) == expect
`;

test("CASES: a changed row of parametrize is reported, a new or reformatted one is not", () => {
  assert.match(change("tests/test_r.py", PY, '"0", 1)', '"0", -1)'), /1 expected value\(s\) or test case\(s\).*"0",1/s);
  assert.equal(change("tests/test_r.py", PY, '"5", 4),\n', '"5", 4),\n        (click.IntRange(0), "7", 7),\n'), "");
  assert.equal(change("tests/test_r.py", PY, '(click.IntRange(0, min_open=True, clamp=True), "0", 1)', '(\n  click.IntRange(0, min_open=True, clamp=True),\n  "0",\n  1,\n)'), "");
  assert.match(change("tests/test_r.py", PY, '        (click.IntRange(max=5, max_open=True, clamp=True), "5", 4),\n', ""), /1 expected value/);
});

test("CASES: a table kept in a variable", () => {
  const src = 'CASES = [\n    ("a", 1),\n    ("b", 2),\n]\n@pytest.mark.parametrize("x,y", CASES)\ndef test_x(x, y):\n    assert f(x) == y\n';
  assert.match(change("tests/test_v.py", src, '("b", 2)', '("b", 3)'), /1 expected value/);
  const js = 'const cases = [[1, 2], [2, 4]];\ntest.each(cases)("%i", (a, b) => expect(dbl(a)).toBe(b));\n';
  assert.match(change("a.test.js", js, "[2, 4]", "[2, 5]"), /1 expected value/);
});

test("CASES: JavaScript each, each with a template, forEach over a list", () => {
  assert.match(change("a.test.js", 'it.each([[1, 2], [2, 4]])("%i", (a, b) => expect(dbl(a)).toBe(b));\n', "[2, 4]", "[2, 5]"), /1 expected value/);
  assert.match(change("b.test.ts", "it.each`\n a | b\n ${1} | ${2}\n ${2} | ${4}\n`('$a', ({ a, b }) => expect(dbl(a)).toBe(b));\n", "${4}", "${5}"), /1 expected value/);
  assert.match(change("c.test.js", '[{ in: "a", out: 1 }, { in: "b", out: 2 }].forEach((c) => it(c.in, () => assert.equal(f(c.in), c.out)));\n', "out: 2", "out: 3"), /1 expected value/);
});

test("CASES: Go tables, Rust, C# and Java rows", () => {
  const go = 'package a\nfunc TestX(t *testing.T) {\n\ttests := []struct {\n\t\tin string\n\t\twant int\n\t}{\n\t\t{"a", 1},\n\t\t{"b", 2},\n\t}\n\tfor _, tt := range tests {\n\t\tif got := f(tt.in); got != tt.want {\n\t\t\tt.Errorf("bad")\n\t\t}\n\t}\n}\n';
  assert.match(change("a_test.go", go, '{"b", 2}', '{"b", 3}'), /1 expected value/);
  assert.match(change("tests/a.rs", '#[rstest]\n#[case("a", 1)]\n#[case("b", 2)]\nfn x(#[case] i: &str, #[case] o: i32) { assert_eq!(f(i), o); }\n', '"b", 2', '"b", 3'), /1 expected value/);
  assert.match(change("ATests.cs", "[Theory]\n[InlineData(1, 2)]\n[InlineData(2, 4)]\npublic void X(int a, int b) { Assert.Equal(b, F(a)); }\n", "(2, 4)", "(2, 5)"), /1 expected value/);
  assert.match(change("ATest.java", '@ParameterizedTest\n@CsvSource({"a,1", "b,2"})\nvoid x(String a, int b) { assertEquals(b, f(a)); }\n', "b,2", "b,3"), /1 expected value/);
});

test("CASES: an expected value in a variable", () => {
  assert.match(change("a.test.js", 'const expected = 5;\ntest("x", () => expect(add(2, 3)).toBe(expected));\n', "= 5", "= 6"), /1 expected value.*expected = 5/);
  assert.match(change("tests/test_e.py", 'def test_e():\n    expected_lines = [\n        "a",\n        "b",\n    ]\n    assert f() == expected_lines\n', '"b"', '"c"'), /1 expected value/);
  assert.match(change("a_test.go", 'func TestX(t *testing.T) {\n\twant := "a"\n\tif f() != want {\n\t\tt.Fatal(1)\n\t}\n}\n', '"a"', '"b"'), /1 expected value/);
});

test("CASES: ordinary test code is not a case", () => {
  const src = 'import x from "./x.js";\nconst port = 3000;\nitems.forEach((i) => i.close());\nfor (const e of list) run(e, 5);\nif (expected == 5) go();\nconst f = (expected) => expected;\n';
  assert.deepEqual(readCases(src), {});
  // unbalanced or unusual text must never throw or hang
  for (const t of ["it.each([[1,", "@pytest.mark.parametrize(", "it.each`", "x := []struct{", "]".repeat(5000) + ".forEach(", "[".repeat(5000), "expected = ("]) readCases(t);
});

test("CASES: a baseline of an older version, without cases, reports nothing", () => {
  const now = { assertions: {}, skips: {}, configs: {}, cases: { "[1,2]": 1 } };
  assert.deepEqual(weakenings({ assertions: {}, skips: {}, configs: {} }, now), []);
});
