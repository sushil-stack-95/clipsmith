import fs from 'node:fs';
import path from 'node:path';
import { db, save, uid, projectDir, dirs, DATA, getBrandPrefs, getUserLogoPath } from './store.js';
import { probe, extractWav, energyPerSecond, makeProxy, grabFrame } from './ffmpeg.js';
import { transcribe, transcribeProvider } from './transcribe.js';
import { findHighlights, proofreadCaption, describeClip, buildShortsDescription } from './highlights.js';
import { clipWords } from './captions.js';
import { llmEnabled } from './llm.js';
import { addUsage, blankUsage, tokenLimits } from './usage.js';
import { downloadYouTube, downloadYouTubeAudioOnly, downloadYouTubeChunk, fetchYouTubeInfo, youtubeDuration, downloadYouTubeTranscript } from './youtube.js';
import { getYouTubeStatus } from './youtube_api.js';
import { renderQueue } from './queue.js';
import { renderClip } from './render.js';
import { registerTask, unregisterTask, listTasks } from './tasks.js';
import { calcAnalysisCredits, chargeCredits, refundCredits } from './billing.js';

function pickYouTubeHeight(requested = 720) {
  let freeGb = 20;
  try {
    const st = fs.statfsSync(DATA);
    freeGb = (Number(st.bavail) * Number(st.bsize)) / (1024 ** 3);
  } catch {}
  const activeCount = listTasks().length;
  if (freeGb < 10 || activeCount >= 2) return 480;
  return Math.max(480, Number(process.env.YT_MAX_HEIGHT || requested) || 720);
}

export const maxDurationSec = () => Number(process.env.MAX_DURATION_MIN || 120) * 60;

function tooLong(seconds) {
  const max = maxDurationSec();
  if (seconds > max) {
    throw new Error(`This video is ${Math.ceil(seconds / 60)} minutes. The limit is ${Math.round(max / 60)} minutes (set MAX_DURATION_MIN to change it).`);
  }
}

export const defaultSettings = () => ({
  bg: 'blur', // blur | crop | smart | fit
  cropX: 0.5,
  fitColor: '#000000',
  filter: 'none',
  captions: {
    enabled: true,
    style: 'highlight', // highlight | pop | karaoke | plain
    font: 'Arial',
    size: 0.045,
    color: '#FFFFFF',
    accent: '#FFD23F',
    position: 'bottom',
    upper: true,
    maxWords: 3,
    textOverride: '',
  },
  title: { enabled: true, text: '', seconds: 3, upper: false },
  music: { track: '', volume: 0.18 },
  voice: { mode: 'duck', volume: 1.3 },
  originalVolume: 1,
  logo: { enabled: false, pos: 'tr', size: 0.14 },
  bubble: { x: 0.88, y: 0.12, size: 0.28 },
});

function step(p, stage, progress) {
  p.stage = stage;
  p.progress = Math.round(progress);
  save();
}

export async function runAnalysis(projectId) {
  const p = db.projects[projectId];
  if (!p) return;
  const dir = projectDir(projectId);
  const ctrl = new AbortController();
  const signal = ctrl.signal;
  registerTask(`analysis-${projectId}`, ctrl, { type: 'analysis', targetId: projectId });

  const ownerUser = p.userId && p.userId !== 'admin'
    ? { id: p.userId, role: p.userRole || 'user' }
    : { id: 'admin', role: 'admin' };
  let chargedAnalysisCredits = 0;

  try {
    p.cancelled = false;
    p.status = 'processing';
    fs.mkdirSync(dir, { recursive: true });

    const transcriptPath = path.join(dir, 'transcript.json');
    const energyPath = path.join(dir, 'energy.json');
    let transcript = fs.existsSync(transcriptPath) ? JSON.parse(fs.readFileSync(transcriptPath, 'utf8')) : null;
    let energy = fs.existsSync(energyPath) ? JSON.parse(fs.readFileSync(energyPath, 'utf8')) : [];
    const maxHeight = pickYouTubeHeight(720);

    // 1. Ingest. Two-stage path for YouTube skips downloading multi-GB full video unless needed.
    const existingSrc = p.source.file && fs.existsSync(path.join(dir, p.source.file)) ? path.join(dir, p.source.file) : null;
    let src = existingSrc;
    let info = null;
    let youtubeChunkMode = false;

    if (!src && p.source.type === 'youtube') {
      step(p, 'Checking video info & chapters', 4);
      const ytInfo = await fetchYouTubeInfo(p.source.url, { signal, user: ownerUser });
      if (ytInfo?.duration) tooLong(ytInfo.duration);
      if (ytInfo?.chapters?.length) p.chapters = ytInfo.chapters;
      if (!p.title && ytInfo?.title) p.title = ytInfo.title;
      if (ytInfo?.duration) p.duration = ytInfo.duration;
      save();
      if (p.cancelled || signal.aborted) throw new Error('Analysis cancelled by user');

      if (!p.creditsCharged) {
        const needed = calcAnalysisCredits(ytInfo?.duration || 600);
        const res = chargeCredits(ownerUser, needed, {
          reason: `Analyze: ${p.title || 'YouTube Video'}`,
          refId: projectId,
          kind: 'analysis',
          durationSec: Math.round(ytInfo?.duration || 600),
          details: '2-Stage AI Highlight Analysis',
          videoTitle: p.title || ytInfo?.title || 'YouTube Video',
        });
        chargedAnalysisCredits = res.charged;
        p.creditsCharged = (p.creditsCharged || 0) + res.charged;
        save();
      }

      // Fast-path A: YouTube subtitles without downloading any video!
      if (!transcript) {
        step(p, 'Fetching YouTube captions (0 MB video)', 14);
        try {
          transcript = await downloadYouTubeTranscript(p.source.url, dir, { signal, user: ownerUser });
          if (transcript?.segments?.length) {
            console.log(`[pipeline] Fetched ${transcript.segments.length} YouTube captions (skipping full video download)`);
            fs.writeFileSync(transcriptPath, JSON.stringify(transcript));
          }
        } catch (err) {
          console.warn('[pipeline] YouTube caption fetch failed:', err.message);
        }
      }

      // Fast-path B: Audio-only (~28 MB/hr) for Whisper when captions are absent
      if (!transcript && transcribeProvider() !== 'none') {
        step(p, 'Downloading lightweight audio for transcription', 20);
        try {
          const audioRel = await downloadYouTubeAudioOnly(p.source.url, dir, { signal, user: ownerUser });
          const audioSrcPath = path.join(dir, audioRel);
          const wav = path.join(dir, 'audio.wav');
          await extractWav(audioSrcPath, wav, { signal });
          fs.rmSync(audioSrcPath, { force: true });
          if (p.cancelled || signal.aborted) throw new Error('Analysis cancelled by user');
          if (!energy.length) {
            energy = await energyPerSecond(wav, { signal });
            fs.writeFileSync(energyPath, JSON.stringify(energy));
          }
          step(p, 'Transcribing speech', 32);
          transcript = await transcribe(wav, dir, p.duration || 600, (x) => step(p, 'Transcribing speech', 32 + x * 30), { signal });
          if (transcript) fs.writeFileSync(transcriptPath, JSON.stringify(transcript));
          fs.rmSync(wav, { force: true });
        } catch (err) {
          console.warn('[pipeline] Audio-only stage failed, falling back to video download:', err.message);
          transcript = null;
        }
      }

      if (transcript?.segments?.length) {
        youtubeChunkMode = true;
        info = { duration: p.duration || Math.max(60, transcript.segments.at(-1)?.end || 60), hasVideo: true, hasAudio: true, width: 1280, height: 720 };
      } else {
        // Fallback: full video needed for audio energy / scrubbing
        step(p, `Downloading video (${maxHeight}p)`, 18);
        p.source.file = await downloadYouTube(p.source.url, dir, { signal, user: ownerUser, maxHeight });
        src = path.join(dir, p.source.file);
      }
    } else if (!src) {
      step(p, 'Preparing uploaded video', 4);
      const up = db.uploads[p.source.uploadId];
      if (!up || !fs.existsSync(up.path)) throw new Error('Uploaded file not found');
      const ext = path.extname(up.name).toLowerCase() || '.mp4';
      p.source.file = `source${ext}`;
      fs.renameSync(up.path, path.join(dir, p.source.file));
      delete db.uploads[p.source.uploadId];
      src = path.join(dir, p.source.file);
    }

    if (p.cancelled || signal.aborted) throw new Error('Analysis cancelled by user');

    if (src) {
      info = await probe(src, { signal });
      if (!info.hasVideo) throw new Error('This file has no video stream');
      tooLong(info.duration);
      if (!p.creditsCharged) {
        const needed = calcAnalysisCredits(info.duration);
        const res = chargeCredits(ownerUser, needed, {
          reason: `Analyze: ${p.title || 'Uploaded Video'}`,
          refId: projectId,
          kind: 'analysis',
          durationSec: Math.round(info.duration || 0),
          details: 'Video Upload Transcription & AI Analysis',
          videoTitle: p.title || p.source?.name || 'Uploaded Video',
        });
        chargedAnalysisCredits = res.charged;
        p.creditsCharged = (p.creditsCharged || 0) + res.charged;
      }
      p.duration = info.duration;
      p.width = info.width;
      p.height = info.height;
      p.hasAudio = info.hasAudio;
      if (!p.title) p.title = (p.source.name || 'Untitled').replace(/\.[^.]+$/, '');
      save();

      // 2. Browser preview copy (only when full video exists)
      const proxyPath = path.join(dir, 'proxy.mp4');
      if (!fs.existsSync(proxyPath)) {
        step(p, 'Making a preview copy', 8);
        await makeProxy(src, proxyPath, (x) => step(p, 'Making a preview copy', 8 + x * 12), info.duration, { signal });
      }
      p.proxy = 'proxy.mp4';
      if (p.cancelled || signal.aborted) throw new Error('Analysis cancelled by user');

      // 3. Audio + transcript
      if (info.hasAudio && (!transcript || !energy.length)) {
        step(p, 'Reading the audio', 22);
        const wav = path.join(dir, 'audio.wav');
        await extractWav(src, wav, { signal });
        if (p.cancelled || signal.aborted) throw new Error('Analysis cancelled by user');
        if (!energy.length) {
          energy = await energyPerSecond(wav, { signal });
          fs.writeFileSync(energyPath, JSON.stringify(energy));
        }
        if (!transcript) {
          step(p, 'Transcribing speech', 30);
          transcript = await transcribe(wav, dir, info.duration, (x) => step(p, 'Transcribing speech', 30 + x * 35), { signal });
          if (transcript) fs.writeFileSync(transcriptPath, JSON.stringify(transcript));
        }
        fs.rmSync(wav, { force: true });
      }
    }

    if (p.cancelled || signal.aborted) throw new Error('Analysis cancelled by user');
    p.hasTranscript = !!transcript;
    p.language = transcript?.language || null;

    const already = Object.values(db.clips).some((c) => c.projectId === projectId);
    if (already) {
      p.status = 'ready';
      p.stage = 'Ready';
      p.progress = 100;
      p.error = null;
      save();
      return;
    }

    // 4. Find moments
    step(p, 'Finding the best moments', 68);
    p.usage = p.usage || blankUsage();
    const limits = tokenLimits();
    const rawOpts = p.options || p.opts || {};
    let skipBeforeSec = 0;
    if (rawOpts.skipIntroChapter !== false && Array.isArray(p.chapters) && p.chapters.length >= 2) {
      const ch0 = p.chapters[0];
      const ch0Title = String(ch0?.title || '').trim();
      const ch0End = Number(ch0?.end) || 0;
      if (ch0End > 0 && ch0End < info.duration - 20 && (/^(intro|opening|teaser|sponsor|preview|welcome|disclaimer|prologue)\b/i.test(ch0Title) || (Number(ch0?.start) <= 5 && ch0End <= 90))) {
        skipBeforeSec = ch0End;
      }
    }
    const { clips, method } = await findHighlights({
      transcript,
      energy,
      duration: info.duration,
      opts: { ...rawOpts, chapters: p.chapters || [], skipBeforeSec },
      tokenBudget: limits.project,
      onUsage: (usage) => {
        p.usage = addUsage(p.usage, usage);
        save();
        if (limits.project && p.usage.total >= limits.project) {
          console.warn(`[highlights] project token limit reached (${p.usage.total}/${limits.project})`);
          return false;
        }
      },
    });
    p.method = method;
    if (!clips.length) throw new Error('No usable moments were found in this video');

    // 5. Create clips + HD chunks (when chunk mode active) + thumbnails
    step(p, 'Preparing clips', 82);
    fs.mkdirSync(path.join(dir, 'thumbs'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'clips'), { recursive: true });
    let i = 0;
    const createdClips = [];
    const brandPrefs = getBrandPrefs(p.userId);
    const hasBrandLogo = Boolean(getUserLogoPath(p.userId));
    const ytCh = getYouTubeStatus(null, ownerUser)?.channel || null;

    if (youtubeChunkMode && !src) {
      // Download only the chosen clip ranges in HD (720p normal / 480p high load), fallback to full download if any fails
      try {
        for (const c of clips) {
          if (p.cancelled || signal.aborted) throw new Error('Analysis cancelled by user');
          const id = uid();
          const chStart = Math.max(0, Math.floor(c.start - 8));
          const chEnd = Math.min(info.duration, Math.ceil(c.end + 8));
          const chunkRel = `clips/${id}_src.mp4`;
          const chunkAbs = path.join(dir, chunkRel);
          step(p, `Downloading HD clip ${i + 1}/${clips.length} (${maxHeight}p)`, 82 + (i / clips.length) * 10);
          await downloadYouTubeChunk(p.source.url, chunkAbs, chStart, chEnd, { maxHeight, user: ownerUser, signal });
          if (i === 0) {
            const cInfo = await probe(chunkAbs, { signal }).catch(() => null);
            if (cInfo?.width) {
              p.width = cInfo.width;
              p.height = cInfo.height;
              p.hasAudio = cInfo.hasAudio;
            }
          }
          const thumb = `thumbs/${id}.jpg`;
          await grabFrame(chunkAbs, Math.max(0.5, (c.start - chStart) + Math.min(1.5, (c.end - c.start) / 2)), path.join(dir, thumb)).catch(() => {});
          const clipSettings = defaultSettings();
          if (hasBrandLogo && brandPrefs.autoLogo) {
            clipSettings.logo = { enabled: true, pos: brandPrefs.pos || 'tr', size: brandPrefs.size || 0.14 };
          }
          const clipRecord = {
            id,
            projectId,
            title: c.title,
            hook: c.hook,
            reason: c.reason,
            score: c.score,
            scores: c.scores,
            segments: [{ start: round(c.start), end: round(c.end) }],
            chunk: { file: chunkRel, start: chStart, end: chEnd },
            aspect: (p.options?.aspect || p.opts?.aspect || '9:16'),
            settings: clipSettings,
            status: 'idle',
            progress: 0,
            thumb,
            description: buildShortsDescription({
              description: c.reason || c.title,
              title: c.title,
              channelTitle: ytCh?.title || '',
              channelHandle: ytCh?.customUrl || '',
            }),
            hashtags: ytCh?.customUrl ? [ytCh.customUrl.replace(/^@+/, '').toLowerCase(), 'shorts'] : ['shorts'],
            voice: null,
            createdAt: Date.now(),
          };
          db.clips[id] = clipRecord;
          createdClips.push(clipRecord);
          i++;
        }
      } catch (chunkErr) {
        console.warn('[pipeline] Partial chunk download failed, falling back to full video:', chunkErr.message);
        for (const cc of createdClips) {
          try { fs.rmSync(path.join(dir, cc.chunk.file), { force: true }); } catch {}
          delete db.clips[cc.id];
        }
        createdClips.length = 0;
        i = 0;
        step(p, `Fallback download (${maxHeight}p)`, 82);
        p.source.file = await downloadYouTube(p.source.url, dir, { signal, user: ownerUser, maxHeight });
        src = path.join(dir, p.source.file);
        const fInfo = await probe(src, { signal });
        p.duration = fInfo.duration;
        p.width = fInfo.width;
        p.height = fInfo.height;
        p.hasAudio = fInfo.hasAudio;
        const proxyPath = path.join(dir, 'proxy.mp4');
        await makeProxy(src, proxyPath, () => {}, fInfo.duration, { signal });
        p.proxy = 'proxy.mp4';
      }
    }

    if (!createdClips.length) {
      for (const c of clips) {
        const id = uid();
        const thumb = `thumbs/${id}.jpg`;
        await grabFrame(src, c.start + Math.min(1.5, (c.end - c.start) / 2), path.join(dir, thumb)).catch(() => {});
        const clipSettings = defaultSettings();
        if (hasBrandLogo && brandPrefs.autoLogo) {
          clipSettings.logo = { enabled: true, pos: brandPrefs.pos || 'tr', size: brandPrefs.size || 0.14 };
        }
        const clipRecord = {
          id,
          projectId,
          title: c.title,
          hook: c.hook,
          reason: c.reason,
          score: c.score,
          scores: c.scores,
          segments: [{ start: round(c.start), end: round(c.end) }],
          aspect: (p.options?.aspect || p.opts?.aspect || '9:16'),
          settings: clipSettings,
          status: 'idle',
          progress: 0,
          thumb,
          description: buildShortsDescription({
            description: c.reason || c.title,
            title: c.title,
            channelTitle: ytCh?.title || '',
            channelHandle: ytCh?.customUrl || '',
          }),
          hashtags: ytCh?.customUrl ? [ytCh.customUrl.replace(/^@+/, '').toLowerCase(), 'shorts'] : ['shorts'],
          voice: null,
          createdAt: Date.now(),
        };
        db.clips[id] = clipRecord;
        createdClips.push(clipRecord);
        step(p, 'Preparing clips', 85 + (++i / clips.length) * 8);
      }
    }

    // Auto-fix captions & generate viral descriptions with AI
    const autoFixCaptions = process.env.AUTO_FIX_CAPTIONS !== '0' && llmEnabled() && transcript?.segments?.length;
    if (autoFixCaptions) {
      step(p, 'Polishing captions & generating viral copy with AI', 94);
      await Promise.all(
        createdClips.map(async (c) => {
          try {
            const rawWords = clipWords(transcript, c.segments);
            const rawText = rawWords.map((w) => w.w).join(' ').trim();
            if (rawText) {
              const [fixed, desc] = await Promise.all([
                proofreadCaption(rawText).catch(() => null),
                describeClip(rawText, c.title, {
                  channelTitle: ytCh?.title || '',
                  channelHandle: ytCh?.customUrl || '',
                }).catch(() => null),
              ]);
              if (fixed?.text && fixed.text !== rawText) {
                c.settings.captions.textOverride = fixed.text;
                if (/[\u0900-\u097F]/.test(fixed.text)) {
                  c.settings.captions.font = 'Nirmala UI';
                }
                if (fixed.usage) {
                  c.usage = addUsage(c.usage || blankUsage(), fixed.usage);
                  p.usage = addUsage(p.usage || blankUsage(), fixed.usage);
                }
              }
              if (desc?.description) {
                c.description = desc.description;
                c.hashtags = desc.hashtags || [];
                if (desc.usage) {
                  c.usage = addUsage(c.usage || blankUsage(), desc.usage);
                  p.usage = addUsage(p.usage || blankUsage(), desc.usage);
                }
              }
            }
          } catch (err) {
            console.warn(`[captions] Auto-fix caption failed for clip ${c.id}:`, err.message);
          }
        })
      );
    }

    p.status = 'ready';
    p.stage = 'Ready';
    p.progress = 100;
    p.error = null;
    save();
    if (process.env.AUTO_RENDER === '1') queueTopRender(projectId);
  } catch (e) {
    if (chargedAnalysisCredits > 0) {
      refundCredits(ownerUser, chargedAnalysisCredits, { reason: 'Refund: analysis failed/cancelled', refId: projectId });
      p.creditsCharged = Math.max(0, (p.creditsCharged || 0) - chargedAnalysisCredits);
    }
    if (p.cancelled || signal.aborted) {
      console.log(`[analysis] Project ${projectId} cancelled by user`);
      p.status = 'cancelled';
      p.stage = 'Cancelled by user';
      p.error = null;
      save();
      return;
    }
    console.error('[analysis]', e);
    p.status = 'error';
    p.error = e.message;
    save();
  } finally {
    unregisterTask(`analysis-${projectId}`);
  }
}

function queueTopRender(projectId) {
  const top = Object.values(db.clips)
    .filter((c) => c.projectId === projectId && c.status === 'idle')
    .sort((a, b) => b.score - a.score)[0];
  if (!top) return;
  top.status = 'queued';
  top.progress = 0;
  save();
  renderQueue(async () => {
    if (!db.clips[top.id] || top.cancelled) return;
    const ctrl = new AbortController();
    registerTask(`render-${top.id}`, ctrl, { type: 'render', targetId: top.id, projectId });
    top.status = 'rendering';
    try {
      await renderClip(top.id, { signal: ctrl.signal });
    } catch (e) {
      if (!db.clips[top.id] || top.cancelled || ctrl.signal.aborted) return;
      top.status = 'error';
      top.error = e.message.slice(-600);
      save();
    } finally {
      unregisterTask(`render-${top.id}`);
    }
  }, top.id);
}

const round = (n) => Math.round(n * 100) / 100;

export function sourceTranscript(projectId) {
  const f = path.join(projectDir(projectId), 'transcript.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

export { dirs };
