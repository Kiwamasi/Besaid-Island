import { getStore as openStore } from '@netlify/blobs';
import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { DEBUG_LOG_KEY, recordCall, recordedStore, startRecording, takeRecording } from '../lib/debug-log.mjs';
import { octopusConfigured, readEnergySummary, readSavedHistory, readSavedLive, setDebug, setLivePaused } from '../lib/octopus.mjs';
import { connectSpotify, readSpotifyPlaylists, readSpotifyPlaylistTracks, readSpotifySpeakers, sendSpotifyCommand, spotifyAuthUrl, spotifyConfigured } from '../lib/spotify.mjs';
import { postNewestLetterboxd, previewLetterboxd, readLetterboxdBlobs, readLetterboxdFeed, readLetterboxdPanel, removeLetterboxdPost, saveLetterboxdSettings } from '../lib/letterboxd.mjs';
import { discordConfigured, readWattnickPanel, readWattnickStatus, saveWattnickSettings } from '../lib/wattnick.mjs';

const STORE_NAME = 'public-game-backlog';
const ACCOUNT_STORE_NAME = 'backlog-accounts';
const KEY_PREFIX = 'game-';
const ACCOUNT_KEY_PREFIX = 'user-';
// Each account's settings (just its site colour so far), in the accounts store next to
// the account. The admin has one too, though its account lives in the environment.
const SETTINGS_KEY_PREFIX = 'settings-';
const MAX_GAMES = 500; // per backlog
const MAX_ACCOUNTS = 1000;
// The one admin account (password in the environment). Only the admin sees errors and
// Gemini usage on the Stats page, and can change or delete other accounts. Games get
// genres from Gemini only for premium accounts; the admin always is one.
const ADMIN_USERNAME = 'kiwamari';
const ADMIN_DISPLAY_NAME = 'Kiwamari';
// Page views and client/server errors shown on the About (stats) page.
const STATS_STORE_NAME = 'site-stats';
// The 10-second archive's day files, written by the scheduled job (netlify/functions/wattnick.mjs).
const ARCHIVE_STORE_NAME = 'energy-archive';
const VIEWS_KEY = 'views';
const ERRORS_KEY = 'errors';
const MAX_ERRORS = 50;
// Each game gets a genre from Google's Gemini API when it's saved (GEMINI_API_KEY in
// Netlify's environment variables). The "-latest" aliases always point at Google's
// current Flash models, so retired model versions never need changing here.
// GEMINI_MODEL can name a specific model to try first.
// Broad genres only; Gemini has to pick one of these. The prompt in askGemini
// explains Souls-Like and Builder, and that strategy games go under RPG.
// "Other" is for games that don't fit any of the rest (or that Gemini doesn't know),
// so every game Gemini answers for ends up with a genre rather than a forced one.
const OTHER_GENRE = 'Other';
const GAME_CATEGORIES = [
  'Action', 'Action RPG', 'Adventure', 'Builder', 'Fighting', 'Horror', 'Platformer', 'Puzzle',
  'Racing', 'RPG', 'Shooter', 'Souls-Like', 'Sports', OTHER_GENRE
];
// Former genres, now shown and saved as "Other" (old games and typed brackets).
const MERGED_INTO_OTHER = ['Simulation'];
// Google has no API for remaining quota, so Gemini calls are counted here for the
// Stats page, per Pacific day because that's when Google resets daily limits.
// Kept forever, like page views: a day is only a few bytes.
const GEMINI_USAGE_KEY = 'gemini';
// Each premium account's own Gemini use, for its profile page:
// { total: { requests, tokens }, days: { 'YYYY-MM-DD': { requests, tokens } } }.
const GEMINI_USER_KEY_PREFIX = 'gemini-user-';
// The newest games added to anyone's backlog, for the Stats page:
// [{ owner, id, title, createdAt }], newest first.
const RECENT_KEY = 'recent';
const MAX_RECENT = 20;
// The admin's electricity summary from Octopus (netlify/lib/octopus.mjs), kept for a
// while so the profile page doesn't ask Octopus every visit. Smart meter readings
// arrive about once a day anyway. { at, summary }.
const ENERGY_KEY = 'energy';
const ENERGY_CACHE_MS = 30 * 60 * 1000;
// Refresh (?energy=fresh) asks Octopus again only if the saved copy is older than this,
// so pressing it repeatedly doesn't use up Octopus's request limit.
const ENERGY_REFRESH_MS = 5 * 60 * 1000;
const pacificDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' });
const GEMINI_MODELS = [process.env.GEMINI_MODEL, 'gemini-flash-latest', 'gemini-flash-lite-latest'].filter(Boolean);
// How long to wait for Gemini to answer. Netlify stops a request after 60 seconds,
// so all of the calls for one game have to finish inside GEMINI_TOTAL_MS; the backup
// model is only tried if there's still time left. The rest of the minute is kept for
// the Blobs writes afterwards (usage counts, the genre itself): with a 50 s budget, a
// busy model that hung until its timeout left too little, and Netlify stopped the
// request before the genre was saved. A genre answer takes a second or two when
// Google isn't overloaded.
const GEMINI_TIMEOUT_MS = 15000;
const GEMINI_TOTAL_MS = 35000;
const GEMINI_MIN_TRY_MS = 5000;
// After Google says a model is over its limit (HTTP 429), leave that model alone
// for a while instead of spending more requests on errors.
const GEMINI_COOLDOWN_MS = 2 * 60 * 1000;
// A genre typed by hand can be anything this long, not just GAME_CATEGORIES.
const MAX_CATEGORY_LENGTH = 30;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'https://kiwamasi.github.io';
const scrypt = promisify(scryptCallback);
const HEADERS = {
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store'
};

function corsHeaders(request) {
  const requestOrigin = request.headers.get('origin');
  return {
    ...HEADERS,
    'Access-Control-Allow-Origin': requestOrigin === ALLOWED_ORIGIN ? requestOrigin : ALLOWED_ORIGIN,
    Vary: 'Origin'
  };
}

// Every store opened here records its reads and writes for the admin's debug log
// (netlify/lib/debug-log.mjs); it's only sent back when debugRequested.
function getStore(options) {
  return recordedStore(openStore(options), options.name);
}

// Set once the request's session is known: the admin asking with ?debug=1 (or &debug=1;
// the profile's Debug box) gets the calls this request made, as _debug on the answer.
// It's in the address rather than a header, as a custom header didn't reach this function.
let debugRequested = false;
function wantsDebug(request, session) {
  debugRequested = Boolean(session?.isAdmin) && new URL(request.url).searchParams.get('debug') === '1';
}

function respond(request, statusCode, body) {
  const answer = debugRequested && body && typeof body === 'object' && !Array.isArray(body)
    ? { ...body, _debug: takeRecording() }
    : body;
  return new Response(JSON.stringify(answer), { status: statusCode, headers: corsHeaders(request) });
}

function secretsConfigured() {
  return Boolean(
    process.env.BACKLOG_PASSWORD
    && process.env.SESSION_SECRET
    && process.env.SESSION_SECRET.length >= 32
  );
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function sign(payload) {
  return createHmac('sha256', process.env.SESSION_SECRET)
    .update(payload)
    .digest('base64url');
}

// The state sent to Spotify when the admin connects it, so its answer can be trusted: only
// the admin can get one, and they don't last. Signed under its own name, so it can't be
// mistaken for a session token.
const SPOTIFY_STATE_MS = 10 * 60 * 1000;
function createSpotifyState() {
  const payload = String(Date.now() + SPOTIFY_STATE_MS);
  return `${payload}.${sign(`spotify-state:${payload}`)}`;
}

function validSpotifyState(state) {
  const [payload, signature] = String(state).split('.');
  if (!payload || !signature || !process.env.SESSION_SECRET) return false;
  return safeEqual(signature, sign(`spotify-state:${payload}`)) && Number(payload) > Date.now();
}

// Spotify sends the admin's browser back here, so this answers with a redirect to the
// Home Suite page instead of JSON. The browser brings no session, hence the state.
async function finishSpotifyConnect(params) {
  let result = 'failed';
  if (validSpotifyState(params.get('state'))) {
    if (params.has('error')) {
      result = 'denied';
    } else {
      try {
        await connectSpotify(statsStore(), params.get('code'));
        result = 'connected';
      } catch (error) {
        console.error('Spotify connection failed', error);
      }
    }
  }
  return new Response(null, {
    status: 302,
    headers: { Location: `${ALLOWED_ORIGIN}/Besaid-Island/home-suite.html?spotify=${result}`, 'Cache-Control': 'no-store' }
  });
}

// iat (when the session started) lets a session be told apart from a newer account
// with the same name, made after the old one was deleted. See activeSession.
// Sessions never expire, on purpose: one stops working only when its account is
// deleted (or SESSION_SECRET changes, which signs everyone out).
function createSession(username) {
  const payload = Buffer.from(JSON.stringify({ sub: username, iat: Date.now() })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function getSession(request) {
  if (!process.env.SESSION_SECRET) return null;
  const authorization = request.headers.get('authorization') || '';
  if (!authorization.startsWith('Bearer ')) return null;

  const [payload, providedSignature, extra] = authorization.slice(7).split('.');
  if (!payload || !providedSignature || extra !== undefined) return null;

  const expectedSignature = sign(payload);
  if (!safeEqual(providedSignature, expectedSignature)) return null;

  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof session.sub !== 'string') return null;
    const username = normalizeUsername(session.sub);
    return { username, isAdmin: username === ADMIN_USERNAME, iat: Number(session.iat) || 0 };
  } catch {
    return null;
  }
}

// The session, if its account still exists: a deleted account's sessions stop
// working, including for a new account later made with the same name (sessions
// from before that account was created don't count for it). Accounts made before
// createdAt was recorded have none, and their sessions keep working.
async function activeSession(request) {
  const session = getSession(request);
  if (!session || session.isAdmin) return session;
  const account = await accountsStore().get(accountKey(session.username), { type: 'json' });
  if (!account) return null;
  if (account.createdAt && session.iat < account.createdAt) return null;
  return session;
}

// Removes an account and everything kept for it: its backlog, its settings and the
// account itself. The admin account can't be deleted.
async function deleteAccount(username) {
  const store = getStore({ name: STORE_NAME, consistency: 'strong' });
  const { blobs } = await store.list({ prefix: backlogPrefix(username) });
  await Promise.all(blobs.map(({ key }) => store.delete(key)));
  await statsStore().delete(geminiUserKey(username));
  await updateRecent(list => list.filter(entry => entry.owner !== username));
  const accounts = accountsStore();
  await accounts.delete(settingsKey(username));
  await accounts.delete(accountKey(username));
}

function normalizeUsername(username) {
  return username.trim().toLowerCase();
}

function validUsername(username) {
  return typeof username === 'string' && username.length > 0 && username.length <= 128;
}

// For new accounts only: no invisible or control characters (zero-width spaces and
// the like, \p{C}), and nothing that reads as the admin's name once spacing,
// punctuation and look-alike forms are taken out ("Kiwa_mari", "ｋｉｗａｍａｒｉ").
function allowedNewUsername(username) {
  if (/\p{C}/u.test(username)) return false;
  const plain = username.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return plain !== ADMIN_USERNAME;
}

function accountKey(username) {
  if (/^[a-zA-Z0-9_-]{3,24}$/.test(username)) return `${ACCOUNT_KEY_PREFIX}${username}`;
  return `${ACCOUNT_KEY_PREFIX}~${Buffer.from(username, 'utf8').toString('base64url')}`;
}

function accountsStore() {
  return getStore({ name: ACCOUNT_STORE_NAME, consistency: 'strong' });
}

function displayName(username) {
  return username === ADMIN_USERNAME ? ADMIN_DISPLAY_NAME : username;
}

function settingsKey(username) {
  return `${SETTINGS_KEY_PREFIX}${accountKey(username).slice(ACCOUNT_KEY_PREFIX.length)}`;
}

// A site colour as "#rrggbb", or null if it isn't one.
function cleanColor(color) {
  return typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : null;
}

// Premium is "premium": true in the account's record, set by the admin on the Users
// page. The admin always is premium. Only premium accounts get genres from Gemini.
async function isPremium(username) {
  if (username === ADMIN_USERNAME) return true;
  const account = await accountsStore().get(accountKey(username), { type: 'json' });
  return account?.premium === true;
}

function geminiUserKey(username) {
  return `${GEMINI_USER_KEY_PREFIX}${accountKey(username).slice(ACCOUNT_KEY_PREFIX.length)}`;
}

// What the pages are told about the signed-in person. color is their own site colour
// (null for the default), which the pages use as the trim colour.
async function publicUser(username) {
  const [settings, premium] = await Promise.all([
    accountsStore().get(settingsKey(username), { type: 'json' }),
    isPremium(username)
  ]);
  return {
    username: displayName(username),
    isAdmin: username === ADMIN_USERNAME,
    isPremium: premium,
    color: cleanColor(settings?.color)
  };
}

// Everything the profile page shows. Anyone can see anyone's profile.
async function readProfile(username) {
  const isAdmin = username === ADMIN_USERNAME;
  const accounts = accountsStore();
  const [account, settings, games, gemini] = await Promise.all([
    isAdmin ? null : accounts.get(accountKey(username)),
    accounts.get(settingsKey(username)),
    listGames(getStore({ name: STORE_NAME, consistency: 'strong' }), username),
    statsStore().get(geminiUserKey(username), { type: 'json' })
  ]);
  const bytes = text => (text ? Buffer.byteLength(text) : 0);
  const premium = isAdmin || JSON.parse(account || '{}').premium === true;
  const empty = { requests: 0, tokens: 0 };
  return {
    username: displayName(username),
    isAdmin,
    isPremium: premium,
    // Only premium accounts use Gemini, so only they have usage to show.
    gemini: premium ? {
      today: { ...empty, ...gemini?.days?.[pacificDay.format(new Date())] },
      total: { ...empty, ...gemini?.total }
    } : null,
    games: games.length,
    // Bytes as stored: each game's record, and the account's own record plus its settings.
    storage: {
      games: games.reduce((total, game) => total + bytes(JSON.stringify(game)), 0),
      account: bytes(account) + bytes(settings)
    },
    color: cleanColor(JSON.parse(settings || '{}').color)
  };
}

// Every account has its own backlog. The admin's games keep the keys they had before
// there were several backlogs ("game-<id>"); everyone else's are filed under their
// account ("user/<name>/game-<id>"), so each backlog can be listed on its own.
function backlogPrefix(username) {
  if (username === ADMIN_USERNAME) return KEY_PREFIX;
  return `user/${accountKey(username).slice(ACCOUNT_KEY_PREFIX.length)}/${KEY_PREFIX}`;
}

// The account a ?user= or ?profile= link names, as its stored (lower-case) username,
// or null if there's no such account.
async function findAccount(name) {
  const username = normalizeUsername(name);
  if (username === ADMIN_USERNAME) return username;
  if (!validUsername(username)) return null;
  const saved = await accountsStore().get(accountKey(username), { type: 'json' });
  return saved ? username : null;
}

// The username an account's key was made from (see accountKey).
function usernameFromKey(key) {
  const rest = key.slice(ACCOUNT_KEY_PREFIX.length);
  return rest.startsWith('~') ? Buffer.from(rest.slice(1), 'base64url').toString('utf8') : rest;
}

// Every account for the Users page: the admin first, then A–Z.
async function listUsers() {
  const accounts = accountsStore();
  const { blobs } = await accounts.list({ prefix: ACCOUNT_KEY_PREFIX });
  const others = await Promise.all(blobs.map(async ({ key }) => {
    const account = await accounts.get(key, { type: 'json' });
    return { username: usernameFromKey(key), isAdmin: false, isPremium: account?.premium === true };
  }));
  others.sort((first, second) => first.username.localeCompare(second.username, undefined, { numeric: true, sensitivity: 'base' }));
  return [{ username: ADMIN_DISPLAY_NAME, isAdmin: true, isPremium: true }, ...others];
}

async function listGames(store, username) {
  const { blobs } = await store.list({ prefix: backlogPrefix(username) });
  const games = await Promise.all(blobs.map(({ key }) => store.get(key, { type: 'json' })));
  return games.filter(Boolean).map(withCurrentGenre);
}

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const derivedKey = await scrypt(password, salt, 64);
  return { salt, hash: Buffer.from(derivedKey).toString('hex') };
}

async function verifyPassword(password, stored) {
  if (!stored || typeof stored.salt !== 'string' || typeof stored.hash !== 'string') return false;
  const derivedKey = await scrypt(password, stored.salt, 64);
  return safeEqual(Buffer.from(derivedKey).toString('hex'), stored.hash);
}

function validId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(id);
}

function cleanGame(game) {
  if (!game || !validId(game.id) || typeof game.title !== 'string') return null;

  const title = game.title.trim();
  if (!title || title.length > 100) return null;

  return {
    id: game.id,
    title,
    platform: typeof game.platform === 'string' ? game.platform.trim().slice(0, 60) : '',
    note: typeof game.note === 'string' ? game.note.trim().slice(0, 240) : '',
    // Set by hand ("(RPG)" at the end of a note). Empty asks Gemini, for the admin only.
    category: typeof game.category === 'string' ? game.category.trim().slice(0, MAX_CATEGORY_LENGTH) : '',
    // Replaced by the server's own time when saved (see the POST handler), so nobody
    // can date a game into the future to keep it at the top of "Recently added".
    createdAt: Date.now()
  };
}

// ---------- Genres ----------

// A game as it's shown and saved now: "Other" (any spelling) and MERGED_INTO_OTHER
// become "Other". Games used to be left with no genre and marked noGenre when Gemini
// answered "Other"; that flag is dropped, so they count as missing a genre again and
// the backlog page's Find genres button asks about them.
function withCurrentGenre(game) {
  const { noGenre, ...rest } = game;
  const category = rest.category?.toLowerCase();
  const isOther = [OTHER_GENRE, ...MERGED_INTO_OTHER].some(genre => genre.toLowerCase() === category);
  return isOther ? { ...rest, category: OTHER_GENRE } : rest;
}

// Asks Gemini for one of GAME_CATEGORIES ("Other" if none fits) and hands it to
// keep(category), which saves it. Returns true once kept, or false if Gemini isn't
// set up or doesn't answer.
// Only the game's name is sent to Google, never its note or anything else.
// Failures are logged to the Stats page errors, and the game stays without a genre
// so Find genres (or the page's one retry) can try again later. A model failing is
// logged even when a backup model then answers, so a change on Google's side shows up
// there; that log is written after keep, so a slow answer never costs the genre.
async function categorizeGame(game, username, keep) {
  if (!process.env.GEMINI_API_KEY) {
    await logGeminiError('GEMINI_API_KEY is not set');
    return false;
  }
  const usage = await statsStore().get(GEMINI_USAGE_KEY, { type: 'json' }).catch(() => null);
  const models = GEMINI_MODELS.filter(model =>
    !(Date.now() - (usage?.limited?.[model] || 0) < GEMINI_COOLDOWN_MS));
  // Every model is cooling down after a 429; skip quietly, the backfill retries later.
  if (!models.length) return false;

  const started = Date.now();
  const timeLeft = () => Math.min(GEMINI_TIMEOUT_MS, GEMINI_TOTAL_MS - (Date.now() - started));
  const failures = [];
  for (const model of models) {
    if (timeLeft() < GEMINI_MIN_TRY_MS) {
      failures.push(`${model}: not tried, out of time`);
      break;
    }
    let timeout = timeLeft();
    try {
      // Thinking is turned down because it's slow and a genre doesn't need it. If a
      // future model rejects that setting (HTTP 400), ask again without it.
      let response = await askGemini(model, seriesTitle(game.title), true, timeout);
      if (response.status === 400 && timeLeft() >= GEMINI_MIN_TRY_MS) {
        timeout = timeLeft();
        response = await askGemini(model, seriesTitle(game.title), false, timeout);
      }
      if (!response.ok) {
        const detail = (await response.json().catch(() => null))?.error?.message || '';
        await recordGeminiCall(model, response.status === 429 ? 'limited' : 'failed', 0, username);
        failures.push(`${model}: HTTP ${response.status}${detail ? ` (${detail.slice(0, 160)})` : ''}`);
        continue;
      }
      const result = await response.json();
      await recordGeminiCall(model, 'ok', result.usageMetadata?.totalTokenCount, username);
      const text = result.candidates?.[0]?.content?.parts
        ?.filter(part => !part.thought).map(part => part.text || '').join('') || '';
      const category = (() => {
        try { return JSON.parse(text).category; } catch { return null; }
      })();
      if (GAME_CATEGORIES.includes(category)) {
        // Saved first: logging is the part that can wait if time runs short.
        await keep(category);
        if (failures.length) await logGeminiError(`${failures.join('; ')} (answered by ${model} instead)`);
        return true;
      }
      failures.push(`${model}: unexpected answer ${JSON.stringify(text.slice(0, 80))}`);
    } catch (error) {
      await recordGeminiCall(model, 'failed', 0, username);
      failures.push(`${model}: ${error.name === 'TimeoutError' ? `no answer within ${Math.round(timeout / 1000)}s` : error.message}`);
    }
  }
  await logGeminiError(failures.join('; '));
  return false;
}

// Puts Gemini's genre on a stored game, but only if it still has none: an edit made
// while Gemini was answering is kept, and a game removed meanwhile isn't brought
// back. Retries if the game changes between the read and the write. Returns the game
// as stored afterwards, or null if it's gone.
async function saveGenre(store, key, category) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const saved = await store.getWithMetadata(key, { type: 'json' });
    if (!saved?.data) return null;
    const game = withCurrentGenre(saved.data);
    if (game.category) return game;
    const categorized = { ...game, category };
    const result = await store.set(key, JSON.stringify(categorized), {
      metadata: { title: game.title },
      onlyIfMatch: saved.etag
    });
    if (result.modified) return categorized;
  }
  return null;
}

// Several games of a series share one slot by ending in numbers split by slashes
// ("Dark Souls 1/2/3"). Gemini is asked about the series name ("Dark Souls"), as
// "1/2/3" isn't part of any real title. Anything else is sent as it is.
function seriesTitle(title) {
  return title.replace(/\s*\d+(?:\s*\/\s*\d+)+\s*$/, '') || title;
}

function askGemini(model, title, lowThinking, timeout) {
  recordCall(`Gemini ${model}`);
  return fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      signal: AbortSignal.timeout(timeout),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [{
            text: `What genre is the video game "${title}"? Give its broad main genre, not a sub-genre.`
              + ' Except: if it\'s a soulslike (like Dark Souls, Sekiro or Code Vein),'
              + ' answer "Souls-Like". Building and sandbox games (like Minecraft) are "Builder".'
              + ' Strategy and tactics games count as "RPG".'
              + ' If it doesn\'t clearly fit one of the other genres, answer "Other" rather than'
              + ' picking one that doesn\'t suit it. Answer "Other" too if you don\'t recognise the game.'
          }]
        }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: { category: { type: 'STRING', enum: GAME_CATEGORIES } },
            required: ['category']
          },
          ...(lowThinking ? { thinkingConfig: { thinkingLevel: 'minimal' } } : {})
        }
      })
    }
  );
}

async function logGeminiError(message) {
  console.error('Gemini categorization failed:', message);
  await recordError({ message: `Gemini: ${message}`, source: 'netlify function (categorize)', page: '' })
    .catch(() => {});
}

// usage = { days: { 'YYYY-MM-DD': { ok, limited, failed, tokens } }, lastLimitedAt,
//           limited: { model: time of its last 429 } }.
// outcome: 'ok', 'limited' (HTTP 429, over a Google limit) or 'failed'.
// tokens is Google's own count from the response (usageMetadata.totalTokenCount):
// the question, the answer and any thinking. Every call is also counted for the
// account it was made for, shown on its profile.
async function recordGeminiCall(model, outcome, tokens = 0, username = null) {
  const today = pacificDay.format(new Date());
  const used = Number.isFinite(tokens) ? tokens : 0;
  if (username) {
    try {
      await updateJson(statsStore(), geminiUserKey(username), (usage) => {
        const add = (counts) => ({ requests: (counts?.requests || 0) + 1, tokens: (counts?.tokens || 0) + used });
        return { total: add(usage?.total), days: { ...usage?.days, [today]: add(usage?.days?.[today]) } };
      });
    } catch (error) {
      console.error('Could not record Gemini usage for an account', error);
    }
  }
  try {
    await updateJson(statsStore(), GEMINI_USAGE_KEY, (usage) => {
      const days = usage?.days || {};
      const day = { ok: 0, limited: 0, failed: 0, tokens: 0, ...days[today] };
      day[outcome]++;
      day.tokens += Number.isFinite(tokens) ? tokens : 0;
      days[today] = day;
      const limited = outcome === 'limited' ? Date.now() : null;
      return {
        days,
        lastLimitedAt: limited || usage?.lastLimitedAt || null,
        limited: { ...usage?.limited, ...(limited ? { [model]: limited } : {}) }
      };
    });
  } catch (error) {
    console.error('Could not record Gemini usage', error);
  }
}

// ---------- Site stats ----------

// Which account a game's key belongs to (see backlogPrefix).
function ownerFromGameKey(key) {
  if (key.startsWith(KEY_PREFIX)) return ADMIN_USERNAME;
  const match = key.match(/^user\/([^/]+)\//);
  return match ? usernameFromKey(`${ACCOUNT_KEY_PREFIX}${match[1]}`) : null;
}

// The Stats page's "Recently added", across everyone's backlogs. Kept up to date as
// games are added, renamed and removed. The first time it's asked for, it's built
// from every game there is.
async function readRecent() {
  const store = statsStore();
  const saved = await store.get(RECENT_KEY, { type: 'json' });
  if (Array.isArray(saved)) return saved;
  const games = getStore({ name: STORE_NAME, consistency: 'strong' });
  const { blobs } = await games.list();
  const all = await Promise.all(blobs.map(async ({ key }) => {
    const owner = ownerFromGameKey(key);
    const game = owner && await games.get(key, { type: 'json' });
    return game ? { owner, id: game.id, title: game.title, createdAt: game.createdAt } : null;
  }));
  const recent = all.filter(Boolean).sort((first, second) => second.createdAt - first.createdAt).slice(0, MAX_RECENT);
  await store.setJSON(RECENT_KEY, recent, { onlyIfNew: true });
  return recent;
}

// change(list) returns the new list. Best effort: a failure here never stops the
// game itself being saved or removed.
async function updateRecent(change) {
  try {
    await readRecent();
    await updateJson(statsStore(), RECENT_KEY, (list) => change(Array.isArray(list) ? list : []).slice(0, MAX_RECENT));
  } catch (error) {
    console.error('Could not update recent additions', error);
  }
}

function statsStore() {
  return getStore({ name: STATS_STORE_NAME, consistency: 'strong' });
}

// Read-modify-write that retries if another request changed the blob in between.
async function updateJson(store, key, change) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await store.getWithMetadata(key, { type: 'json' });
    const next = change(existing?.data ?? null);
    const result = existing
      ? await store.setJSON(key, next, { onlyIfMatch: existing.etag })
      : await store.setJSON(key, next, { onlyIfNew: true });
    if (result.modified) return;
  }
  throw new Error(`Could not update ${key}`);
}

function validPage(page) {
  return typeof page === 'string' && /^[a-zA-Z0-9_-]{1,80}\.html$/.test(page);
}

// views = { totals: { page: n }, days: { 'YYYY-MM-DD': { page: n } } } (UTC days).
// Kept forever: a day only adds a few bytes per page.
async function recordView(page) {
  const today = new Date().toISOString().slice(0, 10);
  await updateJson(statsStore(), VIEWS_KEY, (views) => {
    const totals = views?.totals || {};
    const days = views?.days || {};
    totals[page] = (totals[page] || 0) + 1;
    days[today] = { ...days[today], [page]: (days[today]?.[page] || 0) + 1 };
    return { totals, days };
  });
}

function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

// Newest first. A repeat of the same error bumps its count instead of adding a row.
async function recordError(report) {
  const error = {
    message: cleanText(report.message, 300) || 'Unknown error',
    source: cleanText(report.source, 200),
    line: Number.isInteger(report.line) && report.line > 0 ? report.line : null,
    page: cleanText(report.page, 80),
    at: Date.now()
  };
  await updateJson(statsStore(), ERRORS_KEY, (errors) => {
    const list = Array.isArray(errors) ? errors : [];
    const same = list.find(entry => entry.message === error.message
      && entry.source === error.source && entry.line === error.line);
    const count = (same?.count || 0) + 1;
    return [{ ...error, count }, ...list.filter(entry => entry !== same)].slice(0, MAX_ERRORS);
  });
}

async function readStats(session) {
  const store = statsStore();
  const accounts = accountsStore();
  const [views, { blobs }, errors, gemini] = await Promise.all([
    store.get(VIEWS_KEY, { type: 'json' }),
    accounts.list({ prefix: ACCOUNT_KEY_PREFIX }),
    session?.isAdmin ? store.get(ERRORS_KEY, { type: 'json' }) : null,
    store.get(GEMINI_USAGE_KEY, { type: 'json' })
  ]);
  return {
    views: views || { totals: {}, days: {} },
    // The admin account lives in the environment, not in the store.
    accounts: blobs.length + 1,
    // Site-wide Gemini use, shown to everyone.
    gemini: {
      ...(gemini || { days: {}, lastLimitedAt: null }),
      today: pacificDay.format(new Date()),
      configured: Boolean(process.env.GEMINI_API_KEY),
      // Optional: your daily request limit from AI Studio, to show usage against it.
      dailyLimit: Number(process.env.GEMINI_DAILY_LIMIT) || null
    },
    // Errors can include details about the site's setup, so only the admin gets them.
    ...(session?.isAdmin ? { errors: errors || [] } : {})
  };
}

export default async (request, context) => {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  startRecording();
  debugRequested = false;
  let pendingRegistration = null;
  try {
    const body = ['POST', 'DELETE'].includes(request.method) ? await request.json() : null;

    if (request.method === 'GET') {
      const params = new URL(request.url).searchParams;
      if (params.has('state') && (params.has('code') || params.has('error'))) return await finishSpotifyConnect(params);
    }

    // Sent by js/site-telemetry.js from every page; no sign-in needed.
    if (request.method === 'POST' && body?.action === 'view') {
      if (!validPage(body.page)) return respond(request, 400, { error: 'Invalid page' });
      await recordView(body.page);
      return respond(request, 200, { recorded: true });
    }
    if (request.method === 'POST' && body?.action === 'error') {
      await recordError(body);
      return respond(request, 200, { recorded: true });
    }

    if (request.method === 'POST' && ['login', 'register'].includes(body?.action)) {
      if (!secretsConfigured()) return respond(request, 503, { error: 'Account service is not configured yet' });

      const suppliedUsername = typeof body.username === 'string' ? body.username.trim() : '';
      const username = normalizeUsername(suppliedUsername);
      const password = typeof body.password === 'string' ? body.password : '';
      if (!validUsername(suppliedUsername)) {
        return respond(request, 400, { error: 'Username cannot be blank and must be 128 characters or fewer' });
      }
      if (!password || password.length > 128) {
        return respond(request, 400, { error: 'Password must be 1–128 characters' });
      }

      let accountName;
      if (username === ADMIN_USERNAME) {
        if (body.action === 'register') return respond(request, 409, { error: 'That username is reserved' });
        if (!safeEqual(password, process.env.BACKLOG_PASSWORD)) {
          return respond(request, 401, { error: 'Incorrect username or password' });
        }
        accountName = ADMIN_USERNAME;
      } else {
        const accounts = accountsStore();
        const key = accountKey(username);

        if (body.action === 'register') {
          if (!allowedNewUsername(username)) {
            return respond(request, 400, { error: 'That username isn\'t allowed. Pick another.' });
          }
          const { blobs } = await accounts.list({ prefix: ACCOUNT_KEY_PREFIX });
          if (blobs.length >= MAX_ACCOUNTS) {
            return respond(request, 429, { error: 'Account registration is currently full' });
          }
          const credentials = await hashPassword(password);
          pendingRegistration = { username, key, password };
          const created = await accounts.set(key, JSON.stringify({ username, ...credentials, createdAt: Date.now() }), {
            onlyIfNew: true
          });
          if (!created.modified) return respond(request, 409, { error: 'That username is already taken' });
          accountName = username;
        } else {
          const savedAccount = await accounts.get(key, { type: 'json' });
          if (!savedAccount) return respond(request, 404, { error: 'Account does not exist' });
          if (!await verifyPassword(password, savedAccount)) return respond(request, 401, { error: 'Password is incorrect' });
          accountName = savedAccount.username;
        }
      }

      return respond(request, 200, {
        token: createSession(accountName),
        user: await publicUser(accountName)
      });
    }

    if (request.method === 'GET') {
      const params = new URL(request.url).searchParams;
      const session = await activeSession(request);
      wantsDebug(request, session);
      // The signed-in person's details, read only for the answers that include them
      // (?session and the backlog), not on every request.
      const currentUser = () => (session ? publicUser(session.username) : null);
      if (params.has('session')) {
        return respond(request, 200, { user: await currentUser() });
      }
      // Errors are only included for the admin.
      if (params.has('stats')) {
        return respond(request, 200, await readStats(session));
      }
      // The visitor's own IP and rough location, from Netlify. Not stored.
      if (params.has('whoami')) {
        const geo = context?.geo || {};
        return respond(request, 200, {
          ip: context?.ip || request.headers.get('x-nf-client-connection-ip') || null,
          city: geo.city || null,
          region: geo.subdivision?.name || null,
          country: geo.country?.name || null,
          countryCode: geo.country?.code || null,
          timezone: geo.timezone || null
        });
      }

      if (params.has('recent')) {
        const recent = await readRecent();
        return respond(request, 200, {
          recent: recent.map(({ owner, title, createdAt }) => ({ owner: displayName(owner), title, createdAt }))
        });
      }

      // ?energy: the admin's electricity use and costs, for their profile's admin panel.
      // Private: only the admin gets it. ?energy=fresh skips the saved copy, once it's
      // ENERGY_REFRESH_MS old.
      if (params.has('energy')) {
        if (!session?.isAdmin) return respond(request, 403, { error: 'Only the admin can see energy use' });
        if (!octopusConfigured()) {
          return respond(request, 503, {
            error: "Octopus isn't set up yet: add OCTOPUS_API_KEY, OCTOPUS_MPAN, OCTOPUS_SERIAL and OCTOPUS_ACCOUNT on Netlify"
          });
        }
        const saved = await statsStore().get(ENERGY_KEY, { type: 'json' });
        const keepFor = params.get('energy') === 'fresh' ? ENERGY_REFRESH_MS : ENERGY_CACHE_MS;
        if (saved && Date.now() - saved.at < keepFor) {
          return respond(request, 200, { ...saved.summary, updatedAt: saved.at });
        }
        try {
          const summary = await readEnergySummary();
          const at = Date.now();
          await statsStore().setJSON(ENERGY_KEY, { at, summary });
          return respond(request, 200, { ...summary, updatedAt: at });
        } catch (error) {
          console.error('Octopus request failed', error);
          return respond(request, 502, { error: `Couldn't get usage from Octopus: ${error.message}` });
        }
      }

      // ?energy-live: the admin's live use from the Octopus Home Mini, asked for every
      // minute, just after the scheduled run, by the profile's live panel. Only the admin gets it. This never asks
      // Octopus: the scheduled job (netlify/functions/wattnick.mjs) does, once a minute,
      // and saves the answer in the stats store.
      if (params.has('energy-live')) {
        if (!session?.isAdmin) return respond(request, 403, { error: 'Only the admin can see energy use' });
        if (!octopusConfigured()) {
          return respond(request, 503, {
            error: "Octopus isn't set up yet: add OCTOPUS_API_KEY, OCTOPUS_MPAN, OCTOPUS_SERIAL and OCTOPUS_ACCOUNT on Netlify"
          });
        }
        const live = await readSavedLive(statsStore());
        if (!live) {
          return respond(request, 503, {
            error: 'No Home Mini readings yet: the scheduled Netlify job collects them once a minute'
          });
        }
        // With Debug on, the scheduled job's saved calls come too, so the page needn't ask.
        if (debugRequested) live.jobLog = (await statsStore().get(DEBUG_LOG_KEY, { type: 'json' })) || [];
        return respond(request, 200, live);
      }

      // ?energy-history=YYYY-MM-DD: that UK day's five-minute Home Mini readings, and the
      // days there are, for the live panel's "All" tab (any other value: the newest day).
      // Collected by the scheduled job; this never asks Octopus either.
      if (params.has('energy-history')) {
        if (!session?.isAdmin) return respond(request, 403, { error: 'Only the admin can see energy use' });
        if (!octopusConfigured()) return respond(request, 503, { error: "Octopus isn't set up yet" });
        const history = await readSavedHistory(statsStore(), params.get('energy-history'));
        if (!history) {
          return respond(request, 503, {
            error: "Collecting the Home Mini's history from Octopus: it should be here within a couple of minutes"
          });
        }
        return respond(request, 200, history);
      }

      // ?energy-archive=YYYY-MM-DD: that day's 10-second readings from the archive the
      // scheduled job keeps (netlify/lib/octopus.mjs, archiveTenSeconds), for the live
      // panel's Export on the "All" tab. One store read; never asks Octopus.
      if (params.has('energy-archive')) {
        if (!session?.isAdmin) return respond(request, 403, { error: 'Only the admin can see energy use' });
        const date = params.get('energy-archive');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return respond(request, 400, { error: 'Invalid day' });
        const day = await getStore({ name: ARCHIVE_STORE_NAME, consistency: 'strong' }).get(`ten-seconds/${date}`, { type: 'json' });
        if (!day) return respond(request, 404, { error: 'That day has no 10-second archive yet' });
        return respond(request, 200, day);
      }

      // ?wattnick: the Discord nickname bot's settings and status, for the admin panel.
      // ?wattnick=status leaves out the servers list, so it doesn't ask Discord: the
      // panel polls it once a minute for the status line and log console.
      if (params.has('wattnick')) {
        if (!session?.isAdmin) return respond(request, 403, { error: 'Only the admin can control the Discord bot' });
        if (params.get('wattnick') === 'status') {
          if (!discordConfigured()) return respond(request, 200, { configured: false });
          return respond(request, 200, { configured: true, ...(await readWattnickStatus(statsStore())) });
        }
        return respond(request, 200, await readWattnickPanel(statsStore()));
      }

      // ?letterboxd: the Letterboxd posts' settings, status and posted log, for the admin
      // panel. ?letterboxd=feed: the RSS feed's entries and what the bot makes of each.
      // ?letterboxd=preview&guid=…[&message=…]: the message the post for that entry would
      // send (with the message text given, saved or not). Both
      // ask Letterboxd (and the preview Discord), so only when the panel's Preview is pressed.
      // ?letterboxd=blobs: the settings, status and log blobs as stored.
      if (params.has('letterboxd')) {
        if (!session?.isAdmin) return respond(request, 403, { error: 'Only the admin can control the Discord bot' });
        if (params.get('letterboxd') === 'blobs') return respond(request, 200, await readLetterboxdBlobs(statsStore()));
        if (params.get('letterboxd') === 'feed') {
          try {
            return respond(request, 200, await readLetterboxdFeed(statsStore()));
          } catch (error) {
            return respond(request, 502, { error: error.message });
          }
        }
        if (params.get('letterboxd') === 'preview') {
          try {
            // &message=: the panel's message box, saved or not, so the preview shows it.
            const draft = params.has('message') ? { message: params.get('message') } : {};
            return respond(request, 200, await previewLetterboxd(statsStore(), params.get('guid') || null, draft));
          } catch (error) {
            return respond(request, 502, { error: error.message });
          }
        }
        return respond(request, 200, await readLetterboxdPanel(statsStore()));
      }

      // ?home-suite: the speakers Spotify can see, for the Home Suite page (js/home-suite.js).
      // ?home-suite=playlists: the admin's playlists.
      // ?home-suite=tracks&playlist=uri&offset=n: one page of a playlist's songs.
      if (params.has('home-suite')) {
        if (!session?.isAdmin) return respond(request, 403, { error: 'Only the admin can control the speakers' });
        if (!spotifyConfigured()) return respond(request, 200, { configured: false });
        try {
          if (params.get('home-suite') === 'playlists') {
            return respond(request, 200, { configured: true, ...(await readSpotifyPlaylists(statsStore())) });
          }
          if (params.get('home-suite') === 'tracks') {
            const offset = Number(params.get('offset') || 0);
            return respond(request, 200, { configured: true, ...(await readSpotifyPlaylistTracks(statsStore(), params.get('playlist'), offset)) });
          }
          return respond(request, 200, { configured: true, ...(await readSpotifySpeakers(statsStore())) });
        } catch (error) {
          console.error('Spotify request failed', error);
          return respond(request, error.invalidRequest ? 400 : 502, { error: `Couldn't ask Spotify: ${error.message}` });
        }
      }

      if (params.has('users')) {
        return respond(request, 200, { users: await listUsers() });
      }

      // ?profile=name: that account's profile page details.
      if (params.has('profile')) {
        const username = await findAccount(params.get('profile'));
        if (!username) return respond(request, 404, { error: 'There is no account with that name' });
        return respond(request, 200, { profile: await readProfile(username) });
      }

      // ?user=name lists that person's backlog. Without it, the admin's, which is
      // what visitors see by default and what the Stats page counts.
      const owner = params.has('user') ? await findAccount(params.get('user')) : ADMIN_USERNAME;
      if (!owner) return respond(request, 404, { error: 'There is no account with that name' });
      const store = getStore({ name: STORE_NAME, consistency: 'strong' });
      return respond(request, 200, {
        games: await listGames(store, owner),
        owner: { username: displayName(owner) },
        user: await currentUser()
      });
    }

    if (!secretsConfigured()) return respond(request, 503, { error: 'Login is not configured yet' });
    const session = await activeSession(request);
    wantsDebug(request, session);
    if (!session) return respond(request, 401, { error: 'Please sign in again' });

    // Sent by the Users page. Deletes the account with its backlog and settings.
    if (request.method === 'POST' && body?.action === 'delete-user') {
      if (!session.isAdmin) return respond(request, 403, { error: 'Only the admin can delete accounts' });
      const username = typeof body.username === 'string' ? await findAccount(body.username) : null;
      if (!username) return respond(request, 404, { error: 'There is no account with that name' });
      if (username === ADMIN_USERNAME) return respond(request, 400, { error: 'The admin account cannot be deleted' });
      await deleteAccount(username);
      return respond(request, 200, { deleted: true });
    }

    // Sent by the Users page's pen: the admin changes another account's settings.
    // premium (true/false) and color ("#rrggbb", or '' for the default) are each
    // optional. The admin is always premium. Answers with the updated profile.
    if (request.method === 'POST' && body?.action === 'update-user') {
      if (!session.isAdmin) return respond(request, 403, { error: 'Only the admin can change accounts' });
      const username = typeof body.username === 'string' ? await findAccount(body.username) : null;
      if (!username) return respond(request, 404, { error: 'There is no account with that name' });
      const color = body.color === undefined || body.color === '' ? null : cleanColor(body.color);
      if (color === null && body.color !== undefined && body.color !== '') {
        return respond(request, 400, { error: 'Invalid colour' });
      }
      if (body.premium !== undefined && typeof body.premium !== 'boolean') {
        return respond(request, 400, { error: 'Invalid premium setting' });
      }
      if (body.premium !== undefined && username !== ADMIN_USERNAME) {
        await updateJson(accountsStore(), accountKey(username), account => ({ ...account, premium: body.premium }));
      }
      if (body.color !== undefined) {
        await updateJson(accountsStore(), settingsKey(username), settings => ({ ...settings, color }));
      }
      return respond(request, 200, { profile: await readProfile(username) });
    }

    // Sent by the live panel's Pause / Resume button: { paused: true | false }.
    if (request.method === 'POST' && body?.action === 'energy-settings') {
      if (!session.isAdmin) return respond(request, 403, { error: 'Only the admin can pause energy readings' });
      if (typeof body.paused !== 'boolean') return respond(request, 400, { error: 'Invalid pause setting' });
      return respond(request, 200, await setLivePaused(statsStore(), body.paused));
    }

    // Sent by the admin panel's Debug box: { on: true | false }. While on (for up to an
    // hour, renewed by the page), the scheduled job saves its calls for the debug log.
    if (request.method === 'POST' && body?.action === 'debug') {
      if (!session.isAdmin) return respond(request, 403, { error: 'Only the admin can turn on debugging' });
      if (typeof body.on !== 'boolean') return respond(request, 400, { error: 'Invalid debug setting' });
      return respond(request, 200, await setDebug(statsStore(), body.on));
    }

    // Sent by the admin panel's Discord bot section: any of enabled, nickBase, userId,
    // guildIds, intervalMinutes and restoreOnPause. Answers with the saved settings.
    if (request.method === 'POST' && body?.action === 'wattnick-settings') {
      if (!session.isAdmin) return respond(request, 403, { error: 'Only the admin can control the Discord bot' });
      try {
        return respond(request, 200, { settings: await saveWattnickSettings(statsStore(), body.settings) });
      } catch (error) {
        return respond(request, 400, { error: error.message });
      }
    }

    // Sent by the admin panel's Letterboxd section: any of enabled, usernames, channelId,
    // includeWatches, checkMinutes and message. Answers with the saved settings.
    if (request.method === 'POST' && body?.action === 'letterboxd-settings') {
      if (!session.isAdmin) return respond(request, 403, { error: 'Only the admin can control the Discord bot' });
      try {
        return respond(request, 200, { settings: await saveLetterboxdSettings(statsStore(), body.settings) });
      } catch (error) {
        return respond(request, 400, { error: error.message });
      }
    }

    // Takes body.guid out of the posted log, so it's posted again at the next check.
    if (request.method === 'POST' && body?.action === 'letterboxd-remove') {
      if (!session.isAdmin) return respond(request, 403, { error: 'Only the admin can control the Discord bot' });
      try {
        return respond(request, 200, await removeLetterboxdPost(statsStore(), body.guid));
      } catch (error) {
        return respond(request, 400, { error: error.message });
      }
    }

    // The Letterboxd section's "Post newest now": posts the newest review to try the bot.
    if (request.method === 'POST' && body?.action === 'letterboxd-test') {
      if (!session.isAdmin) return respond(request, 403, { error: 'Only the admin can control the Discord bot' });
      try {
        return respond(request, 200, await postNewestLetterboxd(statsStore()));
      } catch (error) {
        return respond(request, 502, { error: error.message });
      }
    }

    // The Home Suite page's Connect Spotify button: answers with where to send the admin.
    if (request.method === 'POST' && body?.action === 'spotify-connect') {
      if (!session.isAdmin) return respond(request, 403, { error: 'Only the admin can control the speakers' });
      if (!spotifyConfigured()) return respond(request, 503, { error: "Spotify isn't set up yet" });
      return respond(request, 200, { url: spotifyAuthUrl(createSpotifyState()) });
    }

    // Sent by the Home Suite page's controls: { speaker, command, value }.
    if (request.method === 'POST' && body?.action === 'home-suite') {
      if (!session.isAdmin) return respond(request, 403, { error: 'Only the admin can control the speakers' });
      if (!spotifyConfigured()) return respond(request, 503, { error: "Spotify isn't set up yet" });
      try {
        return respond(request, 200, { speakers: await sendSpotifyCommand(statsStore(), body) });
      } catch (error) {
        console.error('Spotify command failed', error);
        return respond(request, error.invalidRequest ? 400 : 502, { error: error.message });
      }
    }

    if (request.method === 'POST' && body?.action === 'clear-errors') {
      if (!session.isAdmin) return respond(request, 403, { error: 'Only the admin can clear errors' });
      await statsStore().setJSON(ERRORS_KEY, []);
      return respond(request, 200, { cleared: true });
    }

    // The signed-in person's own site colour; an empty colour goes back to the default.
    if (request.method === 'POST' && body?.action === 'set-color') {
      const color = body.color === '' ? null : cleanColor(body.color);
      if (color === null && body.color !== '') return respond(request, 400, { error: 'Invalid colour' });
      await updateJson(accountsStore(), settingsKey(session.username), settings => ({ ...settings, color }));
      return respond(request, 200, { color });
    }

    // Everything below changes the signed-in person's own backlog, never anyone else's.
    const store = getStore({ name: STORE_NAME, consistency: 'strong' });
    const prefix = backlogPrefix(session.username);

    // Backlogs are never given genres after the fact on their own. This is sent by the
    // admin (the backlog page's Find genres button, on anyone's backlog), one game at a
    // time and spaced out, to fill in genres for games Gemini hasn't answered for yet
    // (added before genres existed, or while Gemini was down) on a premium account's
    // backlog. The Gemini use counts for that account. A premium account can also ask
    // for its own games: the backlog page tries once more by itself when a new game
    // came back without a genre (Gemini busy), which is no more use than adding it.
    if (request.method === 'POST' && body?.action === 'categorize') {
      const owner = typeof body.username === 'string' ? await findAccount(body.username) : session.username;
      if (!session.isAdmin && owner !== session.username) {
        return respond(request, 403, { error: 'Only the admin can fill in genres' });
      }
      if (!owner) return respond(request, 404, { error: 'There is no account with that name' });
      if (!await isPremium(owner)) {
        return respond(request, 403, { error: 'Automatic genres need a premium account' });
      }
      if (!validId(body.id)) return respond(request, 400, { error: 'Invalid game id' });
      const key = `${backlogPrefix(owner)}${body.id}`;
      const saved = await store.getWithMetadata(key, { type: 'json' });
      const game = saved?.data && withCurrentGenre(saved.data);
      if (!game || game.category) return respond(request, 200, { game: game || null });
      let kept = null;
      const answered = await categorizeGame(game, owner, async (category) => {
        kept = await saveGenre(store, key, category);
      });
      // Not answered: Gemini unavailable, the game comes back as it was; try again later.
      // Answered: the game as stored now, or null if it was removed meanwhile.
      return respond(request, 200, { game: answered ? kept : game });
    }

    if (request.method === 'POST') {
      const cleaned = cleanGame(body.game);
      if (!cleaned) return respond(request, 400, { error: 'Invalid game entry' });
      const game = withCurrentGenre(cleaned);

      const key = `${prefix}${game.id}`;
      const existing = await store.get(key, { type: 'json' });
      if (!existing) {
        const { blobs } = await store.list({ prefix });
        if (blobs.length >= MAX_GAMES) return respond(request, 413, { error: 'Backlog is full' });
      }
      // A genre typed by hand wins. Otherwise, for premium accounts only, Gemini is asked
      // once per game: once a game has a genre, edits keep that.
      const previous = existing && withCurrentGenre(existing);
      // An edit keeps the time the game was first added.
      if (Number.isFinite(previous?.createdAt)) game.createdAt = previous.createdAt;
      if (!game.category && previous) game.category = previous.category || '';

      // The game is stored before Gemini is asked, so a slow or failed answer (or the
      // page being closed while it waits) never loses it; at worst it has no genre
      // until Find genres fills one in.
      await store.set(key, JSON.stringify(game), {
        metadata: { title: game.title }
      });
      // A new game goes to the top of the Stats page's "Recently added"; a renamed one
      // keeps its place under its new name.
      const owner = session.username;
      const isEntry = entry => entry.owner === owner && entry.id === game.id;
      await updateRecent(list => existing
        ? list.map(entry => isEntry(entry) ? { ...entry, title: game.title } : entry)
        : [{ owner, id: game.id, title: game.title, createdAt: game.createdAt }, ...list.filter(entry => !isEntry(entry))]);

      // Only new games: an edit never asks Gemini, even for a game without a genre
      // (Find genres does that).
      let kept = null;
      if (!existing && !game.category && await isPremium(session.username)) {
        await categorizeGame(game, session.username, async (category) => {
          kept = await saveGenre(store, key, category);
        });
      }
      return respond(request, 201, { game: kept || game });
    }

    if (request.method === 'DELETE') {
      if (!validId(body.id)) return respond(request, 400, { error: 'Invalid game id' });

      await store.delete(`${prefix}${body.id}`);
      await updateRecent(list => list.filter(entry => !(entry.owner === session.username && entry.id === body.id)));
      return respond(request, 200, { deleted: true });
    }

    return respond(request, 405, { error: 'Method not allowed' });
  } catch (error) {
    console.error('Backlog storage request failed', error);
    try {
      await recordError({ message: `API: ${error.message}`, source: `netlify function (${request.method})`, page: '' });
    } catch {
      // Storage itself may be what failed; the console log above still has it.
    }
    if (pendingRegistration) {
      try {
        const savedAccount = await accountsStore().get(pendingRegistration.key, { type: 'json' });
        if (await verifyPassword(pendingRegistration.password, savedAccount)) {
          return respond(request, 200, {
            token: createSession(pendingRegistration.username),
            user: await publicUser(pendingRegistration.username)
          });
        }
      } catch (recoveryError) {
        console.error('Account registration recovery failed', recoveryError);
      }
      return respond(request, 500, {
        error: 'Account creation could not be confirmed. Try signing in with that username before attempting to register again.'
      });
    }
    return respond(request, 500, { error: 'Backlog storage is unavailable' });
  }
};