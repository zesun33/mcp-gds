import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ToolRunner } from "../runner.js";
import { streamOutScript } from "../scripts.js";
import { StreamOutResult } from "../parsers/types.js";

export const NANGATE_TECH_LEF = "/opt/platforms/nangate45/NangateOpenCellLibrary.tech.lef";
export const NANGATE_MACRO_LEF = "/opt/platforms/nangate45/NangateOpenCellLibrary.macro.lef";

export const SKY130_TECH_LEF = "/pdk/sky130A/libs.ref/sky130_fd_sc_hd/techlef/sky130_fd_sc_hd__nom.tlef";
export const SKY130_MACRO_LEF = "/pdk/sky130A/libs.ref/sky130_fd_sc_hd/lef/sky130_fd_sc_hd.lef";
export const SKY130_GDS = "/pdk/sky130A/libs.ref/sky130_fd_sc_hd/gds/sky130_fd_sc_hd.gds";
export const SKY130_MAP = "/pdk/sky130A/libs.tech/klayout/tech/sky130A.map";

/**
 * Streams Nangate45 as LEF abstracts. SKY130 requires full standard-cell GDS.
 * Use for handoff previews and KLayout DRC input, not tapeout signoff.
 * Pass pdk "sky130A" (needs MCP_GDS_PDK_ROOT) to resolve Sky130 macros;
 * default Nangate45 LEFs cannot read foreign-technology DEFs.
 */
export async function runStreamOut(
  runner: ToolRunner,
  defFile: string,
  outGds?: string,
  techLef: string = NANGATE_TECH_LEF,
  macroLef: string = NANGATE_MACRO_LEF,
  cwd?: string,
  pdk?: string,
  timeoutMs?: number
): Promise<StreamOutResult> {
  const fail = (errors: string[]): StreamOutResult => ({
    success: false, defFile, warnings: [], errors,
  });

  if (!defFile) return fail(["No DEF file specified."]);

  if (pdk === "sky130A") {
    if (!runner.getPdkDir()) {
      return fail(["Stream-out with pdk 'sky130A' needs the Sky130 PDK: set MCP_GDS_PDK_ROOT to a volare sky130 cache (the <sha> version dir)."]);
    }
    techLef = SKY130_TECH_LEF;
    macroLef = SKY130_MACRO_LEF;
  } else if (pdk) {
    return fail([`Unknown pdk '${pdk}'. Supported: 'sky130A'.`]);
  }

  const base = path.resolve(cwd || process.cwd());
  const out = outGds || defFile.replace(/\.def$/i, "") + ".gds";
  if (await fs.lstat(path.resolve(base, out)).catch(() => null)) return fail(["Output already exists: " + out]);
  const scriptName = `.gds_stream_tmp_${Date.now()}.py`;
  const scriptPath = path.join(base, scriptName);

  try {
    await fs.writeFile(scriptPath, streamOutScript(defFile, techLef, macroLef, out, pdk ? SKY130_MAP : undefined, pdk ? SKY130_GDS : undefined), "utf-8");
    const res = await runner.execute("klayout", ["-b", "-z", "-r", scriptName], {
      cwd: base,
      timeoutMs: timeoutMs ?? 120000,
    });

    let cellsWritten: number | undefined;
    for (const line of res.stdout.split("\n")) {
      const m = line.match(/STREAM_CELLS:(\d+)/);
      if (m) cellsWritten = parseInt(m[1], 10);
    }
    const wrote = res.stdout.split("\n").some((l) => l.includes(`STREAM_WROTE:${out}`));

    const topCell = /^STREAM_TOP:(.+)$/m.exec(res.stdout)?.[1]?.trim();
    const mergedCells = Number(/^STREAM_MERGED:(\d+)$/m.exec(res.stdout)?.[1] ?? 0);
    const output = await fs.stat(path.resolve(base, out)).catch(() => null);
    if (res.exitCode !== 0 || res.timedOut || !wrote || !output?.size || !topCell || !cellsWritten || (pdk && !mergedCells)) {
      const tail = `${res.stdout}\n${res.stderr}`.split("\n").map((l) => l.trim()).filter(Boolean).slice(-5);
      return { ...fail([`KLayout stream-out failed (exit ${res.exitCode}).`, ...tail]), ...(cellsWritten !== undefined ? { cellsWritten } : {}) };
    }

    return {
      success: true, defFile, gdsFile: out, topCell, mergedCells,
      geometry: pdk ? "merged" : "abstract",
      ...(cellsWritten !== undefined ? { cellsWritten } : {}),
      warnings: [],
      errors: [],
    };
  } finally {
    await fs.rm(scriptPath, { force: true });
  }
}
