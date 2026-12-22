export interface GdsLayerInfo {
  layer: string;
  shapes: number;
}

export interface GdsCellInfo {
  name: string;
  bboxUm?: [number, number, number, number];
  shapes: number;
}

export interface GdsInfoResult {
  success: boolean;
  gdsFile: string;
  dbu?: number;
  cells: GdsCellInfo[];
  topCells: string[];
  layers: GdsLayerInfo[];
  totalShapes: number;
  warnings: string[];
  errors: string[];
}

export interface StreamOutResult {
  success: boolean;
  defFile: string;
  gdsFile?: string;
  cellsWritten?: number;
  geometry?: "abstract" | "merged";
  topCell?: string;
  mergedCells?: number;
  warnings: string[];
  errors: string[];
}

export interface DrcViolation {
  rule: string;
  description?: string;
  count: number;
}

export interface DrcResult {
  success: boolean;
  gdsFile: string;
  deck: string;
  /** All markers emitted by the selected deck. */
  violations: DrcViolation[];
  /** Reserved for compatibility. A rule name alone is never a waiver. */
  informational: DrcViolation[];
  totalViolations: number;
  informationalCount: number;
  clean: boolean;
  reportFile?: string;
  warnings: string[];
  errors: string[];
}

export interface LvsResult {
  success: boolean;
  match: boolean | null;
  topVerified: boolean;
  jsonFile?: string;
  stdoutFile?: string;
  circuit1: string;
  circuit2: string;
  netCount1?: number;
  netCount2?: number;
  deviceCount1?: number;
  deviceCount2?: number;
  logFile?: string;
  warnings: string[];
  errors: string[];
}

export interface ExtractResult {
  success: boolean;
  source: string;
  spiceFile?: string;
  devices?: number;
  nets?: number;
  warnings: string[];
  errors: string[];
}

export interface GdsToolchainInfo {
  runtime: "podman" | "docker" | "host";
  image?: string;
  klayoutVersion: string;
  magicVersion: string;
  netgenVersion: string;
}
