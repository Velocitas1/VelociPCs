import type { Benchmark, ComputerWithRelations } from '../types/database';

export const BENCHMARK_PRESET_SUITES = [
  'Speed Way',
  'Steel Nomad',
  'Steel Nomad Light',
  'Port Royal',
  'Solar Bay',
  'Solar Bay Extreme',
  'Time Spy Extreme',
  'Time Spy',
  'Fire Strike Ultra',
  'Fire Strike Extreme',
  'Fire Strike',
  'Wild Life Extreme',
  'Wild Life',
  'Night Raid',
  'CPU Profile',
  'Sky Diver',
  'Cloud Gate',
  'Ice Storm Extreme',
  'Ice Storm',
  'Custom',
] as const;

export const DEFAULT_BENCHMARK_SUITE = BENCHMARK_PRESET_SUITES[0];

const BENCHMARK_SUITE_ORDER = new Map<string, number>(
  BENCHMARK_PRESET_SUITES.filter((suite) => suite !== 'Custom').map(
    (suite, index) => [suite.toLowerCase(), index],
  ),
);

const THREEDMARK_PATH_SUITE_MAP: Record<string, string> = {
  spy: 'Time Spy',
  spye: 'Time Spy Extreme',
  fs: 'Fire Strike',
  fse: 'Fire Strike Extreme',
  fsu: 'Fire Strike Ultra',
  sd: 'Sky Diver',
  cg: 'Cloud Gate',
  sn: 'Steel Nomad',
  snl: 'Steel Nomad Light',
  sw: 'Speed Way',
  pr: 'Port Royal',
  sb: 'Solar Bay',
  sbe: 'Solar Bay Extreme',
  sbex: 'Solar Bay Extreme',
  nr: 'Night Raid',
  cpu: 'CPU Profile',
  wl: 'Wild Life',
  wle: 'Wild Life Extreme',
  is: 'Ice Storm',
  ise: 'Ice Storm Extreme',
  isu: 'Ice Storm',
  '3dm11': '3DMark 11',
  '3dmv': '3DMark Vantage',
  '3dm06': '3DMark06',
  '3dm05': '3DMark05',
  '3dm03': '3DMark03',
  '3dm2k1': '3DMark2001 SE',
};

const INVALID_URL_MESSAGE =
  'Enter a valid 3dmark.com result URL (e.g. https://www.3dmark.com/spy/...).';

export interface ParsedThreeDMarkUrl {
  valid: boolean;
  normalizedUrl: string | null;
  detectedSuite: string | null;
  error: string | null;
}

export function isPresetBenchmarkSuite(suiteName: string): boolean {
  return (
    suiteName !== 'Custom' &&
    (BENCHMARK_PRESET_SUITES as readonly string[]).includes(suiteName)
  );
}

export function parseThreeDMarkUrl(raw: string): ParsedThreeDMarkUrl {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: true,
      normalizedUrl: null,
      detectedSuite: null,
      error: null,
    };
  }

  if (/\s/.test(trimmed)) {
    return {
      valid: false,
      normalizedUrl: null,
      detectedSuite: null,
      error: INVALID_URL_MESSAGE,
    };
  }

  const candidate = /^(www\.)?3dmark\.com\//i.test(trimmed)
    ? `https://${trimmed}`
    : trimmed;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return {
      valid: false,
      normalizedUrl: null,
      detectedSuite: null,
      error: INVALID_URL_MESSAGE,
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    (hostname !== '3dmark.com' && hostname !== 'www.3dmark.com')
  ) {
    return {
      valid: false,
      normalizedUrl: null,
      detectedSuite: null,
      error: INVALID_URL_MESSAGE,
    };
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    return {
      valid: false,
      normalizedUrl: null,
      detectedSuite: null,
      error: INVALID_URL_MESSAGE,
    };
  }

  parsed.protocol = 'https:';
  const detectedSuite =
    THREEDMARK_PATH_SUITE_MAP[segments[0].toLowerCase()] ?? null;

  return {
    valid: true,
    normalizedUrl: parsed.toString(),
    detectedSuite,
    error: null,
  };
}

export function getSafeThreeDMarkUrl(
  url: string | null | undefined,
): string | null {
  if (!url) return null;
  const parsed = parseThreeDMarkUrl(url);
  return parsed.valid ? parsed.normalizedUrl : null;
}

export function compareBenchmarkSuiteNames(a: string, b: string): number {
  const aOrder = BENCHMARK_SUITE_ORDER.get(a.trim().toLowerCase());
  const bOrder = BENCHMARK_SUITE_ORDER.get(b.trim().toLowerCase());
  if (aOrder !== undefined && bOrder !== undefined) return aOrder - bOrder;
  if (aOrder !== undefined) return -1;
  if (bOrder !== undefined) return 1;
  return a.localeCompare(b, undefined, { sensitivity: 'base' });
}

export function compareBenchmarksNewestFirst(
  a: Benchmark,
  b: Benchmark,
): number {
  const byDate = b.recorded_at.localeCompare(a.recorded_at);
  return byDate !== 0 ? byDate : b.id - a.id;
}

export function compareBenchmarksBySuiteOrder(
  a: Benchmark,
  b: Benchmark,
): number {
  const bySuite = compareBenchmarkSuiteNames(a.suite_name, b.suite_name);
  return bySuite !== 0 ? bySuite : compareBenchmarksNewestFirst(a, b);
}

export function getLatestBenchmarksMap(
  rig: ComputerWithRelations,
): Record<string, Benchmark> {
  const sorted = [...rig.benchmarks].sort(compareBenchmarksNewestFirst);
  const latestBySuite = new Map<string, Benchmark>();
  for (const b of sorted) {
    if (!latestBySuite.has(b.suite_name)) {
      latestBySuite.set(b.suite_name, b);
    }
  }
  const orderedSuites = [...latestBySuite.keys()].sort(
    compareBenchmarkSuiteNames,
  );
  const map: Record<string, Benchmark> = {};
  for (const suite of orderedSuites) {
    map[suite] = latestBySuite.get(suite)!;
  }
  return map;
}

export function getLatestBenchmarksSorted(
  rig: ComputerWithRelations,
): Benchmark[] {
  return Object.values(getLatestBenchmarksMap(rig)).sort(
    compareBenchmarksBySuiteOrder,
  );
}
