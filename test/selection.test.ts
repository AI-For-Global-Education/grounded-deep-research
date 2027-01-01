import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { CHECKS, JUDGES, selectModules, SOURCES } from "../src/modules";

const KEYS = ["CONSENSUS_API_KEY", "ANTHROPIC_API_KEY"];
const SETTINGS = ["RESEARCH_SOURCES", "RESEARCH_CHECKS", "RESEARCH_JUDGES", "RESEARCH_WITHOUT"];
const names = (modules: Array<{ name: string }>) => modules.map((module) => module.name);

beforeEach(() => {
  for (const key of KEYS) process.env[key] = "test";
  for (const setting of SETTINGS) delete process.env[setting];
});

test("with nothing chosen, only the stored documents are searched", () => {
  const chosen = selectModules({});
  assert.deepEqual(names(chosen.sources), ["corpus"]);
  assert.equal(chosen.mode, "internal");
});

test("every combination of modules can be switched on and off", () => {
  const all = [...SOURCES, ...CHECKS, ...JUDGES];
  assert.equal(new Set(names(all)).size, all.length, "names must be unique");
  let tried = 0;
  for (let bits = 0; bits < 2 ** all.length; bits++) {
    const off = names(all.filter((_, i) => bits & (1 << i)));
    const on = (modules: Array<{ name: string }>) => names(modules).filter((name) => !off.includes(name));
    const choose = () => selectModules({ mode: "hybrid", without: off.join(",") });
    if (!on(SOURCES).length) assert.throws(choose, /No source is left/);
    else {
      const chosen = choose();
      assert.deepEqual(names(chosen.sources), on(SOURCES));
      assert.deepEqual(names(chosen.checks), on(CHECKS));
      assert.deepEqual(names(chosen.judges), on(JUDGES));
    }
    tried++;
  }
  assert.equal(tried, 128);
});

test("the recorded mode matches what really ran", () => {
  assert.equal(selectModules({ sources: "consensus" }).mode, "web");
  assert.equal(selectModules({ sources: "corpus,consensus" }).mode, "hybrid");
  assert.equal(selectModules({ mode: "hybrid", without: "consensus,web" }).mode, "internal");
});

test("none switches off all checks or judges", () => {
  const chosen = selectModules({ mode: "web", checks: "none", judges: "none" });
  assert.deepEqual([chosen.checks, chosen.judges], [[], []]);
});

test("a misspelt name is an error, not silently ignored", () => {
  assert.throws(() => selectModules({ sources: "consensis" }), /Unknown source: consensis/);
  assert.throws(() => selectModules({ without: "retracted,lables" }), /Cannot leave out lables/);
  assert.throws(() => selectModules({ mode: "everything" }), /Unknown mode/);
});

test("a source named directly must have its key; one from a mode is skipped with a warning", () => {
  delete process.env.CONSENSUS_API_KEY;
  assert.throws(() => selectModules({ sources: "consensus" }), /consensus needs CONSENSUS_API_KEY/);
  const chosen = selectModules({ mode: "hybrid" });
  assert.deepEqual(names(chosen.sources), ["corpus", "web"]);
  assert.match(chosen.warnings[0], /CONSENSUS_API_KEY/);
});

test("settings give defaults and a flag wins over them", () => {
  process.env.RESEARCH_SOURCES = "consensus";
  process.env.RESEARCH_WITHOUT = "labels";
  assert.deepEqual(names(selectModules({}).sources), ["consensus"]);
  assert.deepEqual(names(selectModules({}).judges), ["weak-evidence"]);
  assert.deepEqual(names(selectModules({ mode: "internal" }).sources), ["corpus"]);
  assert.deepEqual(names(selectModules({ sources: "web", without: "exists" }).judges), ["labels", "weak-evidence"]);
});
