import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ToolRunner } from "../runner.js";
import { ExtractResult } from "../parsers/types.js";

export interface ExtractOptions {
  source: string;
  outputSpice?: string;
  cell?: string;
  techFile?: string;
  cwd?: string;
  timeoutMs?: number;
}

export function parseExtStats(log: string): { devices?: number; nets?: number } {
  let devices: number | undefined;
  let nets: number | undefined;
  for (const line of log.split("\n")) {
    let m =
      line.match(/(\d+)\s+devices? extracted/i) ||
      line.match(/extracted\s+(\d+)\s+devices?/i) ||
      line.match(/(\d+)\s+devices?\b/i);
    if (m) devices = parseInt(m[1], 10);
    m =
      line.match(/(\d+)\s+nets? extracted/i) ||
      line.match(/extracted\s+(\d+)\s+nets?/i) ||
      line.match(/and\s+(\d+)\s+nets?\b/i);
    if (m) nets = parseInt(m[1], 10);
  }
  const out: { devices?: number; nets?: number } = {};
  if (devices !== undefined) out.devices = devices;
  if (nets !== undefined) out.nets = nets;
  return out;
}

/**
 * Extracts a SPICE netlist from layout with Magic batch mode
 * (`extract` + `ext2spice lvs`). With a PDK configured
 * (MCP_GDS_PDK_ROOT pointing at a volare version dir), extraction runs
 * under the real technology via `-rcfile`; otherwise generic.
 */
export async function runExtract(
  runner: ToolRunner,
  options: ExtractOptions
): Promise<ExtractResult> {
  const fail = (errors: string[]): ExtractResult => ({
    success: false, source: options.source, warnings: [], errors,
  });

  if (!options.source) return fail(["No source layout specified."]);

  const base = path.resolve(options.cwd || process.cwd());
  const out = options.outputSpice || options.source.replace(/\.(mag|gds|oas)$/i, "") + "_extracted.spice";
  const wanted = options.cell ?? (/\.(gds|oas)$/i.test(options.source) ? "TOP" : path.basename(options.source, ".mag"));
  const produced = wanted + ".spice";
  const outputPath = path.resolve(base, out);
  if (await fs.lstat(outputPath).catch(() => null)) return fail(["Output already exists: " + out]);
  if (!/^[a-zA-Z0-9_.$-]+$/.test(wanted) || /[{}\r\n]/.test(options.source)) {
    return fail(["Invalid cell name or layout path."]);
  }
  // Magic writes intermediate .ext files by cell name. Isolate every run
  // so stale extraction data and unrelated user files cannot be reused.
  const scratch = await fs.mkdtemp(path.join(base, ".magic-"));
  const dir = path.basename(scratch);
  const scriptName = dir + "/extract.tcl";
  const script = [
    ...(/\.(gds|oas)$/i.test(options.source)
      ? ["gds read {" + options.source + "}", "load {" + wanted + "}"]
      : ["load {" + options.source + "}", ...(options.cell ? ["select cell {" + wanted + "}"] : [])]),
    "cd " + dir, "extract do local", "extract all", "ext2spice lvs", "ext2spice", "quit -noprompt", "",
  ].join("\n");

  // Tech resolution: explicit .magicrc paths pass through untouched (must
  // be container-visible). Otherwise default to the mounted PDK tech when a
  // PDK is configured, else run generic (flow plumbing only). PDK rc files
  // resolve $PDK_ROOT relatively, so export it pointing at the mount.
  const tech = options.techFile ?? (runner.getPdkDir() ? "sky130A" : "");
  const pdkTechRc = "/pdk/sky130A/libs.tech/magic/sky130A.magicrc";
  const techFlag: string[] =
    tech === "sky130A" ? ["-rcfile", pdkTechRc] : tech ? ["-T", tech] : [];
  const extraEnv = tech === "sky130A" ? { PDK_ROOT: "/pdk" } : undefined;
  const scriptPath = path.join(base, scriptName);
  try {
    await fs.writeFile(scriptPath, script, "utf-8");
    const magicArgs = [...techFlag, "-dnull", "-noconsole", scriptName];
    const res = await runner.execute("magic", magicArgs, {
      cwd: base,
      timeoutMs: options.timeoutMs ?? 120000,
      ...(extraEnv ? { env: extraEnv } : {}),
    });

    const combined = `${res.stdout}\n${res.stderr}`;
    // Magic exits 0 even when the load fails ("No such file", "nothing
    // here to extract") and still writes stub SPICE. Fail fast on those
    // markers: artifact presence alone proves nothing (same lesson as
    // DEF-existence guards).
    const loadFailure = combined
      .split("\n")
      .map((l) => l.trim())
      .find((l) => /no such file|cannot open|nothing here to extract|no cells? (found|extracted)/i.test(l));
    if (loadFailure) {
      return { ...fail([`Magic could not load the source layout: ${loadFailure.slice(0, 200)}`]) };
    }
    // Accept only the requested cell's new output, never other concurrent files.
    const stat = await fs.stat(path.join(scratch, produced)).catch(() => null);
    if (res.exitCode !== 0 || res.timedOut || !stat?.size) {
      const tail = combined.split("\n").map((l) => l.trim()).filter(Boolean).slice(-6);
      return { ...fail([`Magic extraction failed (exit ${res.exitCode}).`, ...tail]) };
    }
    const body = await fs.readFile(path.join(scratch, produced), "utf8");
    const top = body.split(/^\s*\.subckt\s+/im).slice(1)
      .filter(block => block.split(/\s+/, 1)[0] === wanted);
    if (top.length !== 1 || !/^\.ends\b/im.test(top[0]) ||
        !/^[XMDRCQ]\S+\s+\S+/im.test(top[0].split(/^\.ends\b/im)[0])) {
      return fail(["Extracted SPICE lacks the requested nonempty subcircuit."]);
    }
    await fs.writeFile(outputPath, body, {flag:"wx"});

    const stats = parseExtStats(combined);
    const warnings =
      tech === "sky130A"
        ? []
        : [
            "Extracted with the container's generic technology; device-accurate results need a PDK tech file.",
          ];
    return {
      success: true, source: options.source, spiceFile: out,
      ...stats,
      warnings,
      errors: [],
    };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
