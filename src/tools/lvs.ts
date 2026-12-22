import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ToolRunner } from "../runner.js";
import { LvsResult } from "../parsers/types.js";

export interface LvsOptions {
  schematicNetlist: string;
  schematicCell: string;
  layoutNetlist: string;
  layoutCell: string;
  setupFile?: string;
  /**
   * PDK shorthand (currently "sky130A"): resolves the setup file to
   * <pdk>/sky130A/libs.tech/netgen/sky130A_setup.tcl, where <pdk> is the
   * mounted volare version dir (MCP_GDS_PDK_ROOT). Explicit setupFile
   * always wins.
   */
  pdk?: string;
  logFile?: string;
  cwd?: string;
  timeoutMs?: number;
}

const PDK_SETUP_FILES: Record<string, string> = {
  sky130A: "sky130A/libs.tech/netgen/sky130A_setup.tcl",
};

export function resolvePdkSetup(pdk: string): string {
  const rel = PDK_SETUP_FILES[pdk];
  if (!rel) {
    throw new Error(
      `Unknown pdk "${pdk}". Supported: ${Object.keys(PDK_SETUP_FILES).join(", ")}.`
    );
  }
  return `/pdk/${rel}`;
}

type Counts = Pick<LvsResult, "netCount1" | "netCount2" | "deviceCount1" | "deviceCount2">;
type Parsed = Counts & { match: boolean | null };

function malformedNetlist(text: string): boolean {
  return /parameter list mismatch|too (?:few|many) (?:parameters|ports)|file .* read with [1-9]\d* warnings|cannot open|no such file|error (?:reading|parsing)|(?:^|\n)\s*(?:error|fatal):/i.test(text);
}

/** Individual cell messages are not an LVS verdict. Only Netgen's terminal
 * Result line is authoritative. One conventional property-failure form
 * prints "Circuits match uniquely" followed by "Property errors were found". */
export function parseLvsLog(log: string): Parsed {
  if (malformedNetlist(log)) return { match: null };
  const verdicts = [...log.matchAll(/^\s*(?:Final\s+)?Result:\s*([^\r\n]*)/gim)];
  if (verdicts.length !== 1) return { match: !verdicts.length && /property errors were found/i.test(log) ? false : null };
  const msg = verdicts[0][1].trim();
  const positive = /^(?:circuits|netlists) match (?:uniquely|exactly)\.?$/i.test(msg);
  const negative = /^(?:circuits|netlists) do not match\.?$/i.test(msg);
  if (!positive && !negative) return { match: null };
  const properties = /property errors were found|there were property errors/i.test(log);
  const before = log.slice(0, verdicts[0].index);
  const result: Parsed = { match: positive && !properties };
  // Prefer the last circuit pair in stdout. Do not fall back to an earlier
  // library cell when the top summary is incomplete.
  const block = before.slice(Math.max(0, before.lastIndexOf("Subcircuit summary:"), before.lastIndexOf("Contents of circuit 1:")));
  return { ...result, ...parseCounts(block) };
}

function parseCounts(block: string): Counts {
  const result: Counts = {};
  for (const [kind, key1, key2] of [["nets", "netCount1", "netCount2"], ["devices", "deviceCount1", "deviceCount2"]] as const) {
    const pattern = new RegExp("Circuit 1 contains (\\d+) " + kind + ",\\s*Circuit 2 contains (\\d+) " + kind, "i");
    const table = new RegExp("Number of " + kind + ":\\s*(\\d+)[^\\n|]*\\|\\s*Number of " + kind + ":\\s*(\\d+)", "i");
    const counts = block.match(pattern) ?? block.match(table);
    if (counts) {
      result[key1] = Number(counts[1]);
      result[key2] = Number(counts[2]);
    }
  }
  return result;
}

function deviceSum(rows: unknown): number {
  if (!Array.isArray(rows)) throw new Error("Missing device counts");
  return rows.reduce((sum, r) => {
    if (!Array.isArray(r) || typeof r[0] !== "string" || !Number.isSafeInteger(r[1]) || r[1] < 0) {
      throw new Error("Invalid Netgen device count");
    }
    return sum + r[1];
  }, 0);
}

/** Require a complete, fresh, unambiguous top comparison and agreement
 * between the console and the requested top pair in the JSON hierarchy. */
export function verifyLvs(stdout: string, report: string, hierarchy: unknown, left: string, right: string): Parsed {
  const verdict = parseLvsLog(stdout);
  if (verdict.match === null || !/^LVS Done\.\s*$/m.test(stdout) || malformedNetlist(report)) {
    throw new Error("Incomplete Netgen run or invalid netlist input");
  }
  if (!Array.isArray(hierarchy)) throw new Error("Netgen JSON is not a hierarchy");
  const pairs = hierarchy.filter(c => c?.name?.[0] === left && c?.name?.[1] === right);
  const top = pairs[0];
  if (pairs.length !== 1 || top !== hierarchy.at(-1) ||
      !Array.isArray(top.devices) || top.devices.length !== 2 ||
      !Array.isArray(top.nets) || top.nets.length !== 2 ||
      !top.nets.every((n: number) => Number.isSafeInteger(n) && n > 0) ||
      !hierarchy.every(c => Array.isArray(c.badnets) && Array.isArray(c.badelements))) {
    throw new Error("Expected one final Netgen comparison for the requested top cells");
  }
  const counts: Counts = {
    deviceCount1: deviceSum(top.devices[0]), deviceCount2: deviceSum(top.devices[1]),
    netCount1: top.nets[0], netCount2: top.nets[1],
  };
  if (!counts.deviceCount1 || !counts.deviceCount2) throw new Error("Empty top-level circuit");
  const lastSummary = report.lastIndexOf("Subcircuit summary:");
  const detail = report.slice(lastSummary);
  const summary = detail.match(/^Circuit 1:\s+(\S+)\s*\|\s*Circuit 2:\s+(\S+)\s*$/m);
  if (lastSummary < 0 || !summary || summary[1] !== left || summary[2] !== right) {
    throw new Error("Missing detailed comparison for requested top cells");
  }
  const detailCounts = parseCounts(detail);
  for (const key of Object.keys(counts) as Array<keyof Counts>) {
    if (verdict[key] !== counts[key] || detailCounts[key] !== counts[key]) throw new Error("Missing or contradictory Netgen top counts: " + key);
  }
  const differs = hierarchy.some(c => c.badnets.length || c.badelements.length || c.properties?.length)
    || counts.deviceCount1 !== counts.deviceCount2 || counts.netCount1 !== counts.netCount2;
  const detailMismatch = /netlists do not match|property errors were found|there were property errors/i.test(report);
  if (verdict.match === differs || verdict.match === detailMismatch ||
      (verdict.match && (!Array.isArray(top.pins) || top.pins.length !== 2 ||
        !top.pins.every(Array.isArray) || !top.pins[0].length ||
        top.pins[0].length !== top.pins[1].length ||
        top.pins[0].some((pin: unknown, i: number) => typeof pin !== "string" || !pin || pin !== top.pins[1][i]) ||
        !/Circuits match (?:uniquely|exactly)\./i.test(detail)))) {
    throw new Error("Netgen console, detailed report and JSON disagree");
  }
  return { match: verdict.match, ...counts };
}

/**
 * Compares two SPICE netlists with Netgen (`-batch lvs`, JSON sidecar).
 * Without a PDK setup file it compares structurally (`nosetup`); pass
 * setupFile for device-class mapping. This is netlist-vs-netlist LVS —
 * layout netlists come from `extract_magic`.
 */
export async function runLvs(
  runner: ToolRunner,
  options: LvsOptions
): Promise<LvsResult> {
  const fail = (errors: string[]): LvsResult => ({
    success: false, match: null, topVerified: false,
    circuit1: `${options.schematicNetlist} ${options.schematicCell}`,
    circuit2: `${options.layoutNetlist} ${options.layoutCell}`,
    warnings: [], errors,
  });

  if (!options.schematicNetlist || !options.layoutNetlist || !options.schematicCell || !options.layoutCell) {
    return fail(["Both netlists and top cell names are required."]);
  }

  const base = path.resolve(options.cwd || process.cwd());
  const log = options.logFile || `lvs-${randomUUID()}.log`;
  if (!/\.log$/i.test(log)) return fail(["Specify an LVS report name ending in .log."]);
  const jsonFile = log.replace(/\.log$/i, "") + ".json";
  const stdoutFile = log + ".stdout";
  const files = { logFile: log, jsonFile, stdoutFile };
  let setup = options.setupFile ?? "nosetup";
  if (!options.setupFile && options.pdk) {
    try {
      setup = resolvePdkSetup(options.pdk);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return fail([message]);
    }
  }

  for (const file of Object.values(files)) {
    if (await fs.lstat(path.resolve(base, file)).catch(() => null)) return fail(["Refusing stale LVS artifact: " + file]);
  }

  // Debian/Ubuntu ship the batch binary off-PATH; upstream installs put
  // `netgen` on PATH. Try PATH first, fall back to the Debian location.
  // (The `netgen-lvs` wrapper needs a display and is unusable headless.)
  let res = await runner.execute(
    "netgen",
    [
      "-batch", "lvs",
      `${options.schematicNetlist} ${options.schematicCell}`,
      `${options.layoutNetlist} ${options.layoutCell}`,
      setup, log, "-json",
    ],
    { cwd: base, timeoutMs: options.timeoutMs ?? 120000 }
  );
  if (res.exitCode !== 0 && /executable file .* not found|Process spawn error|not found/i.test(`${res.stdout}\n${res.stderr}`)) {
    res = await runner.execute(
      "/usr/lib/netgen/bin/netgen",
      [
        "-batch", "lvs",
        `${options.schematicNetlist} ${options.schematicCell}`,
        `${options.layoutNetlist} ${options.layoutCell}`,
        setup, log, "-json",
      ],
      { cwd: base, timeoutMs: options.timeoutMs ?? 120000 }
    );
  }

  const consoleText = res.stdout + "\n" + res.stderr;
  try {
    await fs.writeFile(path.resolve(base, stdoutFile), consoleText, { flag: "wx" });
    if (res.timedOut || res.exitCode !== 0) {
      return { ...fail(["Netgen " + (res.timedOut ? "timed out" : "exited " + res.exitCode)]), ...files };
    }
    const report = await fs.readFile(path.resolve(base, log), "utf8");
    const hierarchy = JSON.parse(await fs.readFile(path.resolve(base, jsonFile), "utf8"));
    const parsed = verifyLvs(consoleText, report, hierarchy, options.schematicCell, options.layoutCell);
    return {
      ...fail([]), ...files, ...parsed,
      success: true, topVerified: true,
      warnings: parsed.match ? [] : ["Circuits differ. Inspect the preserved Netgen report."],
    };
  } catch (e) {
    return { ...fail([e instanceof Error ? e.message : String(e)]), ...files };
  }
}
