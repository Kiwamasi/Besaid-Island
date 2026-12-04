// Letterboxd posts: the Discord bot (the same one as netlify/lib/wattnick.mjs) posts each
// new film review from a Letterboxd account's public RSS feed to a Discord channel, with
// the rating and the poster as the thumbnail.
//
// The scheduled job (netlify/functions/wattnick.mjs) calls runLetterboxd every minute,
// but the feed is only fetched every CHECK_MS. The first check after turning it on (or
// changing the username) only notes what's already in the feed, so old reviews aren't
// all posted at once; "Post newest now" on the panel posts one straight away to try it.
// Every entry posted is kept for good in LOG_KEY and claimed there before it's sent, so
// nothing is ever posted twice, even by a check and the button at the same moment.
// The bot needs View Channel, Send Messages and Embed Links in the channel (the invite
// link asks for them).
//
// Kept in the site-stats store, set from the profile's admin panel (only the admin's):
//   SETTINGS_KEY  { enabled, username, channelId, includeWatches }. includeWatches also
//                 posts films logged in the diary without a review.
//   STATUS_KEY    { checkedAt, seededAt, feedUser, seen: [guid], lastError: { at, message } | null }
//                 seen is the feed entries already looked at (posted or not), so each
//                 check only considers new ones.
//   LOG_KEY       [{ guid, at, title, url, rating }], newest first, never trimmed: every
//                 entry posted (one diary entry each, so a rewatch with a new review is
//                 its own entry). A few hundred bytes each.

import { recordCall } from './debug-log.mjs';
import { discord, discordConfigured } from './wattnick.mjs';

const SETTINGS_KEY = 'letterboxd-settings';
const STATUS_KEY = 'letterboxd-status';
const LOG_KEY = 'letterboxd-log';
// The newest log entries the panel is sent.
const LOG_SHOWN = 100;
const CHECK_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10000;
// The feed holds about 50 entries, so this many remembered covers it with room to spare.
const MAX_SEEN = 200;
// At most this many posts a check, so a burst of logging doesn't flood the channel;
// the rest go at the next check.
const MAX_POSTS_PER_CHECK = 3;
const MAX_REVIEW = 700;
// Letterboxd's green.
const EMBED_COLOR = 0x00e054;
// An entry published this long before the first check still counts as new, as the
// feed can be a little late.
const SEED_GRACE_MS = 60 * 60 * 1000;
const SNOWFLAKE = /^\d{17,20}$/;
const USERNAME = /^[A-Za-z0-9_]{1,30}$/;
const DEFAULT_SETTINGS = { enabled: false, username: '', channelId: '', includeWatches: false };

// ---------- The feed ----------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

// One tag's text inside an item, CDATA or not; '' if it isn't there.
function tag(item, name) {
  const match = item.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  if (!match) return '';
  const cdata = match[1].match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return cdata ? cdata[1] : decode(match[1]);
}

// The description is HTML: the poster, then the review's paragraphs (or "Watched on …"
// for a diary entry without one), with a note first if Letterboxd marked spoilers.
function readDescription(html) {
  const poster = html.match(/<img[^>]+src="([^"]+)"/)?.[1] || null;
  const spoilers = /This review may contain spoilers/i.test(html);
  const text = decode(html
    .replace(/<p>\s*<img[^>]*>\s*<\/p>/gi, '')
    .replace(/<p>\s*<em>\s*This review may contain spoilers\.?\s*<\/em>\s*<\/p>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*/g, '\n\n')
    .trim();
  return { poster: poster && decode(poster), spoilers, text };
}

// The feed's entries, newest first, as { guid, kind, url, title, year, rating, liked,
// rewatch, watched, publishedAt, creator, poster, spoilers, review }. kind is 'review',
// 'watch' (logged without a review) or 'list'.
function parseFeed(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, item]) => {
    const guid = tag(item, 'guid').trim();
    const kind = guid.match(/^letterboxd-(review|watch|list)-/)?.[1] || 'other';
    const { poster, spoilers, text } = readDescription(tag(item, 'description'));
    const rating = Number(tag(item, 'letterboxd:memberRating'));
    return {
      guid,
      kind,
      url: tag(item, 'link').trim(),
      title: tag(item, 'letterboxd:filmTitle').trim() || tag(item, 'title').trim(),
      year: tag(item, 'letterboxd:filmYear').trim(),
      rating: rating > 0 ? rating : null,
      liked: tag(item, 'letterboxd:memberLike').trim() === 'Yes',
      rewatch: tag(item, 'letterboxd:rewatch').trim() === 'Yes',
      watched: tag(item, 'letterboxd:watchedDate').trim(),
      publishedAt: Date.parse(tag(item, 'pubDate')) || null,
      creator: tag(item, 'dc:creator').trim(),
      poster,
      spoilers,
      review: kind === 'review' ? text : ''
    };
  });
}

const feedUrl = username => `https://letterboxd.com/${encodeURIComponent(username)}/rss/`;

async function readFeed(username) {
  const url = feedUrl(username);
  recordCall(`Letterboxd GET /${username}/rss/`);
  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; BesaidIsland/1.0; +https://kiwamasi.github.io/Besaid-Island/)',
      Accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.8'
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (response.status === 404) throw new Error(`Letterboxd has no member called "${username}"`);
  if (!response.ok) throw new Error(`Letterboxd answered HTTP ${response.status} for the feed`);
  return parseFeed(await response.text());
}

// ---------- The Discord post ----------

// "★★★★½" from 4.5.
function stars(rating) {
  return '★'.repeat(Math.floor(rating)) + (rating % 1 ? '½' : '');
}

// Review text as plain text in Discord, so a "*" or "|" in it doesn't turn into
// formatting (or end the spoiler tags early).
const escapeMarkdown = text => text.replace(/([\\*_~`|>#[\]])/g, '\\$1');

const watchedFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function embedFor(entry, username) {
  const line = [
    entry.rating ? stars(entry.rating) : null,
    entry.liked ? '♥' : null,
    entry.rewatch ? 'Rewatch' : null
  ].filter(Boolean).join(' · ');
  let review = entry.review;
  if (review.length > MAX_REVIEW) review = `${review.slice(0, MAX_REVIEW).replace(/\s+\S*$/, '')}…`;
  review = review && escapeMarkdown(review);
  if (review && entry.spoilers) review = `*Contains spoilers*\n||${review}||`;
  const description = [line, review, review.endsWith('…') ? `[Read the full review](${entry.url})` : null].filter(Boolean).join('\n\n');
  const watched = Date.parse(entry.watched);
  const name = entry.creator || username;
  return {
    color: EMBED_COLOR,
    author: { name: `${name} ${entry.kind === 'review' ? 'reviewed' : 'watched'}`, url: `https://letterboxd.com/${username}/` },
    title: entry.year ? `${entry.title} (${entry.year})` : entry.title,
    url: entry.url,
    ...(description ? { description } : {}),
    ...(entry.poster ? { thumbnail: { url: entry.poster } } : {}),
    footer: { text: Number.isFinite(watched) ? `Letterboxd · Watched ${watchedFormat.format(watched)}` : 'Letterboxd' },
    ...(entry.publishedAt ? { timestamp: new Date(entry.publishedAt).toISOString() } : {})
  };
}

// The message sent to Discord, exactly; the panel's preview shows this same object.
function messageFor(settings, entry) {
  return { embeds: [embedFor(entry, settings.username)], allowed_mentions: { parse: [] } };
}

const postable = (settings, entry) => entry.guid && (entry.kind === 'review' || (settings.includeWatches && entry.kind === 'watch'));

function markSeen(status, guid) {
  status.seen = [guid, ...(status.seen || []).filter(each => each !== guid)].slice(0, MAX_SEEN);
}

// ---------- The posted log ----------

async function readLog(store) {
  const log = await store.get(LOG_KEY, { type: 'json' });
  return Array.isArray(log) ? log : [];
}

// Changes the log only over the version read, so a check and the panel's button writing
// at the same moment can't undo each other. change returns the new list, or null to
// leave it as it is (answered false).
async function changeLog(store, change) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await store.getWithMetadata(LOG_KEY, { type: 'json' });
    const list = change(Array.isArray(existing?.data) ? existing.data : []);
    if (!list) return false;
    const result = existing
      ? await store.setJSON(LOG_KEY, list, { onlyIfMatch: existing.etag })
      : await store.setJSON(LOG_KEY, list, { onlyIfNew: true });
    if (result.modified) return true;
  }
  throw new Error('Could not save the posted log: try again');
}

// Writes the entry into the log before it's posted: false if it's there already (posted
// before, or being posted right now). Taken out again if Discord refuses it, so it's
// tried again; if the function stops between the two, it's left unposted, never doubled.
function claim(store, entry, now) {
  return changeLog(store, list => (list.some(each => each.guid === entry.guid) ? null : [
    { guid: entry.guid, at: now, title: entry.year ? `${entry.title} (${entry.year})` : entry.title, url: entry.url, rating: entry.rating },
    ...list
  ]));
}

function release(store, guid) {
  return changeLog(store, list => list.filter(each => each.guid !== guid));
}

// Claims, then posts. False if it was already posted; throws Discord's refusal.
async function postOnce(store, settings, entry, now) {
  if (!(await claim(store, entry, now))) return false;
  try {
    await discord('POST', `/channels/${settings.channelId}/messages`, messageFor(settings, entry));
  } catch (error) {
    await release(store, entry.guid).catch(() => {});
    throw error;
  }
  return true;
}

// ---------- Settings and status ----------

async function readSettings(store) {
  return { ...DEFAULT_SETTINGS, ...((await store.get(SETTINGS_KEY, { type: 'json' })) || {}) };
}

// Checks settings sent from the profile panel; throws a message for the page if wrong.
function cleanSettings(input, current) {
  const settings = { ...current };
  for (const name of ['enabled', 'includeWatches']) {
    if (input[name] === undefined) continue;
    if (typeof input[name] !== 'boolean') throw new Error('Invalid on/off setting');
    settings[name] = input[name];
  }
  if (input.username !== undefined) {
    const username = typeof input.username === 'string' ? input.username.trim().replace(/^@/, '') : '';
    if (username && !USERNAME.test(username)) throw new Error('A Letterboxd username is letters, numbers and underscores');
    settings.username = username;
  }
  if (input.channelId !== undefined) {
    const channelId = typeof input.channelId === 'string' ? input.channelId.trim() : '';
    if (channelId && !SNOWFLAKE.test(channelId)) throw new Error('A Discord channel ID is 17 to 20 digits');
    settings.channelId = channelId;
  }
  if (settings.enabled && (!settings.username || !settings.channelId)) {
    throw new Error('Add your Letterboxd username and a channel ID before turning the posts on');
  }
  return settings;
}

// For the panel: settings, status (without the entries already seen) and the newest of
// the posted log, with how many there are in all.
export async function readLetterboxdPanel(store) {
  if (!discordConfigured()) return { configured: false };
  const [settings, status, log] = await Promise.all([readSettings(store), store.get(STATUS_KEY, { type: 'json' }), readLog(store)]);
  const { seen, ...shown } = status || {};
  return {
    configured: true, settings, status: status ? shown : null, checkMinutes: CHECK_MS / 60000,
    log: log.slice(0, LOG_SHOWN), logTotal: log.length
  };
}

// What the scheduled check makes of a feed entry, for it and for the panel's feed list:
// { state, reason }. state is 'posted' (in the log), 'skipped' (never posted with these
// settings), 'old' (in the feed before the first check, so noted and not posted) or
// 'new' (posted at the next check). The check posts exactly the 'new' ones, so the
// panel's list can't say something different from what happens.
function entryState(settings, status, logged, entry) {
  if (logged.has(entry.guid)) return { state: 'posted', reason: 'Posted: in the log, never posted again' };
  if (!postable(settings, entry)) {
    return {
      state: 'skipped',
      reason: entry.kind === 'list' ? 'A list, never posted'
        : entry.kind === 'watch' ? 'Logged without a review (tick "Also post films logged without a review" to post these)'
          : 'Not a film entry'
    };
  }
  if (!status.seededAt || status.feedUser !== settings.username) {
    return { state: 'old', reason: 'Already in the feed: the first check notes it and doesn\'t post it' };
  }
  if ((status.seen || []).includes(entry.guid)) return { state: 'old', reason: 'In the feed before the first check: noted, not posted' };
  if (entry.publishedAt && entry.publishedAt < status.seededAt - SEED_GRACE_MS) {
    return { state: 'old', reason: 'Published before the first check: not posted' };
  }
  return { state: 'new', reason: settings.enabled ? 'New: posted at the next check' : 'New: posted once you turn the posts on' };
}

// The panel's feed list (from the Preview button): every entry in the feed now, newest
// first, with what the bot makes of it.
export async function readLetterboxdFeed(store) {
  const settings = await readSettings(store);
  if (!settings.username) throw new Error('Save your Letterboxd username first');
  const [entries, status, log] = await Promise.all([
    readFeed(settings.username), store.get(STATUS_KEY, { type: 'json' }), readLog(store)
  ]);
  const logged = new Set(log.map(each => each.guid));
  return {
    feedUrl: feedUrl(settings.username),
    entries: entries.map(entry => ({
      guid: entry.guid,
      kind: entry.kind,
      title: entry.title,
      year: entry.year,
      rating: entry.rating,
      liked: entry.liked,
      rewatch: entry.rewatch,
      watched: entry.watched,
      publishedAt: entry.publishedAt,
      url: entry.url,
      ...entryState(settings, status || {}, logged, entry)
    }))
  };
}

// The panel's preview: the message the bot would send for that feed entry (guid), built
// by the same messageFor as the real post, with the bot's name and avatar from Discord.
// The feed is read again here rather than taking the entry from the page, so what's
// shown is built from Letterboxd's own data, as the real post is.
export async function previewLetterboxd(store, guid) {
  if (!discordConfigured()) throw new Error("The Discord bot isn't set up on Netlify");
  const settings = await readSettings(store);
  if (!settings.username) throw new Error('Save your Letterboxd username first');
  const [entries, log, me] = await Promise.all([readFeed(settings.username), readLog(store), discord('GET', '/users/@me')]);
  const logged = new Set(log.map(each => each.guid));
  const entry = guid
    ? entries.find(each => each.guid === guid)
    : entries.find(each => postable(settings, each) && !logged.has(each.guid)) || entries.find(each => postable(settings, each));
  if (!entry) throw new Error(guid ? 'That entry is no longer in the feed' : 'There are no reviews in the feed yet');
  const avatar = me.avatar
    ? `https://cdn.discordapp.com/avatars/${me.id}/${me.avatar}.${me.avatar.startsWith('a_') ? 'gif' : 'png'}?size=80`
    : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(me.id) >> 22n) % 6n)}.png`;
  return {
    film: entry.title,
    posted: logged.has(entry.guid),
    bot: { name: me.global_name || me.username, avatar },
    message: messageFor(settings, entry)
  };
}

export async function saveLetterboxdSettings(store, input) {
  const before = await readSettings(store);
  const settings = cleanSettings(input || {}, before);
  await store.setJSON(SETTINGS_KEY, settings);
  // Turned on or changed: check at the next run rather than up to CHECK_MS later.
  const status = (await store.get(STATUS_KEY, { type: 'json' })) || {};
  if (settings.enabled) await store.setJSON(STATUS_KEY, { ...status, checkedAt: null });
  return settings;
}

// The panel's "Post newest now": posts the feed's newest entry that would be posted and
// isn't in the posted log, to try the bot. Answers with its title.
export async function postNewestLetterboxd(store, now = Date.now()) {
  if (!discordConfigured()) throw new Error("The Discord bot isn't set up on Netlify");
  const settings = await readSettings(store);
  if (!settings.username || !settings.channelId) throw new Error('Save your Letterboxd username and a channel ID first');
  const [entries, log] = await Promise.all([readFeed(settings.username), readLog(store)]);
  const logged = new Set(log.map(each => each.guid));
  const candidates = entries.filter(each => postable(settings, each));
  if (!candidates.length) throw new Error(settings.includeWatches ? 'There are no films in the feed yet' : 'There are no reviews in the feed yet');
  const entry = candidates.find(each => !logged.has(each.guid));
  if (!entry) throw new Error('Everything in the feed has already been posted');
  let posted;
  try {
    posted = await postOnce(store, settings, entry, now);
  } catch (error) {
    throw new Error(`Discord refused: ${error.message}`);
  }
  if (!posted) throw new Error(`"${entry.title}" has just been posted`);
  const status = (await store.get(STATUS_KEY, { type: 'json' })) || {};
  markSeen(status, entry.guid);
  await store.setJSON(STATUS_KEY, status);
  return { title: entry.title };
}

// ---------- The scheduled check ----------

// Once a minute from the scheduled job; store is the site-stats store.
export async function runLetterboxd(store, now = Date.now()) {
  if (!discordConfigured()) return;
  const settings = await readSettings(store);
  if (!settings.enabled) return;
  const status = (await store.get(STATUS_KEY, { type: 'json' })) || {};
  if (status.checkedAt && now - status.checkedAt < CHECK_MS - 5000) return;

  const next = { ...status, checkedAt: now, lastError: null };
  try {
    const entries = await readFeed(settings.username);
    if (!status.seededAt || status.feedUser !== settings.username) {
      // The first check for this account: note what's there, post nothing.
      next.seededAt = now;
      next.feedUser = settings.username;
      next.seen = entries.map(entry => entry.guid).filter(Boolean).slice(0, MAX_SEEN);
    } else {
      const seen = new Set(status.seen || []);
      const logged = new Set((await readLog(store)).map(each => each.guid));
      // Oldest first, only the 'new' ones (entryState: not posted, not seen, and not
      // published before the first check, as an old entry can reappear in the feed after
      // a newer one is deleted).
      const fresh = entries
        .filter(entry => entryState(settings, status, logged, entry).state === 'new')
        .reverse()
        .slice(0, MAX_POSTS_PER_CHECK);
      for (const entry of fresh) {
        try {
          // Already in the log (the panel's button got there first) counts as done.
          await postOnce(store, settings, entry, now);
        } catch (error) {
          // Left unseen, so it's tried again at the next check.
          throw new Error(`Discord refused "${entry.title}": ${error.message}`);
        }
        markSeen(next, entry.guid);
      }
      // Lists and (when they aren't posted) diary entries are noted too, so they're
      // never looked at again.
      for (const entry of entries) {
        if (entry.guid && !postable(settings, entry) && !seen.has(entry.guid)) {
          next.seen = [entry.guid, ...(next.seen || [])].slice(0, MAX_SEEN);
        }
      }
    }
  } catch (error) {
    next.lastError = { at: now, message: error.message };
  }
  await store.setJSON(STATUS_KEY, next);
}

// ---------- Ratings page test (temporary) ----------

// TEMPORARY, for the panel's "Test ratings page": star ratings given without a diary
// entry aren't in the RSS feed, so this checks whether the Netlify function can read the
// member's public films pages instead (signed out, as any visitor), or whether
// Cloudflare stops it. For each candidate address it answers with what came back, how
// many films and ratings the HTML seems to hold, and a sample of the markup around the
// first film, to write a real parser from. Remove once that's decided.
const PROBE_PATHS = ['films/by/rated-date/', 'films/ratings/', 'films/'];
const PROBE_SAMPLE = 2500;

export async function probeRatingsPages(store) {
  const settings = await readSettings(store);
  if (!settings.username) throw new Error('Save your Letterboxd username first');
  const results = [];
  for (const path of PROBE_PATHS) {
    const url = `https://letterboxd.com/${encodeURIComponent(settings.username)}/${path}`;
    const started = Date.now();
    recordCall(`Letterboxd GET /${settings.username}/${path}`);
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; BesaidIsland/1.0; +https://kiwamasi.github.io/Besaid-Island/)',
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      const text = await response.text();
      const count = pattern => (text.match(pattern) || []).length;
      const first = text.search(/data-(?:film|item)-slug=|class="[^"]*(?:poster-container|griditem|film-poster)/);
      results.push({
        url,
        finalUrl: response.url,
        status: response.status,
        ms: Date.now() - started,
        contentType: response.headers.get('content-type'),
        server: response.headers.get('server'),
        cfRay: Boolean(response.headers.get('cf-ray')),
        bytes: text.length,
        pageTitle: text.match(/<title>([\s\S]*?)<\/title>/)?.[1]?.trim() || null,
        looksLikeChallenge: /challenge-platform|cf-chl|Just a moment|Attention Required/i.test(text),
        counts: {
          filmSlugs: count(/data-film-slug=/g),
          itemSlugs: count(/data-item-slug=/g),
          posterContainers: count(/poster-container/g),
          gridItems: count(/griditem/g),
          ratedClasses: count(/\brated-\d+\b/g),
          likedMarks: count(/icon-liked|-liked\b/g)
        },
        sample: first >= 0 ? text.slice(Math.max(0, first - 300), first - 300 + PROBE_SAMPLE) : text.slice(0, 1500)
      });
    } catch (error) {
      results.push({ url, error: error.message, ms: Date.now() - started });
    }
  }
  return { checkedAt: Date.now(), results };
}
