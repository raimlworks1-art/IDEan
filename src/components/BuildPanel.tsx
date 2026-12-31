import React, { useRef, useState } from 'react';
import { Project, ProjectNode } from '../types/ide';

const DEFAULTS = { std: '17', includes: '', defines: '', libs: '', git: '' };

function load<T>(key: string, fallback: T): T {
  try { return { ...fallback, ...JSON.parse(localStorage.getItem(key) || '{}') }; } catch { return fallback; }
}
function save(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full */ }
}
const lines = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);

function path_of(node: ProjectNode, nodes: ProjectNode[]): string {
  const parent = nodes.find((n) => n.id === node.parentId);
  return parent ? `${path_of(parent, nodes)}/${node.name}` : node.name;
}

export const BuildPanel: React.FC<{ project: Project; onClose: () => void }> = ({ project, onClose }) => {
  const key = `sbox-build-${project.id}`;
  const [cfg, setCfg] = useState(() => load(key, DEFAULTS));
  const [token, setToken] = useState(() => load('sbox-bridge', { token: '' }).token);
  const [log, setLog] = useState('');
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const set = (patch: Partial<typeof DEFAULTS>) => {
    const next = { ...cfg, ...patch };
    setCfg(next);
    save(key, next);
  };

  const run = async () => {
    setBusy(true);
    setLog('');
    abort.current = new AbortController();
    try {
      const res = await fetch('http://127.0.0.1:8765/build', {
        method: 'POST',
        signal: abort.current.signal,
        headers: { 'Content-Type': 'application/json', 'X-Token': token.trim() },
        body: JSON.stringify({
          id: project.id,
          name: project.name,
          files: project.nodes.flatMap((n) => n.type === 'file' ? [{ path: path_of(n, project.nodes), content: n.content }] : []),
          config: { std: cfg.std, includes: lines(cfg.includes), defines: lines(cfg.defines), libs: lines(cfg.libs), git: lines(cfg.git) },
        }),
      });
      if (!res.ok || !res.body) throw new Error(await res.text());
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        setLog((l) => (l + text).slice(-50000));
      }
    } catch (e) {
      const msg = (e as Error).message;
      setLog((l) => `${l}\n${msg}\nIf it can't connect, start the bridge in Termux: node sbox-bridge.mjs`);
    }
    setBusy(false);
  };

  const box = 'w-full bg-[#161617] border border-[#2F2F30] rounded px-2 py-1.5 text-[12px] font-mono-code text-[#E6E6E8] outline-none';
  const field = (label: string, name: keyof typeof DEFAULTS, hint: string) => (
    <label className="block text-[12px] text-[#A6A6AA]">
      {label}
      <textarea rows={2} className={box} value={cfg[name]} placeholder={hint} onChange={(e) => set({ [name]: e.target.value })} />
    </label>
  );

  return (
    <div className="fixed inset-0 z-50 bg-[#222223] flex flex-col gap-2 p-3 overflow-y-auto">
      <div className="flex justify-between text-[13px] text-[#E6E6E8]">
        <b>Build settings: {project.name}</b>
        <button type="button" onClick={() => { abort.current?.abort(); onClose(); }}>Close</button>
      </div>
      <input className={box} value={token} placeholder="Bridge token from Termux"
        onChange={(e) => { setToken(e.target.value); save('sbox-bridge', { token: e.target.value }); }} />
      <label className="text-[12px] text-[#A6A6AA]">C++ standard
        <select className={box} value={cfg.std} onChange={(e) => set({ std: e.target.value })}>
          {['11', '14', '17', '20', '23'].map((v) => <option key={v}>{v}</option>)}
        </select>
      </label>
      {field('Extra include folders (deps/*/include is automatic)', 'includes', 'third_party/headers')}
      {field('Defines', 'defines', 'DEBUG=1')}
      {field('Libraries to link', 'libs', 'm')}
      {field('Git dependencies: url tag target', 'git', 'https://github.com/fmtlib/fmt 11.0.2 fmt::fmt')}
      <button type="button" className="rounded bg-[#C9C9CC] text-[#161617] py-2 text-[13px] font-medium"
        onClick={() => (busy ? abort.current?.abort() : run())}>
        {busy ? 'Stop' : 'Build and run'}
      </button>
      <pre className="min-h-40 shrink-0 whitespace-pre-wrap break-all bg-[#161617] rounded p-2 text-[11px] font-mono-code text-[#C9C9CC]">{log}</pre>
    </div>
  );
};
