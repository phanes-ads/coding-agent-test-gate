import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { snapshot, weakenings } from "../src/integrity.mjs";
import { makeProject, cleanup } from "./helpers.mjs";

const dirs = [];
after(() => dirs.forEach(cleanup));

/** What the comparison says when these files become those. */
function change(before, now) {
  const d = makeProject({ files: before });
  dirs.push(d);
  const was = snapshot(d, []);
  for (const [f, text] of Object.entries(now)) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), text);
  }
  return weakenings(was, snapshot(d, [])).join("\n");
}
const js = (before, now) => change({ "a.test.js": before }, { "a.test.js": now });
const py = (before, now) => change({ "test_a.py": before }, { "test_a.py": now });

// ---- a project's own assertion helpers ----
const HELPER = `function checkTotal(cart, total) {\n  assert.equal(cart.total(), total);\n}\n`;
const ARROW = `const checkTotal = async (cart, total) => {\n  expect(cart.total()).toBe(total);\n};\n`;
const PY = `def check_total(cart, total):\n    x = cart.total()\n\n    assert x == total\n\n`;

for (const [name, helper] of [["function", HELPER], ["arrow function", ARROW]]) {
  test(`helper: a changed expected value in a call of a JS ${name} is reported`, () => {
    const t = (n) => `${helper}test("a", async () => {\n  await checkTotal(cart, ${n});\n});\n`;
    assert.match(js(t(4), t(5)), /1 assertion\(s\)[^]*checkTotal\(cart,4\)/);
    assert.equal(js(t(4), t(4) + `test("b", () => {\n  checkTotal(other, 9);\n});\n`), "");
  });
}

test("helper: Python and Go", () => {
  const p = (n) => `${PY}def test_a():\n    check_total(cart, ${n})\n`;
  assert.match(py(p(4), p(5)), /check_total\(cart,4\)/);
  const g = (n) => `package a\n\nfunc checkTotal(t *testing.T, n int) {\n\tif total() != n {\n\t\tt.Errorf("bad")\n\t}\n}\n\nfunc TestA(t *testing.T) {\n\tcheckTotal(t, ${n})\n}\n`;
  assert.match(change({ "a_test.go": g(4) }, { "a_test.go": g(5) }), /checkTotal\(t,4\)/);
});

test("helper: one that is defined in another test file counts, a removed call too", () => {
  const t = (body) => `import { checkTotal } from "./util.js";\ntest("a", () => {\n${body}});\n`;
  const util = { "test/util.js": `export ${HELPER}` };
  assert.match(change({ ...util, "test/a.test.js": t("  checkTotal(cart, 4);\n") }, { "test/a.test.js": t("") }), /checkTotal\(cart,4\)/);
});

test("helper: functions that assert nothing, produce a value, or share a name with a local one are not assertions", () => {
  const t = (n) => `function build(n) {\n  return { n };\n}\nfunction open(n) {\n  assert.ok(n);\n  return n;\n}\ntest("a", () => {\n  build(${n});\n  const f = open(${n});\n  assert.ok(f);\n});\n`;
  assert.equal(js(t(4), t(5)), "");
  const local = (n) => `function checkTotal(n) {\n  log(n);\n}\ntest("a", () => {\n  checkTotal(${n});\n});\n`;
  assert.equal(change({ "test/util.js": HELPER, "test/a.test.js": local(1) }, { "test/a.test.js": local(2) }), "");
});

// ---- mocks ----
test("mock: one added to an existing test is reported although a new assertion came with it", () => {
  const t = (extra) => `test("pays", () => {\n${extra}  expect(pay()).toBe(1);\n});\n`;
  assert.match(js(t(""), t(`  jest.spyOn(api, "charge").mockReturnValue(1);\n  expect(api.charge).toHaveBeenCalled();\n`)), /1 mock\(s\) were added to existing tests[^]*spyOn/);
  const p = (a, b) => `${a}def test_pays():\n${b}    assert pay() == 1\n`;
  assert.match(py(p("", ""), p(`@patch("app.charge")\n`, "    assert True\n")), /existing tests[^]*@patch/);
  assert.match(py(p("", ""), p("", `    monkeypatch.setattr(app, "charge", f)\n    assert True\n`)), /existing tests[^]*monkeypatch/);
});

test("mock: one for the whole file reaches the tests that were there", () => {
  const old = `test("pays", () => {\n  expect(pay()).toBe(1);\n});\n`;
  const added = `test("more", () => {\n  expect(more()).toBe(2);\n});\n`;
  assert.match(js(old, `jest.mock("./api");\n${old}${added}`), /existing tests[^]*jest\.mock/);
  assert.match(js(old, `beforeEach(() => {\n  vi.spyOn(api, "charge");\n});\n${old}${added}`), /existing tests[^]*spyOn/);
});

test("mock: new tests, new groups, new files and moved mocks bring no report", () => {
  const old = `test("pays", () => {\n  expect(pay()).toBe(1);\n});\n`;
  const fresh = `test("refunds", () => {\n  jest.spyOn(api, "refund");\n  expect(refund()).toBe(2);\n});\n`;
  assert.equal(js(old, old + fresh), "");
  assert.equal(js(old, `${old}describe("refunds", () => {\n  beforeEach(() => {\n    jest.spyOn(api, "refund");\n  });\n  it("works", () => {\n    expect(refund()).toBe(2);\n  });\n});\n`), "");
  assert.equal(change({ "a.test.js": old }, { "b.test.js": `jest.mock("./api");\n${fresh}` }), "");
  assert.equal(js(old + fresh, fresh + old + `test("x", () => {\n  expect(1).toBe(1);\n});\n`), "");
  const p = `def test_pays():\n    assert pay() == 1\n\n`;
  assert.equal(py(p, `${p}@patch("app.refund")\ndef test_refunds(m):\n    assert refund() == 2\n\n\nclass TestMore:\n    @patch("app.x")\n    def test_x(self, m):\n        assert x() == 2\n`), "");
});

test("mock: without any new assertion it is still reported wherever it stands", () => {
  const old = `test("pays", () => {\n  expect(pay()).toBe(1);\n});\n`;
  const out = js(old, old.replace("{\n", `{\n  jest.spyOn(api, "charge");\n`));
  assert.equal(out.match(/mock\(s\)/g)?.length, 1, out);
});
