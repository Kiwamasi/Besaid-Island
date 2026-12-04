// Letterboxd posts: the Discord bot (the same one as netlify/lib/wattnick.mjs) posts each
// new film review from one or more Letterboxd accounts' public RSS feeds to a Discord
// channel, with the rating and the poster as the thumbnail.
//
// The scheduled job (netlify/functions/wattnick.mjs) calls runLetterboxd every minute,
// but the feeds are only fetched every settings.checkMinutes. The first check of each
// account (after turning it on, also after a pause, or adding the account) only notes
// what's already in its feed, so old reviews aren't all posted at once; the timed check
// never posts anything that was in a feed before then, except films taken out of the log
// with the panel's ✕; "Post newest now" on the panel posts
// one straight away to try it. One account's feed failing doesn't stop the others.
// Every entry posted is kept for good in LOG_KEY and claimed there before it's sent, so
// nothing is ever posted twice, even by a check and the button at the same moment.
// The bot needs View Channel, Send Messages and Embed Links in the channel (the invite
// link asks for them).
//
// Kept in the site-stats store, set from the profile's admin panel (only the admin's):
//   SETTINGS_KEY  { enabled, usernames: [name], channelId, includeWatches, checkMinutes,
//                 message }. usernames are the accounts followed (an older single
//                 `username` is read as a list of one); includeWatches also posts films
//                 logged in the diary without a review;
//                 checkMinutes is how often the feed is fetched (CHECK_MINUTES_MIN–MAX);
//                 message is text sent above every embed ('' for none).
//   STATUS_KEY    { checkedAt, feeds: { [lowercase name]: { seededAt, seen: [guid] } },
//                 requeued: [guid], lastError: { at, message } | null }. Each feed's seen
//                 is its entries already looked at (posted or not), so each check only
//                 considers new ones; an account taken off the list loses its feed, so
//                 adding it back starts it afresh. requeued is entries taken out of the
//                 log on the panel, which count as new again (whatever seen or seededAt
//                 say) until they're posted. guids are Letterboxd's own and never shared
//                 between accounts, so one list does for all of them.
//   LOG_KEY       [{ guid, at, user, title, url, rating }], newest first, never trimmed: every
//                 entry posted (one diary entry each, so a rewatch with a new review is
//                 its own entry). A few hundred bytes each.

import { recordCall } from './debug-log.mjs';
import { discord, discordConfigured } from './wattnick.mjs';

const SETTINGS_KEY = 'letterboxd-settings';
const STATUS_KEY = 'letterboxd-status';
const LOG_KEY = 'letterboxd-log';
// The newest log entries the panel is sent.
const LOG_SHOWN = 100;
// The job runs once a minute, so that's the shortest gap; a day is the longest.
const CHECK_MINUTES_MIN = 1;
const CHECK_MINUTES_MAX = 1440;
const REQUEST_TIMEOUT_MS = 10000;
// The feed holds about 50 entries, so this many remembered covers it with room to spare.
const MAX_SEEN = 200;
// At most this many posts a check, so a burst of logging doesn't flood the channel;
// the rest go at the next check.
const MAX_POSTS_PER_CHECK = 3;
const MAX_REVIEW = 700;
// Discord allows 2000 characters of message text.
const MAX_MESSAGE = 1000;
const MAX_REQUEUED = 50;
// Letterboxd's green.
const EMBED_COLOR = 0x00e054;
// An entry published this long before the first check still counts as new, as the
// feed can be a little late.
const SEED_GRACE_MS = 60 * 60 * 1000;
const SNOWFLAKE = /^\d{17,20}$/;
const USERNAME = /^[A-Za-z0-9_]{1,30}$/;
// Every feed is fetched at each check, so keep the list short.
const MAX_USERNAMES = 10;
const DEFAULT_SETTINGS = { enabled: false, usernames: [], channelId: '', includeWatches: false, checkMinutes: 10, message: '' };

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

// The film's own page from a diary entry's or review's link, which is the member's page
// for it: letterboxd.com/<member>/film/<slug>/ (with /1/, /2/… after it for rewatches)
// becomes letterboxd.com/film/<slug>/. Anything else (a list) keeps its own link.
function filmPage(url) {
  const slug = url.match(/^https?:\/\/(?:www\.)?letterboxd\.com\/[^/]+\/film\/([^/]+)\//)?.[1];
  return slug ? `https://letterboxd.com/film/${slug}/` : url;
}

// The feed's entries, newest first, as { guid, kind, url, filmUrl, title, year, rating, liked,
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
      filmUrl: filmPage(tag(item, 'link').trim()),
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

const feedKey = username => username.toLowerCase();

// Every followed account's feed at once: their entries together, newest first, each
// with the account it came from (user), and the accounts that couldn't be read.
async function readFeeds(usernames) {
  const results = await Promise.allSettled(usernames.map(readFeed));
  const entries = [];
  const failed = [];
  results.forEach((result, index) => {
    const user = usernames[index];
    if (result.status === 'fulfilled') entries.push(...result.value.map(entry => ({ ...entry, user })));
    else failed.push({ user, message: result.reason?.message || String(result.reason) });
  });
  entries.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  return { entries, failed, read: usernames.filter(user => !failed.some(each => each.user === user)) };
}

// For the panel's feed and preview: an error only if none of the feeds could be read.
async function readFeedsForPanel(settings) {
  if (!settings.usernames.length) throw new Error('Save a Letterboxd username first');
  const feeds = await readFeeds(settings.usernames);
  if (!feeds.read.length) throw new Error(feeds.failed.map(each => each.message).join('; '));
  return feeds;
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

function embedFor(entry) {
  const username = entry.user;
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
    // The film itself; "Read the full review" below links the review.
    url: entry.filmUrl || entry.url,
    ...(description ? { description } : {}),
    ...(entry.poster ? { thumbnail: { url: entry.poster } } : {}),
    footer: { text: Number.isFinite(watched) ? `Letterboxd · Watched ${watchedFormat.format(watched)}` : 'Letterboxd' },
    ...(entry.publishedAt ? { timestamp: new Date(entry.publishedAt).toISOString() } : {})
  };
}

// The message sent to Discord, exactly; the panel's preview shows this same object.
// allowed_mentions is empty, so a mention typed in the message text shows but pings no one.
function messageFor(settings, entry) {
  return {
    ...(settings.message ? { content: settings.message } : {}),
    embeds: [embedFor(entry)],
    allowed_mentions: { parse: [] }
  };
}

const postable = (settings, entry) => entry.guid && (entry.kind === 'review' || (settings.includeWatches && entry.kind === 'watch'));

// Notes the entry in its account's feed state (if that account has had its first check)
// and takes it off the requeued list, as it's been dealt with.
function markSeen(status, entry) {
  const feed = status.feeds?.[feedKey(entry.user)];
  if (feed) feed.seen = [entry.guid, ...(feed.seen || []).filter(each => each !== entry.guid)].slice(0, MAX_SEEN);
  if (status.requeued) status.requeued = status.requeued.filter(each => each !== entry.guid);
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
    { guid: entry.guid, at: now, user: entry.user, title: entry.year ? `${entry.title} (${entry.year})` : entry.title, url: entry.url, rating: entry.rating },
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
  const { username, ...saved } = (await store.get(SETTINGS_KEY, { type: 'json' })) || {};
  const settings = { ...DEFAULT_SETTINGS, ...saved };
  // Saved before there could be more than one account.
  if (!saved.usernames && username) settings.usernames = [username];
  return settings;
}

// The status, with one saved before there could be more than one account (seededAt,
// feedUser and seen at the top) moved into feeds.
async function readStatus(store) {
  const { seededAt, feedUser, seen, ...status } = (await store.get(STATUS_KEY, { type: 'json' })) || {};
  if (!status.feeds) status.feeds = seededAt && feedUser ? { [feedKey(feedUser)]: { seededAt, seen: seen || [] } } : {};
  return status;
}

// Checks settings sent from the profile panel; throws a message for the page if wrong.
function cleanSettings(input, current) {
  const settings = { ...current };
  for (const name of ['enabled', 'includeWatches']) {
    if (input[name] === undefined) continue;
    if (typeof input[name] !== 'boolean') throw new Error('Invalid on/off setting');
    settings[name] = input[name];
  }
  if (input.usernames !== undefined) {
    // A list, or the panel's text: names separated by commas (or spaces).
    const names = (Array.isArray(input.usernames) ? input.usernames : String(input.usernames).split(/[\s,]+/))
      .map(name => String(name).trim().replace(/^@/, ''))
      .filter(Boolean);
    const bad = names.find(name => !USERNAME.test(name));
    if (bad) throw new Error(`"${bad}" isn't a Letterboxd username: they're letters, numbers and underscores`);
    const usernames = names.filter((name, index) => names.findIndex(other => feedKey(other) === feedKey(name)) === index);
    if (usernames.length > MAX_USERNAMES) throw new Error(`Follow at most ${MAX_USERNAMES} accounts`);
    settings.usernames = usernames;
  }
  if (input.channelId !== undefined) {
    const channelId = typeof input.channelId === 'string' ? input.channelId.trim() : '';
    if (channelId && !SNOWFLAKE.test(channelId)) throw new Error('A Discord channel ID is 17 to 20 digits');
    settings.channelId = channelId;
  }
  if (input.checkMinutes !== undefined) {
    const minutes = Number(input.checkMinutes);
    if (!Number.isInteger(minutes) || minutes < CHECK_MINUTES_MIN || minutes > CHECK_MINUTES_MAX) {
      throw new Error(`Check every ${CHECK_MINUTES_MIN} to ${CHECK_MINUTES_MAX} minutes, in whole minutes`);
    }
    settings.checkMinutes = minutes;
  }
  if (input.message !== undefined) {
    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (message.length > MAX_MESSAGE) throw new Error(`The message can be at most ${MAX_MESSAGE} characters`);
    settings.message = message;
  }
  if (settings.enabled && (!settings.usernames.length || !settings.channelId)) {
    throw new Error('Add a Letterboxd username and a channel ID before turning the posts on');
  }
  return settings;
}

// For the panel: settings, status (without the entries already seen) and the newest of
// the posted log, with how many there are in all.
export async function readLetterboxdPanel(store) {
  if (!discordConfigured()) return { configured: false };
  const [settings, status, log] = await Promise.all([readSettings(store), readStatus(store), readLog(store)]);
  // The panel says when the last check was some account's first (seededAt = checkedAt).
  const { feeds, ...shown } = status;
  const seededAt = Math.max(0, ...Object.values(feeds).map(feed => feed.seededAt || 0)) || null;
  return {
    configured: true, settings, status: { ...shown, seededAt }, checkMinutes: settings.checkMinutes,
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
  const feed = status.feeds?.[feedKey(entry.user)];
  if (!feed?.seededAt) {
    return { state: 'old', reason: 'Already in the feed: the first check of this account notes it and doesn\'t post it' };
  }
  if ((status.requeued || []).includes(entry.guid)) {
    return { state: 'new', reason: settings.enabled ? 'Taken out of the log: posted again at the next check' : 'Taken out of the log: posted again once you turn the posts on' };
  }
  if ((feed.seen || []).includes(entry.guid)) return { state: 'old', reason: 'In the feed before the first check: noted, not posted' };
  // An entry without a date can't be shown to be new, so it's never posted by itself.
  if (!entry.publishedAt || entry.publishedAt < feed.seededAt - SEED_GRACE_MS) {
    return { state: 'old', reason: entry.publishedAt ? 'Published before the posts were turned on: not posted' : "No date in the feed, so it can't be shown to be new: not posted" };
  }
  return { state: 'new', reason: settings.enabled ? 'New: posted at the next check' : 'New: posted once you turn the posts on' };
}

// The panel's feed list (from the Preview button): every entry in the feeds now, newest
// first, with what the bot makes of it, and the accounts whose feed couldn't be read.
export async function readLetterboxdFeed(store) {
  const settings = await readSettings(store);
  const [{ entries, failed }, status, log] = await Promise.all([
    readFeedsForPanel(settings), readStatus(store), readLog(store)
  ]);
  const logged = new Set(log.map(each => each.guid));
  return {
    feedUrls: settings.usernames.map(feedUrl),
    failed,
    entries: entries.map(entry => ({
      guid: entry.guid,
      user: entry.user,
      kind: entry.kind,
      title: entry.title,
      year: entry.year,
      rating: entry.rating,
      liked: entry.liked,
      rewatch: entry.rewatch,
      watched: entry.watched,
      publishedAt: entry.publishedAt,
      url: entry.url,
      ...entryState(settings, status, logged, entry)
    }))
  };
}

// The panel's preview: the message the bot would send for that feed entry (guid), built
// by the same messageFor as the real post, with the bot's name and avatar from Discord.
// The feed is read again here rather than taking the entry from the page, so what's
// shown is built from Letterboxd's own data, as the real post is. draft is settings typed
// on the panel but not saved yet (only message for now), checked as a save would check
// them, so the preview shows the post those settings would make.
export async function previewLetterboxd(store, guid, draft = {}) {
  if (!discordConfigured()) throw new Error("The Discord bot isn't set up on Netlify");
  const settings = cleanSettings({ message: draft.message }, await readSettings(store));
  const [{ entries }, log, me] = await Promise.all([readFeedsForPanel(settings), readLog(store), discord('GET', '/users/@me')]);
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
  // Turned on or changed: check at the next run rather than up to checkMinutes later.
  // Turned on after a pause: every account starts afresh (feeds emptied), so the next
  // check only notes what's in the feeds and nothing logged while it was paused is
  // posted in a burst. Films taken out of the log (requeued) still go.
  if (settings.enabled) {
    const status = await readStatus(store);
    await store.setJSON(STATUS_KEY, { ...status, ...(before.enabled ? {} : { feeds: {} }), checkedAt: null });
  }
  return settings;
}

// The panel's "Post newest now": posts the feed's newest entry that would be posted and
// isn't in the posted log, to try the bot. Answers with its title.
export async function postNewestLetterboxd(store, now = Date.now()) {
  if (!discordConfigured()) throw new Error("The Discord bot isn't set up on Netlify");
  const settings = await readSettings(store);
  if (!settings.channelId) throw new Error('Save a channel ID first');
  const [{ entries }, log] = await Promise.all([readFeedsForPanel(settings), readLog(store)]);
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
  const status = await readStatus(store);
  markSeen(status, entry);
  await store.setJSON(STATUS_KEY, status);
  return { title: entry.title, user: entry.user };
}

// The panel's remove button: takes an entry out of the posted log so it's posted again
// at the next check, if it's still in the feed (and still one that's posted, so a review
// or, with includeWatches, a diary entry). Answers with the log's new total.
export async function removeLetterboxdPost(store, guid) {
  if (typeof guid !== 'string' || !guid) throw new Error('Which entry?');
  let found = false;
  await changeLog(store, list => {
    found = list.some(each => each.guid === guid);
    return found ? list.filter(each => each.guid !== guid) : null;
  });
  if (!found) throw new Error('That entry isn\'t in the log');
  const status = await readStatus(store);
  for (const feed of Object.values(status.feeds)) feed.seen = (feed.seen || []).filter(each => each !== guid);
  status.requeued = [guid, ...(status.requeued || []).filter(each => each !== guid)].slice(0, MAX_REQUEUED);
  await store.setJSON(STATUS_KEY, status);
  return { removed: guid, logTotal: (await readLog(store)).length };
}

// The panel's "Show current blob status": the three blobs exactly as they're stored.
export async function readLetterboxdBlobs(store) {
  const [settings, status, log] = await Promise.all([
    store.get(SETTINGS_KEY, { type: 'json' }), store.get(STATUS_KEY, { type: 'json' }), store.get(LOG_KEY, { type: 'json' })
  ]);
  return { [SETTINGS_KEY]: settings, [STATUS_KEY]: status, [LOG_KEY]: log };
}

// ---------- The scheduled check ----------

// Once a minute from the scheduled job; store is the site-stats store.
export async function runLetterboxd(store, now = Date.now()) {
  if (!discordConfigured()) return;
  const settings = await readSettings(store);
  if (!settings.enabled) return;
  const status = await readStatus(store);
  // 5 seconds' slack, as the job doesn't start at exactly the same second each minute.
  if (status.checkedAt && now - status.checkedAt < settings.checkMinutes * 60000 - 5000) return;

  // Only the accounts still followed keep their feed state.
  const feeds = {};
  for (const user of settings.usernames) {
    const saved = status.feeds[feedKey(user)];
    if (saved) feeds[feedKey(user)] = { ...saved, seen: [...(saved.seen || [])] };
  }
  const next = { ...status, feeds, checkedAt: now, lastError: null };
  const problems = [];
  try {
    const { entries, failed } = await readFeeds(settings.usernames);
    problems.push(...failed.map(each => `${each.user}: ${each.message}`));
    const failedUsers = new Set(failed.map(each => feedKey(each.user)));
    // An account's first check: note what's in its feed, post nothing from it.
    for (const user of settings.usernames) {
      const key = feedKey(user);
      if (feeds[key]?.seededAt || failedUsers.has(key)) continue;
      feeds[key] = {
        seededAt: now,
        seen: entries.filter(entry => feedKey(entry.user) === key).map(entry => entry.guid).filter(Boolean).slice(0, MAX_SEEN)
      };
    }
    const logged = new Set((await readLog(store)).map(each => each.guid));
    // Oldest first across every account, only the 'new' ones (entryState: not posted, not
    // seen, and not published before that account's first check, as an old entry can
    // reappear in the feed after a newer one is deleted). Judged on the status as it
    // was, so an account seeded just now posts nothing.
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
      markSeen(next, entry);
    }
    // Lists and (when they aren't posted) diary entries are noted too, so they're
    // never looked at again.
    for (const entry of entries) {
      const feed = feeds[feedKey(entry.user)];
      if (feed && entry.guid && !postable(settings, entry) && !feed.seen.includes(entry.guid)) {
        feed.seen = [entry.guid, ...feed.seen].slice(0, MAX_SEEN);
      }
    }
  } catch (error) {
    problems.push(error.message);
  }
  if (problems.length) next.lastError = { at: now, message: problems.join('; ') };
  await store.setJSON(STATUS_KEY, next);
}
