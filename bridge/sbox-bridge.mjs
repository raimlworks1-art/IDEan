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

// Windows code is case-insensitive and allows backslashes; Linux is neither.
// Rewrites #include lines in the mirrored copy only, never the files in the app.
const SYSTEM_H = /^(assert|ctype|errno|float|limits|locale|math|setjmp|signal|stdarg|stddef|stdint|stdio|stdlib|string|time|wchar|wctype|unistd|fcntl|dlfcn|pthread|sched|features)\.h$/i;
function fixIncludes(res, files) {
  const byLower = new Map(files.map((f) => [f.path.toLowerCase(), f.path]));
  const missing = new Set();
  let fixed = 0;
  const out = files.map((f) => {
    if (!/\.(c|cc|cpp|cxx|h|hh|hpp|hxx|inl)$/i.test(f.path)) return f;
    const dir = path.posix.dirname(f.path);
    const content = f.content.replace(/^([ \t]*#[ \t]*include[ \t]*)([<"])([^>"\n]+)([>"])/gm, (line, head, open, spec, close) => {
      const name = spec.replace(/\\/g, '/');
      const same = name === spec ? line : `${head}${open}${name}${close}`;
      if (SYSTEM_H.test(name)) return same;
      const to = (target) => { fixed++; return `${head}"${path.posix.relative(dir, target) || path.posix.basename(target)}"`; };
      const local = path.posix.join(dir, name);
      if (byLower.has(local.toLowerCase())) return byLower.get(local.toLowerCase()) === local ? same : to(byLower.get(local.toLowerCase()));
      const tail = path.posix.normalize(name).replace(/^(\.\.\/)+/, '').toLowerCase();
      const hits = files.map((x) => x.path).filter((p) => `/${p.toLowerCase()}`.endsWith(`/${tail}`));
      if (!hits.length) {
        if (open === '"' && name.includes('/')) missing.add(`${name}  (from ${f.path})`);
        return same;
      }
      // Several exact matches: leave it to the include folders.
      const exact = !name.startsWith('.') && hits.some((p) => `/${p}`.endsWith(`/${name}`));
      if (exact && hits.length > 1) return same;
      const shared = (p) => { const a = p.split('/'), b = f.path.split('/'); let i = 0; while (a[i] === b[i] && i < a.length - 1) i++; return i; };
      return to(hits.sort((a, b) => shared(b) - shared(a) || a.length - b.length)[0]);
    });
    return { ...f, content };
  });
  if (fixed) res.write(`Fixed ${fixed} include path(s) in the build copy.\n`);
  if (missing.size) res.write(`Headers not found anywhere in the imported files:\n  ${[...missing].join('\n  ')}\n`);
  return out;
}

// Mirror the app's files; unchanged files keep their mtime so rebuilds stay incremental.
function sync(src, files) {
  fs.mkdirSync(src, { recursive: true });
  const keep = new Set();
  for (const f of files) {
    const full = inside(src, f.path);
    keep.add(full);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const data = f.content.startsWith('sbox:b64:') ? Buffer.from(f.content.slice(9), 'base64') : Buffer.from(f.content);
    if (!fs.existsSync(full) || !fs.readFileSync(full).equals(data)) fs.writeFileSync(full, data);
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
  // Every folder named "include", at any depth.
  const files = walk(src);
  for (const f of files) {
    const parts = path.relative(src, f).split(path.sep);
    parts.forEach((p, i) => { if (p === 'include' && i < parts.length - 1) dirs.push(path.join(src, ...parts.slice(0, i + 1))); });
  }
  // Then resolve any #include that still has no home by searching the project.
  const system = /^(assert|ctype|errno|float|limits|locale|math|setjmp|signal|stdarg|stddef|stdint|stdio|stdlib|string|time|wchar|unistd|fcntl|dlfcn|pthread|sched|features)\.h$/;
  const headers = files.filter((f) => /\.(h|hh|hpp|hxx|inl)$/i.test(f));
  const done = new Set();
  for (const f of files.filter((x) => /\.(c|cc|cpp|cxx|h|hh|hpp|hxx|inl)$/i.test(x))) {
    for (const [, name] of fs.readFileSync(f, 'utf8').matchAll(/^\s*#\s*include\s*[<"]([^>"]+)[>"]/gm)) {
      if (done.has(name) || system.test(name) || fs.existsSync(path.join(path.dirname(f), name))) continue;
      done.add(name);
      if (dirs.some((d) => fs.existsSync(path.join(d, name)))) continue;
      const hit = headers.filter((h) => h.endsWith(path.sep + path.normalize(name))).sort((x, y) => x.length - y.length)[0];
      if (hit) dirs.push(hit.slice(0, -path.normalize(name).length - 1));
    }
  }
  // A folder holding its own wchar.h etc. would override the system header and break libc++.
  const clash = ['assert.h', 'ctype.h', 'errno.h', 'math.h', 'stddef.h', 'stdint.h', 'stdio.h', 'stdlib.h', 'string.h', 'time.h', 'wchar.h', 'wctype.h'];
  const manual = extra.map((e) => path.resolve(src, e));
  return [...new Set(dirs)].filter((d) => fs.existsSync(d)
    && (manual.includes(d) || !clash.some((h) => fs.existsSync(path.join(d, h)))));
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

const ARCH = { arm64: 'ARM64', arm: 'ARM', x64: 'x64', ia32: 'x86' }[os.arch()] || 'ARM64';
const text = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const WIN_HEADER = /^(windows|winsock2|winternl|tlhelp32|psapi|d3d\w+|dxgi|afx\w*)\.h$/i;

// Finds a path on disk ignoring letter case, as Visual Studio would.
function realPath(p) {
  if (fs.existsSync(p)) return p;
  const parent = path.dirname(p);
  if (parent === p) return null;
  const dir = realPath(parent);
  if (!dir) return null;
  const hit = fs.readdirSync(dir).find((n) => n.toLowerCase() === path.basename(p).toLowerCase());
  return hit ? path.join(dir, hit) : null;
}

// True only for a Windows include that no #if protects (include guards aside).
function needsWindows(file) {
  let depth = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (/^\s*#\s*if/.test(line)) depth++;
    else if (/^\s*#\s*endif/.test(line)) depth--;
    const inc = line.match(/^\s*#\s*include\s*[<"]([^>"]+)[>"]/);
    if (inc && depth <= 0 && WIN_HEADER.test(path.basename(inc[1]))) return true;
  }
  return false;
}

// Picks the configuration closest to this device, preferring Release.
function pickConfig(xml) {
  const all = [...new Set([...xml.matchAll(/(?:Include="|==\s*')([\w ]+\|[\w-]+)(?=["'])/g)].map((m) => m[1]))];
  const score = (c) => {
    const [conf, plat] = c.split('|');
    const arch = plat.toLowerCase().startsWith(ARCH.toLowerCase()) && !(ARCH === 'ARM' && /arm64/i.test(plat));
    return (arch ? 4 : /^arm/i.test(plat) ? 2 : 0) + (/release/i.test(conf) ? 1 : 0);
  };
  return all.sort((a, b) => score(b) - score(a))[0] || `Release|${ARCH}`;
}

// Drops every element whose Condition names a different configuration.
function applyConditions(xml, config) {
  const [conf, plat] = config.split('|');
  const active = (cond) => {
    const c = text(cond).replace(/\$\(Configuration\)/gi, conf).replace(/\$\(Platform\)/gi, plat);
    const m = c.match(/^\s*'([^']*)'\s*(==|!=)\s*'([^']*)'\s*$/);
    return !m || (m[1].toLowerCase() === m[3].toLowerCase()) === (m[2] === '==');
  };
  return xml.replace(/<(\w+)\b[^<>]*?\sCondition="([^"]*)"[^<>]*?(?:\/>|>[\s\S]*?<\/\1>)/g,
    (block, _, cond) => active(cond) ? block : '');
}

// Reads a project plus any .vcxitems shared projects it imports.
function readProject(file, seen = new Set()) {
  seen.add(file);
  const xml = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const shared = [...xml.matchAll(/<Import\s+Project="([^"]+\.vcxitems)"/gi)].map((m) => {
    const rel = m[1].replace(/\$\((MSBuildThisFileDirectory|ProjectDir)\)/gi, './').replace(/\\/g, '/');
    const found = realPath(path.resolve(path.dirname(file), rel));
    if (!found || seen.has(found)) return '';
    const here = path.dirname(found) + '/';
    return readProject(found, seen).replace(/\$\(MSBuildThisFileDirectory\)/gi, () => here);
  });
  return [xml, ...shared].join('\n');
}

// Turns one .vcxproj into a CMake target.
function fromVcxproj(res, src, file, name, cfg, incs, solDir, targets) {
  const raw = readProject(file);
  const config = pickConfig(raw);
  const xml = applyConditions(raw, config);
  const [conf, plat] = config.split('|');
  const dir = path.dirname(file);
  const show = (p) => path.relative(src, p);
  res.write(`${name}: ${config}\n`);
  const tag = (t) => [...xml.matchAll(new RegExp(`<${t}(?:\\s[^<>]*)?>([^<]*)</${t}>`, 'g'))].map((m) => text(m[1]));
  const list = (t) => tag(t).flatMap((v) => v.split(';')).map((v) => v.trim()).filter((v) => v && !v.startsWith('%('));
  const expand = (p) => {
    const rel = text(p)
      .replace(/\$\(SolutionDir\)/gi, () => solDir + '/')
      .replace(/\$\((ProjectDir|MSBuildProjectDirectory|MSBuildThisFileDirectory)\)/gi, './')
      .replace(/\$\(Configuration\)/gi, conf).replace(/\$\(Platform(Target)?\)/gi, plat)
      .replace(/\\/g, '/');
    if (rel.includes('$(')) { res.write(`Skipped path with unknown macro: ${p}\n`); return null; }
    return path.resolve(dir, rel);
  };

  const sources = new Set();
  for (const m of xml.matchAll(/<ClCompile\s+Include="([^"]+)"[^<>]*?(?:\/>|>([\s\S]*?)<\/ClCompile>)/g)) {
    for (const entry of m[1].split(';').filter(Boolean)) {
      const full = expand(entry);
      if (!full) continue;
      if (/<ExcludedFromBuild[^<>]*>\s*true/i.test(m[2] || '')) { res.write(`Excluded: ${show(full)}\n`); continue; }
      let found = [];
      if (full.includes('*')) {
        const pattern = new RegExp('^' + full.split('**/').map((part) => part.split('*')
          .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('(.*/)?') + '$', 'i');
        found = walk(src).filter((f) => pattern.test(f));
      } else if (realPath(full)) found = [realPath(full)];
      if (!found.length) res.write(`Missing source (not in the imported files): ${show(full)}\n`);
      for (const f of found) {
        if (needsWindows(f)) res.write(`Skipped Windows-only source: ${show(f)}\n`);
        else sources.add(f);
      }
    }
  }
  if (!sources.size) { res.write(`Skipping ${name}: no buildable sources.\n`); return ''; }

  const type = tag('ConfigurationType')[0];
  const kind = /DynamicLibrary/i.test(type) ? `add_library(${name} SHARED` : /StaticLibrary/i.test(type) ? `add_library(${name} STATIC` : `add_executable(${name}`;
  const lang = tag('CppLanguageStandard')[0] || tag('LanguageStandard')[0] || '';
  const std = lang.match(/(11|14|17|20|23)|(1z)|(2a)|(2b)/);
  const standard = std ? std[1] || (std[2] ? 17 : std[3] ? 20 : 23) : Number(cfg.std) || 17;
  const dirs = [...incs, ...list('AdditionalIncludeDirectories').map(expand).filter(Boolean).map(realPath).filter(Boolean)];
  const defines = [...list('PreprocessorDefinitions').filter((d) => !/^(_?WIN32|_WIN64|_WINDOWS|_CONSOLE|_USRDLL)$/.test(d)), ...cfg.defines];
  const refs = [...xml.matchAll(/<ProjectReference\s+Include="([^"]+)"/g)]
    .map((m) => targetName(m[1].split(/[\\/]/).pop())).filter((r) => targets.has(r));
  const systemLibs = list('LibraryDependencies').map((l) => l.replace(/^-l/, ''));
  const libs = [...new Set([...refs, ...systemLibs, ...cfg.libs])];
  return [
    `${kind} ${[...sources].map(q).join(' ')})`,
    `set_target_properties(${name} PROPERTIES CXX_STANDARD ${standard})`,
    `target_include_directories(${name} PRIVATE ${dirs.map(q).join(' ')})`,
    defines.length ? `target_compile_definitions(${name} PRIVATE ${defines.map(q).join(' ')})` : '',
    libs.length ? `target_link_libraries(${name} PRIVATE ${libs.map(q).join(' ')})` : '',
  ].join('\n');
}

const targetName = (file) => file.replace(/\.vcxproj$/i, '').replace(/\W+/g, '_');

// One CMakeLists.txt for every C++ project in the .sln (or a lone .vcxproj).
function fromVisualStudio(res, src, cfg, incs) {
  const files = walk(src);
  const sln = files.find((f) => f.endsWith('.sln'));
  let projects = files.filter((f) => f.endsWith('.vcxproj'));
  if (sln) {
    projects = [...fs.readFileSync(sln, 'utf8').matchAll(/^Project\([^)]*\)\s*=\s*"[^"]*",\s*"([^"]+\.vcxproj)"/gm)]
      .map((m) => path.resolve(path.dirname(sln), m[1].replace(/\\/g, '/')))
      .map((p) => realPath(p) || (res.write(`Missing project: ${path.relative(src, p)}\n`), null)).filter(Boolean);
  }
  if (!projects.length) throw new Error('No .vcxproj files found.');
  res.write(`Visual Studio projects: ${projects.map((p) => path.relative(src, p)).join(', ')}\n`);
  const solDir = path.dirname(sln || projects[0]);
  const names = new Set(projects.map((p) => targetName(path.basename(p))));
  const targets = projects.map((p) => fromVcxproj(res, src, p, targetName(path.basename(p)), cfg, incs, solDir, names)).filter(Boolean);
  if (!targets.length) throw new Error('Nothing buildable in these projects.');
  return [
    'cmake_minimum_required(VERSION 3.20)',
    'project(solution C CXX)',
    'set(CMAKE_POSITION_INDEPENDENT_CODE ON)',
    ...targets,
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
  sync(src, fixIncludes(res, files));
  const incs = includeDirs(src, config.includes);
  res.write('Include folders:\n' + incs.map((d) => '  ' + (path.relative(src, d) || '.')).join('\n') + '\n');
  let cmakeDir = src;
  if (!fs.existsSync(path.join(src, 'CMakeLists.txt'))) {
    fs.mkdirSync(gen, { recursive: true });
    const visualStudio = walk(src).some((f) => /\.(sln|vcxproj)$/.test(f));
    fs.writeFileSync(path.join(gen, 'CMakeLists.txt'), visualStudio
      ? fromVisualStudio(res, src, config, incs)
      : generate(src, safe, config, incs));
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

// node sbox-bridge.mjs /path/to/project builds straight from disk, with no import limits.
async function buildFolder(folder) {
  const root = fs.realpathSync(folder);
  const files = walk(root).filter((f) => !f.includes(`${path.sep}.git${path.sep}`)).map((f) => {
    const data = fs.readFileSync(f);
    const content = data.includes(0) ? 'sbox:b64:' + data.toString('base64') : data.toString('utf8');
    return { path: path.relative(root, f), content };
  });
  console.log(`${files.length} files from ${root}`);
  const out = { write: (d) => process.stdout.write(d), on() {}, off() {} };
  await build(out, { id: 'disk', name: path.basename(root), files, config: { std: '20', includes: [], defines: [], libs: [], git: [] } });
}

if (process.argv[2]) {
  buildFolder(process.argv[2]).catch((e) => { console.error(e.message); process.exitCode = 1; });
} else {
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
}
