import { Xray } from '../lib/xray';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { styles, fileProgress } from '../lib/tui';
import { QueryResolver } from '../lib/query-resolver';
import { Logger, LogLevel } from '../lib/logger';
import { reportFailure } from '../lib/error/report';
import { loadConfig, mergeConfig, type ConfineOptions, getScopes, getScope, mergeScopeWithBase, validateScanRoots, resolveContextRoots } from '../lib/config';
import { CodedError, FileWriteError, NotFoundError, UsageError } from '../lib/error/types';
import { resolveFormatFlags } from '../lib/output-format';
import { parseResultFormat } from '../lib/result-format';
import { GraphSerializer } from '../lib/graph/serializer';
import { deriveRootLabels, mergeSerializedGraphs } from '../lib/graph/merge';
import { Ranker } from '../lib/graph/ranker';
import { cluster } from '../lib/graph/cluster';
import { isWithin } from '../lib/confine';
import { GraphCache, computeRootManifest, diffFileManifest, optionsDigest } from '../lib/cache/graph-cache';
import { compileMatchers } from '../lib/path-match';
import { resolveCrossRootReferences } from '../lib/graph/cross-root';
import { graphToEdgesCsv, graphToNodesCsv, graphToXml } from '../lib/graph/export';
import { renderMermaid } from '../lib/renderer/mermaid-renderer';
import type { SerializedGraph } from '../lib/query/types';
import { FileScanner } from '../lib/scanner';
import { StrategyLoader } from '../lib/strategy/loader';
import { StrategyDetector } from '../lib/strategy/detector';
import { StrategyRunner } from '../lib/strategy/runner';
import { XrayScopeConfig } from '../types/xray-config';
import {
  createStrategyContext,
  normalizeExtensionOptions,
  resolvePath,
  resolveOutputPath,
} from './common';
import { ChunkedRenderer } from '../lib/renderer/chunked-renderer';
import { applyStashedInsights } from '../lib/renderer/insight';
import { buildShareSummary, resolveShareOutputPath } from '../lib/share-summary';
import { CommonAnalysisOptions } from '../types/command-options';
import { applyPreset, assertPresetSpec, resolvePreset, PresetResolutionError } from '../lib/plugins/presets';
import { openCacheDbPath } from '../lib/storage';
import type { Xray as XrayType, ParseCoverage } from '../lib/xray';
import { emitPlan, previewing } from './side-effect';
import type { Effect } from './kit-cli';
import type { Command } from 'commander';
import { terminalSafe } from '../lib/terminal-safe';

/**
 * Resolve every `--preset <spec>` flag in order and apply the
 * resulting plugin presets to the given Xray instance. Repeatable
 * flags compose via `applyPreset`'s `useIfAbsent` path so duplicate
 * plugins across presets register exactly once.
 *
 * A preset that cannot be applied fails the run (PresetResolutionError:
 * usage 2 or not-found 3); the map never runs without a preset the caller
 * asked for. Individual plugin failures inside a preset stay isolated
 * (see `applyPreset`).
 */
/**
 * Compute a deterministic digest for active `--preset` flags and extension
 * overrides (`--query`), or `'none'` when no preset is active.
 * Local preset file paths include mtime/size so editing a preset file
 * invalidates both per-file and graph caches.
 */
export const computePresetDigest = (
  specs: string[] | undefined,
  queries?: Record<string, string> | string[]
): string => {
  if (!specs || specs.length === 0) return 'none';
  const presetEntries = [...specs].sort().map(spec => {
    const resolved = path.isAbsolute(spec) ? spec : path.resolve(process.cwd(), spec);
    try {
      if (fs.existsSync(resolved)) {
        const st = fs.statSync(resolved);
        return `${spec}:${st.mtimeMs}:${st.size}`;
      }
    } catch {
      /* built-in or package spec */
    }
    return spec;
  });
  const queryEntries = queries
    ? (Array.isArray(queries) ? [...queries].sort() : Object.entries(queries).sort(([a], [b]) => a.localeCompare(b)))
    : null;
  return createHash('sha256')
    .update(JSON.stringify({ presets: presetEntries, queries: queryEntries }))
    .digest('hex')
    .slice(0, 16);
};

const applyPresetFlags = async (
  xray: XrayType,
  specs: string[] | undefined,
  currentPath: string
): Promise<void> => {
  if (!specs || specs.length === 0) return;
  for (const spec of specs) {
    const preset = await resolvePreset(spec);
    try {
      await applyPreset(xray as unknown as Parameters<typeof applyPreset>[0], preset, {
        root: currentPath,
      }, { presetName: spec });
    } catch (err) {
      if (err instanceof CodedError) throw err;
      throw new PresetResolutionError(
        `Preset "${spec}" failed to apply: ${(err as Error).message}`,
        spec
      );
    }
  }
};

/**
 * Fail on a bad `--preset` before any analysis or write. With `load`,
 * path and package presets are loaded too; without it (preview) only
 * unknown names are rejected and no preset code runs.
 */
const preflightPresets = async (specs: string[] | undefined, load: boolean): Promise<void> => {
  for (const spec of specs ?? []) {
    if (load) await resolvePreset(spec);
    else assertPresetSpec(spec);
  }
};

const configureFromStrategies = async (options: CommonAnalysisOptions): Promise<{
  catch: string[];
  detectedStrategies: string[];
}> => {
  const catchPatterns: string[] = [];
  const detectedStrategies: string[] = [];

  const paths = (options.path && options.path.length > 0 ? options.path : [process.cwd()]).map(resolvePath).filter(Boolean) as string[];

  if (paths.length === 0) {
    return { catch: catchPatterns, detectedStrategies };
  }

  const projectPath = paths[0];
  const loader = new StrategyLoader();
  const context = createStrategyContext(projectPath, options);
  const detector = new StrategyDetector(loader, context);
  const extensions = await loader.discoverExtensions();
  const extensionMap = new Map(
    extensions.map(extension => [extension.name, extension])
  );

  // Detect in memory: persisting here writes `.xray/` into the project,
  // which is also the default graph output file.
  const detected = await detector.detectExtensions(extensions);

  if (detected.length === 0) {
    return { catch: catchPatterns, detectedStrategies };
  }

  for (const strategy of detected) {
    detectedStrategies.push(strategy.name);

    const resolvedExtension = extensionMap.get(strategy.name);
    if (!resolvedExtension) continue;

    if (resolvedExtension.ignorePatterns) {
      const ignorePatterns = resolvedExtension.ignorePatterns();
      for (const pattern of ignorePatterns) {
        if (!catchPatterns.includes(pattern)) {
          catchPatterns.push(pattern);
        }
      }
    }
  }

  return { catch: catchPatterns, detectedStrategies };
};

/** Write `content` to `file`, creating missing parent directories. */
const writeFileEnsuringDir = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

/** `-o -`: the result goes to stdout as one document, no file is written. */
const STDOUT = '-';

const emitToStdout = (text: string): void => {
  process.stdout.write(text.endsWith('\n') ? text : text + '\n');
};

/**
 * Write a graph in a graph format. JSON/XML: one file at `outputPath`.
 * CSV: two files, `<base>.nodes.csv` and `<base>.edges.csv`, where `<base>`
 * is `outputPath` without a trailing `.csv`. Returns the files written.
 */
const writeGraphOutput = (
  graph: SerializedGraph,
  format: 'json' | 'csv' | 'xml',
  outputPath: string
): string[] => {
  if (outputPath === STDOUT) {
    emitToStdout(format === 'json' ? JSON.stringify(graph, null, 2) : graphToXml(graph));
    return [];
  }
  const files: Array<[string, string]> =
    format === 'json'
      ? [[outputPath, JSON.stringify(graph, null, 2) + '\n']]
      : format === 'xml'
        ? [[outputPath, graphToXml(graph)]]
        : (() => {
            const base = outputPath.replace(/\.csv$/i, '');
            return [
              [`${base}.nodes.csv`, graphToNodesCsv(graph)],
              [`${base}.edges.csv`, graphToEdgesCsv(graph)],
            ] as Array<[string, string]>;
          })();
  for (const [file, content] of files) {
    try {
      writeFileEnsuringDir(file, content);
    } catch (err: any) {
      throw new FileWriteError(file, err);
    }
  }
  return files.map(([f]) => f);
};

/**
 * Validate (and absolutize) `mergedOptions.path` in place: a missing CLI
 * root is NotFoundError; missing config roots warn and are skipped; no
 * root left is NotFoundError. A missing root must never produce an empty
 * map with exit 0.
 */
export const validateRunRoots = (mergedOptions: any, configPath?: string): void => {
  if (mergedOptions.path && mergedOptions.path.length > 0) {
    mergedOptions.path = validateScanRoots(
      mergedOptions.path.map(resolvePath).filter(Boolean) as string[],
      mergedOptions.pathSource ?? 'cli',
      configPath
    );
  }
  validateAnchor(mergedOptions.anchor);
};

/**
 * `--anchor` names the file the ranking centers on. One that is not an
 * existing file would silently rank nothing differently: NotFoundError.
 */
const validateAnchor = (anchor: string | undefined): void => {
  const resolved = resolvePath(anchor);
  if (resolved === undefined) return;
  let isFile = false;
  try {
    isFile = fs.statSync(resolved).isFile();
  } catch {
    // absent: falls through to the error
  }
  if (!isFile) throw new NotFoundError(`Anchor file not found: ${terminalSafe(anchor!)}`);
};

/** Scan roots to analyze: resolved `path` entries, or the cwd. */
const runRoots = (mergedOptions: any): string[] =>
  (mergedOptions.path && mergedOptions.path.length > 0 ? mergedOptions.path : [process.cwd()])
    .map(resolvePath).filter(Boolean) as string[];

/** `--with` features as Xray feature flags. */
const featuresOf = (mergedOptions: any) => {
  const withFeatures = new Set(mergedOptions.with || []);
  return {
    vars: withFeatures.has('vars'),
    incs: withFeatures.has('incs'),
    docs: withFeatures.has('docs'),
    cost: withFeatures.has('cost'),
    cf: withFeatures.has('cf'),
    df: withFeatures.has('df'),
    churn: withFeatures.has('churn'),
    blame: withFeatures.has('blame'),
  };
};

/**
 * `graph` is `map` with control and data flow on: `--with` naming cf and/or
 * df narrows to those, otherwise both are added to what was asked for.
 */
export const withGraphFlow = <T extends { with?: string[] }>(options: T): T => {
  const asked = options.with ?? [];
  return asked.includes('cf') || asked.includes('df') ? options : { ...options, with: [...asked, 'cf', 'df'] };
};

/**
 * Flow data has no CSV form: asking for it there is a usage error, never a
 * silent omission. Plain `map --format csv` has no flow and keeps working.
 */
const assertFlowFormat = (mergedOptions: any, format: string): void => {
  const f = featuresOf(mergedOptions);
  if (format === 'csv' && (f.cf || f.df)) {
    throw new UsageError(
      'control-flow/data-flow has no csv form (csv is nodes and edges only), and --flow, --with control-flow/data-flow ' +
      'or features.cf/df in config ask for it: use --format json, xml or txt, ' +
      'or `xray map --format csv` (without --flow) for the csv tables without flow'
    );
  }
};

export interface BuiltGraph {
  /** One graph merged across every root (single root: unprefixed). */
  graph: SerializedGraph;
  /** Per-root inputs for `--share` summaries. */
  shareInputs: Array<{ currentPath: string; rankedNodes: any; graph: any }>;
  /** Parse coverage summed across roots. */
  coverage: ParseCoverage;
  /** Merged-graph cache outcome per root, in root order (only when `cache` was used). */
  cache?: Array<{ label: string; hit: boolean }>;
}

/** Build options a cached root graph depends on (see graph-cache.ts). */
const graphOptionsOf = (mergedOptions: any) => ({
  features: featuresOf(mergedOptions),
  languages: mergedOptions.languages ?? null,
  queries: mergedOptions.query ?? null,
  // Only when set: runs without --match share one digest.
  ...(mergedOptions.match?.length > 0 ? { pathMatch: mergedOptions.match } : {}),
  catch: mergedOptions.catch ?? null,
  anchor: resolvePath(mergedOptions.anchor) ?? null,
  presetDigest: computePresetDigest(mergedOptions.preset, mergedOptions.query),
});

/** `cache: <label> hit · <label> miss` (stderr line of multi-root builds). */
export const cacheLine = (cache: NonNullable<BuiltGraph['cache']>): string =>
  `cache: ${cache.map(c => `${c.label} ${c.hit ? 'hit' : 'miss'}`).join(' · ')}`;

/**
 * Build the graph `map --format json` writes, without writing it: one
 * Xray pipeline per distinct root (presets applied), serialized and
 * merged. Roots must already be validated (`validateRunRoots`).
 * `quiet` drops per-root progress and info logs (warnings still show).
 * `cache` (multi-root, no presets) serves unchanged roots and the merged
 * graph from the project's cache db; `shareInputs` then omits cached roots.
 */
export const buildGraphForRoots = async (
  mergedOptions: any,
  configPath: string | undefined,
  opts: { format?: 'json' | 'csv' | 'xml'; quiet?: boolean; cache?: boolean } = {}
): Promise<BuiltGraph> => {
  const uniquePaths = Array.from(new Set(runRoots(mergedOptions)));
  const cwd = process.cwd();
  const presetDigest = computePresetDigest(mergedOptions.preset, mergedOptions.query);
  const useCache = Boolean(opts.cache) &&
    !(Array.isArray(mergedOptions.preset) && mergedOptions.preset.length > 0) &&
    !mergedOptions.since &&
    !mergedOptions.changed;
  const graphCache = useCache
    ? new GraphCache(openCacheDbPath(cwd), optionsDigest(graphOptionsOf(mergedOptions)))
    : null;
  const manifests = graphCache ? uniquePaths.map(computeRootManifest) : [];
  const fingerprints = manifests.map(m => m.fingerprint);
  const hits: boolean[] = [];
  const quiet = Boolean(opts.quiet) && Logger.getLevel() < LogLevel.DEBUG;
  const progressQuiet = quiet || Boolean(mergedOptions.quiet) || Logger.getLevel() < LogLevel.INFO;
  const parts: Array<{ root: string; graph: SerializedGraph }> = [];
  const shareInputs: BuiltGraph['shareInputs'] = [];
  const coverage: ParseCoverage = { files: 0, parsed: 0, skipped: [] };
  const prevLevel = Logger.getLevel();
  if (quiet && prevLevel > LogLevel.WARN) Logger.setLevel(LogLevel.WARN);
  try {
    const serializer = new GraphSerializer();
    const matchPatterns: string[] = mergedOptions.match || [];
    const matchesPattern = matchPatterns.length > 0 ? compileMatchers(matchPatterns) : null;

    for (let i = 0; i < uniquePaths.length; i++) {
      const currentPath = uniquePaths[i];
      const cached = graphCache?.getRoot(currentPath, fingerprints[i]) ?? null;
      hits.push(cached !== null);
      if (cached) {
        parts.push({ root: currentPath, graph: cached.graph });
        coverage.files += cached.coverage.files;
        coverage.parsed += cached.coverage.parsed;
        coverage.skipped.push(...cached.coverage.skipped);
        continue;
      }

      const stale = graphCache?.getStaleRoot(currentPath) ?? null;
      const manifest = manifests[i];
      if (graphCache && stale?.fileManifest && stale?.manifestHash && manifest) {
        const diff = diffFileManifest(stale.fileManifest, manifest.fileManifest, stale.manifestHash, manifest.manifestHash);
        if (!diff.fallback) {
          const changedFiles = matchesPattern ? diff.changedFiles.filter(f => matchesPattern(f)) : diff.changedFiles;
          const removedFiles = matchesPattern ? diff.removedFiles.filter(f => matchesPattern(f)) : diff.removedFiles;
          const xray = new Xray({
            path: currentPath,
            limit: parseInt(mergedOptions.limit),
            anchor: resolvePath(mergedOptions.anchor),
            depth: mergedOptions.depth ? parseInt(mergedOptions.depth) : undefined,
            features: featuresOf(mergedOptions),
            queries: QueryResolver.resolve(mergedOptions.query || []),
            match: matchPatterns,
            catch: mergedOptions.catch || [],
            languages: mergedOptions.languages,
            configPath,
            presetDigest,
            format: opts.format ?? 'json',
            chunked: false,
          });
          const existingGraph = serializer.deserialize(stale.graph);
          const { rankedNodes, graph } = await xray.patchGraph(
            existingGraph,
            changedFiles,
            removedFiles,
            Object.keys(manifest.fileManifest).length
          );
          const rootGraph = serializer.serialize(graph, currentPath, { references: true });
          parts.push({ root: currentPath, graph: rootGraph });
          shareInputs.push({ currentPath, rankedNodes, graph });
          const c = xray.getLastCoverage() ?? { files: 0, parsed: 0, skipped: [] };
          coverage.files += c.files;
          coverage.parsed += c.parsed;
          coverage.skipped.push(...c.skipped);
          graphCache.putRoot(currentPath, {
            fingerprint: fingerprints[i],
            fileManifest: manifest.fileManifest,
            manifestHash: manifest.manifestHash,
            graph: rootGraph,
            coverage: c,
          });
          continue;
        }
      }

      if (uniquePaths.length > 1) {
        Logger.info(`\nProcessing path ${i + 1}/${uniquePaths.length}: ${terminalSafe(currentPath)}`);
      }
      const progress = fileProgress({ label: 'Parsing', quiet: progressQuiet });
      const xray = new Xray({
        path: currentPath,
        limit: parseInt(mergedOptions.limit),
        anchor: resolvePath(mergedOptions.anchor),
        since: mergedOptions.since,
        changed: mergedOptions.changed,
        depth: mergedOptions.depth ? parseInt(mergedOptions.depth) : undefined,
        features: featuresOf(mergedOptions),
        queries: QueryResolver.resolve(mergedOptions.query || []),
        match: matchPatterns,
        catch: mergedOptions.catch || [],
        languages: mergedOptions.languages,
        fallbackCtags: mergedOptions.fallbackCtags,
        configPath,
        presetDigest,
        format: opts.format ?? 'json',
        chunked: false,
        onProgress: (current, total, file) => progress.update(current, total, file)
      });
      await applyPresetFlags(xray, mergedOptions.preset, currentPath);
      const { rankedNodes, graph } = await xray.buildGraph();
      const rootGraph = serializer.serialize(graph, currentPath, { references: uniquePaths.length > 1 || useCache });
      parts.push({ root: currentPath, graph: rootGraph });
      shareInputs.push({ currentPath, rankedNodes, graph });
      const c = xray.getLastCoverage() ?? { files: 0, parsed: 0, skipped: [] };
      coverage.files += c.files;
      coverage.parsed += c.parsed;
      coverage.skipped.push(...c.skipped);
      if (graphCache && manifest) {
        graphCache.putRoot(currentPath, {
          fingerprint: fingerprints[i],
          fileManifest: manifest.fileManifest,
          manifestHash: manifest.manifestHash,
          graph: rootGraph,
          coverage: c,
        });
      }
    }
  } catch (err) {
    graphCache?.close();
    throw err;
  } finally {
    if (Logger.getLevel() !== prevLevel) Logger.setLevel(prevLevel);
  }
  if (!graphCache) {
    return { graph: resolveCrossRootReferences(mergeSerializedGraphs(parts)), shareInputs, coverage };
  }
  try {
    let graph = hits.every(Boolean) ? graphCache.getMerged(uniquePaths, cwd, fingerprints) : null;
    if (!graph) {
      graph = resolveCrossRootReferences(mergeSerializedGraphs(parts, cwd));
      graphCache.putMerged(uniquePaths, cwd, fingerprints, graph);
    }
    const labels = deriveRootLabels(uniquePaths, cwd);
    return { graph, shareInputs, coverage, cache: labels.map((r, i) => ({ label: r.label, hit: hits[i] })) };
  } finally {
    graphCache.close();
  }
};

/**
 * What a run would write, from the resolved options alone (no analysis).
 * Text output is chunked: one file per directory or community, named
 * after the analysis, so the pattern is listed rather than each name.
 */
const plannedWrites = (
  mergedOptions: any,
  format: 'txt' | 'csv' | 'xml' | 'json',
  outputPath: string,
  paths: string[]
): Effect[] => {
  const effects: Effect[] = [];
  const write = (target: string, detail: string) =>
    effects.push({ kind: fs.existsSync(target) ? 'update' : 'create', target, reversible: false, detail });
  const chunked = mergedOptions.chunked !== false && format === 'txt';
  if (format === 'csv') {
    const base = outputPath.replace(/\.csv$/i, '');
    write(`${base}.nodes.csv`, 'graph nodes');
    write(`${base}.edges.csv`, 'graph edges');
  } else if (chunked) {
    const ext = path.extname(outputPath) || '.md';
    const base = outputPath.endsWith(ext) ? outputPath.slice(0, -ext.length) : outputPath;
    effects.push({
      kind: 'write',
      target: `${base}_*${ext}`,
      reversible: false,
      detail: 'one file per directory or community; names known after analysis',
    });
  } else if (outputPath !== STDOUT) {
    write(outputPath, format === 'txt' ? 'analysis' : `graph (${format})`);
  }
  const shareOption = mergedOptions.share;
  if (shareOption !== undefined && shareOption !== false) {
    paths.forEach((p, i) => write(resolveShareOutputPath({
      outputPath, projectPath: p, shareOption, pathIndex: i, totalPaths: paths.length,
    }), 'share summary'));
  }
  return effects;
};

/** What one `map` run wrote: the artifact format, its files, and graph counts when in hand. */
export interface MapRunReport {
  format: 'txt' | 'csv' | 'xml' | 'json';
  paths: string[];
  nodes?: number;
  edges?: number;
  scope?: string;
}

// Helper function to run a single xray generation. With `plan`, nothing is
// analyzed or written: the files a real run would write are appended to it.
export const runSingleXray = async (
  mergedOptions: any,
  scopeName?: string,
  configPath: string | undefined = mergedOptions.config,
  plan?: Effect[],
  reports?: MapRunReport[]
) => {
  validateRunRoots(mergedOptions, configPath);

  // Determine format first (needed for output path resolution)
  // `outputFormat` is the resolved --format/legacy-flag/config selection;
  // the boolean chain is the fallback for callers passing raw flags.
  const format: 'txt' | 'csv' | 'xml' | 'json' =
    mergedOptions.outputFormat ??
    (mergedOptions.json ? 'json' :
     mergedOptions.csv ? 'csv' :
     mergedOptions.xml ? 'xml' : 'txt');

  assertFlowFormat(mergedOptions, format);

  const toStdout = mergedOptions.output === STDOUT;
  if (toStdout && reports) {
    throw new UsageError('--result json and -o - both write to stdout: give -o a path or drop --result json');
  }
  if (toStdout) {
    if (format === 'csv') {
      throw new UsageError('--format csv writes two tables and cannot go to stdout: give -o a path');
    }
    if (mergedOptions.share !== undefined && mergedOptions.share !== false && typeof mergedOptions.share !== 'string') {
      throw new UsageError('--share derives its file name from the output path: with -o - use --share <path>');
    }
    // stdout carries one document: chunking is a multi-file layout.
    mergedOptions.chunked = false;
  }

  const outputKind: 'map' | 'graph' = mergedOptions.outputKind === 'graph' ? 'graph' : 'map';
  const outputPath = toStdout
    ? STDOUT
    : resolveOutputPath(mergedOptions.output, format, mergedOptions.chunked !== false, outputKind);

  if (plan) {
    plan.push(...plannedWrites(mergedOptions, format, outputPath!, runRoots(mergedOptions)));
    return;
  }

  // Auto-configure from detected strategies if enabled
  // Only auto-detect when no path is explicitly provided (unless --detect is used)
  const hasExplicitPath = mergedOptions.path && mergedOptions.path.length > 0;
  const shouldAutoDetect = !hasExplicitPath || mergedOptions.detect;

  let autoConfigured = false;
  let detectedStrategies: string[] = [];

  if (shouldAutoDetect && !mergedOptions.skipDetect) {
    const { catch: catchPatterns, detectedStrategies: strategies } = await configureFromStrategies(mergedOptions);

    if (strategies.length > 0) {
      detectedStrategies = strategies;

      // Strategy file types are not merged into `match`: it filters the
      // file set, and only an explicit --match or config `match` may do so.
      if (catchPatterns.length > 0) {
        const existingCatch = mergedOptions.catch || [];
        const newCatchPatterns = catchPatterns.filter(p => !existingCatch.includes(p));
        if (newCatchPatterns.length > 0) {
          mergedOptions.catch = existingCatch.concat(newCatchPatterns);
          autoConfigured = true;
        }
      }
    }
  }

  // Log detected strategies and auto-configuration status
  if (detectedStrategies.length > 0) {
    Logger.info(`Detected strategies: ${detectedStrategies.join(', ')}`);
    if (autoConfigured) {
      Logger.info('Auto-configured paths from detected strategies');
    }
  }

  // Resolve paths relative to PWD
  const paths = runRoots(mergedOptions);
  const anchor = resolvePath(mergedOptions.anchor);

  const shareOption = mergedOptions.share;
  const shareRequested = shareOption !== undefined && shareOption !== false;
  const commandUsed = getCommandString();

  if (scopeName) {
    Logger.info(`Running scope: ${scopeName}`);
  }
  Logger.info(`Analyzing repo at: ${paths.map(terminalSafe).join(', ')}`);

  // Parse features from --with flags
  const features = featuresOf(mergedOptions);

  // Resolve queries
  const queries = QueryResolver.resolve(mergedOptions.query || []);

  // Parse progress: suppressed under --quiet / below info level and on
  // non-TTY stderr (see fileProgress).
  const progressQuiet = Boolean(mergedOptions.quiet) || Logger.getLevel() < LogLevel.INFO;
  const newProgress = () => fileProgress({ label: 'Parsing', quiet: progressQuiet });

  // Determine if chunked output is enabled
  const chunkedEnabled = mergedOptions.chunked !== false;

  if (format === 'json' || format === 'csv' || format === 'xml') {
    // Graph formats (json | csv | xml) are not chunked text renderings:
    // one graph (merged across all --path roots) is written with or without --no-chunk.
    if (chunkedEnabled) Logger.debug(`--format ${format}: chunking does not apply; writing the graph once`);
    const { graph: merged, shareInputs } = await buildGraphForRoots(mergedOptions, configPath, { format, cache: !shareRequested });
    const written = writeGraphOutput(merged, format, outputPath!);
    for (const f of written) Logger.success(`Graph written to ${f}`);
    reports?.push({ format, paths: written, nodes: merged.nodes.length, edges: merged.edges.length, scope: scopeName });

    if (shareRequested) {
      shareInputs.forEach(({ currentPath, rankedNodes, graph }, i) => {
        const sharePath = resolveShareOutputPath({
          outputPath: outputPath!,
          projectPath: currentPath,
          shareOption,
          pathIndex: i,
          totalPaths: shareInputs.length
        });
        const summary = buildShareSummary({
          projectPath: currentPath,
          outputPath: outputPath!,
          chunked: false,
          rankedNodes,
          graph,
          command: commandUsed,
          detectedStrategies,
          tokenLimit: parseInt(mergedOptions.limit)
        });
        try {
          writeFileEnsuringDir(sharePath, summary);
          Logger.success(`Share summary written to ${sharePath}`);
          Logger.info('Share this summary in a PR, doc, or AI prompt for quick context.');
        } catch (err: any) {
          throw new FileWriteError(sharePath, err);
        }
      });
    }
    return;
  }

  // Process each path and collect results
  if (chunkedEnabled) {
    if (paths.length > 1) {
      const { graph: mergedSerialized, shareInputs } = await buildGraphForRoots(
        mergedOptions,
        configPath,
        { format: 'json', cache: false }
      );
      const mergedGraph = new GraphSerializer().deserialize(mergedSerialized);
      const groupingOpt: 'directory' | 'community' =
        mergedOptions.group === 'community' ? 'community' : 'directory';
      if (groupingOpt === 'community') {
        cluster(mergedGraph);
      }
      let focusNode: string | undefined;
      if (anchor && mergedSerialized.metadata.roots) {
        const owner = mergedSerialized.metadata.roots.find(r => isWithin(r.path, anchor));
        if (owner) {
          const rel = path.relative(owner.path, anchor).split(path.sep).join('/');
          focusNode = `${owner.label}/${rel}`;
        }
      }
      const ranker = new Ranker(mergedGraph);
      const rankedNodes = ranker.rank(focusNode);
      for (const rn of rankedNodes) {
        mergedGraph.setNodeAttribute(rn.id, 'rank', rn.rank);
      }
      const chunkedRenderer = new ChunkedRenderer({
        root: mergedSerialized.metadata.projectPath,
        ranked: rankedNodes,
        graph: mergedGraph,
        tokenLimit: parseInt(mergedOptions.limit),
        maxDepth: mergedOptions.depth ? parseInt(mergedOptions.depth) : undefined,
        includeImports: features.incs || false,
        grouping: groupingOpt,
      });
      const { chunks, metadata, rootChunk } = await chunkedRenderer.renderChunked(outputPath!);
      let filesWritten = 0;
      for (const [chunkPath, content] of chunks.entries()) {
        try {
          writeFileEnsuringDir(chunkPath, content);
          filesWritten++;
        } catch (err: any) {
          throw new FileWriteError(chunkPath, err);
        }
      }
      reports?.push({ format, paths: [...chunks.keys()], scope: scopeName });
      Logger.success(`Analysis written to ${filesWritten} chunk files`);
      Logger.info(`Root chunk: ${rootChunk}`);
      Logger.info(`Total chunks: ${metadata.length}`);
      if (metadata.length > 0) {
        Logger.info('\nChunk Summary:');
        metadata.forEach(m => {
          const indent = '  '.repeat(m.depth);
          Logger.info(`${indent}${m.directory} (${m.fileCount} files, ${m.tokenCount} tokens)`);
        });
      }
      if (shareRequested) {
        shareInputs.forEach(({ currentPath, rankedNodes: rootRanked, graph: rootGraph }, i) => {
          const sharePath = resolveShareOutputPath({
            outputPath: outputPath!,
            projectPath: currentPath,
            shareOption,
            pathIndex: i,
            totalPaths: shareInputs.length,
          });
          const summary = buildShareSummary({
            projectPath: currentPath,
            outputPath: outputPath!,
            rootChunk,
            chunked: true,
            metadata,
            rankedNodes: rootRanked,
            graph: rootGraph,
            command: commandUsed,
            detectedStrategies,
            tokenLimit: parseInt(mergedOptions.limit),
          });
          try {
            writeFileEnsuringDir(sharePath, summary);
            Logger.success(`Share summary written to ${sharePath}`);
            Logger.info('Share this summary in a PR, doc, or AI prompt for quick context.');
          } catch (err: any) {
            throw new FileWriteError(sharePath, err);
          }
        });
      }
      return;
    }

    // Chunked output mode - generate multiple files per directory
    for (let i = 0; i < paths.length; i++) {
      const currentPath = paths[i];
      if (paths.length > 1) {
        Logger.info(`\nProcessing path ${i + 1}/${paths.length}: ${terminalSafe(currentPath)}`);
      }

      const progress = newProgress();

      const xray = new Xray({
        path: currentPath,
        limit: parseInt(mergedOptions.limit),
        anchor,
        since: mergedOptions.since,
        changed: mergedOptions.changed,
        depth: mergedOptions.depth ? parseInt(mergedOptions.depth) : undefined,
        features,
        queries,
        match: mergedOptions.match || [],
        catch: mergedOptions.catch || [],
        languages: mergedOptions.languages,
        fallbackCtags: mergedOptions.fallbackCtags,
        configPath,
        presetDigest: computePresetDigest(mergedOptions.preset, mergedOptions.query),
        format,
        chunked: true,
        onProgress: (current, total, file) => progress.update(current, total, file)
      });

      // Apply any --preset plugin bundles before building the graph
      // so plugins can subscribe to the full pipeline lifecycle.
      await applyPresetFlags(xray, mergedOptions.preset, currentPath);

      // Build the graph
      const { rankedNodes, graph } = await xray.buildGraph();

      // Use chunked renderer
      const includeIncs = features.incs || false;
      const groupingOpt: 'directory' | 'community' =
        mergedOptions.group === 'community' ? 'community' : 'directory';
      const chunkedRenderer = new ChunkedRenderer({
        root: currentPath,
        ranked: rankedNodes,
        graph,
        tokenLimit: parseInt(mergedOptions.limit),
        maxDepth: mergedOptions.depth ? parseInt(mergedOptions.depth) : undefined,
        includeImports: includeIncs,
        grouping: groupingOpt,
      });

      // Drain insights stashed by plugins on `render:start` into the
      // real renderer. The renderer instance carried by render:start in
      // the chunked path is observability-only — `buildGraph()`
      // constructs it for the event payload but `generate.ts` (here)
      // constructs the renderer that actually writes chunks. Plugins
      // (e.g. question-generator) stash their insights so they can be
      // re-applied here. See `src/lib/renderer/insight.ts`.
      applyStashedInsights(xray, chunkedRenderer);

      const { chunks, metadata, rootChunk } = await chunkedRenderer.renderChunked(outputPath!);

      // Write all chunks to disk
      let filesWritten = 0;
      for (const [chunkPath, content] of chunks.entries()) {
        try {
          writeFileEnsuringDir(chunkPath, content);
          filesWritten++;
        } catch (err: any) {
          throw new FileWriteError(chunkPath, err);
        }
      }

      reports?.push({ format, paths: [...chunks.keys()], scope: scopeName });
      Logger.success(`Analysis written to ${filesWritten} chunk files`);
      Logger.info(`Root chunk: ${rootChunk}`);
      Logger.info(`Total chunks: ${metadata.length}`);

      // Display summary
      if (metadata.length > 0) {
        Logger.info('\nChunk Summary:');
        metadata.forEach(m => {
          const indent = '  '.repeat(m.depth);
          Logger.info(`${indent}${m.directory} (${m.fileCount} files, ${m.tokenCount} tokens)`);
        });
      }

      if (shareRequested) {
        const sharePath = resolveShareOutputPath({
          outputPath: outputPath!,
          projectPath: currentPath,
          shareOption,
          pathIndex: i,
          totalPaths: paths.length
        });

        const summary = buildShareSummary({
          projectPath: currentPath,
          outputPath: outputPath!,
          rootChunk,
          chunked: true,
          metadata,
          rankedNodes,
          graph,
          command: commandUsed,
          detectedStrategies,
          tokenLimit: parseInt(mergedOptions.limit)
        });

        try {
          writeFileEnsuringDir(sharePath, summary);
          Logger.success(`Share summary written to ${sharePath}`);
          Logger.info('Share this summary in a PR, doc, or AI prompt for quick context.');
        } catch (err: any) {
          throw new FileWriteError(sharePath, err);
        }
      }
    }
  } else {
    // Single file output mode (original behavior)
    const outputs: string[] = [];
    const shareSummaries: Array<{ sharePath: string; summary: string; projectPath: string }> = [];

    for (let i = 0; i < paths.length; i++) {
      const currentPath = paths[i];
      if (paths.length > 1) {
        Logger.info(`\nProcessing path ${i + 1}/${paths.length}: ${terminalSafe(currentPath)}`);
      }

      const progress = newProgress();

      const xray = new Xray({
        path: currentPath,
        limit: parseInt(mergedOptions.limit),
        anchor,
        since: mergedOptions.since,
        changed: mergedOptions.changed,
        depth: mergedOptions.depth ? parseInt(mergedOptions.depth) : undefined,
        features,
        queries,
        match: mergedOptions.match || [],
        catch: mergedOptions.catch || [],
        languages: mergedOptions.languages,
        fallbackCtags: mergedOptions.fallbackCtags,
        configPath,
        presetDigest: computePresetDigest(mergedOptions.preset, mergedOptions.query),
        format,
        chunked: false,
        onProgress: (current, total, file) => progress.update(current, total, file)
      });

      // Apply --preset plugin bundles before run() so plugins
      // subscribe to the full pipeline lifecycle on the non-chunked
      // path too.
      await applyPresetFlags(xray, mergedOptions.preset, currentPath);

      const result = await xray.run();

      // Add path header for multi-path output
      if (paths.length > 1) {
        outputs.push(`\n${'='.repeat(80)}\nPath: ${currentPath}\n${'='.repeat(80)}\n${result}`);
      } else {
        outputs.push(result as string);
      }

      if (shareRequested) {
        const { graph, rankedNodes } = xray.getLastGraph();
        if (graph && rankedNodes) {
          const sharePath = resolveShareOutputPath({
            outputPath: outputPath!,
            projectPath: currentPath,
            shareOption,
            pathIndex: i,
            totalPaths: paths.length
          });

          const summary = buildShareSummary({
            projectPath: currentPath,
            outputPath: outputPath!,
            chunked: false,
            rankedNodes,
            graph,
            command: commandUsed,
            detectedStrategies,
            tokenLimit: parseInt(mergedOptions.limit)
          });

          shareSummaries.push({ sharePath, summary, projectPath: currentPath });
        } else {
          Logger.warn('Share summary skipped (graph data unavailable).');
        }
      }
    }

    const finalOutput = outputs.join('\n');

    if (toStdout) {
      emitToStdout(finalOutput);
    } else {
      try {
        writeFileEnsuringDir(outputPath!, finalOutput);
        reports?.push({ format, paths: [outputPath!], scope: scopeName });
        Logger.success(`Analysis written to ${outputPath}`);
      } catch (err: any) {
        throw new FileWriteError(outputPath!, err);
      }
    }

    if (shareRequested) {
      for (const share of shareSummaries) {
        try {
          writeFileEnsuringDir(share.sharePath, share.summary);
          Logger.success(`Share summary written to ${share.sharePath}`);
          Logger.info('Share this summary in a PR, doc, or AI prompt for quick context.');
        } catch (err: any) {
          throw new FileWriteError(share.sharePath, err);
        }
      }
    }
  }
};

/**
 * `--lens` overlays the base config; `--scope` / `--all-scopes` replace it.
 * Combined, the lens would be dropped silently: UsageError (exit 2).
 */
export const assertLensNotScoped = (options: { lens?: string; scope?: string; allScopes?: boolean }): void => {
  if (!options.lens) return;
  if (options.allScopes) throw new UsageError('--all-scopes and --lens are exclusive');
  if (options.scope) throw new UsageError('--scope and --lens are exclusive');
};

/**
 * `--all-scopes` runs every scope with that scope's own `paths` and
 * `output`; one `-o` / `--path` for all of them would make the runs
 * collide or silently drop the scopes' own: UsageError (exit 2).
 */
export const assertAllScopesStandalone = (options: { allScopes?: boolean; output?: string; path?: string[] }): void => {
  if (!options.allScopes) return;
  if (options.output) throw new UsageError('--all-scopes and -o/--output are exclusive: each scope writes its own output');
  if (options.path && options.path.length > 0) {
    throw new UsageError('--all-scopes and --path are exclusive: each scope has its own paths');
  }
};

/**
 * Which config values must stay inside their project for this run: those
 * it uses and the command line does not give. A command-line value wins
 * over config, so it is not checked (`--all-scopes` takes no `-o` /
 * `--path`: see assertAllScopesStandalone).
 * `writes: false` is for a run that writes no output file (impact).
 */
export const assertContextExclusive = (
  options: { context?: string; path?: string[]; scope?: string; allScopes?: boolean; graph?: string },
  positionalPaths?: string[]
): void => {
  if (!options.context) return;
  if (positionalPaths && positionalPaths.length > 0) {
    throw new UsageError('--context and positional [paths...] are exclusive');
  }
  if (options.path && options.path.length > 0) {
    throw new UsageError('--context and --path are exclusive');
  }
  if (options.scope) {
    throw new UsageError('--context and --scope are exclusive');
  }
  if (options.allScopes) {
    throw new UsageError('--context and --all-scopes are exclusive');
  }
  if (options.graph) {
    throw new UsageError('--context and --graph are exclusive');
  }
};

export const confineFor = (
  options: { path?: string[]; output?: string; query?: string[]; share?: unknown; lens?: string; scope?: string; allScopes?: boolean; context?: string },
  writes = true
): ConfineOptions => {
  return {
    paths: !(options.path && options.path.length > 0) && !options.context,
    output: writes && !options.output,
    queries: !(options.query && options.query.length > 0),
    share: writes && options.share === undefined,
    lens: options.lens,
    scope: options.scope,
    allScopes: options.allScopes,
    context: options.context,
  };
};

/**
 * One scope's run options: scope over base config, every CLI option over
 * the scope. Shared by `--scope <name>` and each `--all-scopes` run so the
 * two cannot drift apart.
 */
const mergeScopeRun = (
  config: ReturnType<typeof loadConfig>,
  scopeConfig: any,
  normalizedOptions: any
): any => {
  const mergedScope = config ? mergeScopeWithBase(config, scopeConfig) : scopeConfig;
  return mergeConfig({ ...mergedScope } as any, normalizedOptions, undefined);
};

/**
 * `--all-scopes`: one run per defined scope, each resolved exactly as
 * `--scope <name>` would. No scopes defined: UsageError.
 */
export const resolveAllScopesRuns = (
  normalizedOptions: any,
  config: ReturnType<typeof loadConfig> = loadConfig(normalizedOptions.config, undefined, { resolvePaths: true })
): Array<{ scopeName: string; mergedOptions: any }> => {
  assertAllScopesStandalone(normalizedOptions);
  const scopes = getScopes(config);
  const names = Object.keys(scopes);
  if (names.length === 0) throw new UsageError('--all-scopes: no scopes are defined in the config file');
  return names.map((scopeName) => ({ scopeName, mergedOptions: mergeScopeRun(config, scopes[scopeName], normalizedOptions) }));
};

/**
 * Merge config with CLI options the way `map` does: `--scope <name>`
 * (scope over base config; NotFoundError when undefined) or the regular
 * flow (config, `--lens` overlay, CLI options on top). `config` defaults
 * to the one `loadConfig` finds for `--config` / the first `--path`.
 */
export const resolveRunOptions = (
  normalizedOptions: any,
  config: ReturnType<typeof loadConfig> = loadConfig(
    normalizedOptions.config,
    normalizedOptions.path?.[0],
    { resolvePaths: true, confine: confineFor(normalizedOptions) }
  )
): { mergedOptions: any; scopeName?: string } => {
  assertLensNotScoped(normalizedOptions);
  assertContextExclusive(normalizedOptions);
  if (normalizedOptions.context) {
    const contextRoots = resolveContextRoots(config, normalizedOptions.context);
    const merged = mergeConfig(config, normalizedOptions, normalizedOptions.lens);
    return {
      mergedOptions: { ...merged, path: contextRoots, pathSource: 'config' },
    };
  }
  if (normalizedOptions.scope) {
    const scopeConfig = getScope(config, normalizedOptions.scope);
    if (!scopeConfig) {
      throw new NotFoundError(`Scope "${normalizedOptions.scope}" not found in config file`);
    }
    return {
      mergedOptions: mergeScopeRun(config, scopeConfig, normalizedOptions),
      scopeName: normalizedOptions.scope,
    };
  }
  return { mergedOptions: mergeConfig(config, normalizedOptions, normalizedOptions.lens) };
};

/**
 * Commander action for `map|graph [paths...]`: positional roots are
 * `--path` roots, so config discovery from the first root, the existence
 * check and multi-root merging all see one input shape. Both forms
 * together are ambiguous: usage error.
 */
export const handleGenerateCommand = async (
  paths: string[] | undefined,
  options: CommonAnalysisOptions,
  cmd?: Command
) => {
  assertContextExclusive(options, paths);
  if (paths && paths.length > 0) {
    if (options.path && options.path.length > 0) {
      throw new UsageError(
        'positional path and --path are exclusive: give roots one way or the other'
      );
    }
    options = { ...options, path: [...paths] };
  }
  const detectSource = cmd?.getOptionValueSource?.('detect');
  if (detectSource === 'cli') {
    options = options.detect === false
      ? { ...options, detect: false, skipDetect: true }
      : { ...options, detect: true, skipDetect: false };
  } else if (detectSource !== undefined) {
    options = { ...options, detect: false };
  }
  if (options.flow) options = withGraphFlow(options);
  return handleGenerateAction(options, cmd && previewing(cmd) ? cmd : undefined);
};

/**
 * `--result json`: one document on stdout. One run: its report flat
 * (`path` for one file, `paths` for several). Several runs (`--all-scopes`):
 * `{ runs: [...] }`, each carrying its `scope`.
 */
const emitMapReports = (reports: MapRunReport[]): void => {
  const doc = (r: MapRunReport) => ({
    ...(r.scope ? { scope: r.scope } : {}),
    format: r.format,
    ...(r.paths.length === 1 ? { path: r.paths[0] } : { paths: r.paths }),
    ...(r.nodes !== undefined ? { nodes: r.nodes, edges: r.edges } : {}),
  });
  const result = reports.length === 1 ? doc(reports[0]) : { runs: reports.map(doc) };
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
};

// Shared action handler for all generation commands
export const handleGenerateAction = async (options: CommonAnalysisOptions, previewOf?: Command) => {
  const plan: Effect[] | undefined = previewOf ? [] : undefined;
  try {
    // Resolve --format / legacy flags first: a conflict is a usage error
    // that must surface before any config loading or analysis.
    const resolvedFormat = resolveFormatFlags(options);
    const reports: MapRunReport[] | undefined =
      parseResultFormat(options.result, '--result') === 'json' ? [] : undefined;
    const normalizedOptions = {
      ...normalizeExtensionOptions(options),
      outputFormat: resolvedFormat.format,
    };

    // Set verbose level if provided
    if (normalizedOptions.verbose) {
      Logger.setLevel(normalizedOptions.verbose);
    }

    Logger.debug('Generate action started', { options: normalizedOptions });

    assertLensNotScoped(normalizedOptions);
    assertAllScopesStandalone(normalizedOptions);
    assertContextExclusive(normalizedOptions);
    await preflightPresets(normalizedOptions.preset, !previewOf);

    // Load config file
    const config = loadConfig(
      normalizedOptions.config,
      normalizedOptions.path?.[0],
      { resolvePaths: true, confine: confineFor(normalizedOptions) }
    );

    // Handle --all-scopes flag
    if (normalizedOptions.allScopes) {
      const runs = resolveAllScopesRuns(normalizedOptions, config);
      Logger.info(`Running ${runs.length} scopes: ${runs.map((r) => r.scopeName).join(', ')}`);

      for (const { scopeName, mergedOptions } of runs) {
        await runSingleXray(mergedOptions, scopeName, normalizedOptions.config, plan, reports);
      }

      if (reports && !previewOf) emitMapReports(reports);
      if (previewOf) emitPlan(previewOf, plan!, {}, resolvedFormat.format === 'json' ? 'json' : 'text');
      return;
    }

    // --scope, or the regular flow (config + --lens + CLI options)
    const { mergedOptions, scopeName } = resolveRunOptions(normalizedOptions, config);
    await runSingleXray(mergedOptions, scopeName, normalizedOptions.config, plan, reports);
    if (reports && !previewOf) emitMapReports(reports);
    if (previewOf) emitPlan(previewOf, plan!, {}, resolvedFormat.format === 'json' ? 'json' : 'text');

  } catch (error) {
    // CodedError (NotFoundError, UsageError, etc.) carries an exit code —
    // let the top-level dispatcher in src/index.ts emit the right code.
    if (error instanceof CodedError) {
      throw error;
    }
    reportFailure(error, () => Logger.error('Error generating analysis:', error));
    process.exit(1);
  }
};

const getCommandString = (): string => {
  const args = process.argv.slice(2);
  return args.length > 0 ? `xray ${args.join(' ')}` : 'xray';
};
