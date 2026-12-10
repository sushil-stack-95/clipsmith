// End-to-end check: generates a video, runs the whole pipeline with fake transcription, renders a clip.
// Run: npm test   (needs ffmpeg on PATH)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJSON } from '../server/llm.js';
import { cropFraction } from '../server/crop.js';
import { signToken, verifyToken, escapeHtml } from '../server/auth.js';

const parsed = parseJSON('note\n```json\n{"clips":[{"start":1}]}\n```\ntrailing {not json}');
if (parsed.clips[0].start !== 1) throw new Error('parseJSON missed the fenced object');
const frac = cropFraction(0.3, 1920, 1080, 1080, 1920, 'x');
if (frac < 0.15 || frac > 0.25) throw new Error(`cropFraction expected ~0.21, got ${frac}`);
const tok = signToken({ ok: true, exp: Date.now() + 60000 });
if (!verifyToken(tok)?.ok) throw new Error('auth token sign/verify failed');
if (verifyToken(tok + 'x')) throw new Error('tampered auth token accepted');
if (escapeHtml('<script>') !== '&lt;script&gt;') throw new Error('escapeHtml failed');

const PORT = 3299;
const BASE = `http://localhost:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cliphunt-'));
const video = path.join(tmp, 'in.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=60',
  '-f', 'lavfi', '-i', 'sine=f=300:duration=60', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', video]);

const server = spawn('node', ['server/index.js'], {
  env: { ...process.env, PORT, DATA_DIR: path.join(tmp, 'data'), TRANSCRIBE_PROVIDER: 'mock', ANTHROPIC_API_KEY: '', LLM_PROVIDER: 'none', YOUTUBE_MOCK: '1', APP_PASSWORD: '' },
  stdio: 'inherit',
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let activeCookie = '';
const j = async (p, o = {}) => {
  const headers = { ...(o.headers || {}) };
  if (activeCookie && !headers.cookie) headers.cookie = activeCookie;
  const r = await fetch(BASE + p, { ...o, headers });
  const b = await r.json();
  if (!r.ok) throw new Error(`${p}: ${b.error}`);
  return b;
};
const post = (p, body, method = 'POST') => j(p, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function waitFor(fn, label, tries = 90) {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

try {
  await waitFor(() => fetch(BASE + '/api/health').then((r) => r.ok).catch(() => false), 'server');

  // Register User A and verify session isolation
  const regA = await fetch(BASE + '/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Creator One', email: 'creator1@example.com', password: 'password123' }),
  });
  const regAData = await regA.json();
  if (regA.status !== 201 || !regAData.user?.id) throw new Error(`Register A failed: ${regAData.error}`);
  const cookieA = regA.headers.get('set-cookie')?.split(';')[0] || '';
  if (!cookieA) throw new Error('Session cookie missing after register');

  // Unauthenticated access must be blocked once a user is registered
  const unauthRes = await fetch(BASE + '/api/projects');
  if (unauthRes.status !== 401) throw new Error(`Expected 401 for unauthenticated /api/projects, got ${unauthRes.status}`);

  activeCookie = cookieA;
  console.log('register user A ok:', regAData.user.email);

  const up = await j('/api/uploads?name=in.mp4', { method: 'PUT', body: fs.readFileSync(video) });
  const p = await post('/api/projects', { uploadId: up.uploadId, rightsConfirmed: true, options: { count: 2, minLen: 10, maxLen: 25 } });
  if (p.userId !== regAData.user.id) throw new Error('Project ownership userId mismatch');
  const ready = await waitFor(async () => {
    const x = await j(`/api/projects/${p.id}`);
    if (x.status === 'error') throw new Error(x.error);
    return x.status === 'ready' && x;
  }, 'analysis');
  console.log(`analysis ok: ${ready.clips.length} clips`);
  const c = ready.clips[0];
  await post(`/api/clips/${c.id}`, { settings: { filter: 'cinematic', music: { track: 'calm-pad.m4a' }, captions: { style: 'pop' } } }, 'PATCH');
  await post(`/api/clips/${c.id}/render`, {});
  const done = await waitFor(async () => {
    const x = (await j(`/api/projects/${p.id}`)).clips.find((k) => k.id === c.id);
    if (x.status === 'error') throw new Error(x.error);
    return x.status === 'done' && x;
  }, 'render');
  const out = path.join(tmp, 'data/projects', p.id, done.outputFile);
  if (!fs.existsSync(out) || fs.statSync(out).size < 10000) throw new Error('Rendered file missing or empty');
  console.log('render ok:', out);

  const ytStatus = await j('/api/youtube/status');
  if (!ytStatus.connected) throw new Error('YouTube status check failed');
  const futureSchedule = new Date(Date.now() + 86400000).toISOString();
  await post(`/api/clips/${c.id}/youtube`, {
    title: 'Smoke Test Short',
    description: 'Automated test short description',
    hashtags: ['test', 'smoke'],
    publishAt: futureSchedule,
  });
  const ytDone = await waitFor(async () => {
    const x = (await j(`/api/projects/${p.id}`)).clips.find((k) => k.id === c.id);
    if (x.youtube?.status === 'error') throw new Error(x.youtube.error);
    return x.youtube?.status === 'uploaded' && x;
  }, 'youtube upload');
  if (!ytDone.youtube?.videoUrl) throw new Error('YouTube video URL missing');
  console.log('youtube upload & schedule ok:', ytDone.youtube.videoUrl, 'publishAt:', ytDone.youtube.publishAt);

  // Register User B and verify User B cannot see or access User A's project
  const regB = await fetch(BASE + '/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Creator Two', email: 'creator2@example.com', password: 'password456' }),
  });
  const regBData = await regB.json();
  if (regB.status !== 201) throw new Error(`Register B failed: ${regBData.error}`);
  const cookieB = regB.headers.get('set-cookie')?.split(';')[0] || '';
  const listB = await fetch(BASE + '/api/projects', { headers: { cookie: cookieB } }).then((r) => r.json());
  if (!Array.isArray(listB) || listB.length !== 0) throw new Error(`User B saw unexpected projects: ${JSON.stringify(listB)}`);
  const spyRes = await fetch(BASE + `/api/projects/${p.id}`, { headers: { cookie: cookieB } });
  if (spyRes.status !== 404) throw new Error(`Expected 404 when User B requests User A project, got ${spyRes.status}`);
  console.log('user isolation ok: User B sees 0 projects and gets 404 on User A project');

  console.log('PASS');
} catch (e) {
  console.error('FAIL:', e.message);
  process.exitCode = 1;
} finally {
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
