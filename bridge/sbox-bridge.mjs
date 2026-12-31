// Run in Termux: node sbox-bridge.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const ROOT = path.join(os.homedir(), 'sbox');
const TOKEN_FILE = path.join(os.homedir(), '.sbox-token');
if (!fs.existsSync(TOKEN_FILE)) fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(8).toString('hex'), { mode: 0o600 });
const TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
const SRC_RE = /\.(c|cc|cpp|cxx)$/i;

const inside = (base, rel) => {
  const full = path.resolve(base, rel);
  if (!full.startsWith(base + path.sep)) throw new Error('Bad path: ' + rel);
  return full;
};
const walk = (dir) => !fs.existsSync(dir) ? [] : fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);

// Mirror the app's files; unchanged files keep their mtime so rebuilds stay incremental.
function sync(src, files) {
  fs.mkdirSync(src, { recursive: true });
  const keep = new Set();
  for (const f of files) {
    const full = inside(src, f.path);
    keep.add(full);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (!fs.existsSync(full) || fs.readFileSync(full, 'utf8') !== f.content) fs.writeFileSync(full, f.content);
  }
  for (const f of walk(src)) if (!keep.has(f)) fs.rmSync(f);
}

function includeDirs(src, extra) {
  const dirs = [src, path.join(src, 'include')];
  const deps = path.join(src, 'deps');
  if (fs.existsSync(deps)) for (const d of fs.readdirSync(deps)) {
    const inc = path.join(deps, d, 'include');
    dirs.push(fs.existsSync(inc) ? inc : path.join(deps, d));
  }
  for (const e of extra) dirs.push(path.resolve(src, e));
  return [...new Set(dirs)].filter((d) => fs.existsSync(d));
}

const q = (s) => '"' + String(s).replace(/[\\"$;]/g, '\\$&') + '"';

function generate(src, name, cfg, incs) {
  const sources = walk(src).filter((f) => {
    const rel = path.relative(src, f).split(path.sep);
    return SRC_RE.test(f) && (rel[0] !== 'deps' || rel[2] === 'src');
  });
  if (!sources.length) throw new Error('No C/C++ source files in this project.');
  const git = cfg.git.map((line) => line.trim().split(/\s+/)).filter((p) => p.length === 3);
  return [
    'cmake_minimum_required(VERSION 3.20)',
    `project(${name} C CXX)`,
    `set(CMAKE_CXX_STANDARD ${Number(cfg.std) || 17})`,
    git.length ? 'include(FetchContent)' : '',
    ...git.flatMap(([url, tag], i) => [
      `FetchContent_Declare(dep${i} GIT_REPOSITORY ${q(url)} GIT_TAG ${q(tag)})`,
      `FetchContent_MakeAvailable(dep${i})`,
    ]),
    `add_executable(${name} ${sources.map(q).join(' ')})`,
    `target_include_directories(${name} PRIVATE ${incs.map(q).join(' ')})`,
    cfg.defines.length ? `target_compile_definitions(${name} PRIVATE ${cfg.defines.map(q).join(' ')})` : '',
    git.length || cfg.libs.length
      ? `target_link_libraries(${name} PRIVATE ${[...git.map((p) => p[2]), ...cfg.libs].map(q).join(' ')})` : '',
  ].join('\n');
}

function run(res, cmd, args, opts) {
  return new Promise((done) => {
    res.write(`\n$ ${cmd} ${args.join(' ')}\n`);
    const child = spawn(cmd, args, { ...opts, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = () => { try { process.kill(-child.pid); } catch {} };
    res.on('close', stop);
    child.stdout.on('data', (d) => res.write(d));
    child.stderr.on('data', (d) => res.write(d));
    child.on('error', (e) => { res.write(e.message + '\n'); done(1); });
    child.on('close', (code) => { res.off('close', stop); done(code ?? 1); });
  });
}

async function build(res, { id, name, files, config }) {
  const safe = String(name).replace(/\W+/g, '_') || 'app';
  const base = path.join(ROOT, `${safe}-${String(id).replace(/\W+/g, '')}`);
  const src = path.join(base, 'src'), gen = path.join(base, 'gen'), out = path.join(base, 'out'), bin = path.join(out, 'bin');
  sync(src, files);
  const incs = includeDirs(src, config.includes);
  res.write('Include folders:\n' + incs.map((d) => '  ' + (path.relative(src, d) || '.')).join('\n') + '\n');
  let cmakeDir = src;
  if (!fs.existsSync(path.join(src, 'CMakeLists.txt'))) {
    fs.mkdirSync(gen, { recursive: true });
    fs.writeFileSync(path.join(gen, 'CMakeLists.txt'), generate(src, safe, config, incs));
    cmakeDir = gen;
  } else res.write('Using your CMakeLists.txt (std, defines, libs and git settings are ignored).\n');
  fs.rmSync(bin, { recursive: true, force: true });
  // CPATH lets a hand-written CMakeLists.txt find the deps headers too.
  const env = { ...process.env, CPATH: incs.join(':') };
  if (await run(res, 'cmake', ['-S', cmakeDir, '-B', out, '-G', 'Ninja', `-DCMAKE_RUNTIME_OUTPUT_DIRECTORY=${bin}`], { env })) return;
  if (await run(res, 'cmake', ['--build', out], { env })) return;
  const exe = walk(bin)[0];
  if (!exe) return res.write('\nBuilt. No executable to run.\n');
  res.write(`\nExit code ${await run(res, exe, [], { cwd: src })}\n`);
}

http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Token');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  if (req.headers['x-token'] !== TOKEN) return res.writeHead(401).end('Wrong token');
  if (req.method !== 'POST' || req.url !== '/build') return res.writeHead(404).end();
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    try { await build(res, JSON.parse(Buffer.concat(chunks).toString())); }
    catch (e) { res.write('\n' + e.message + '\n'); }
    res.end();
  });
}).listen(8765, '127.0.0.1', () => console.log(`S. Box bridge ready. Token: ${TOKEN}`));
