const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

const CONFIG_FILE = path.join(__dirname, 'calendar.local.json');
const URL_PATTERN = /^https:\/\/calendar\.google\.com\/calendar\/ical\/[^\s"'<>]+\.ics$/i;
const PUBLIC_PATTERN = /\/ical\/[^/]+\/public\/basic\.ics/i;
const LOCAL_PATTERN = /^http:\/\/127\.0\.0\.1:\d+\/[^\s"'<>]*$/i;
const CACHE_MS = 5 * 60 * 1000;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 15000;
const DAY_MS = 86400000;
const LINK_PATTERN = /https:\/\/(?:meet\.google\.com|[a-z0-9-]+\.zoom\.us|zoom\.us|teams\.microsoft\.com|teams\.live\.com)\/[^\s"'<>\\]+/i;
const DAYS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const WEEKDAY_NAMES = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

const DEFAULT_MARKERS = [
  {
    id: 'plantao',
    label: 'Plantão',
    match: ['plantao'],
    note: 'Hoje é dia de plantão.',
  },
];

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return fallback;
  }
};

const normalize = (text) => String(text || '')
  .normalize('NFD')
  .replace(/[̀-ͯ]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const unfold = (text) => text.replace(/\r?\n[ \t]/g, '');

const unescapeText = (value) => value
  .replace(/\\n/gi, ' ')
  .replace(/\\,/g, ',')
  .replace(/\\;/g, ';')
  .replace(/\\\\/g, '\\');

const parseLine = (line) => {
  let inQuotes = false;
  let colon = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    if (ch === ':' && !inQuotes) {
      colon = i;
      break;
    }
  }
  if (colon < 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const parts = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < head.length; i += 1) {
    const ch = head[i];
    if (ch === '"') quoted = !quoted;
    if (ch === ';' && !quoted) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  const params = {};
  parts.slice(1).forEach((part) => {
    const eq = part.indexOf('=');
    if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).replace(/^"|"$/g, '');
  });
  return { name: parts[0].toUpperCase(), params, value };
};

const tzOffset = (ms, tz) => {
  try {
    const parts = {};
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms)).forEach((part) => { parts[part.type] = part.value; });
    const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    return asUtc - Math.floor(ms / 1000) * 1000;
  } catch (error) {
    return null;
  }
};

const wallToMs = (wall, tz) => {
  const local = () => new Date(wall.y, wall.m - 1, wall.d, wall.h, wall.mi, wall.s).getTime();
  if (!tz) return local();
  const guess = Date.UTC(wall.y, wall.m - 1, wall.d, wall.h, wall.mi, wall.s);
  const first = tzOffset(guess, tz);
  if (first === null) return local();
  let ms = guess - first;
  const second = tzOffset(ms, tz);
  if (second !== null && second !== first) ms = guess - second;
  return ms;
};

const parseDate = (value, params) => {
  const v = String(value || '').trim();
  let m = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) {
    const wall = { y: +m[1], m: +m[2], d: +m[3], h: 0, mi: 0, s: 0 };
    return { allDay: true, wall, tz: '', ms: new Date(wall.y, wall.m - 1, wall.d).getTime() };
  }
  m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  const wall = { y: +m[1], m: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +m[6] };
  if (m[7]) return { allDay: false, wall, tz: 'UTC', ms: Date.UTC(wall.y, wall.m - 1, wall.d, wall.h, wall.mi, wall.s) };
  const tz = params.TZID || '';
  return { allDay: false, wall, tz, ms: wallToMs(wall, tz) };
};

const parseDuration = (value) => {
  const m = String(value || '').match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  const total = (+m[2] || 0) * 7 * DAY_MS + (+m[3] || 0) * DAY_MS + (+m[4] || 0) * 3600000 + (+m[5] || 0) * 60000 + (+m[6] || 0) * 1000;
  return sign * total;
};

const parseEvents = (text) => {
  const lines = unfold(text).split(/\r?\n/);
  const events = [];
  let owner = '';
  let current = null;
  lines.forEach((raw) => {
    const line = parseLine(raw);
    if (!line) return;
    if (line.name === 'X-WR-CALNAME' && !current) owner = line.value.trim().toLowerCase();
    if (line.name === 'BEGIN' && line.value === 'VEVENT') {
      current = { props: {}, exdates: [], attendees: [] };
      return;
    }
    if (line.name === 'END' && line.value === 'VEVENT') {
      if (current) events.push(current);
      current = null;
      return;
    }
    if (!current) return;
    if (line.name === 'EXDATE') {
      line.value.split(',').forEach((item) => current.exdates.push(parseDate(item, line.params)));
      return;
    }
    if (line.name === 'ATTENDEE') {
      current.attendees.push({ email: line.value.replace(/^mailto:/i, '').toLowerCase(), partstat: (line.params.PARTSTAT || '').toUpperCase() });
      return;
    }
    if (!current.props[line.name]) current.props[line.name] = line;
  });
  return { events, owner };
};

const parseRule = (value) => {
  const rule = {};
  String(value || '').split(';').forEach((part) => {
    const eq = part.indexOf('=');
    if (eq > 0) rule[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1);
  });
  return rule;
};

const byDayList = (raw) => String(raw || '').split(',').filter(Boolean).map((item) => {
  const m = item.match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
  return m ? { n: m[1] ? parseInt(m[1], 10) : 0, day: DAYS[m[2]] } : null;
}).filter(Boolean);

const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

const monthlyDayMatch = (y, m, d, weekday, rule, startDay) => {
  if (rule.BYMONTHDAY) {
    const total = daysInMonth(y, m);
    return rule.BYMONTHDAY.split(',').some((item) => {
      const n = parseInt(item, 10);
      return n > 0 ? n === d : total + n + 1 === d;
    });
  }
  if (rule.BYDAY) {
    const total = daysInMonth(y, m);
    return byDayList(rule.BYDAY).some((item) => {
      if (item.day !== weekday) return false;
      if (!item.n) return true;
      if (item.n > 0) return Math.ceil(d / 7) === item.n;
      return Math.ceil((total - d + 1) / 7) === -item.n;
    });
  }
  return d === startDay;
};

const ruleMatchesDay = (rule, startWall, dayMs) => {
  const startMs = Date.UTC(startWall.y, startWall.m - 1, startWall.d);
  const date = new Date(dayMs);
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + 1;
  const d = date.getUTCDate();
  const weekday = date.getUTCDay();
  const interval = Math.max(1, parseInt(rule.INTERVAL || '1', 10) || 1);
  const since = Math.round((dayMs - startMs) / DAY_MS);
  const freq = rule.FREQ;
  if (freq === 'DAILY') {
    if (since % interval) return false;
    return !rule.BYDAY || byDayList(rule.BYDAY).some((item) => item.day === weekday);
  }
  if (freq === 'WEEKLY') {
    const wkst = DAYS[rule.WKST] !== undefined ? DAYS[rule.WKST] : 1;
    const startWeekday = new Date(startMs).getUTCDay();
    const offset = (startWeekday - wkst + 7) % 7;
    const weekIdx = Math.floor((since + offset) / 7);
    if (weekIdx % interval) return false;
    const days = rule.BYDAY ? byDayList(rule.BYDAY).map((item) => item.day) : [startWeekday];
    return days.includes(weekday);
  }
  if (freq === 'MONTHLY') {
    const months = (y - startWall.y) * 12 + (m - startWall.m);
    if (months < 0 || months % interval) return false;
    return monthlyDayMatch(y, m, d, weekday, rule, startWall.d);
  }
  if (freq === 'YEARLY') {
    if ((y - startWall.y) % interval) return false;
    const month = rule.BYMONTH ? parseInt(rule.BYMONTH, 10) : startWall.m;
    if (month !== m) return false;
    if (rule.BYMONTHDAY) return rule.BYMONTHDAY.split(',').some((item) => parseInt(item, 10) === d);
    return d === startWall.d;
  }
  return false;
};

const expandRecurring = (event, from, to) => {
  const rule = parseRule(event.props.RRULE.value);
  const start = event.start;
  const duration = event.end - event.start.ms;
  const startDay = Date.UTC(start.wall.y, start.wall.m - 1, start.wall.d);
  const lastDay = Math.floor(to / DAY_MS) * DAY_MS + 2 * DAY_MS;
  const limit = rule.COUNT ? parseInt(rule.COUNT, 10) : Infinity;
  const until = rule.UNTIL ? parseDate(rule.UNTIL, {}) : null;
  const out = [];
  let count = 0;
  for (let dayMs = startDay; dayMs <= lastDay; dayMs += DAY_MS) {
    if (!ruleMatchesDay(rule, start.wall, dayMs)) continue;
    const date = new Date(dayMs);
    const wall = { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate(), h: start.wall.h, mi: start.wall.mi, s: start.wall.s };
    const ms = start.allDay ? new Date(wall.y, wall.m - 1, wall.d).getTime() : wallToMs(wall, start.tz === 'UTC' ? 'UTC' : start.tz);
    if (until && ms > until.ms + (until.allDay ? DAY_MS : 0)) break;
    count += 1;
    if (count > limit) break;
    if (ms + Math.max(duration, 0) >= from - DAY_MS && ms < to + DAY_MS) out.push(ms);
  }
  return out;
};

const overlaps = (start, end, from, to) => start < to && (end > from || (end <= start && start >= from));

const normalizeEvent = (event) => {
  const { props } = event;
  const start = props.DTSTART ? parseDate(props.DTSTART.value, props.DTSTART.params) : null;
  if (!start) return null;
  let end;
  if (props.DTEND) {
    const parsed = parseDate(props.DTEND.value, props.DTEND.params);
    end = parsed ? parsed.ms : start.ms;
  } else if (props.DURATION) {
    end = start.ms + parseDuration(props.DURATION.value);
  } else {
    end = start.allDay ? start.ms + DAY_MS : start.ms;
  }
  return { ...event, start, end };
};

const textOf = (event, name) => (event.props[name] ? unescapeText(event.props[name].value).trim() : '');

const linkOf = (event) => {
  const conference = event.props['X-GOOGLE-CONFERENCE'];
  if (conference && LINK_PATTERN.test(conference.value)) return conference.value.match(LINK_PATTERN)[0];
  const haystack = `${textOf(event, 'LOCATION')} ${event.props.DESCRIPTION ? event.props.DESCRIPTION.value : ''} ${textOf(event, 'URL')}`;
  const found = haystack.replace(/\\n/gi, ' ').match(LINK_PATTERN);
  return found ? found[0] : '';
};

const eventsForRange = (text, from, to) => {
  const parsed = parseEvents(text);
  const normalized = parsed.events.map(normalizeEvent).filter(Boolean);
  const overrides = new Map();
  normalized.forEach((event) => {
    if (!event.props['RECURRENCE-ID']) return;
    const id = parseDate(event.props['RECURRENCE-ID'].value, event.props['RECURRENCE-ID'].params);
    if (id) overrides.set(`${textOf(event, 'UID')}|${id.allDay ? id.wall.y * 10000 + id.wall.m * 100 + id.wall.d : id.ms}`, true);
  });
  const result = [];
  const push = (event, startMs, endMs) => {
    if (textOf(event, 'STATUS').toUpperCase() === 'CANCELLED') return;
    const declined = event.attendees.some((a) => a.email === parsed.owner && a.partstat === 'DECLINED');
    if (declined) return;
    if (!overlaps(startMs, endMs, from, to)) return;
    result.push({
      id: `${textOf(event, 'UID')}|${startMs}`,
      title: textOf(event, 'SUMMARY') || '(sem título)',
      start: startMs,
      end: endMs,
      allDay: event.start.allDay,
      location: textOf(event, 'LOCATION').replace(LINK_PATTERN, '').trim().slice(0, 120),
      link: linkOf(event),
    });
  };
  normalized.forEach((event) => {
    const duration = event.end - event.start.ms;
    if (event.props['RECURRENCE-ID'] || !event.props.RRULE) {
      push(event, event.start.ms, event.start.ms + duration);
      return;
    }
    const excluded = new Set(event.exdates.filter(Boolean).map((d) => (d.allDay ? d.wall.y * 10000 + d.wall.m * 100 + d.wall.d : d.ms)));
    expandRecurring({ ...event, start: event.start, end: event.start.ms + duration }, from, to).forEach((ms) => {
      const key = event.start.allDay ? new Date(ms).getFullYear() * 10000 + (new Date(ms).getMonth() + 1) * 100 + new Date(ms).getDate() : ms;
      if (excluded.has(key)) return;
      if (overrides.has(`${textOf(event, 'UID')}|${key}`)) return;
      push(event, ms, ms + duration);
    });
  });
  return result.sort((a, b) => (a.allDay === b.allDay ? a.start - b.start : a.allDay ? -1 : 1));
};

const fetchText = (url, redirects) => new Promise((resolve, reject) => {
  const client = url.startsWith('https:') ? https : http;
  const req = client.get(url, { timeout: FETCH_TIMEOUT_MS, headers: { 'User-Agent': 'meu-escritorio/1.0' } }, (res) => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      if (redirects >= MAX_REDIRECTS) {
        reject(new Error('redirecionamentos demais'));
        return;
      }
      const next = new URL(res.headers.location, url).toString();
      if (!next.startsWith('https://')) {
        reject(new Error('redirecionamento inseguro'));
        return;
      }
      fetchText(next, redirects + 1).then(resolve, reject);
      return;
    }
    if (res.statusCode !== 200) {
      res.resume();
      reject(new Error(`o Google respondeu ${res.statusCode}`));
      return;
    }
    let size = 0;
    const chunks = [];
    res.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BYTES) {
        req.destroy(new Error('agenda grande demais'));
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
  req.on('timeout', () => req.destroy(new Error('tempo esgotado')));
  req.on('error', reject);
});

const pad2 = (n) => (n < 10 ? `0${n}` : String(n));
const hhmm = (ms) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

const createCalendar = ({ broadcast }) => {
  let cache = { at: 0, text: '', error: '', dayKey: '' };
  let inflight = null;

  const config = () => {
    const stored = readJson(CONFIG_FILE, {});
    return {
      url: typeof stored.url === 'string' ? stored.url : '',
      contextEnabled: stored.contextEnabled !== false,
      shareTitles: stored.shareTitles === true,
      markers: Array.isArray(stored.markers) && stored.markers.length ? stored.markers : DEFAULT_MARKERS,
    };
  };

  const saveConfig = (patch) => {
    const current = readJson(CONFIG_FILE, {});
    const next = { ...current };
    if (typeof patch.url === 'string') {
      const url = patch.url.trim();
      if (PUBLIC_PATTERN.test(url)) {
        return { ok: false, error: 'Esse é o endereço público, que só funciona se a agenda for pública. Use o "Endereço secreto no formato iCal": ele tem "private-" e uma sequência longa no meio.' };
      }
      if (url && !URL_PATTERN.test(url) && !(process.env.OFFICE_ALLOW_LOCAL_ICS === '1' && LOCAL_PATTERN.test(url))) {
        return { ok: false, error: 'Cole o endereço secreto em formato iCal (começa com https://calendar.google.com/calendar/ical/ e termina em .ics).' };
      }
      next.url = url;
      cache = { at: 0, text: '', error: '', dayKey: '' };
    }
    if (typeof patch.contextEnabled === 'boolean') next.contextEnabled = patch.contextEnabled;
    if (typeof patch.shareTitles === 'boolean') next.shareTitles = patch.shareTitles;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2));
    return { ok: true };
  };

  const load = (force) => {
    const cfg = config();
    if (!cfg.url) return Promise.resolve();
    if (!force && cache.text && Date.now() - cache.at < CACHE_MS) return Promise.resolve();
    if (inflight) return inflight;
    inflight = fetchText(cfg.url, 0)
      .then((text) => {
        cache = { at: Date.now(), text, error: '' };
      })
      .catch((error) => {
        cache = { at: Date.now(), text: cache.text, error: error.message };
      })
      .then(() => {
        inflight = null;
      });
    return inflight;
  };

  const today = async (force) => {
    const cfg = config();
    if (!cfg.url) return { connected: false, events: [], markers: [], context: { contextEnabled: cfg.contextEnabled, shareTitles: cfg.shareTitles } };
    await load(force);
    const now = new Date();
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const to = from + DAY_MS;
    let events = [];
    let error = cache.error;
    if (cache.text) {
      try {
        events = eventsForRange(cache.text, from, to);
      } catch (parseError) {
        error = 'não consegui ler a agenda';
      }
    }
    const markers = cfg.markers.filter((marker) => events.some((event) => {
      const title = normalize(event.title);
      return (marker.match || []).some((term) => title.includes(normalize(term)));
    })).map((marker) => ({ id: marker.id, label: marker.label }));
    return {
      connected: true,
      fetchedAt: cache.at,
      hasData: !!cache.text,
      urlKind: PUBLIC_PATTERN.test(cfg.url) ? 'public' : 'secret',
      error,
      weekday: WEEKDAY_NAMES[now.getDay()],
      date: `${pad2(now.getDate())}/${pad2(now.getMonth() + 1)}`,
      events,
      markers,
      context: { contextEnabled: cfg.contextEnabled, shareTitles: cfg.shareTitles },
    };
  };

  const contextText = async () => {
    const cfg = config();
    if (!cfg.url || !cfg.contextEnabled) return '';
    const data = await today(false);
    if (!data.connected || (!data.events.length && !data.markers.length)) return '';
    const lines = [`Contexto da agenda de hoje (${data.weekday}, ${data.date}), vindo do Google Agenda:`];
    cfg.markers.filter((marker) => data.markers.some((m) => m.id === marker.id)).forEach((marker) => {
      lines.push(marker.note || `Hoje a Clara está de ${String(marker.label).toLowerCase()}.`);
    });
    const meetings = data.events.filter((event) => !event.allDay);
    if (meetings.length) {
      const first = meetings[0];
      const last = meetings[meetings.length - 1];
      lines.push(`Reuniões hoje: ${meetings.length}, entre ${hhmm(first.start)} e ${hhmm(Math.max(last.end, last.start))}.`);
      if (cfg.shareTitles) meetings.forEach((event) => lines.push(`- ${hhmm(event.start)} a ${hhmm(event.end)}: ${event.title}`));
    }
    return lines.join('\n');
  };

  const refreshAndBroadcast = async (force) => {
    const data = await today(force);
    broadcast({ type: 'agenda', agenda: data });
    return data;
  };

  setInterval(() => {
    if (config().url) refreshAndBroadcast(false).catch(() => {});
  }, CACHE_MS);

  return { today, config, saveConfig, contextText, refreshAndBroadcast };
};

module.exports = { createCalendar, eventsForRange, normalize };
