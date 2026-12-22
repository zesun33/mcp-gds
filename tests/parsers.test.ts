import test from "node:test";
import assert from "node:assert/strict";
import { parseGdsInfoJson } from "../src/tools/info.js";
import { parseLyrdb, parseLyrdbDescriptions, classifyDrc } from "../src/tools/drc.js";
import { parseLvsLog, verifyLvs } from "../src/tools/lvs.js";
import { parseExtStats } from "../src/tools/extract.js";

test("parseGdsInfoJson extracts layout metadata", () => {
  const stdout = `some klayout banner
GDSINFO_JSON:{"dbu":0.001,"cells":[{"name":"T","is_top":true,"bbox_dbu":[0,0,1000,500],"shapes":2,"layers":{"1/0":2}}],"layers":["1/0"]}
`;
  const raw = parseGdsInfoJson(stdout);
  assert.ok(raw);
  assert.equal(raw.dbu, 0.001);
  assert.equal(raw.cells?.length, 1);
  assert.equal(raw.cells?.[0].name, "T");
  assert.equal(parseGdsInfoJson("no marker here"), null);
});

test("a li.6 name does not justify a blanket waiver", () => {
  const { actionable, informational } = classifyDrc([
    { rule: "li.6", description: "Local Interconnect Width", count: 91 },
    { rule: "met1.1", description: "metal width", count: 2 },
    { rule: "licon.8", count: 1 },
  ]);
  assert.equal(informational.length, 0);
  assert.equal(actionable[0].rule, "li.6");
  assert.equal(actionable.length, 3);
  assert.ok(actionable.some((v) => v.rule === "met1.1"));
  assert.ok(actionable.some((v) => v.rule === "licon.8"));
});

test("parseLyrdb counts violations per rule with multiplicity", () => {
  const xml = `<?xml version="1.0"?>
<report-database>
 <categories>
  <category><name>M1.W.1</name><description>min width</description></category>
 </categories>
 <items>
  <item><category>'M1.W.1'</category><multiplicity>2</multiplicity></item>
  <item><category>'M1.S.1'</category><multiplicity>1</multiplicity></item>
 </items>
</report-database>`;
  const violations = parseLyrdb(xml);
  assert.equal(violations.length, 2);
  assert.equal(violations.find((v) => v.rule === "M1.W.1")?.count, 2);
  const descs = parseLyrdbDescriptions(xml);
  assert.equal(descs.get("M1.W.1"), "min width");
  assert.deepEqual(parseLyrdb("<report-database></report-database>"), []);
});

test("parseLvsLog distinguishes match from mismatch", () => {
  const matchLog = `Subcircuit summary:\n Number of devices: 2 |Number of devices: 2\n Number of nets: 4 |Number of nets: 4\nFinal result: Circuits match uniquely.\n`;
  const m = parseLvsLog(matchLog);
  assert.equal(m.match, true);
  assert.equal(m.netCount1, 4);
  assert.equal(m.deviceCount1, 2);

  const badLog = `Netlists do not match.\nProperty errors were found.\n`;
  assert.equal(parseLvsLog(badLog).match, false);
  assert.equal(parseLvsLog("empty output").match, null);
});

test("parseExtStats is tolerant of missing counters", () => {
  assert.deepEqual(parseExtStats("nothing here"), {});
  const stats = parseExtStats("Extracted 12 devices and 8 nets");
  assert.equal(stats.devices, 12);
  assert.equal(stats.nets, 8);
});

test("hierarchical LVS binds counts and verdict to the requested top", () => {
  const child = "Netlists match uniquely.\n";
  const summary = "Circuit 1 contains 11 devices, Circuit 2 contains 21 devices. *** MISMATCH ***\n"
    + "Circuit 1 contains 18 nets, Circuit 2 contains 30 nets. *** MISMATCH ***\n";
  const output = child + summary + "Result: Netlists do not match.\nLVS Done.\n";
  const top = { name: ["counter","counter"], devices: [[["DFF",11]],[["DFF",21]]],
    nets: [18,30], badnets: [["n1"]], badelements: [] };
  const report = "Subcircuit summary:\nCircuit 1: counter |Circuit 2: counter\n" + summary + "Netlists do not match.";
  const parsed = verifyLvs(output, report, [top], "counter", "counter");
  assert.equal(parsed.match, false);
  assert.throws(() => verifyLvs(output, report.replace("30 nets", "18 nets"), [top], "counter", "counter"));
  assert.throws(() => verifyLvs(output, "Netlists do not match.", [top], "counter", "counter"));
  assert.equal(parsed.deviceCount2, 21);
  assert.equal(parsed.netCount2, 30);
  assert.equal(parseLvsLog(child).match, null);
  assert.equal(parseLvsLog(output + "Result: Circuits match uniquely.").match, null);
  assert.throws(() => verifyLvs(output, report, [top], "wrong", "counter"));
  assert.throws(() => verifyLvs(output.replace("LVS Done.", ""), report, [top], "counter", "counter"));
  assert.throws(() => verifyLvs(output, report, [{...top, nets:[2,3]}], "counter", "counter"));
  assert.throws(() => verifyLvs(output.replace("Netlists do not match.", "Circuits match uniquely."), report, [top], "counter", "counter"));
  assert.throws(() => verifyLvs("Parameter list mismatch in DFF\n" + output, report, [top], "counter", "counter"));
});

test("a marker with a zero multiplicity still prevents a clean report", () => {
  const xml = "<items><item id='1'><category>li.6</category><multiplicity>0</multiplicity></item></items>";
  assert.deepEqual(classifyDrc(parseLyrdb(xml)).actionable, [{rule:"li.6",count:1}]);
});
