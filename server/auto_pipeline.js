import fs from 'node:fs';
import path from 'node:path';
import { db, save, uid, projectDir } from './store.js';
import { runAnalysis, defaultSettings } from './pipeline.js';
import { renderClip } from './render.js';
import { getNextUsPeakSlots, scheduleClipForYouTube, recordClipHistory } from './scheduler.js';
import { isYouTubeConfigured } from './youtube_api.js';

/**
 * Executes a full zero-touch autopilot run from a YouTube podcast URL:
 * 1. Downloads podcast video and audio
 * 2. Transcribes with Whisper
 * 3. AI analyzes viral moments and scores retention
 * 4. Dynamically greenlights moments scoring >= minScore
 * 5. Applies "The 1% Mindset" viral styling template (Gold accent, 9:16 blur, hook banner)
 * 6. Batch renders all clips
 * 7. Pre-schedules them to YouTube for US peak hours (12 PM, 5:30 PM, 8:30 PM EST)
 */
export async function runAutoPipeline(youtubeUrl, options = {}) {
  const {
    minScore = 85,
    maxClips = 6,
    onProgress = () => {},
    onLog = console.log,
  } = options;

  onLog(`[autopilot] Starting zero-touch run for: ${youtubeUrl}`);
  onProgress({ stage: 'ingest', pct: 5, message: 'Initializing podcast download & analysis...' });

  // 1. Create Project in Database
  const projectId = uid();
  const p = {
    id: projectId,
    title: '',
    source: { type: 'youtube', url: youtubeUrl },
    status: 'queued',
    stage: 'Queued',
    progress: 0,
    createdAt: Date.now(),
    options: {
      count: 8,
      minLen: 20,
      maxLen: 60,
      aspect: '9:16',
      prompt: 'high viral curiosity, mind-blowing psychology, motivation, wealth, life advice',
    },
    opts: {
      count: 8,
      minLen: 20,
      maxLen: 60,
      aspect: '9:16',
      prompt: 'high viral curiosity, mind-blowing psychology, motivation, wealth, life advice',
    },
    isAutopilot: true,
  };
  db.projects[projectId] = p;
  save();

  // 2. Run Ingestion, Transcription, and Highlight Extraction
  try {
    onProgress({ stage: 'analysis', pct: 15, message: 'Downloading & running Whisper transcription...' });
    await runAnalysis(projectId);
  } catch (err) {
    onLog(`[autopilot] Analysis failed for ${projectId}: ${err.message}`);
    onProgress({ stage: 'error', pct: 0, message: `Analysis error: ${err.message}` });
    throw err;
  }

  // Reload project and clips from database
  const updatedProject = db.projects[projectId];
  const allClips = Object.values(db.clips).filter((c) => c.projectId === projectId);

  if (!allClips.length) {
    throw new Error('No highlights were detected in this podcast episode.');
  }

  onLog(`[autopilot] Found ${allClips.length} total potential candidate clips.`);
  onProgress({ stage: 'curation', pct: 40, message: `Evaluating virality scores across ${allClips.length} candidate moments...` });

  // 3. Dynamic Virality Thresholding
  // Pick all clips >= minScore (e.g. 85). If none reach 85, take the top 2 highest scoring clips.
  allClips.sort((a, b) => (b.score || 0) - (a.score || 0));

  let greenlit = allClips.filter((c) => (c.score || 0) >= minScore);
  if (!greenlit.length) {
    onLog(`[autopilot] No clips reached score >= ${minScore}. Selecting top 2 highest-scoring clips as fallback.`);
    greenlit = allClips.slice(0, 2);
  }
  greenlit = greenlit.slice(0, maxClips);

  // Audit record: log all skipped candidate moments to history
  const greenlitIds = new Set(greenlit.map((c) => c.id));
  for (const c of allClips) {
    if (!greenlitIds.has(c.id)) {
      recordClipHistory({
        clipId: c.id,
        projectId: c.projectId,
        podcastTitle: updatedProject.title || 'Podcast',
        podcastUrl: youtubeUrl,
        clipTitle: c.title || 'Candidate Clip',
        hook: c.hook || '',
        score: c.score || 0,
        sharedToYouTube: false,
        status: 'not_shared_skipped',
        shareReason: `Virality score (${c.score || 0}/100) is below the ${minScore} threshold`,
      });
    }
  }

  onLog(`[autopilot] Greenlit ${greenlit.length} viral clips for production (Scores: ${greenlit.map((c) => c.score).join(', ')})`);
  onProgress({
    stage: 'rendering',
    pct: 45,
    message: `Greenlit ${greenlit.length} viral clips (Scores: ${greenlit.map((c) => c.score).join(', ')}). Formatting & rendering...`,
  });

  // 4. Apply "The 1% Mindset" Viral Preset to Each Greenlit Clip
  for (const c of greenlit) {
    const s = defaultSettings();
    // High-RPM US viral preset styling
    s.bg = 'blur';
    s.captions = {
      enabled: true,
      style: 'highlight',
      font: 'Impact',
      size: 0.046,
      color: '#FFFFFF',
      accent: '#FFD23F', // Gold VIP accent
      position: 'bottom',
      upper: true,
      maxWords: 3,
      textOverride: '',
    };
    s.title = {
      enabled: true,
      text: c.hook || c.title || 'THE 1% SECRET',
      seconds: 3.5,
      upper: true,
    };
    s.fitColor = '#000000';
    s.voice = { mode: 'duck', volume: 1.25 };
    s.filter = 'none';

    c.settings = s;
    c.aspect = '9:16';

    // Format high-CTR US title and description
    const hookText = (c.hook || c.title || 'The 1% Mindset').replace(/[#?.,!]+$/, '').trim();
    c.title = `${hookText} (Shocking Truth) #Shorts`;
    c.description = `${hookText} 🎙️\n\nDaily 60-Second Insights from The 1% Mindset.\nOriginal Episode: ${updatedProject.title || 'Podcast'}\nTransformative commentary & curation.\n\n#Shorts #The1PercentMindset #Podcast #Mindset #Success #Psychology`;
    c.hashtags = ['Shorts', 'The1PercentMindset', 'Podcast', 'Mindset', 'Motivation', 'Success'];
    save();
  }

  // 5. Batch Render Greenlit Clips
  const renderedClips = [];
  let renderedCount = 0;

  for (const c of greenlit) {
    onLog(`[autopilot] Rendering clip ${c.id} (${c.title})...`);
    c.status = 'rendering';
    c.progress = 5;
    save();

    try {
      await renderClip(c.id);
      renderedCount++;
      const currentPct = 45 + Math.round((renderedCount / greenlit.length) * 35);
      onProgress({
        stage: 'rendering',
        pct: currentPct,
        message: `Rendered ${renderedCount}/${greenlit.length} clips...`,
      });
      renderedClips.push(c);
    } catch (renderErr) {
      onLog(`[autopilot] Failed to render clip ${c.id}: ${renderErr.message}`);
      c.status = 'error';
      c.error = renderErr.message;
      save();
    }
  }

  if (!renderedClips.length) {
    throw new Error('All greenlit clips failed during the render stage.');
  }

  // 6. Automated US Peak-Time Staggered Scheduling
  onProgress({ stage: 'scheduling', pct: 85, message: 'Assigning US peak slots (12 PM, 5:30 PM, 8:30 PM EST)...' });
  const slots = getNextUsPeakSlots(renderedClips.length, 2);
  const scheduledResults = [];

  for (let i = 0; i < renderedClips.length; i++) {
    const clip = renderedClips[i];
    const slot = slots[i];
    if (!slot) continue;

    onLog(`[autopilot] Assigning clip ${clip.id} to slot: ${slot.usLabel}`);

    if (isYouTubeConfigured()) {
      try {
        const scheduleEntry = await scheduleClipForYouTube(clip.id, {
          publishAt: slot.utcIso,
          title: clip.title,
          description: clip.description,
          hashtags: clip.hashtags,
        });
        scheduledResults.push({
          clipId: clip.id,
          title: clip.title,
          score: clip.score,
          publishAt: slot.utcIso,
          usLabel: slot.usLabel,
          istLabel: slot.istLabel,
          videoId: scheduleEntry.videoId,
          videoUrl: scheduleEntry.videoUrl,
          status: 'scheduled',
        });
      } catch (uploadErr) {
        onLog(`[autopilot] Upload to YouTube failed for ${clip.id}: ${uploadErr.message}`);
        scheduledResults.push({
          clipId: clip.id,
          title: clip.title,
          score: clip.score,
          publishAt: slot.utcIso,
          usLabel: slot.usLabel,
          istLabel: slot.istLabel,
          error: uploadErr.message,
          status: 'ready_local',
        });
      }
    } else {
      recordClipHistory({
        clipId: clip.id,
        projectId: clip.projectId,
        podcastTitle: updatedProject.title || 'Podcast',
        podcastUrl: youtubeUrl,
        clipTitle: clip.title,
        hook: clip.hook || '',
        score: clip.score || 0,
        sharedToYouTube: false,
        status: 'not_shared_ready',
        shareReason: 'Rendered locally and ready (YouTube API channel not connected yet)',
      });
      scheduledResults.push({
        clipId: clip.id,
        title: clip.title,
        score: clip.score,
        publishAt: slot.utcIso,
        usLabel: slot.usLabel,
        istLabel: slot.istLabel,
        status: 'ready_local',
      });
    }
  }

  onProgress({
    stage: 'done',
    pct: 100,
    message: `Autopilot complete! ${renderedClips.length} Shorts rendered and queued for US peak slots.`,
  });

  return {
    success: true,
    projectId,
    podcastTitle: updatedProject.title,
    greenlitCount: greenlit.length,
    renderedCount: renderedClips.length,
    scheduled: scheduledResults,
  };
}
