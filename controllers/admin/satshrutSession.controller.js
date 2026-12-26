import { Op, Sequelize } from 'sequelize';
import moment from 'moment-timezone';
import SatshrutSession from '../../models/satshrut_sessions.model.js';
import SatshrutConfig from '../../models/satshrut_config.model.js';
import UtsavDb from '../../models/utsav_db.model.js';
import ApiError from '../../utils/ApiError.js';
import { STATUS_ACTIVE, STATUS_INACTIVE } from '../../config/constants.js';

// ─── Utilities ────────────────────────────────────────────────────────────────

/**
 * Extracts YouTube video ID from a full URL or returns a bare ID as-is.
 * Supports:
 *   - Bare 11-char ID
 *   - youtu.be/ID
 *   - youtube.com/watch?v=ID  (any extra query params handled safely)
 *   - youtube.com/embed/ID, /v/ID, /live/ID, /shorts/ID
 */
const extractYouTubeId = (input) => {
  if (!input) return null;
  const trimmed = input.trim();

  // Bare video ID
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;

  try {
    const urlStr = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed.replace(/^\/\//, '')}`;
    const url = new URL(urlStr);
    const host = url.hostname.replace(/^www\./, '');

    if (host === 'youtu.be') {
      // youtu.be/<ID>
      const id = url.pathname.slice(1).split('/')[0];
      if (/^[a-zA-Z0-9_-]{11}$/.test(id)) return id;
    }

    if (host === 'youtube.com' || host === 'm.youtube.com') {
      // watch?v=<ID> — handles any extra query params safely
      const v = url.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;

      // /embed/<ID>, /v/<ID>, /live/<ID>, /shorts/<ID>
      const pathMatch = url.pathname.match(
        /\/(?:embed|v|live|shorts|e)\/([a-zA-Z0-9_-]{11})/i
      );
      if (pathMatch) return pathMatch[1];
    }
  } catch {
    // Not a valid URL — fall through to regex fallback
  }

  // Regex fallback for malformed / partial / scheme-less URLs
  const match = trimmed.match(
    /(?:youtube\.com\/(?:embed|v|live|shorts|e)\/|youtu\.be\/|youtube\.com\/.*[?&]v=)([a-zA-Z0-9_-]{11})/i
  );
  return match ? match[1] : null;
};

/**
 * Parses HH:MM:SS or MM:SS string to total seconds.
 */
const parseTimestamp = (hms) => {
  if (!hms) return 0;
  const parts = String(hms).split(':').map(Number);
  if (parts.some(isNaN)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  const num = parseInt(hms);
  return isNaN(num) ? 0 : num;
};

/**
 * Converts total seconds back to HH:MM:SS for display.
 */
const secondsToHMS = (secs) => {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};

const VALID_PLAYBACK_SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

/**
 * Validates and normalizes video playback speed to an accepted YouTube rate.
 * Used for bulk imports where lenient fallback is preferred.
 */
const normalizePlaybackSpeed = (val, defaultVal = 1.0) => {
  if (val === undefined || val === null || val === '') return defaultVal;
  const num = parseFloat(val);
  return VALID_PLAYBACK_SPEEDS.includes(num) ? num : defaultVal;
};

/**
 * Validates playback speed for interactive API requests.
 * Throws 400 ApiError if invalid.
 */
const parsePlaybackSpeed = (val, defaultVal = 1.0) => {
  if (val === undefined || val === null || val === '') return defaultVal;
  const num = parseFloat(val);
  if (!VALID_PLAYBACK_SPEEDS.includes(num)) {
    throw new ApiError(400, `Invalid playback speed '${val}'. Allowed values: ${VALID_PLAYBACK_SPEEDS.join(', ')}`);
  }
  return num;
};

/**
 * Calculates effective session duration accounting for playback speeds.
 */
const computeEffectiveSecs = (v1Dur, speed1, v2Dur = 0, speed2 = 1.0) => {
  return Math.round(v1Dur / speed1) + (v2Dur > 0 ? Math.round(v2Dur / speed2) : 0);
};

/**
 * Normalizes common date strings into YYYY-MM-DD.
 * Supports:
 * - YYYY-MM-DD, YYYY/MM/DD
 * - DD-MM-YYYY, DD/MM/YYYY
 * - D-M-YYYY, D/M/YYYY
 */
const normalizeDateStr = (dateStr) => {
  if (!dateStr) return null;
  const trimmed = String(dateStr).trim();

  // Match YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = trimmed.match(/^(\d{4})([-/])(\d{1,2})\2(\d{1,2})$/);
  if (isoMatch) {
    const y = isoMatch[1];
    const m = isoMatch[3].padStart(2, '0');
    const d = isoMatch[4].padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  // Match DD-MM-YYYY or DD/MM/YYYY
  const dmyMatch = trimmed.match(/^(\d{1,2})([-/])(\d{1,2})\2(\d{4})$/);
  if (dmyMatch) {
    const d = dmyMatch[1].padStart(2, '0');
    const m = dmyMatch[3].padStart(2, '0');
    const y = dmyMatch[4];
    return `${y}-${m}-${d}`;
  }

  return null;
};

/**
 * Validates that a normalized string is a real calendar date YYYY-MM-DD.
 */
const isValidDateStr = (dateStr) => {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dateObj = new Date(Date.UTC(y, m - 1, d));
  return dateObj.getUTCFullYear() === y &&
         dateObj.getUTCMonth() === m - 1 &&
         dateObj.getUTCDate() === d;
};

/**
 * Add / subtract days to a YYYY-MM-DD string.
 */
const addDays = (dateStr, days) => {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split('T')[0];
};

/**
 * Check if a date is a no-session day (Mon/Thu or Utsav).
 */
const isNoSessionDate = (dateStr, noSessionDays, utsavs) => {
  const d = new Date(dateStr + 'T12:00:00Z');
  const jsDay = d.getUTCDay();
  if (noSessionDays.includes(jsDay)) return true;
  for (const u of utsavs) {
    if (dateStr >= u.start_date && dateStr <= u.end_date) return true;
  }
  return false;
};

/**
 * Get next valid session date skipping Mon, Thu, and Utsavs.
 */
const getNextValidSessionDate = (startDateStr, noSessionDays, utsavs) => {
  let curr = startDateStr;
  while (true) {
    curr = addDays(curr, 1);
    if (!isNoSessionDate(curr, noSessionDays, utsavs)) {
      return curr;
    }
  }
};

/**
 * Get previous valid session date skipping Mon, Thu, and Utsavs.
 */
const getPrevValidSessionDate = (startDateStr, noSessionDays, utsavs) => {
  let curr = startDateStr;
  while (true) {
    curr = addDays(curr, -1);
    if (!isNoSessionDate(curr, noSessionDays, utsavs)) {
      return curr;
    }
  }
};

/**
 * Returns existing config row or seeds a default singleton row.
 */
const getOrCreateConfig = async () => {
  let config = await SatshrutConfig.findOne({ where: { id: 1 } });
  if (!config) {
    config = await SatshrutConfig.create({
      id: 1,
      default_audio1_youtube_id: null,
      default_audio2_youtube_id: null,
      no_session_days: [1, 4]
    });
  }
  return config;
};

// ─── Session CRUD ──────────────────────────────────────────────────────────────

/**
 * POST /api/v1/admin/satshrut/session
 * Create a single session for a specific date.
 */
export const createSession = async (req, res) => {
  const {
    session_date: rawSessionDate, status,
    youtube_url, start_time, end_time,
    youtube2_url, start2_time, end2_time,
    notes, notes2, audio1_youtube_url, audio2_youtube_url,
    playback_speed: rawSpeed, video2_playback_speed: rawSpeed2
  } = req.body;

  const session_date = normalizeDateStr(rawSessionDate);

  if (status === STATUS_INACTIVE) {
    if (!session_date || !isValidDateStr(session_date)) {
      throw new ApiError(400, 'A valid session_date (YYYY-MM-DD or DD-MM-YYYY) is required');
    }
    const existing = await SatshrutSession.findOne({ where: { session_date } });
    if (existing) {
      await existing.update({ status: STATUS_INACTIVE, notes: notes || null });
      return res.status(200).json({ success: true, data: existing, message: 'Marked as no-session day' });
    }
    const session = await SatshrutSession.create({
      session_date,
      youtube_video_id: 'none',
      youtube_url: null,
      video_start_seconds: 0,
      video_end_seconds: 1,
      notes: notes || null,
      status: STATUS_INACTIVE,
      created_by: req.user?.id || null
    });
    return res.status(201).json({ success: true, data: session, message: 'Marked as no-session day' });
  }

  if (!session_date || !isValidDateStr(session_date)) {
    throw new ApiError(400, 'A valid session_date (YYYY-MM-DD or DD-MM-YYYY) is required');
  }

  if (!youtube_url || !start_time || !end_time) {
    throw new ApiError(400, 'youtube_url, start_time, and end_time are required');
  }

  const youtube_video_id = extractYouTubeId(youtube_url);
  if (!youtube_video_id) throw new ApiError(400, 'Invalid YouTube Video 1 URL or ID');

  const video_start_seconds = parseTimestamp(start_time);
  const video_end_seconds = parseTimestamp(end_time);

  if (video_end_seconds <= 0 || video_end_seconds <= video_start_seconds) {
    throw new ApiError(400, 'Video 1 end_time must be greater than 00:00:00 and after start_time');
  }

  // Optional Video 2 segment
  let youtube2_video_id = null;
  let video2_start_seconds = null;
  let video2_end_seconds = null;

  if (youtube2_url && start2_time && end2_time) {
    youtube2_video_id = extractYouTubeId(youtube2_url);
    if (!youtube2_video_id) throw new ApiError(400, 'Invalid YouTube Video 2 URL');
    video2_start_seconds = parseTimestamp(start2_time);
    video2_end_seconds = parseTimestamp(end2_time);
    if (video2_end_seconds <= video2_start_seconds) {
      throw new ApiError(400, 'Video 2 end_time must be after start_time');
    }
  }

  // Optional per-session audio overrides
  let audio1_youtube_id = null;
  if (audio1_youtube_url) {
    audio1_youtube_id = extractYouTubeId(audio1_youtube_url);
    if (!audio1_youtube_id) throw new ApiError(400, 'Invalid Audio 1 YouTube URL');
  }

  let audio2_youtube_id = null;
  if (audio2_youtube_url) {
    audio2_youtube_id = extractYouTubeId(audio2_youtube_url);
    if (!audio2_youtube_id) throw new ApiError(400, 'Invalid Audio 2 YouTube URL');
  }

  // Check for duplicate date
  const existing = await SatshrutSession.findOne({ where: { session_date } });
  if (existing) throw new ApiError(400, `A session already exists for ${session_date}`);

  // Warn if this is a no-session day
  const config = await getOrCreateConfig();
  const noSessionDays = config.no_session_days || [1, 4];
  const dayOfWeek = new Date(`${session_date}T12:00:00Z`).getDay();
  const isNoSessionDay = noSessionDays.includes(dayOfWeek);

  const session = await SatshrutSession.create({
    session_date,
    youtube_video_id,
    youtube_url: youtube_url.trim(),
    video_start_seconds,
    video_end_seconds,
    youtube2_video_id,
    youtube2_url: youtube2_url ? youtube2_url.trim() : null,
    video2_start_seconds,
    video2_end_seconds,
    audio1_youtube_id,
    audio1_youtube_url: audio1_youtube_url ? audio1_youtube_url.trim() : null,
    audio2_youtube_id,
    audio2_youtube_url: audio2_youtube_url ? audio2_youtube_url.trim() : null,
    notes: notes || null,
    notes2: notes2 || null,
    playback_speed: parsePlaybackSpeed(rawSpeed, 1.0),
    video2_playback_speed: (rawSpeed2 !== undefined && rawSpeed2 !== null && rawSpeed2 !== '')
      ? parsePlaybackSpeed(rawSpeed2, null)
      : null,
    status: STATUS_ACTIVE,
    created_by: req.user?.id || null
  });

  return res.status(201).json({
    success: true,
    data: session,
    warning: isNoSessionDay
      ? 'Warning: This date falls on a no-session day (Monday or Thursday).'
      : null
  });
};

/**
 * POST /api/v1/admin/satshrut/session/bulk
 * Bulk create sessions from a parsed CSV payload.
 * Body: { sessions: [{ session_date, youtube_url, start_time, end_time, notes }] }
 */
export const bulkCreateSessions = async (req, res) => {
  const { sessions } = req.body;

  if (!Array.isArray(sessions) || sessions.length === 0) {
    throw new ApiError(400, 'sessions array is required and must not be empty');
  }

  const config = await getOrCreateConfig();
  const noSessionDays = config.no_session_days || [1, 4];

  const results = { created: [], skipped: [], errors: [] };

  for (const row of sessions) {
    const {
      session_date: rawSessionDate, youtube_url, start_time, end_time, notes,
      youtube2_url, start2_time, end2_time, notes2,
      playback_speed: rowSpeed, speed: rowSpeedAlt,
      video2_playback_speed: rowSpeed2, speed2: rowSpeed2Alt
    } = row;

    const session_date = normalizeDateStr(rawSessionDate);

    try {
      if (!session_date || !isValidDateStr(session_date)) {
        results.errors.push({
          session_date: rawSessionDate || '?',
          reason: `Invalid date '${rawSessionDate || ''}'. Please use YYYY-MM-DD or DD-MM-YYYY format`
        });
        continue;
      }

      if (!youtube_url || !start_time || !end_time) {
        results.errors.push({ session_date: rawSessionDate || session_date, reason: 'Missing required fields for Video 1' });
        continue;
      }

      const youtube_video_id = extractYouTubeId(youtube_url);
      if (!youtube_video_id) {
        results.errors.push({ session_date: rawSessionDate || session_date, reason: 'Invalid Video 1 YouTube URL' });
        continue;
      }

      const video_start_seconds = parseTimestamp(start_time);
      const video_end_seconds = parseTimestamp(end_time);

      if (video_end_seconds <= 0 || video_end_seconds <= video_start_seconds) {
        results.errors.push({ session_date: rawSessionDate || session_date, reason: 'Video 1 end_time must be > 0 and after start_time' });
        continue;
      }

      // Optional Video 2 segment processing
      let youtube2_video_id = null;
      let video2_start_seconds = null;
      let video2_end_seconds = null;

      if (youtube2_url) {
        if (!start2_time || !end2_time) {
          results.errors.push({ session_date: rawSessionDate || session_date, reason: 'Video 2 start2_time and end2_time are required when youtube2_url is provided' });
          continue;
        }
        youtube2_video_id = extractYouTubeId(youtube2_url);
        if (!youtube2_video_id) {
          results.errors.push({ session_date: rawSessionDate || session_date, reason: 'Invalid Video 2 YouTube URL' });
          continue;
        }
        video2_start_seconds = parseTimestamp(start2_time);
        video2_end_seconds = parseTimestamp(end2_time);
        if (video2_end_seconds <= 0 || video2_end_seconds <= video2_start_seconds) {
          results.errors.push({ session_date: rawSessionDate || session_date, reason: 'Video 2 end_time must be greater than 00:00:00 and after start2_time' });
          continue;
        }
      }

      // Skip no-session days
      const dayOfWeek = new Date(`${session_date}T12:00:00Z`).getDay();
      if (noSessionDays.includes(dayOfWeek)) {
        results.skipped.push({ session_date: rawSessionDate || session_date, reason: 'No-session day (Monday/Thursday)' });
        continue;
      }

      // Skip duplicate dates
      const existing = await SatshrutSession.findOne({ where: { session_date } });
      if (existing) {
        results.skipped.push({ session_date: rawSessionDate || session_date, reason: 'Session already exists for this date' });
        continue;
      }

      await SatshrutSession.create({
        session_date,
        youtube_video_id,
        youtube_url: youtube_url.trim(),
        video_start_seconds,
        video_end_seconds,
        youtube2_video_id,
        youtube2_url: youtube2_url ? youtube2_url.trim() : null,
        video2_start_seconds,
        video2_end_seconds,
        notes: notes || null,
        notes2: notes2 || null,
        playback_speed: normalizePlaybackSpeed(rowSpeed ?? rowSpeedAlt, 1.0),
        video2_playback_speed: (rowSpeed2 ?? rowSpeed2Alt) ? normalizePlaybackSpeed(rowSpeed2 ?? rowSpeed2Alt, null) : null,
        status: STATUS_ACTIVE,
        created_by: req.user?.id || null
      });

      results.created.push({ session_date: rawSessionDate || session_date });
    } catch (err) {
      results.errors.push({ session_date: rawSessionDate || session_date || '?', reason: err.message });
    }
  }

  return res.status(201).json({
    success: true,
    data: results,
    message: `Created: ${results.created.length} | Skipped: ${results.skipped.length} | Errors: ${results.errors.length}`
  });
};

/**
 * GET /api/v1/admin/satshrut/sessions
 * List sessions. Optional query params: month (1-12), year (YYYY)
 */
export const listSessions = async (req, res) => {
  const { month, year } = req.query;

  const where = {};

  if (month && year) {
    const m = parseInt(month);
    const y = parseInt(year);
    const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
    // Last day of month
    const lastDay = new Date(y, m, 0).getDate();
    const endDate = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    where.session_date = { [Op.between]: [startDate, endDate] };
  }

  const sessions = await SatshrutSession.findAll({
    where,
    order: [['session_date', 'ASC']]
  });

  // Fetch Utsavs for calendar display
  const utsavs = await UtsavDb.findAll({
    attributes: ['id', 'name', 'start_date', 'end_date', 'status'],
    order: [['start_date', 'ASC']]
  }).catch(() => []);

  // Enrich with human-readable timestamps for frontend display
  const enriched = sessions.map((s) => {
    const v1Dur = Math.max(0, (s.video_end_seconds || 0) - (s.video_start_seconds || 0));
    const v2Dur = (s.video2_end_seconds !== null && s.video2_start_seconds !== null && s.video2_end_seconds > s.video2_start_seconds)
      ? (s.video2_end_seconds - s.video2_start_seconds)
      : 0;
    const totalVideoSecs = v1Dur + v2Dur;

    const startDisplay = secondsToHMS(s.video_start_seconds || 0);
    const endDisplay = secondsToHMS(s.video_end_seconds || 0);

    const speed1 = Number(s.playback_speed || 1.0);
    const speed2 = Number(s.video2_playback_speed || 1.0);
    const effectiveSecs = computeEffectiveSecs(v1Dur, speed1, v2Dur, speed2);

    return {
      ...s.toJSON(),
      start_time_display: startDisplay,
      end_time_display: endDisplay,
      start2_time_display: s.video2_start_seconds !== null ? secondsToHMS(s.video2_start_seconds) : null,
      end2_time_display: s.video2_end_seconds !== null ? secondsToHMS(s.video2_end_seconds) : null,
      video1_duration_seconds: v1Dur,
      video2_duration_seconds: v2Dur,
      video_duration_seconds: totalVideoSecs,
      effective_duration_seconds: effectiveSecs,
      duration_minutes: Math.max(1, Math.round(totalVideoSecs / 60)),
      effective_duration_minutes: Math.max(1, Math.round(effectiveSecs / 60))
    };
  });

  return res.status(200).json({ success: true, data: enriched, utsavs });
};

/**
 * PATCH /api/v1/admin/satshrut/session/:id
 * Update an existing session.
 */
export const updateSession = async (req, res) => {
  const { id } = req.params;
  const {
    youtube_url, start_time, end_time,
    youtube2_url, start2_time, end2_time,
    notes, notes2, status, audio1_youtube_url, audio2_youtube_url,
    playback_speed, video2_playback_speed
  } = req.body;

  const session = await SatshrutSession.findByPk(id);
  if (!session) throw new ApiError(404, 'Session not found');

  const updateData = {};

  if (youtube_url !== undefined) {
    const youtube_video_id = extractYouTubeId(youtube_url);
    if (!youtube_video_id) throw new ApiError(400, 'Invalid YouTube Video 1 URL');
    updateData.youtube_video_id = youtube_video_id;
    updateData.youtube_url = youtube_url ? youtube_url.trim() : null;
  }

  if (start_time !== undefined) updateData.video_start_seconds = parseTimestamp(start_time);
  if (end_time !== undefined) updateData.video_end_seconds = parseTimestamp(end_time);

  if (youtube2_url !== undefined) {
    if (youtube2_url === null || youtube2_url === '') {
      updateData.youtube2_video_id = null;
      updateData.youtube2_url = null;
      updateData.video2_start_seconds = null;
      updateData.video2_end_seconds = null;
    } else {
      const y2Id = extractYouTubeId(youtube2_url);
      if (!y2Id) throw new ApiError(400, 'Invalid YouTube Video 2 URL');
      updateData.youtube2_video_id = y2Id;
      updateData.youtube2_url = youtube2_url.trim();
    }
  }

  if (start2_time !== undefined) updateData.video2_start_seconds = start2_time ? parseTimestamp(start2_time) : null;
  if (end2_time !== undefined) updateData.video2_end_seconds = end2_time ? parseTimestamp(end2_time) : null;

  if (notes !== undefined) updateData.notes = notes;
  if (notes2 !== undefined) updateData.notes2 = notes2;
  if (status !== undefined) {
    if (![STATUS_ACTIVE, STATUS_INACTIVE].includes(status)) {
      throw new ApiError(400, 'status must be active or inactive');
    }
    updateData.status = status;
  }
  if (audio1_youtube_url !== undefined) {
    if (audio1_youtube_url === null || audio1_youtube_url === '') {
      updateData.audio1_youtube_id = null;
      updateData.audio1_youtube_url = null;
    } else {
      const audioId = extractYouTubeId(audio1_youtube_url);
      if (!audioId) throw new ApiError(400, 'Invalid Audio 1 YouTube URL');
      updateData.audio1_youtube_id = audioId;
      updateData.audio1_youtube_url = audio1_youtube_url.trim();
    }
  }
  if (audio2_youtube_url !== undefined) {
    if (audio2_youtube_url === null || audio2_youtube_url === '') {
      updateData.audio2_youtube_id = null;
      updateData.audio2_youtube_url = null;
    } else {
      const audioId = extractYouTubeId(audio2_youtube_url);
      if (!audioId) throw new ApiError(400, 'Invalid Audio 2 YouTube URL');
      updateData.audio2_youtube_id = audioId;
      updateData.audio2_youtube_url = audio2_youtube_url.trim();
    }
  }
  if (playback_speed !== undefined) {
    updateData.playback_speed = parsePlaybackSpeed(playback_speed, 1.0);
  }
  if (video2_playback_speed !== undefined) {
    updateData.video2_playback_speed = (video2_playback_speed !== null && video2_playback_speed !== '')
      ? parsePlaybackSpeed(video2_playback_speed, null)
      : null;
  }

  // Validate timestamps after merge
  const finalStart = updateData.video_start_seconds ?? session.video_start_seconds;
  const finalEnd = updateData.video_end_seconds ?? session.video_end_seconds;
  if (finalEnd <= 0 || finalEnd <= finalStart) {
    throw new ApiError(400, 'Video 1 end_time must be greater than 00:00:00 and after start_time');
  }

  // Validate Video 2 timestamps after merge if Video 2 exists
  const finalY2 = updateData.youtube2_video_id !== undefined ? updateData.youtube2_video_id : session.youtube2_video_id;
  const finalStart2 = updateData.video2_start_seconds !== undefined ? updateData.video2_start_seconds : session.video2_start_seconds;
  const finalEnd2 = updateData.video2_end_seconds !== undefined ? updateData.video2_end_seconds : session.video2_end_seconds;

  if (finalY2) {
    if (finalStart2 === null || finalEnd2 === null) {
      throw new ApiError(400, 'Video 2 start and end times are required when Video 2 is set');
    }
    if (finalEnd2 <= 0 || finalEnd2 <= finalStart2) {
      throw new ApiError(400, 'Video 2 end_time must be greater than 00:00:00 and after start_time');
    }
  }

  await session.update(updateData);

  return res.status(200).json({ success: true, data: session });
};

/**
 * DELETE /api/v1/admin/satshrut/session/:id
 */
export const deleteSession = async (req, res) => {
  const { id } = req.params;

  const session = await SatshrutSession.findByPk(id);
  if (!session) throw new ApiError(404, 'Session not found');

  await session.destroy();

  return res.status(200).json({ success: true, message: 'Session deleted successfully' });
};

// ─── Global Config ─────────────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/satshrut/config
 */
export const getConfig = async (req, res) => {
  const config = await getOrCreateConfig();
  return res.status(200).json({
    success: true,
    data: config.toJSON()
  });
};

/**
 * PUT /api/v1/admin/satshrut/config
 */
export const updateConfig = async (req, res) => {
  const {
    default_audio1_youtube_url,
    default_audio2_youtube_url,
    no_session_days,
    bhakti_videos,
    bhakti_offset
  } = req.body;

  const config = await getOrCreateConfig();

  const updateData = {};

  if (default_audio1_youtube_url !== undefined) {
    if (default_audio1_youtube_url === null || default_audio1_youtube_url === '') {
      updateData.default_audio1_youtube_id = null;
    } else {
      const audioId = extractYouTubeId(default_audio1_youtube_url);
      if (!audioId) throw new ApiError(400, 'Invalid Audio 1 YouTube URL');
      updateData.default_audio1_youtube_id = audioId;
    }
  }

  if (default_audio2_youtube_url !== undefined) {
    if (default_audio2_youtube_url === null || default_audio2_youtube_url === '') {
      updateData.default_audio2_youtube_id = null;
    } else {
      const audioId = extractYouTubeId(default_audio2_youtube_url);
      if (!audioId) throw new ApiError(400, 'Invalid Audio 2 YouTube URL');
      updateData.default_audio2_youtube_id = audioId;
    }
  }

  if (no_session_days !== undefined) {
    if (!Array.isArray(no_session_days)) {
      throw new ApiError(400, 'no_session_days must be an array of day numbers (0=Sun … 6=Sat)');
    }
    updateData.no_session_days = no_session_days;
  }

  if (bhakti_videos !== undefined) {
    if (!Array.isArray(bhakti_videos) || bhakti_videos.length !== 4) {
      throw new ApiError(400, 'bhakti_videos must be an array of exactly 4 video objects');
    }
    const processed = bhakti_videos.map((v, i) => {
      // Allow empty/null slots — admin can clear a week
      if (!v || !v.youtube_url || !v.youtube_url.trim()) {
        return { youtube_id: null, youtube_url: null, start_seconds: 0, end_seconds: 0 };
      }
      const trimmedUrl = v.youtube_url.trim();
      const vid = extractYouTubeId(trimmedUrl);
      if (!vid) throw new ApiError(400, `Bhakti video for Week ${i + 1} has an invalid YouTube URL`);

      const start = parseInt(v.start_seconds) || 0;
      const end = parseInt(v.end_seconds) || 0;

      if (start < 0) {
        throw new ApiError(400, `Bhakti video for Week ${i + 1} start time cannot be negative`);
      }
      if (end < 0) {
        throw new ApiError(400, `Bhakti video for Week ${i + 1} end time cannot be negative`);
      }
      if (end > 0 && end <= start) {
        throw new ApiError(400, `Bhakti video for Week ${i + 1} end time must be greater than start time`);
      }

      return {
        youtube_id: vid,
        youtube_url: trimmedUrl,
        start_seconds: start,
        end_seconds: end
      };
    });
    updateData.bhakti_videos = processed;
  }

  if (bhakti_offset !== undefined) {
    const off = parseInt(bhakti_offset) || 0;
    updateData.bhakti_offset = ((off % 4) + 4) % 4;
  }

  await config.update(updateData);

  return res.status(200).json({ success: true, data: config });
};

/**
 * POST /api/v1/admin/satshrut/bhakti/shift
 * Body: { shift: 1 } (defaults to +1)
 */
export const shiftBhaktiOffset = async (req, res) => {
  const rawShift = req.body?.shift !== undefined ? req.body.shift : 1;
  const shift = parseInt(rawShift);
  if (isNaN(shift)) throw new ApiError(400, 'shift must be a valid integer');

  const config = await getOrCreateConfig();
  const newOffset = (((config.bhakti_offset || 0) + shift) % 4 + 4) % 4;
  await config.update({ bhakti_offset: newOffset });
  return res.status(200).json({
    success: true,
    data: {
      bhakti_offset: newOffset,
      message: `Bhakti rotation shifted by ${shift > 0 ? `+${shift}` : shift} week(s)`
    }
  });
};

// ─── 17th Monthly Morning Session Config ────────────────────────────────────────

/**
 * GET /api/v1/admin/satshrut/17th-config
 */
export const get17thConfig = async (req, res) => {
  const config = await getOrCreateConfig();
  const raw = config.seventeenth_config || {};
  return res.status(200).json({
    success: true,
    data: {
      fixed: raw.fixed || {
        intro_youtube_url: null,
        intro_youtube_id: null,
        pause1_youtube_url: null,
        pause1_youtube_id: null,
        pause2_youtube_url: null,
        pause2_youtube_id: null
      },
      monthly: raw.monthly || {}
    }
  });
};

/**
 * PUT /api/v1/admin/satshrut/17th-config
 * Body: {
 *   fixed?: { intro_youtube_url, pause1_youtube_url, pause2_youtube_url },
 *   monthly?: { 'YYYY-MM': { bhakti_youtube_url, clip1_youtube_url, clip2_youtube_url } },
 *   month?: 'YYYY-MM',
 *   monthly_entry?: { bhakti_youtube_url, clip1_youtube_url, clip2_youtube_url }
 * }
 */
export const update17thConfig = async (req, res) => {
  const { fixed, month, monthly_entry } = req.body;
  const config = await getOrCreateConfig();
  const current = config.seventeenth_config ? JSON.parse(JSON.stringify(config.seventeenth_config)) : { fixed: {}, monthly: {} };
  if (!current.fixed) current.fixed = {};
  if (!current.monthly) current.monthly = {};

  if (fixed !== undefined) {
    if (fixed.intro_youtube_url !== undefined) {
      const url = fixed.intro_youtube_url ? fixed.intro_youtube_url.trim() : null;
      current.fixed.intro_youtube_url = url;
      current.fixed.intro_youtube_id = url ? extractYouTubeId(url) : null;
      if (url && !current.fixed.intro_youtube_id) throw new ApiError(400, 'Invalid Intro YouTube URL');
    }
    if (fixed.pause1_youtube_url !== undefined) {
      const url = fixed.pause1_youtube_url ? fixed.pause1_youtube_url.trim() : null;
      current.fixed.pause1_youtube_url = url;
      current.fixed.pause1_youtube_id = url ? extractYouTubeId(url) : null;
      if (url && !current.fixed.pause1_youtube_id) throw new ApiError(400, 'Invalid Pause 1 YouTube URL');
    }
    if (fixed.pause2_youtube_url !== undefined) {
      const url = fixed.pause2_youtube_url ? fixed.pause2_youtube_url.trim() : null;
      current.fixed.pause2_youtube_url = url;
      current.fixed.pause2_youtube_id = url ? extractYouTubeId(url) : null;
      if (url && !current.fixed.pause2_youtube_id) throw new ApiError(400, 'Invalid Pause 2 YouTube URL');
    }
  }

  if (req.body.monthly !== undefined && typeof req.body.monthly === 'object') {
    for (const [mKey, entry] of Object.entries(req.body.monthly)) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mKey) || !entry) continue;

      const prev = current.monthly[mKey] || {};
      const bUrl = entry.bhakti_youtube_url !== undefined ? (entry.bhakti_youtube_url ? entry.bhakti_youtube_url.trim() : null) : (prev.bhakti_youtube_url || null);
      const c1Url = entry.clip1_youtube_url !== undefined ? (entry.clip1_youtube_url ? entry.clip1_youtube_url.trim() : null) : (prev.clip1_youtube_url || null);
      const c2Url = entry.clip2_youtube_url !== undefined ? (entry.clip2_youtube_url ? entry.clip2_youtube_url.trim() : null) : (prev.clip2_youtube_url || null);

      const bId = bUrl ? extractYouTubeId(bUrl) : null;
      const c1Id = c1Url ? extractYouTubeId(c1Url) : null;
      const c2Id = c2Url ? extractYouTubeId(c2Url) : null;

      if (bUrl && !bId) throw new ApiError(400, `Invalid Bhakti song YouTube URL for month ${mKey}`);
      if (c1Url && !c1Id) throw new ApiError(400, `Invalid Clip 1 YouTube URL for month ${mKey}`);
      if (c2Url && !c2Id) throw new ApiError(400, `Invalid Clip 2 YouTube URL for month ${mKey}`);

      current.monthly[mKey] = {
        bhakti_youtube_url: bUrl,
        bhakti_youtube_id: bId,
        clip1_youtube_url: c1Url,
        clip1_youtube_id: c1Id,
        clip2_youtube_url: c2Url,
        clip2_youtube_id: c2Id
      };
    }
  }

  if (month && monthly_entry !== undefined) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      throw new ApiError(400, 'Month must be in YYYY-MM format (01-12)');
    }
    const prev = current.monthly[month] || {};
    const bUrl = monthly_entry.bhakti_youtube_url !== undefined ? (monthly_entry.bhakti_youtube_url ? monthly_entry.bhakti_youtube_url.trim() : null) : (prev.bhakti_youtube_url || null);
    const c1Url = monthly_entry.clip1_youtube_url !== undefined ? (monthly_entry.clip1_youtube_url ? monthly_entry.clip1_youtube_url.trim() : null) : (prev.clip1_youtube_url || null);
    const c2Url = monthly_entry.clip2_youtube_url !== undefined ? (monthly_entry.clip2_youtube_url ? monthly_entry.clip2_youtube_url.trim() : null) : (prev.clip2_youtube_url || null);

    const bId = bUrl ? extractYouTubeId(bUrl) : null;
    const c1Id = c1Url ? extractYouTubeId(c1Url) : null;
    const c2Id = c2Url ? extractYouTubeId(c2Url) : null;

    if (bUrl && !bId) throw new ApiError(400, 'Invalid Bhakti song YouTube URL');
    if (c1Url && !c1Id) throw new ApiError(400, 'Invalid Clip 1 YouTube URL');
    if (c2Url && !c2Id) throw new ApiError(400, 'Invalid Clip 2 YouTube URL');

    current.monthly[month] = {
      bhakti_youtube_url: bUrl,
      bhakti_youtube_id: bId,
      clip1_youtube_url: c1Url,
      clip1_youtube_id: c1Id,
      clip2_youtube_url: c2Url,
      clip2_youtube_id: c2Id
    };
  }

  await config.update({ seventeenth_config: current });
  return res.status(200).json({ success: true, data: current });
};

// ─── Player Endpoint ───────────────────────────────────────────────────────────

export const getTodaySession = async (req, res) => {
  const dateParam = req.query.date;
  const targetDate = dateParam || moment().tz('Asia/Kolkata').format('YYYY-MM-DD');
  const slot = req.query.slot;

  // ── 0. Handle 17th Monthly Morning Session ──────────────────────────────────
  if (slot === 'morning') {
    const config = await getOrCreateConfig();
    const raw = config.seventeenth_config || {};
    const fixed = raw.fixed || {};
    const monthKey = targetDate.substring(0, 7); // 'YYYY-MM'
    const monthly = (raw.monthly && raw.monthly[monthKey]) || {};

    if (!fixed.intro_youtube_id && !monthly.bhakti_youtube_id && !monthly.clip1_youtube_id) {
      return res.status(200).json({
        success: true,
        data: null,
        config: config.toJSON(),
        message: 'No 17th Morning session configured for this month'
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        session_date: targetDate,
        session_type: '17th_morning',
        notes: '17th Monthly Morning Sadhana',
        month: monthKey,
        steps: [
          { phase: 0, type: 'intro', label: 'Intro', youtube_id: fixed.intro_youtube_id, youtube_url: fixed.intro_youtube_url, repeat: 1 },
          { phase: 1, type: 'bhakti', label: 'Bhakti Song', youtube_id: monthly.bhakti_youtube_id, youtube_url: monthly.bhakti_youtube_url, repeat: 1 },
          { phase: 2, type: 'clip1', label: 'Clip 1 (2x)', youtube_id: monthly.clip1_youtube_id, youtube_url: monthly.clip1_youtube_url, repeat: 2 },
          { phase: 3, type: 'pause1', label: '5-Min Pause 1', youtube_id: fixed.pause1_youtube_id, youtube_url: fixed.pause1_youtube_url, repeat: 1 },
          { phase: 4, type: 'clip2', label: 'Clip 2 (2x)', youtube_id: monthly.clip2_youtube_id, youtube_url: monthly.clip2_youtube_url, repeat: 2 },
          { phase: 5, type: 'pause2', label: '5-Min Pause 2', youtube_id: fixed.pause2_youtube_id, youtube_url: fixed.pause2_youtube_url, repeat: 1 }
        ]
      }
    });
  }
  // ────────────────────────────────────────────────────────────────────────────

  // 1. Check for an explicitly scheduled active session first
  const session = await SatshrutSession.findOne({
    where: { session_date: targetDate, status: STATUS_ACTIVE }
  });

  const config = await getOrCreateConfig();

  // 2. If no explicit session is scheduled, check for Monday Bhakti virtual session
  if (!session) {
    const targetD = new Date(targetDate + 'T12:00:00Z');
    const jsDay = targetD.getUTCDay();
    const noSessionDays = config.no_session_days || [1, 4];

    // Only serve virtual Bhakti if Monday (1) is configured as a no-session day
    if (jsDay === 1 && noSessionDays.includes(1)) {
      const bhaktiVideos = config.bhakti_videos;

      if (Array.isArray(bhaktiVideos) && bhaktiVideos.length > 0) {
        // Sequential 4-video queue shifted by manual overrides (Anchor: 2026-08-03 is Monday, Week 1)
        const anchorTime = Date.UTC(2026, 7, 3, 12, 0, 0);
        const targetTime = targetD.getTime();
        const totalMondays = Math.floor((targetTime - anchorTime) / (7 * 24 * 3600 * 1000));

        let overriddenCount = 0;
        if (totalMondays > 0) {
          overriddenCount = await SatshrutSession.count({
            where: {
              session_date: {
                [Op.gte]: '2026-08-03',
                [Op.lt]: targetDate
              },
              status: STATUS_ACTIVE,
              [Op.and]: Sequelize.where(
                Sequelize.fn('WEEKDAY', Sequelize.col('session_date')),
                0
              )
            }
          });
        }

        const actualBhaktiPlayed = totalMondays - overriddenCount;
        const offset = config.bhakti_offset || 0;
        const videoIndex = (((actualBhaktiPlayed + offset) % 4) + 4) % 4; // 0–3
        const bhaktiVideo = bhaktiVideos[videoIndex];

        if (bhaktiVideo && bhaktiVideo.youtube_id) {
          const vidDur = (bhaktiVideo.end_seconds && bhaktiVideo.start_seconds !== undefined && bhaktiVideo.end_seconds > bhaktiVideo.start_seconds)
            ? (bhaktiVideo.end_seconds - bhaktiVideo.start_seconds)
            : 0;

          return res.status(200).json({
            success: true,
            data: {
              session_date: targetDate,
              session_type: 'bhakti',
              youtube_video_id: bhaktiVideo.youtube_id,
              youtube_url: bhaktiVideo.youtube_url,
              video_start_seconds: bhaktiVideo.start_seconds || 0,
              video_end_seconds: bhaktiVideo.end_seconds || 0,
              video_duration_seconds: vidDur,
              video1_duration_seconds: vidDur,
              video2_duration_seconds: 0,
              playback_speed: 1.0,
              video2_playback_speed: null,
              notes: `Bhakti — Week ${videoIndex + 1}`,
              week_index: videoIndex,
              week_number: videoIndex + 1
            }
          });
        }
      }
    }

    return res.status(200).json({
      success: true,
      data: null,
      config: config.toJSON(),
      message: 'No session scheduled for this date'
    });
  }

  // Per-session audio overrides global config audio IDs
  const audio1YoutubeId = session.audio1_youtube_id || config.default_audio1_youtube_id;
  const audio2YoutubeId = session.audio2_youtube_id || config.default_audio2_youtube_id;

  const v1Dur = session.video_end_seconds - session.video_start_seconds;
  const v2Dur = (session.video2_end_seconds && session.video2_start_seconds && session.video2_end_seconds > session.video2_start_seconds)
    ? (session.video2_end_seconds - session.video2_start_seconds)
    : 0;

  const speed1 = Number(session.playback_speed || 1.0);
  const speed2 = Number(session.video2_playback_speed || 1.0);
  const effectiveSecs = computeEffectiveSecs(v1Dur, speed1, v2Dur, speed2);

  return res.status(200).json({
    success: true,
    data: {
      ...session.toJSON(),
      // Resolved audio details (merged)
      audio1_youtube_id: audio1YoutubeId,
      audio2_youtube_id: audio2YoutubeId,
      // Convenience display fields
      start_time_display: secondsToHMS(session.video_start_seconds),
      end_time_display: secondsToHMS(session.video_end_seconds),
      start2_time_display: session.video2_start_seconds !== null ? secondsToHMS(session.video2_start_seconds) : null,
      end2_time_display: session.video2_end_seconds !== null ? secondsToHMS(session.video2_end_seconds) : null,
      video1_duration_seconds: v1Dur,
      video2_duration_seconds: v2Dur,
      video_duration_seconds: v1Dur + v2Dur,
      effective_duration_seconds: effectiveSecs,
      duration_minutes: Math.max(1, Math.round((v1Dur + v2Dur) / 60)),
      effective_duration_minutes: Math.max(1, Math.round(effectiveSecs / 60))
    }
  });
};

/**
 * POST /api/v1/admin/satshrut/session/move
 * Move or swap a single session from source_date to target_date.
 * Body: { source_date, target_date, mode: 'move' | 'swap' }
 */
export const moveSession = async (req, res) => {
  const { source_date, target_date, mode = 'move', overwrite = false } = req.body;

  if (!source_date || !target_date) {
    throw new ApiError(400, 'source_date and target_date are required');
  }

  if (source_date === target_date) {
    throw new ApiError(400, 'Source and target dates must be different');
  }

  if (!['move', 'swap'].includes(mode)) {
    throw new ApiError(400, "mode must be 'move' or 'swap'");
  }

  const sourceSession = await SatshrutSession.findOne({ where: { session_date: source_date } });
  if (!sourceSession) {
    throw new ApiError(404, `No session found for date ${source_date}`);
  }

  const targetSession = await SatshrutSession.findOne({ where: { session_date: target_date } });

  if (mode === 'move' && targetSession && !overwrite) {
    throw new ApiError(409, `A session already exists on target date ${target_date}. Please confirm overwrite or select Swap mode.`);
  }

  const t = await SatshrutSession.sequelize.transaction();
  try {
    if (mode === 'swap') {
      if (targetSession) {
        // Use a temporary date to prevent unique key collision
        await sourceSession.update({ session_date: '1970-01-01' }, { transaction: t });
        await targetSession.update({ session_date: source_date }, { transaction: t });
        await sourceSession.update({ session_date: target_date }, { transaction: t });
      } else {
        await sourceSession.update({ session_date: target_date }, { transaction: t });
      }
    } else {
      // mode === 'move' (overwrite target if exists, clear source)
      if (targetSession) {
        await targetSession.destroy({ transaction: t });
      }
      await sourceSession.update({ session_date: target_date }, { transaction: t });
    }

    await t.commit();
    return res.status(200).json({
      success: true,
      message: `Session ${mode === 'swap' ? 'swapped' : 'moved'} successfully from ${source_date} to ${target_date}`,
      overwritten: mode === 'move' && Boolean(targetSession)
    });
  } catch (err) {
    await t.rollback();
    throw err;
  }
};

/**
 * POST /api/v1/admin/satshrut/session/shift
 * Shift all scheduled sessions on or after from_date forward or backward by 1 valid session day.
 * Automatically skips Mon, Thu, and Utsavs.
 * Body: { from_date, direction: 'forward' | 'backward' }
 */
export const shiftSessions = async (req, res) => {
  const { from_date, direction = 'forward' } = req.body;

  if (!from_date) {
    throw new ApiError(400, 'from_date is required');
  }

  if (!['forward', 'backward'].includes(direction)) {
    throw new ApiError(400, "direction must be 'forward' or 'backward'");
  }

  // Get all sessions starting on or after from_date
  const sessions = await SatshrutSession.findAll({
    where: {
      session_date: { [Op.gte]: from_date }
    },
    order: [['session_date', 'ASC']]
  });

  if (!sessions.length) {
    return res.status(200).json({
      success: true,
      message: `No sessions found on or after ${from_date} to shift.`,
      shifted_count: 0
    });
  }

  const config = await getOrCreateConfig();
  const noSessionDays = config.no_session_days || [1, 4];
  const utsavs = await UtsavDb.findAll({
    attributes: ['start_date', 'end_date']
  }).catch(() => []);

  // Compute new target dates for each session
  const shiftMap = []; // [{ session, oldDate, newDate }]

  for (const s of sessions) {
    const oldDate = s.session_date;
    const newDate = direction === 'forward'
      ? getNextValidSessionDate(oldDate, noSessionDays, utsavs)
      : getPrevValidSessionDate(oldDate, noSessionDays, utsavs);
    shiftMap.push({ session: s, oldDate, newDate });
  }

  // Check if backward shift collides with an existing session prior to from_date
  if (direction === 'backward') {
    const firstTargetDate = shiftMap[0].newDate;
    const existingCollision = await SatshrutSession.findOne({
      where: {
        session_date: firstTargetDate,
        id: { [Op.notIn]: sessions.map(s => s.id) }
      }
    });
    if (existingCollision) {
      throw new ApiError(400, `Cannot shift backward: Date ${firstTargetDate} already has an existing scheduled session.`);
    }
  }

  // Execute in transaction: first park all in temp dates to prevent unique key conflict, then assign final dates
  const t = await SatshrutSession.sequelize.transaction();
  try {
    // Step 1: Assign temporary placeholder dates (e.g. 1970-01-01, 1970-01-02, ...)
    for (let i = 0; i < shiftMap.length; i++) {
      const tempDate = addDays('1970-01-01', i);
      await shiftMap[i].session.update({ session_date: tempDate }, { transaction: t });
    }

    // Step 2: Assign final calculated target dates
    for (const item of shiftMap) {
      await item.session.update({ session_date: item.newDate }, { transaction: t });
    }

    await t.commit();
    return res.status(200).json({
      success: true,
      message: `Shifted ${shiftMap.length} session(s) ${direction} successfully.`,
      shifted_count: shiftMap.length
    });
  } catch (err) {
    await t.rollback();
    throw err;
  }
};
