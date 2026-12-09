/**
 * `map --result text|json`: `--format` stays the artifact format; `--result`
 * picks the format of the command's own report. text (default) leaves stdout
 * empty; json prints one document naming what was written.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Command } from 'commander';

let tmp: string;
let proj: string;
const saved = { ...process.env };

async function run(args: string[]): Promise<{ stdout: string; error?: unknown }> {
  const { registerCoreCommands } = require('../../src/commands/registration/core');
  const program = new Command();
  program.exitOverride();
  registerCoreCommands(program);
  const chunks: string[] = [];
  // Diagnostics go to stderr via console; jest routes console through stdout.
  const quiet = (['log', 'info', 'warn', 'error'] as const).map(m => jest.spyOn(console, m).mockImplementation(() => undefined));
  const spy = jest.spyOn(process.stdout, 'write').mockImplementation(((s: string | Uint8Array) => {
    chunks.push(String(s));
    return true;
  }) as typeof process.stdout.write);
  try {
    await program.parseAsync(['node', 'xray', 'map', '-p', proj, '--no-detect', ...args]);
    return { stdout: chunks.join('') };
  } catch (error) {
    return { stdout: chunks.join(''), error };
  } finally {
    spy.mockRestore();
    quiet.forEach(q => q.mockRestore());
  }
}

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xray-map-result-')));
  proj = path.join(tmp, 'proj');
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, 'a.ts'), 'export function a() { return b(); }\nexport function b() { return 1; }\n');
  execFileSync('git', ['init', '-q'], { cwd: proj, stdio: 'pipe' });
  Object.assign(process.env, {
    XDG_CACHE_HOME: path.join(tmp, 'cache'),
    XDG_DATA_HOME: path.join(tmp, 'data'),
    XDG_STATE_HOME: path.join(tmp, 'state'),
    XDG_CONFIG_HOME: path.join(tmp, 'config'),
    XRAY_NO_TELEMETRY: '1',
  });
});

afterAll(() => {
  process.env = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('map --result', () => {
  it('default: artifact written, stdout empty', async () => {
    const out = path.join(tmp, 'd', 'map.json');
    const r = await run(['--format', 'json', '-o', out]);
    expect(r.error).toBeUndefined();
    expect(r.stdout).toBe('');
    expect(fs.existsSync(out)).toBe(true);
  });

  it('--result text is the same as the default', async () => {
    const out = path.join(tmp, 't', 'map.json');
    const r = await run(['--format', 'json', '-o', out, '--result', 'text']);
    expect(r.error).toBeUndefined();
    expect(r.stdout).toBe('');
    expect(fs.existsSync(out)).toBe(true);
  });

  it('--result json names the graph file, its format and counts', async () => {
    const out = path.join(tmp, 'j', 'map.json');
    const r = await run(['--format', 'json', '-o', out, '--result', 'json']);
    expect(r.error).toBeUndefined();
    const doc = JSON.parse(r.stdout);
    expect(doc.format).toBe('json');
    expect(doc.path).toBe(out);
    expect(fs.existsSync(doc.path)).toBe(true);
    const graph = JSON.parse(fs.readFileSync(doc.path, 'utf-8'));
    expect(doc.nodes).toBe(graph.nodes.length);
    expect(doc.edges).toBe(graph.edges.length);
    expect(doc.nodes).toBeGreaterThan(0);
  });

  it('--result json lists both csv tables as paths', async () => {
    const out = path.join(tmp, 'c', 'g.csv');
    const r = await run(['--format', 'csv', '-o', out, '--result', 'json']);
    expect(r.error).toBeUndefined();
    const doc = JSON.parse(r.stdout);
    expect(doc.format).toBe('csv');
    expect(doc.path).toBeUndefined();
    expect(doc.paths.map((p: string) => path.basename(p)).sort()).toEqual(['g.edges.csv', 'g.nodes.csv']);
    for (const p of doc.paths) expect(fs.existsSync(p)).toBe(true);
  });

  it('--result json on a text map names the file written', async () => {
    const out = path.join(tmp, 'x', 'map.txt');
    const r = await run(['--format', 'txt', '--no-chunk', '-o', out, '--result', 'json']);
    expect(r.error).toBeUndefined();
    const doc = JSON.parse(r.stdout);
    expect(doc.format).toBe('txt');
    expect(doc.path).toBe(out);
    expect(fs.existsSync(out)).toBe(true);
  });

  it('--result json with -o - is a usage error naming both flags', async () => {
    const r = await run(['--format', 'json', '-o', '-', '--result', 'json']);
    expect(String((r.error as Error)?.message)).toMatch(/--result.*-o|-o.*--result/);
    expect(r.stdout).toBe('');
  });

  it('a bad --result is a usage error', async () => {
    const r = await run(['--result', 'yaml']);
    expect(String((r.error as Error)?.message)).toMatch(/invalid --result 'yaml' \(expected one of: text, json\)/);
  });

  it('--format keeps its meaning: an unknown artifact format is still rejected', async () => {
    const r = await run(['--format', 'text']);
    expect(String((r.error as Error)?.message)).toMatch(/invalid --format/);
  });
});
