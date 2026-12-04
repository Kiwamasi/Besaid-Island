// Local testing only: when the site is opened from localhost or file://, requests to
// SITE_API_URL are answered in the browser instead of by the Netlify function, and
// you start signed in as the admin account. Games and accounts live in localStorage,
// with a backlog for each account, like the real site.
// Signing out behaves like the real site; sign in as "kiwamari" with any password to
// become admin again. Add ?mock=off to the URL to use the real API (?mock=on to undo).
// Never on the live site, whatever the address or saved setting says: there the pages
// always talk to the real API, so nobody can make the site look like they're the admin.
(() => {
  const { protocol, hostname, search } = window.location;
  const isLocal = protocol === 'file:' || ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname);
  if (!isLocal) return;
  const override = new URLSearchParams(search).get('mock');
  if (override === 'off' || override === 'on') localStorage.setItem('besaid-mock', override);
  if (localStorage.getItem('besaid-mock') === 'off') return;

  const apiUrl = String(window.SITE_API_URL || '').trim().replace(/\/$/, '');
  if (!apiUrl) return;

  // Shared with js/site-account.js.
  const SESSION_KEY = 'besaid-backlog-session';

  const mockArt = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#2d7d9a"/><stop offset="1" stop-color="#d4b46a"/></linearGradient></defs><rect width="10" height="10" fill="url(#g)"/></svg>')}`;
  const mockSpeakers = [
    { id: 'kitchen', name: 'Kitchen', type: 'Speaker', active: true, online: true, playing: true, track: 'To Zanarkand', artist: 'Nobuo Uematsu', image: mockArt, volume: 40, supportsVolume: true },
    { id: 'living-room', name: 'Living Room', type: 'Speaker', active: false, online: true, playing: false, track: '', artist: '', volume: 25, supportsVolume: true },
    { id: 'bedroom', name: 'Bedroom', type: 'Speaker', active: false, online: false, playing: false, track: '', artist: '', volume: 15, supportsVolume: true },
    { id: 'office', name: 'Office', type: 'Speaker', active: false, online: true, asleep: true, playing: false, track: '', artist: '', volume: null, supportsVolume: false }
  ];

  const GAMES_KEY = 'besaid-mock-backlog';
  const ACCOUNTS_KEY = 'besaid-mock-accounts';
  const SEEDED_KEY = 'besaid-mock-admin-seeded';
  const VIEWS_KEY = 'besaid-mock-views';
  const ERRORS_KEY = 'besaid-mock-errors';
  const GEMINI_KEY = 'besaid-mock-gemini';
  // { username: { total: { requests, tokens }, days: { day: { requests, tokens } } } }.
  const GEMINI_USERS_KEY = 'besaid-mock-gemini-users';
  // { username: { color } }: each account's settings, the admin's included.
  const SETTINGS_KEY = 'besaid-mock-settings';
  const TOKEN_PREFIX = 'local-mock.';
  const ADMIN_USERNAME = 'kiwamari';
  const MAX_GAMES = 500; // per backlog

  function read(key, fallback) {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? fallback;
    } catch {
      return fallback;
    }
  }

  function tokenFor(username) {
    return `${TOKEN_PREFIX}${encodeURIComponent(username)}`;
  }

  // Start every fresh local browser (or one holding a real-API token) signed in as admin,
  // exactly as if the admin had logged in. After that the session persists like a real
  // one, so signing out sticks until you sign in again.
  const existingToken = localStorage.getItem(SESSION_KEY);
  const hasMockToken = existingToken?.startsWith(TOKEN_PREFIX);
  if (!localStorage.getItem(SEEDED_KEY) || (existingToken && !hasMockToken)) {
    localStorage.setItem(SESSION_KEY, tokenFor(ADMIN_USERNAME));
    localStorage.setItem(SEEDED_KEY, '1');
  }

  function displayName(username) {
    return username === ADMIN_USERNAME ? 'Kiwamari' : username;
  }

  function cleanColor(color) {
    return typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : null;
  }

  function settingsFor(username) {
    return read(SETTINGS_KEY, {})[username] || null;
  }

  function isPremium(username) {
    return username === ADMIN_USERNAME || read(ACCOUNTS_KEY, {})[username]?.premium === true;
  }

  function publicUser(username) {
    return {
      username: displayName(username),
      isAdmin: username === ADMIN_USERNAME,
      isPremium: isPremium(username),
      color: cleanColor(settingsFor(username)?.color)
    };
  }

  // Mirrors readProfile in netlify/functions/backlog.mjs.
  function readProfile(username) {
    const isAdmin = username === ADMIN_USERNAME;
    const account = isAdmin ? null : read(ACCOUNTS_KEY, {})[username];
    const settings = settingsFor(username);
    const games = read(gamesKey(username), []);
    const bytes = value => (value ? new TextEncoder().encode(JSON.stringify(value)).length : 0);
    const premium = isAdmin || account?.premium === true;
    const gemini = read(GEMINI_USERS_KEY, {})[username];
    const empty = { requests: 0, tokens: 0 };
    return {
      username: displayName(username),
      isAdmin,
      isPremium: premium,
      gemini: premium ? {
        today: { ...empty, ...gemini?.days?.[mockGeminiDay()] },
        total: { ...empty, ...gemini?.total }
      } : null,
      games: games.length,
      storage: {
        games: games.reduce((total, game) => total + bytes(game), 0),
        account: bytes(account) + bytes(settings)
      },
      color: cleanColor(settings?.color)
    };
  }

  // The admin's games keep the original key, so an existing local backlog stays the
  // admin's; every other account gets its own.
  function gamesKey(username) {
    return username === ADMIN_USERNAME ? GAMES_KEY : `${GAMES_KEY}:${username}`;
  }

  // The account a ?user= or ?profile= link names (lower-case), or null.
  function findAccount(name) {
    const username = String(name || '').trim().toLowerCase();
    if (username === ADMIN_USERNAME) return username;
    return username && read(ACCOUNTS_KEY, {})[username] ? username : null;
  }

  function sessionUser(headers) {
    const authorization = new Headers(headers).get('authorization') || '';
    if (!authorization.startsWith(`Bearer ${TOKEN_PREFIX}`)) return null;
    let username;
    try {
      username = decodeURIComponent(authorization.slice(`Bearer ${TOKEN_PREFIX}`.length));
    } catch {
      return null;
    }
    if (username !== ADMIN_USERNAME && !read(ACCOUNTS_KEY, {})[username]) return null;
    return { ...publicUser(username), account: username };
  }

  function validId(id) {
    return typeof id === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(id);
  }

  // Mirrors cleanGame in netlify/functions/backlog.mjs.
  function cleanGame(game) {
    if (!game || !validId(game.id) || typeof game.title !== 'string') return null;
    const title = game.title.trim();
    if (!title || title.length > 100) return null;
    return {
      id: game.id,
      title,
      platform: typeof game.platform === 'string' ? game.platform.trim().slice(0, 60) : '',
      note: typeof game.note === 'string' ? game.note.trim().slice(0, 240) : '',
      category: typeof game.category === 'string' ? game.category.trim().slice(0, 30) : '',
      createdAt: Date.now()
    };
  }

  // Mirrors allowedNewUsername in netlify/functions/backlog.mjs.
  function allowedNewUsername(username) {
    if (/\p{C}/u.test(username)) return false;
    return username.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') !== ADMIN_USERNAME;
  }

  // Stands in for Gemini: picks a genre from the name, so the same name always gets
  // the same (made-up) genre. The real list is GAME_CATEGORIES in the Netlify function.
  // Each pick counts as a call in the Stats page's Gemini usage. '' is Gemini answering
  // one of the removed genres (Other, Simulation): no genre, and not asked again.
  const MOCK_CATEGORIES = ['Action', 'Action RPG', 'Adventure', 'Platformer', 'Puzzle', 'RPG', 'Shooter', 'Souls-Like', ''];
  const REMOVED_GENRES = ['Other', 'Simulation'];

  // Mirrors withoutRemovedGenre in netlify/functions/backlog.mjs.
  function withoutRemovedGenre(game) {
    const removed = REMOVED_GENRES.some(genre => genre.toLowerCase() === game.category?.toLowerCase());
    return removed ? { ...game, category: '', noGenre: true } : game;
  }
  function mockCategory(title, username) {
    const usage = read(GEMINI_KEY, { days: {}, lastLimitedAt: null });
    const today = mockGeminiDay();
    usage.days[today] = { ok: 0, limited: 0, failed: 0, tokens: 0, ...usage.days[today] };
    usage.days[today].ok++;
    usage.days[today].tokens += 120;
    localStorage.setItem(GEMINI_KEY, JSON.stringify(usage));
    // And for the account it was for, shown on its profile.
    const users = read(GEMINI_USERS_KEY, {});
    const add = counts => ({ requests: (counts?.requests || 0) + 1, tokens: (counts?.tokens || 0) + 120 });
    const mine = users[username] || {};
    users[username] = { total: add(mine.total), days: { ...mine.days, [today]: add(mine.days?.[today]) } };
    localStorage.setItem(GEMINI_USERS_KEY, JSON.stringify(users));
    const sum = [...title].reduce((total, char) => total + char.charCodeAt(0), 0);
    return MOCK_CATEGORIES[sum % MOCK_CATEGORIES.length];
  }

  function mockGeminiDay() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
  }

  function json(status, body) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  // Same routes, status codes and error messages as netlify/functions/backlog.mjs.
  function handle(url, options) {
    const method = String(options.method || 'GET').toUpperCase();
    let body = null;
    if (['POST', 'DELETE'].includes(method)) {
      try {
        body = JSON.parse(options.body);
      } catch {
        return json(500, { error: 'Backlog storage is unavailable' });
      }
    }

    if (method === 'POST' && body?.action === 'view') {
      if (typeof body.page !== 'string' || !/^[a-zA-Z0-9_-]{1,80}\.html$/.test(body.page)) {
        return json(400, { error: 'Invalid page' });
      }
      const views = read(VIEWS_KEY, { totals: {}, days: {} });
      const today = new Date().toISOString().slice(0, 10);
      views.totals[body.page] = (views.totals[body.page] || 0) + 1;
      views.days[today] = { ...views.days[today], [body.page]: (views.days[today]?.[body.page] || 0) + 1 };
      localStorage.setItem(VIEWS_KEY, JSON.stringify(views));
      return json(200, { recorded: true });
    }
    if (method === 'POST' && body?.action === 'error') {
      const errors = read(ERRORS_KEY, []);
      const error = {
        message: String(body.message || 'Unknown error').slice(0, 300),
        source: String(body.source || '').slice(0, 200),
        line: Number.isInteger(body.line) && body.line > 0 ? body.line : null,
        page: String(body.page || '').slice(0, 80),
        at: Date.now()
      };
      const same = errors.find(entry => entry.message === error.message
        && entry.source === error.source && entry.line === error.line);
      const next = [{ ...error, count: (same?.count || 0) + 1 }, ...errors.filter(entry => entry !== same)];
      localStorage.setItem(ERRORS_KEY, JSON.stringify(next.slice(0, 50)));
      return json(200, { recorded: true });
    }

    if (method === 'POST' && ['login', 'register'].includes(body?.action)) {
      const suppliedUsername = typeof body.username === 'string' ? body.username.trim() : '';
      const username = suppliedUsername.toLowerCase();
      const password = typeof body.password === 'string' ? body.password : '';
      if (!suppliedUsername || suppliedUsername.length > 128) {
        return json(400, { error: 'Username cannot be blank and must be 128 characters or fewer' });
      }
      if (!password || password.length > 128) {
        return json(400, { error: 'Password must be 1–128 characters' });
      }

      const accounts = read(ACCOUNTS_KEY, {});
      if (username === ADMIN_USERNAME) {
        if (body.action === 'register') return json(409, { error: 'That username is reserved' });
        // Any password is accepted for the admin account locally.
      } else if (body.action === 'register') {
        if (!allowedNewUsername(username)) return json(400, { error: 'That username isn\'t allowed. Pick another.' });
        if (accounts[username]) return json(409, { error: 'That username is already taken' });
        accounts[username] = { password };
        localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
      } else {
        if (!accounts[username]) return json(404, { error: 'Account does not exist' });
        if (accounts[username].password !== password) return json(401, { error: 'Password is incorrect' });
      }
      return json(200, { token: tokenFor(username), user: publicUser(username) });
    }

    if (method === 'GET') {
      const session = sessionUser(options.headers);
      const user = session && publicUser(session.account);
      if (url.searchParams.has('session')) return json(200, { user });
      if (url.searchParams.has('whoami')) {
        return json(200, {
          ip: '127.0.0.1',
          city: 'Local',
          region: null,
          country: 'Mock API',
          countryCode: null,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
        });
      }
      if (url.searchParams.has('stats')) {
        return json(200, {
          views: read(VIEWS_KEY, { totals: {}, days: {} }),
          accounts: Object.keys(read(ACCOUNTS_KEY, {})).length + 1,
          gemini: {
            ...read(GEMINI_KEY, { days: {}, lastLimitedAt: null }),
            today: mockGeminiDay(),
            configured: true,
            dailyLimit: null
          },
          ...(user?.isAdmin ? { errors: read(ERRORS_KEY, []) } : {})
        });
      }
      // Worked out from every backlog each time; the real API keeps a list instead.
      if (url.searchParams.has('recent')) {
        const recent = [ADMIN_USERNAME, ...Object.keys(read(ACCOUNTS_KEY, {}))]
          .flatMap(owner => read(gamesKey(owner), []).map(game => ({ owner: displayName(owner), title: game.title, createdAt: game.createdAt })))
          .sort((first, second) => second.createdAt - first.createdAt)
          .slice(0, 20);
        return json(200, { recent });
      }
      // Made-up Home Mini readings in the shape of readLiveEnergy (netlify/lib/octopus.mjs):
      // a steady base load, a fridge cycling, and a kettle now and then. Worked out from
      // the time alone, so each answer carries on from the last.
      // Fake Home Suite speakers, for UI design only.
      if (url.searchParams.has('home-suite')) {
        if (url.searchParams.get('home-suite') === 'tracks') {
          const playlist = url.searchParams.get('playlist');
          if (playlist === 'spotify:playlist:mock3') return json(200, { configured: true, restricted: true, total: null, nextOffset: null, tracks: [] });
          const total = { 'spotify:playlist:mock1': 42, 'spotify:playlist:mock2': 118 }[playlist] || 8;
          const offset = Number(url.searchParams.get('offset')) || 0;
          const count = Math.min(50, total - offset);
          return json(200, {
            configured: true,
            restricted: false,
            total,
            nextOffset: offset + count < total ? offset + count : null,
            tracks: Array.from({ length: count }, (_, index) => ({
              uri: `spotify:track:mock${offset + index + 1}`,
              name: `Mock song ${offset + index + 1}`,
              artist: 'Mock artist',
              album: 'Mock album',
              duration: 150000 + (offset + index) * 7000,
              added: new Date(Date.UTC(2024, 0, 1 + offset + index)).toISOString(),
              playable: true
            }))
          });
        }
        if (url.searchParams.get('home-suite') === 'playlists') {
          return json(200, { configured: true, total: 4, playlists: [
            { uri: 'spotify:playlist:mock1', name: 'Besaid Evenings', owner: 'Kiwamari', owned: true, tracks: 42, image: mockArt },
            { uri: 'spotify:playlist:mock2', name: 'Cooking', owner: 'Kiwamari', owned: true, tracks: 118, image: mockArt },
            { uri: 'spotify:playlist:mock3', name: 'Final Fantasy X Soundtrack With A Long Name', owner: 'Someone Else', owned: false, tracks: 91, image: '' },
            { uri: 'spotify:playlist:mock4', name: 'Sleep', owner: 'Kiwamari', owned: true, tracks: null, image: '' }
          ] });
        }
        return json(200, { configured: true, connected: true, playlists: true, speakers: mockSpeakers });
      }
      // Fake Letterboxd posts panel, feed and preview, for UI design only.
      if (url.searchParams.get('letterboxd') === 'feed') {
        const day = 86400000;
        const entry = (guid, kind, title, year, rating, state, reason, ago, extra = {}) => ({
          guid, kind, title, year, rating, liked: false, rewatch: false, watched: '', publishedAt: Date.now() - ago * day,
          url: 'https://letterboxd.com/', user: 'kiwamari', state, reason, ...extra
        });
        return json(200, { feedUrls: ['https://letterboxd.com/kiwamari/rss/', 'https://letterboxd.com/a_friend/rss/'], failed: [], entries: [
          entry('letterboxd-review-5', 'review', 'Perfect Days', '2023', 4.5, 'new', 'New: posted at the next check', 0.1, { liked: true, rewatch: true }),
          entry('letterboxd-watch-4', 'watch', 'Dune', '2021', 4, 'skipped', 'Logged without a review (tick "Also post films logged without a review" to post these)', 1),
          entry('letterboxd-review-3', 'review', 'Godzilla Minus One', '2023', 4, 'posted', 'Posted: in the log, never posted again', 2),
          entry('letterboxd-list-2', 'list', 'Favourite Ghibli films', '', null, 'skipped', 'A list, never posted', 5),
          entry('letterboxd-review-1', 'review', 'The Holdovers', '2023', 3.5, 'old', 'In the feed before the first check: noted, not posted', 9, { user: 'a_friend' })
        ] });
      }
      if (url.searchParams.get('letterboxd') === 'preview') {
        return json(200, {
          film: 'Perfect Days',
          posted: false,
          bot: { name: 'Besaid Bot', avatar: 'https://cdn.discordapp.com/embed/avatars/0.png' },
          message: { ...(url.searchParams.get('message')?.trim() ? { content: url.searchParams.get('message').trim() } : {}), allowed_mentions: { parse: [] }, embeds: [{
            color: 0x00e054,
            author: { name: 'Kiwamari reviewed', url: 'https://letterboxd.com/' },
            title: 'Perfect Days (2023)',
            url: 'https://letterboxd.com/',
            description: '★★★★½ · ♥ · Rewatch\n\n*Contains spoilers*\n||A quiet film about routine \\*and\\* small joys.\n\nThe ending stays with you.||',
            thumbnail: { url: mockArt },
            footer: { text: 'Letterboxd · Watched 3 Dec 2026' },
            timestamp: new Date(Date.now() - 3600000).toISOString()
          }] }
        });
      }
      if (url.searchParams.get('letterboxd') === 'blobs') {
        const now = Date.now();
        return json(200, {
          'letterboxd-settings': { enabled: true, usernames: ['kiwamari', 'a_friend'], channelId: '333333333333333333', includeWatches: false, checkMinutes: 10, message: 'New film logged!' },
          'letterboxd-status': { checkedAt: now - 240000, feeds: { kiwamari: { seededAt: now - 86400000, seen: ['letterboxd-review-2', 'letterboxd-review-1'] }, a_friend: { seededAt: now - 3600000, seen: [] } }, requeued: [], lastError: null },
          'letterboxd-log': [
            { guid: 'letterboxd-review-2', at: now - 3600000, user: 'kiwamari', title: 'Perfect Days (2023)', url: 'https://letterboxd.com/', rating: 4.5 },
            { guid: 'letterboxd-review-1', at: now - 90000000, user: 'a_friend', title: 'Godzilla Minus One (2023)', url: 'https://letterboxd.com/', rating: 4 },
            { guid: 'letterboxd-watch-0', at: now - 900000000, user: 'kiwamari', title: 'Paddington 2 (2017)', url: 'https://letterboxd.com/', rating: null }
          ]
        });
      }
      if (url.searchParams.has('letterboxd')) {
        const now = Date.now();
        return json(200, {
          configured: true,
          checkMinutes: 10,
          settings: { enabled: true, usernames: ['kiwamari', 'a_friend'], channelId: '333333333333333333', includeWatches: false, checkMinutes: 10, message: 'New film logged!' },
          status: {
            checkedAt: now - 240000, seededAt: now - 86400000, feedUser: 'kiwamari', lastError: null,
          },
          logTotal: 2,
          log: [
            { guid: 'letterboxd-review-2', at: now - 3600000, user: 'kiwamari', title: 'Perfect Days (2023)', url: 'https://letterboxd.com/', rating: 4.5 },
            { guid: 'letterboxd-review-1', at: now - 90000000, user: 'a_friend', title: 'Godzilla Minus One (2023)', url: 'https://letterboxd.com/', rating: 4 }
          ]
        });
      }
      // Fake Discord bot panel, for UI design only.
      if (url.searchParams.has('wattnick')) {
        const now = Date.now();
        return json(200, {
          configured: true,
          inviteUrl: 'https://discord.com/oauth2/authorize?client_id=000000000000000000&scope=bot&permissions=134217728',
          settings: { enabled: true, nickBase: 'Kiwamari', appendToName: false, resetName: 'Alex', userId: '123456789012345678', guildIds: ['111111111111111111'], intervalMinutes: 1, restoreOnPause: true },
          status: { lastRunAt: now - 20000, lastNickAt: now - 20000, watts: 426, nicks: { '111111111111111111': 'Kiwamari 426W ⚡' }, lastError: null },
          guilds: [{ id: '111111111111111111', name: 'Besaid Island' }, { id: '222222222222222222', name: 'Gaming Friends' }],
          log: [
            { at: now - 20000, message: 'Nickname set to "Kiwamari 426W ⚡" in 1 server' },
            { at: now - 80000, message: 'Nickname set to "Kiwamari 1.31kW ⚡" in 1 server' },
            { at: now - 140000, message: 'Working again' },
            { at: now - 200000, message: 'Error: Discord refused: 111111111111111111: Missing Permissions' },
            { at: now - 260000, message: 'Bot resumed' },
            { at: now - 262000, message: 'Name changed to "Kiwamari"' }
          ],
          guildError: null,
          limits: { maxNickBase: 22, intervals: [1, 2, 5, 10, 15, 30, 60] }
        });
      }
      // Made-up five-minute readings for the last week, a day at a time, in the shape of
      // readSavedHistory (local days, which is close enough for the UI).
      // Made-up 10-second readings for a past day, in the shape of the archive's day files.
      // Today isn't archived yet, as on the real site.
      if (url.searchParams.has('energy-archive')) {
        if (!user?.isAdmin) return json(403, { error: 'Only the admin can see energy use' });
        const [year, month, day] = String(url.searchParams.get('energy-archive')).split('-').map(Number);
        const from = new Date(year, month - 1, day).getTime();
        if (!(from < new Date().setHours(0, 0, 0, 0))) return json(404, { error: 'That day has no 10-second archive yet' });
        const watts = Array.from({ length: 8640 }, (unused, slot) => Math.round(230 + 60 * Math.sin(slot / 90) + (slot % 1400 < 120 ? 2600 : 0)));
        return json(200, { date: url.searchParams.get('energy-archive'), from, step: 10, watts });
      }
      if (url.searchParams.has('energy-history')) {
        if (!user?.isAdmin) return json(403, { error: 'Only the admin can see energy use' });
        const now = Date.now();
        const dateOf = time => {
          const day = new Date(time);
          return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
        };
        const days = [];
        for (let back = 7; back >= 0; back--) days.push(dateOf(now - back * 86400000));
        const date = days.includes(url.searchParams.get('energy-history')) ? url.searchParams.get('energy-history') : days.at(-1);
        const [year, month, day] = date.split('-').map(Number);
        const from = new Date(year, month - 1, day).getTime();
        const to = new Date(year, month - 1, day + 1).getTime();
        const newest = Math.floor((now - 600000) / 300000) * 300000;
        const points = [];
        for (let time = from; time < to && time <= newest; time += 300000) {
          const hour = new Date(time).getHours();
          const evening = hour >= 17 && hour < 23 ? 450 : 0;
          const cooking = hour === 18 && time % 3600000 < 1200000 ? 1800 : 0;
          points.push([time, Math.round(220 + evening + cooking + 60 * Math.sin(time / 1700000))]);
        }
        return json(200, {
          days, date, from, to, points, complete: false, updatedAt: now - 120000, nextAt: now + 180000, error: null,
          archive: { savedDays: 7, firstSaved: days[0], lastSaved: days.at(-2), searching: false, nextAt: now + 86400000, error: null }
        });
      }
      if (url.searchParams.has('energy-live')) {
        if (!user?.isAdmin) return json(403, { error: 'Only the admin can see energy use' });
        const now = Date.now();
        const watts = time => {
          const minute = time / 60000;
          const fridge = Math.sin(minute / 6) > 0.2 ? 90 : 0;
          const kettle = minute % 23 < 3 ? 2800 : 0;
          return Math.round(240 + fridge + kettle + 35 * Math.sin(time / 47000) + 20 * Math.sin(time / 9000));
        };
        // Readings every 10 seconds, the newest about half a minute old, as from Octopus.
        const newest = Math.floor((now - 30000) / 10000) * 10000;
        const points = [];
        for (let time = newest - 3600000 + 10000; time <= newest; time += 10000) points.push([time, watts(time)]);
        const midnight = new Date(now).setHours(0, 0, 0, 0);
        const kwh = Math.round(((now - midnight) / 3600000) * 0.42 * 1000) / 1000;
        return json(200, {
          readAt: newest,
          demand: watts(newest),
          points,
          today: { kwh },
          updatedAt: now,
          paused: localStorage.getItem('mock-energy-paused') === 'true'
        });
      }
      // Made-up numbers in the shape of readEnergySummary (netlify/lib/octopus.mjs).
      if (url.searchParams.has('energy')) {
        if (!user?.isAdmin) return json(403, { error: 'Only the admin can see energy use' });
        const now = Date.now();
        const midnight = new Date(now).setHours(0, 0, 0, 0);
        const period = (from, days) => ({ from, to: now, kwh: Math.round(days * 8.4 * 1000) / 1000 });
        return json(200, {
          tariff: 'E-2R-VAR-22-11-01-C',
          latestReading: midnight,
          updatedAt: now,
          // Five past days of half hours: a made-up evening peak.
          days: [5, 4, 3, 2, 1].map(back => {
            const dayStart = midnight - back * 86400000;
            const readings = Array.from({ length: 48 }, (unused, half) => {
              const start = dayStart + half * 1800000;
              const kwh = Math.round((0.08 + 0.35 * Math.exp(-((half - 37 + back % 3) ** 2) / 18) + (half % 7) * 0.01) * 1000) / 1000;
              return [start, kwh];
            });
            return { date: new Date(dayStart).toLocaleDateString('en-CA'), readings };
          }),
          // 400 past days: more in winter, less at weekends, and some day-to-day wobble.
          trend: Array.from({ length: 400 }, (unused, index) => {
            const day = new Date(midnight - (400 - index) * 86400000);
            const kwh = 7 + 3 * Math.cos((day.getMonth() + 0.5) / 12 * 2 * Math.PI)
              + ([0, 6].includes(day.getDay()) ? 1.5 : 0) + Math.sin(index * 2.3) * 1.2;
            return [day.toLocaleDateString('en-CA'), Math.round(kwh * 1000) / 1000, 48];
          }),
          periods: {
            today: period(midnight, 0),
            yesterday: { ...period(midnight - 86400000, 1), to: midnight },
            week: period(midnight - 3 * 86400000, 3),
            month: period(midnight - 6 * 86400000, 6),
            year: period(midnight - 279 * 86400000, 279)
          }
        });
      }
      if (url.searchParams.has('users')) {
        const usernames = Object.keys(read(ACCOUNTS_KEY, {}))
          .sort((first, second) => first.localeCompare(second, undefined, { numeric: true, sensitivity: 'base' }));
        return json(200, {
          users: [ADMIN_USERNAME, ...usernames].map(username => ({
            username: displayName(username),
            isAdmin: username === ADMIN_USERNAME,
            isPremium: username === ADMIN_USERNAME || read(ACCOUNTS_KEY, {})[username]?.premium === true
          }))
        });
      }
      if (url.searchParams.has('profile')) {
        const username = findAccount(url.searchParams.get('profile'));
        if (!username) return json(404, { error: 'There is no account with that name' });
        return json(200, { profile: readProfile(username) });
      }
      const owner = url.searchParams.has('user') ? findAccount(url.searchParams.get('user')) : ADMIN_USERNAME;
      if (!owner) return json(404, { error: 'There is no account with that name' });
      return json(200, { games: read(gamesKey(owner), []).map(withoutRemovedGenre), owner: { username: displayName(owner) }, user });
    }

    const session = sessionUser(options.headers);
    if (!session) return json(401, { error: 'Please sign in again' });

    // Fake Debug switch, for UI design only.
    if (method === 'POST' && body?.action === 'debug') {
      return json(200, { debugUntil: body.on ? Date.now() + 3600000 : null });
    }

    // Fake live readings Pause / Resume, for UI design only: remembered so the button shows it.
    if (method === 'POST' && body?.action === 'energy-settings') {
      localStorage.setItem('mock-energy-paused', String(Boolean(body.paused)));
      return json(200, { paused: Boolean(body.paused) });
    }

    // Fake Home Suite commands, for UI design only: just enough for the buttons to change.
    if (method === 'POST' && body?.action === 'home-suite') {
      const speaker = mockSpeakers.find(({ id }) => id === body.speaker);
      if (speaker.asleep) return json(200, { speakers: mockSpeakers.map(each => (each === speaker ? { ...each, unconfirmed: true } : each)) });
      if (body.command === 'volume') speaker.volume = body.value;
      if (body.command === 'move') {
        const from = mockSpeakers.find(other => other.active);
        const { playing, track, trackUri, artist, image } = from;
        Object.assign(from, { active: false, playing: false, track: '', trackUri: '', artist: '', image: '' });
        Object.assign(speaker, { active: true, asleep: false, volume: speaker.volume ?? 30, supportsVolume: true, playing, track, trackUri, artist, image });
      }
      if (['music', 'playlist', 'play'].includes(body.command)) {
        for (const other of mockSpeakers) {
          if (other !== speaker) Object.assign(other, { active: false, playing: false, track: '', trackUri: '', artist: '', image: '' });
        }
        if (body.track) speaker.trackUri = body.track;
        Object.assign(speaker, { active: true, playing: true, image: mockArt, track: body.command === 'play' ? speaker.track || 'Mock track' : `Mock track from ${body.value}`, artist: 'Mock artist' });
      }
      if (body.command === 'pause' || body.command === 'stop') speaker.playing = false;
      return json(200, { speakers: mockSpeakers });
    }

    // Fake Letterboxd settings save and test post, for UI design only.
    if (method === 'POST' && body?.action === 'letterboxd-settings') {
      return json(200, { settings: { enabled: true, usernames: ['kiwamari'], channelId: '333333333333333333', includeWatches: false, checkMinutes: 10, ...body.settings } });
    }
    if (method === 'POST' && body?.action === 'letterboxd-remove') {
      return json(200, { removed: body.guid, logTotal: 1 });
    }
    if (method === 'POST' && body?.action === 'letterboxd-test') {
      return json(200, { title: 'Perfect Days' });
    }
    // Fake Discord bot settings save, for UI design only: echoes what was sent.
    if (method === 'POST' && body?.action === 'wattnick-settings') {
      return json(200, { settings: { enabled: true, nickBase: 'Kiwamari', appendToName: false, resetName: 'Alex', userId: '123456789012345678', guildIds: ['111111111111111111'], intervalMinutes: 1, restoreOnPause: true, ...body.settings } });
    }
    if (method === 'POST' && body?.action === 'clear-errors') {
      if (!session.isAdmin) return json(403, { error: 'Only the admin can clear errors' });
      localStorage.setItem(ERRORS_KEY, '[]');
      return json(200, { cleared: true });
    }

    if (method === 'POST' && body?.action === 'update-user') {
      if (!session.isAdmin) return json(403, { error: 'Only the admin can change accounts' });
      const username = findAccount(body.username);
      if (!username) return json(404, { error: 'There is no account with that name' });
      const color = body.color === undefined || body.color === '' ? null : cleanColor(body.color);
      if (color === null && body.color !== undefined && body.color !== '') return json(400, { error: 'Invalid colour' });
      if (body.premium !== undefined && typeof body.premium !== 'boolean') {
        return json(400, { error: 'Invalid premium setting' });
      }
      if (body.premium !== undefined && username !== ADMIN_USERNAME) {
        const accounts = read(ACCOUNTS_KEY, {});
        accounts[username] = { ...accounts[username], premium: body.premium };
        localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
      }
      if (body.color !== undefined) {
        const settings = read(SETTINGS_KEY, {});
        settings[username] = { ...settings[username], color };
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      }
      return json(200, { profile: readProfile(username) });
    }

    if (method === 'POST' && body?.action === 'delete-user') {
      if (!session.isAdmin) return json(403, { error: 'Only the admin can delete accounts' });
      const username = findAccount(body.username);
      if (!username) return json(404, { error: 'There is no account with that name' });
      if (username === ADMIN_USERNAME) return json(400, { error: 'The admin account cannot be deleted' });
      const accounts = read(ACCOUNTS_KEY, {});
      delete accounts[username];
      localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
      const settings = read(SETTINGS_KEY, {});
      delete settings[username];
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      localStorage.removeItem(gamesKey(username));
      const geminiUsers = read(GEMINI_USERS_KEY, {});
      delete geminiUsers[username];
      localStorage.setItem(GEMINI_USERS_KEY, JSON.stringify(geminiUsers));
      return json(200, { deleted: true });
    }

    if (method === 'POST' && body?.action === 'set-color') {
      const color = body.color === '' ? null : cleanColor(body.color);
      if (color === null && body.color !== '') return json(400, { error: 'Invalid colour' });
      const settings = read(SETTINGS_KEY, {});
      settings[session.account] = { ...settings[session.account], color };
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      return json(200, { color });
    }

    // Changes only ever go to the signed-in account's own backlog.
    const key = gamesKey(session.account);
    const games = read(key, []);

    if (method === 'POST' && body?.action === 'categorize') {
      if (!session.isAdmin) return json(403, { error: 'Only the admin can fill in genres' });
      const owner = typeof body.username === 'string' ? findAccount(body.username) : session.account;
      if (!owner) return json(404, { error: 'There is no account with that name' });
      if (!isPremium(owner)) return json(403, { error: 'Automatic genres need a premium account' });
      if (!validId(body.id)) return json(400, { error: 'Invalid game id' });
      const ownerKey = gamesKey(owner);
      const ownerGames = read(ownerKey, []);
      const index = ownerGames.findIndex(entry => entry.id === body.id);
      if (index === -1) return json(200, { game: null });
      let game = withoutRemovedGenre(ownerGames[index]);
      if (!game.category && !game.noGenre) {
        const category = mockCategory(game.title, owner);
        game = category ? { ...game, category } : { ...game, noGenre: true };
        ownerGames[index] = game;
        localStorage.setItem(ownerKey, JSON.stringify(ownerGames));
      }
      return json(200, { game });
    }

    if (method === 'POST') {
      const cleaned = cleanGame(body.game);
      if (!cleaned) return json(400, { error: 'Invalid game entry' });
      const game = withoutRemovedGenre(cleaned);
      const index = games.findIndex(entry => entry.id === game.id);
      if (index === -1 && games.length >= MAX_GAMES) return json(413, { error: 'Backlog is full' });
      const previous = games[index] && withoutRemovedGenre(games[index]);
      if (Number.isFinite(previous?.createdAt)) game.createdAt = previous.createdAt;
      if (!game.category && !game.noGenre && previous) {
        game.category = previous.category || '';
        if (previous.noGenre) game.noGenre = true;
      }
      // Only new games: an edit never asks Gemini, even for a game without a genre.
      if (index === -1 && !game.category && !game.noGenre && isPremium(session.account)) {
        const category = mockCategory(game.title, session.account);
        if (category) game.category = category;
        else game.noGenre = true;
      }
      if (index === -1) games.push(game);
      else games[index] = game;
      localStorage.setItem(key, JSON.stringify(games));
      return json(201, { game });
    }

    if (method === 'DELETE') {
      if (!validId(body.id)) return json(400, { error: 'Invalid game id' });
      localStorage.setItem(key, JSON.stringify(games.filter(entry => entry.id !== body.id)));
      return json(200, { deleted: true });
    }

    return json(405, { error: 'Method not allowed' });
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, options = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (`${url.origin}${url.pathname}`.replace(/\/$/, '') !== apiUrl) return realFetch(input, options);
    // Small delay so the "Checking account…" / "Saving…" states still show.
    await new Promise(resolve => setTimeout(resolve, 150));
    const response = await handle(url, options);
    if (url.searchParams.get('debug') !== '1') return response;
    // Fake debug details in the real API's shape, for the debug log's design only.
    const body = await response.clone().json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return response;
    const now = Date.now();
    body._debug = [{ at: now - 40, text: `Local mock: answered ${url.search || options.method || 'GET'} in this browser, nothing sent to Netlify` }];
    if (url.searchParams.has('energy-live')) {
      const run = Math.floor(now / 60000) * 60000 + 1000;
      body.jobLog = [
        { at: run, text: 'Blobs getWithMetadata site-stats/energy-live' },
        { at: run + 20, text: 'Blobs get site-stats/octopus-auth' },
        { at: run + 40, text: 'Octopus GraphQL query live' },
        { at: run + 600, text: 'Blobs setJSON site-stats/energy-live' },
        { at: run + 650, text: 'Discord PATCH /guilds/111111111111111111/members/123456789012345678' }
      ];
    }
    return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
  };

  document.addEventListener('DOMContentLoaded', () => {
    const badge = document.createElement('div');
    badge.textContent = 'Local mock API';
    badge.title = 'Backlog and accounts are stored in this browser only. Add ?mock=off to the URL to use the real API.';
    badge.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:9999;padding:4px 10px;'
      + 'border-radius:999px;background:#b45309;color:#fff;font:600 12px system-ui,sans-serif;opacity:.85;pointer-events:none';
    document.body.append(badge);
  });
})();
