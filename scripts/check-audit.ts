import { join } from "node:path";

type AuditSeverity = "critical" | "high" | "moderate" | "low";
type AcceptedSeverity = Exclude<AuditSeverity, "critical">;

const severityRank: Record<AuditSeverity, number> = {
  low: 0,
  moderate: 1,
  high: 2,
  critical: 3,
};

interface AuditFinding {
  id: number;
  severity: AuditSeverity;
  title: string;
  url: string;
}

type AuditReport = Record<string, AuditFinding[]>;

interface AuditTarget {
  label: string;
  cwd: string;
  acceptedFindings: ReadonlyMap<string, AcceptedSeverity>;
}

// These findings currently have no compatible patched release in their
// dependency line. Keep each allowance package-, advisory-, and
// severity-specific: new advisories and severity escalations must fail CI.
const repoRoot = join(import.meta.dir, "..");
const targets: AuditTarget[] = [
  {
    label: "application",
    cwd: repoRoot,
    acceptedFindings: new Map<string, AcceptedSeverity>([
      // glob is fixed only after 14.0.5; @electron/asar and rimraf 2, both under electron-builder, pin ^7 and only walk our own build output.
      ["glob:1251594", "moderate"],
      // minimatch is fixed only in 11.0.1 and 11.0.8; electron-builder, typescript-eslint and filelist pin ^3, ^5, ^9 and ^10.
      ["minimatch:1244623", "moderate"],
      ["minimatch:1251034", "moderate"],
      // tar is fixed only in 8, which node-gyp (^7, through @electron/rebuild) cannot use, and only the
      // build tools unpack with it: Electron and Node downloads and our own build output, never untrusted archives.
      ["tar:1251110", "high"],
      ["tar:1251111", "high"],
      ["tar:1251112", "high"],
      ["tar:1251113", "moderate"],
      ["tar:1251114", "high"],
      ["tar:1251100", "high"],
      ["tar:1251101", "high"],
      ["tar:1251102", "high"],
      ["tar:1251103", "high"],
      ["tar:1251105", "high"],
      ["tar:1251106", "high"],
      ["tar:1251115", "high"],
      ["tar:1251116", "high"],
      ["tar:1251118", "high"],
      ["tar:1251319", "high"],
      ["tar:1251320", "high"],
      ["tar:1251643", "high"],
      ["tar:1251785", "high"],
      ["tar:1251786", "high"],
    ]),
  },
  {
    label: "cogpit-memory",
    cwd: join(repoRoot, "packages/cogpit-memory"),
    acceptedFindings: new Map([
      ["esbuild:1120680", "low"],
    ]),
  },
];

let failed = false;

for (const target of targets) {
  const audit = Bun.spawnSync(["bun", "audit", "--json"], {
    cwd: target.cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  const stdout = audit.stdout.toString().trim();
  let report: AuditReport;

  try {
    report = JSON.parse(stdout) as AuditReport;
  } catch {
    const stderr = audit.stderr.toString().trim();
    console.error(`[${target.label}] Unable to parse \`bun audit --json\` output.`);
    if (stderr) console.error(stderr);
    failed = true;
    continue;
  }

  const findings = Object.entries(report).flatMap(([packageName, packageFindings]) =>
    packageFindings.map((finding) => ({ packageName, finding })),
  );
  const unexpected = findings.filter(({ packageName, finding }) => {
    const expectedSeverity = target.acceptedFindings.get(`${packageName}:${finding.id}`);
    return expectedSeverity === undefined
      || severityRank[finding.severity] > severityRank[expectedSeverity];
  });
  const observedFindingKeys = new Set(
    findings.map(({ packageName, finding }) => `${packageName}:${finding.id}`),
  );
  const staleAllowances = [...target.acceptedFindings.keys()].filter(
    (findingKey) => !observedFindingKeys.has(findingKey),
  );

  if (unexpected.length > 0 || staleAllowances.length > 0) {
    console.error(`[${target.label}] Dependency audit found new, escalated, or critical advisories:`);
    for (const { packageName, finding } of unexpected) {
      const expectedSeverity = target.acceptedFindings.get(`${packageName}:${finding.id}`);
      const baseline = expectedSeverity ? ` (maximum accepted: ${expectedSeverity})` : "";
      console.error(`- ${packageName} [${finding.severity}]${baseline} ${finding.url}`);
    }
    for (const findingKey of staleAllowances) {
      console.error(`- stale audit allowance: ${findingKey}`);
    }
    failed = true;
    continue;
  }

  const counts = findings.reduce<Record<AuditSeverity, number>>(
    (result, { finding }) => {
      result[finding.severity] += 1;
      return result;
    },
    { critical: 0, high: 0, moderate: 0, low: 0 },
  );

  console.log(
    `[${target.label}] Dependency audit ratchet passed: ${findings.length} accepted findings ` +
      `(${counts.critical} critical, ${counts.high} high, ` +
      `${counts.moderate} moderate, ${counts.low} low).`,
  );
}

if (failed) process.exit(1);
