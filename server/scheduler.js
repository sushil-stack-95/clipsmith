import fs from 'node:fs';
import path from 'node:path';
import { DATA, db, save, projectDir } from './store.js';
import { uploadShortToYouTube, isYouTubeConfigured } from './youtube_api.js';

const SCHED_FILE = path.join(DATA, 'schedule.json');

export function loadSchedule() {
  if (fs.existsSync(SCHED_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(SCHED_FILE, 'utf8'));
    } catch {
      return [];
    }
  }
  return [];
}

export function saveSchedule(items) {
  const tmp = SCHED_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
  fs.renameSync(tmp, SCHED_FILE);
}

const HIST_FILE = path.join(DATA, 'history.json');

export function loadHistory() {
  if (fs.existsSync(HIST_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(HIST_FILE, 'utf8'));
    } catch {
      return [];
    }
  }
  return [];
}

export function saveHistory(records) {
  const tmp = HIST_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(records, null, 2));
  fs.renameSync(tmp, HIST_FILE);
}

export function recordClipHistory(entry) {
  const list = loadHistory();
  const idx = list.findIndex((h) => h.clipId === entry.clipId);
  const record = {
    clipId: entry.clipId,
    projectId: entry.projectId,
    podcastTitle: entry.podcastTitle || 'Podcast',
    podcastUrl: entry.podcastUrl || '',
    clipTitle: entry.clipTitle || entry.title || 'Clip',
    hook: entry.hook || '',
    score: entry.score || 0,
    durationSec: entry.durationSec || 0,
    sharedToYouTube: Boolean(entry.sharedToYouTube),
    status: entry.status || (entry.sharedToYouTube ? 'shared' : 'not_shared_ready'),
    shareReason: entry.shareReason || '',
    publishAt: entry.publishAt || null,
    videoId: entry.videoId || null,
    videoUrl: entry.videoUrl || null,
    updatedAt: Date.now(),
    createdAt: entry.createdAt || (idx !== -1 ? list[idx].createdAt : Date.now()),
  };

  if (idx !== -1) {
    list[idx] = { ...list[idx], ...record };
  } else {
    list.unshift(record);
  }
  if (list.length > 500) list.length = 500;
  saveHistory(list);
  return record;
}

export function getHistoryStats() {
  const list = loadHistory();
  const totalClips = list.length;
  const sharedToYt = list.filter((h) => h.sharedToYouTube || h.status === 'shared').length;
  const readyLocal = list.filter((h) => h.status === 'not_shared_ready').length;
  const skipped = list.filter((h) => h.status === 'not_shared_skipped').length;
  const failed = list.filter((h) => h.status === 'not_shared_failed').length;

  return {
    totalClips,
    sharedToYt,
    readyLocal,
    skipped,
    failed,
    records: list.slice(0, 100),
  };
}

/**
 * Calculates next available US peak publishing slots (12:00 PM, 5:30 PM, 8:30 PM EST)
 * avoiding any slots already booked in the schedule database.
 */
export function getNextUsPeakSlots(count = 5, minBufferHours = 2, startDayOffset = 0) {
  const schedule = loadSchedule();
  const bookedIsoSet = new Set(
    schedule
      .filter((s) => s.status === 'scheduled' || s.status === 'uploading' || s.status === 'uploaded')
      .map((s) => s.publishAt)
      .filter(Boolean)
  );

  const minTimestamp = Date.now() + minBufferHours * 3600 * 1000;
  const targetTimes = [
    { h: 12, m: 0, label: '12:00 PM EST (US Lunch Browsing)' },
    { h: 17, m: 30, label: '5:30 PM EST (US Evening Commute)' },
    { h: 20, m: 30, label: '8:30 PM EST (US Prime-Time Scrolling)' },
  ];

  const slots = [];
  let dayOffset = Math.max(0, Number(startDayOffset) || 0);

  while (slots.length < count && dayOffset < 45) {
    const checkDate = new Date(Date.now() + dayOffset * 86400 * 1000);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(checkDate);

    const year = Number(parts.find((p) => p.type === 'year').value);
    const month = Number(parts.find((p) => p.type === 'month').value);
    const day = Number(parts.find((p) => p.type === 'day').value);

    for (const t of targetTimes) {
      // Calculate exact UTC timestamp corresponding to America/New_York date and time
      const utcTimestamp = nyTimeToUtc(year, month, day, t.h, t.m);
      if (utcTimestamp >= minTimestamp) {
        const utcDate = new Date(utcTimestamp);
        const iso = utcDate.toISOString();

        if (!bookedIsoSet.has(iso)) {
          const usDateFmt = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/New_York',
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          }).format(utcDate);

          const istDateFmt = new Intl.DateTimeFormat('en-IN', {
            timeZone: 'Asia/Kolkata',
            weekday: 'short',
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          }).format(utcDate);

          slots.push({
            utcIso: iso,
            timestamp: utcTimestamp,
            usLabel: `${usDateFmt} EST (${t.label})`,
            istLabel: `${istDateFmt} IST`,
          });

          if (slots.length >= count) break;
        }
      }
    }
    dayOffset++;
  }

  return slots;
}

/**
 * Accurately converts America/New_York Y-M-D H:M to UTC milliseconds timestamp
 */
function nyTimeToUtc(year, month, day, hour, minute) {
  // Initial estimate in UTC
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, 0));
  // Compare what America/New_York returns for this estimate
  const nyParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hour12: false,
    })
      .formatToParts(d)
      .map((p) => [p.type, Number(p.value)])
  );

  const nyDateAsUtc = Date.UTC(nyParts.year, nyParts.month - 1, nyParts.day, nyParts.hour, nyParts.minute, nyParts.second);
  const offset = d.getTime() - nyDateAsUtc;
  return d.getTime() + offset;
}

/**
 * Schedule a rendered clip to be uploaded to YouTube with a pre-set publishAt slot
 */
export async function scheduleClipForYouTube(clipId, { publishAt, title, description, hashtags, onProgress } = {}) {
  const c = db.clips[clipId];
  if (!c) throw new Error(`Clip ${clipId} not found in database.`);
  if (c.status !== 'done' || !c.outputFile) {
    throw new Error(`Clip ${clipId} is not finished rendering yet.`);
  }

  const p = db.projects[c.projectId];
  const filePath = path.join(projectDir(c.projectId), c.outputFile);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Rendered video file does not exist on disk: ${filePath}`);
  }

  // Determine slot if not provided
  let targetSlotIso = publishAt;
  if (!targetSlotIso) {
    const available = getNextUsPeakSlots(1, 2);
    if (!available.length) throw new Error('No available US peak slots found.');
    targetSlotIso = available[0].utcIso;
  }

  const shortTitle = (title || c.title || 'The 1% Mindset').slice(0, 95);
  const cleanTitle = shortTitle.includes('#Shorts') || shortTitle.includes('#shorts') ? shortTitle : `${shortTitle} #Shorts`;

  const finalDesc = description || c.description || `Daily 60-Second Insight from The 1% Mindset.\n\nTransformative commentary & curation for educational purposes.\n\n#Shorts #The1PercentMindset #Podcast #Mindset`;
  const finalTags = hashtags || c.hashtags || ['Shorts', 'The1PercentMindset', 'Podcast', 'Mindset', 'Motivation'];

  // Add to schedule tracking store
  const schedule = loadSchedule();
  const scheduleEntry = {
    id: `sched-${c.id}`,
    clipId: c.id,
    projectId: c.projectId,
    title: cleanTitle,
    description: finalDesc,
    hashtags: finalTags,
    publishAt: targetSlotIso,
    status: 'uploading',
    progress: 0,
    videoUrl: null,
    videoId: null,
    error: null,
    createdAt: Date.now(),
  };

  const existingIdx = schedule.findIndex((s) => s.clipId === c.id);
  if (existingIdx !== -1) {
    schedule[existingIdx] = scheduleEntry;
  } else {
    schedule.push(scheduleEntry);
  }
  saveSchedule(schedule);

  c.youtube = {
    status: 'uploading',
    progress: 0,
    publishAt: targetSlotIso,
    privacyStatus: 'private',
    error: null,
  };
  save();

  try {
    const res = await uploadShortToYouTube({
      filePath,
      title: cleanTitle,
      description: finalDesc,
      hashtags: finalTags,
      publishAt: targetSlotIso,
      privacyStatus: 'private',
      onProgress: (pct) => {
        scheduleEntry.progress = pct;
        saveSchedule(schedule);
        if (c.youtube) {
          c.youtube.progress = pct;
          save();
        }
        onProgress?.(pct);
      },
    });

    scheduleEntry.status = 'scheduled';
    scheduleEntry.progress = 100;
    scheduleEntry.videoId = res.id;
    scheduleEntry.videoUrl = res.videoUrl;
    scheduleEntry.error = null;
    saveSchedule(schedule);

    c.youtube = {
      status: 'uploaded',
      progress: 100,
      videoId: res.id,
      videoUrl: res.videoUrl,
      publishAt: res.publishAt,
      privacyStatus: res.privacyStatus,
      uploadedAt: Date.now(),
      error: null,
    };
    save();

    recordClipHistory({
      clipId: c.id,
      projectId: c.projectId,
      podcastTitle: p?.title || 'Podcast',
      podcastUrl: p?.source?.url || '',
      clipTitle: cleanTitle,
      hook: c.hook || '',
      score: c.score || 0,
      durationSec: c.duration || 0,
      sharedToYouTube: true,
      status: 'shared',
      shareReason: `Scheduled on YouTube for ${targetSlotIso}`,
      publishAt: targetSlotIso,
      videoId: res.id,
      videoUrl: res.videoUrl,
    });

    return scheduleEntry;
  } catch (err) {
    console.error('[scheduler] Failed to upload and schedule short:', err);
    scheduleEntry.status = 'error';
    scheduleEntry.error = err.message;
    saveSchedule(schedule);

    recordClipHistory({
      clipId: c.id,
      projectId: c.projectId,
      podcastTitle: p?.title || 'Podcast',
      podcastUrl: p?.source?.url || '',
      clipTitle: cleanTitle,
      hook: c.hook || '',
      score: c.score || 0,
      sharedToYouTube: false,
      status: 'not_shared_failed',
      shareReason: `Upload error: ${err.message}`,
    });

    if (c.youtube) {
      c.youtube.status = 'error';
      c.youtube.error = err.message;
      save();
    }
    throw err;
  }
}

/**
 * Returns formatted schedule list for UI & Telegram bot
 */
export function listScheduledShorts() {
  const schedule = loadSchedule();
  return schedule
    .map((item) => {
      const clip = db.clips[item.clipId];
      const project = clip ? db.projects[clip.projectId] : null;
      const pubDate = new Date(item.publishAt);

      return {
        ...item,
        thumbUrl: clip?.renderedThumb ? `/media/${clip.projectId}/${clip.renderedThumb}` : null,
        projectTitle: project?.title || 'Podcast',
        usDateLabel: new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/New_York',
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        }).format(pubDate),
        istDateLabel: new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata',
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        }).format(pubDate),
        isPast: pubDate.getTime() < Date.now(),
      };
    })
    .sort((a, b) => new Date(a.publishAt).getTime() - new Date(b.publishAt).getTime());
}
