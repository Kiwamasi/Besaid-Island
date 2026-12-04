// The Letterboxd posts' controls, in the admin panel on Kiwamari's profile page
// (js/profile.js), full width below the electricity and the Discord nickname bot. The
// posting itself runs on Netlify (netlify/lib/letterboxd.mjs): the scheduled job checks
// the Letterboxd RSS feeds every few minutes and the same Discord bot posts each new
// review to a channel. Here: the usernames (one or more) and channel, on or paused, the log of
// everything posted, a preview, and "Post newest now" to try it. The status is read when
// the panel opens and after each change; it isn't polled, as it only changes every few
// minutes.
//
// Preview shows each step as it happens: reading the feed (?letterboxd=feed, every entry
// with what the scheduled check makes of it: new, old, posted or skipped), picking the
// next one to post, then building its post (?letterboxd=preview&guid=…, the exact
// message the server would send, built by the same code as the real post), drawn the
// way Discord's dark theme shows it, including the bits of Discord markdown it uses.
// Any entry in the feed list can be clicked to preview that one instead.
//
// window.letterboxdBot.show(container, request): request is siteAccount.request.
(() => {
  const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
  const dayFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const dateFormat = new Intl.DateTimeFormat(undefined, { day: '2-digit', month: '2-digit', year: 'numeric' });
  const stars = rating => '★'.repeat(Math.floor(rating)) + (rating % 1 ? '½' : '');

  function html(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function field(labelText, control, hint) {
    const label = html('label', 'form-field bot-field');
    label.append(html('span', 'bot-field-name', labelText), control);
    if (hint) label.append(html('span', 'bot-field-hint', hint));
    return label;
  }

  // A form field that spans both of the settings' columns.
  function wide(element) {
    element.classList.add('is-wide');
    return element;
  }

  function link(text, href, className) {
    const anchor = html('a', className, text);
    anchor.href = href;
    anchor.target = '_blank';
    anchor.rel = 'noopener';
    return anchor;
  }

  // ---------- Discord-style preview ----------

  // How Discord words a time: "Today at 20:15", "Yesterday at 20:15", else the date and time.
  function discordTime(time) {
    const day = new Date(time).setHours(0, 0, 0, 0);
    const today = new Date().setHours(0, 0, 0, 0);
    if (day === today) return `Today at ${timeFormat.format(time)}`;
    if (day === today - 86400000) return `Yesterday at ${timeFormat.format(time)}`;
    return `${dateFormat.format(time)} ${timeFormat.format(time)}`;
  }

  // Index of the next unescaped delimiter from start, or -1.
  function findClose(text, start, delimiter) {
    for (let index = start; index < text.length; index++) {
      if (text[index] === '\\') index++;
      else if (text.startsWith(delimiter, index)) return index;
    }
    return -1;
  }

  // The Discord markdown the post can contain: \ escapes, ||spoilers|| (click to show,
  // as in Discord), **bold**, *italics* and [links](url). Anything else stays as text.
  function markdown(text) {
    const nodes = [];
    let plain = '';
    const flush = () => {
      if (plain) nodes.push(document.createTextNode(plain));
      plain = '';
    };
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (char === '\\' && index + 1 < text.length && /[^\w\s]/.test(text[index + 1])) {
        plain += text[++index];
        continue;
      }
      const wrapped = [['||', 'span', 'discord-spoiler'], ['**', 'strong', ''], ['*', 'em', '']]
        .find(([delimiter]) => text.startsWith(delimiter, index));
      if (wrapped) {
        const [delimiter, tag, className] = wrapped;
        const close = findClose(text, index + delimiter.length, delimiter);
        if (close > index + delimiter.length) {
          flush();
          const element = html(tag, className);
          element.append(...markdown(text.slice(index + delimiter.length, close)));
          if (className) {
            element.tabIndex = 0;
            element.setAttribute('role', 'button');
            element.title = 'Spoiler: click to show';
            const reveal = () => element.classList.add('is-shown');
            element.addEventListener('click', reveal);
            element.addEventListener('keydown', event => (event.key === 'Enter' || event.key === ' ') && reveal());
          }
          nodes.push(element);
          index = close + delimiter.length - 1;
          continue;
        }
      }
      const linkMatch = char === '[' && text.slice(index).match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/);
      if (linkMatch) {
        flush();
        nodes.push(link(linkMatch[1], linkMatch[2], 'discord-link'));
        index += linkMatch[0].length - 1;
        continue;
      }
      plain += char;
    }
    flush();
    return nodes;
  }

  function renderPreview({ bot, message }) {
    const embed = message.embeds[0];
    const box = html('div', 'discord-message');
    const avatar = html('img', 'discord-avatar');
    avatar.src = bot.avatar;
    avatar.alt = '';
    const body = html('div', 'discord-body');
    const header = html('div', 'discord-header');
    header.append(html('span', 'discord-name', bot.name), html('span', 'discord-app', 'APP'), html('span', 'discord-time', discordTime(Date.now())));

    const card = html('div', 'discord-embed');
    card.style.borderLeftColor = `#${embed.color.toString(16).padStart(6, '0')}`;
    const main = html('div', 'discord-embed-main');
    if (embed.author) {
      main.append(embed.author.url ? link(embed.author.name, embed.author.url, 'discord-embed-author') : html('div', 'discord-embed-author', embed.author.name));
    }
    if (embed.title) main.append(embed.url ? link(embed.title, embed.url, 'discord-embed-title') : html('div', 'discord-embed-title', embed.title));
    if (embed.description) {
      const description = html('div', 'discord-embed-description');
      description.append(...markdown(embed.description));
      main.append(description);
    }
    const footerParts = [embed.footer?.text, embed.timestamp && discordTime(Date.parse(embed.timestamp))].filter(Boolean);
    if (footerParts.length) main.append(html('div', 'discord-embed-footer', footerParts.join(' • ')));
    card.append(main);
    if (embed.thumbnail) {
      const thumb = html('img', 'discord-embed-thumb');
      thumb.src = embed.thumbnail.url;
      thumb.alt = '';
      card.append(thumb);
    }
    body.append(header);
    // The message text (the panel's "Message with each post") sits above the embed.
    if (message.content) {
      const content = html('div', 'discord-content');
      content.append(...markdown(message.content));
      body.append(content);
    }
    body.append(card);
    box.append(avatar, body);
    return box;
  }

  // ---------- Panel ----------

  let version = 0;

  async function show(container, request) {
    const shownVersion = ++version;
    container.replaceChildren(html('p', 'profile-admin-note', 'Loading…'));
    let panel;
    try {
      panel = await request('GET', null, '?letterboxd');
    } catch (error) {
      if (shownVersion === version) container.replaceChildren(html('p', 'profile-admin-note', error.message));
      return;
    }
    if (shownVersion !== version) return;
    // An older Netlify service doesn't know ?letterboxd and answers with a backlog instead.
    if (typeof panel.configured !== 'boolean') {
      container.replaceChildren(html('p', 'profile-admin-note', 'The Netlify service is out of date: redeploy it (Netlify → Deploys → Trigger deploy).'));
      return;
    }
    if (!panel.configured) {
      container.replaceChildren(html('p', 'profile-admin-note', 'Uses the Discord bot above, which isn’t set up yet.'));
      return;
    }
    render(container, request, panel);
  }

  function render(container, request, panel) {
    let { settings, status, log = [], logTotal = 0 } = panel;
    const badge = html('span', 'bot-badge');
    const summary = html('span', 'bot-summary');
    const toggle = html('button', 'profile-button');
    toggle.type = 'button';
    const previewButton = html('button', 'profile-button', 'Preview');
    previewButton.type = 'button';
    const test = html('button', 'profile-button', 'Post newest now');
    test.type = 'button';
    const actions = html('div', 'bot-actions');
    actions.append(previewButton, test, toggle);
    const head = html('div', 'bot-head');
    head.append(badge, summary, actions);
    const error = html('p', 'bot-error');
    const logTitle = html('div', 'letterboxd-heading');
    const logBox = html('div', 'bot-log');
    logBox.setAttribute('aria-label', 'Letterboxd posts');

    function showLastCheck() {
      const at = status?.checkedAt;
      if (!at) {
        lastCheck.textContent = settings.enabled ? 'Not checked yet: first check within a minute' : 'Not checked yet';
        return;
      }
      const ago = Math.round((Date.now() - at) / 60000);
      const parts = [`Last checked ${timeFormat.format(at)} (${ago < 1 ? 'just now' : `${ago} min ago`})`];
      if (settings.enabled) {
        // The scheduled job runs once a minute, so the check lands within a minute of this.
        const next = at + settings.checkMinutes * 60000;
        parts.push(next <= Date.now() ? 'next within a minute' : `next about ${timeFormat.format(next)}`);
      } else {
        parts.push('paused');
      }
      lastCheck.textContent = parts.join(' · ');
    }

    function showStatus() {
      showLastCheck();
      badge.textContent = settings.enabled ? 'On' : 'Paused';
      badge.classList.toggle('is-on', settings.enabled);
      summary.textContent = !settings.enabled
        ? 'New reviews aren’t posted while paused'
        : [
          settings.checkMinutes === 1 ? 'Checks every minute' : `Checks every ${settings.checkMinutes} minutes`,
          status?.checkedAt ? `last checked ${timeFormat.format(status.checkedAt)}` : 'first check within a minute',
          status?.checkedAt && status.seededAt === status.checkedAt ? 'existing reviews noted, new ones will post' : null
        ].filter(Boolean).join(' · ');
      toggle.textContent = settings.enabled ? 'Pause' : 'Turn on';
      error.textContent = status?.lastError ? `${timeFormat.format(status.lastError.at)}: ${status.lastError.message}` : '';
      logTitle.textContent = logTotal > log.length ? `Posted (${logTotal}, newest ${log.length} shown)` : `Posted (${logTotal})`;
      logBox.replaceChildren(...(log.length
        ? log.map(logLine)
        : [html('div', 'bot-log-line bot-log-empty', 'Nothing posted yet. Every post is kept here, and nothing in it is posted again.')]));
    }

    // One line of the posted log, with ✕ to take it out (here and in the blob status).
    function logLine(entry) {
      const line = html('div', 'bot-log-line');
      const text = html('span');
      // Whose it was, once there's more than one account.
      if (entry.user && (settings.usernames || []).length > 1) text.append(`${entry.user}: `);
      text.append(link(entry.title, entry.url), entry.rating ? ` ${stars(entry.rating)}` : '');
      const remove = html('button', 'bot-log-remove', '✕');
      remove.type = 'button';
      remove.title = 'Take out of the log, so it’s posted again at the next check';
      remove.setAttribute('aria-label', `Take ${entry.title} out of the log`);
      remove.addEventListener('click', () => removeEntry(entry, remove));
      line.append(html('time', 'bot-log-time', dayFormat.format(entry.at)), text, remove);
      return line;
    }

    // ---------- Settings ----------

    const form = html('form', 'bot-form');
    const usernames = html('input');
    usernames.value = (settings.usernames || []).join(', ');
    usernames.placeholder = 'username, another_username';
    usernames.autocomplete = 'off';
    usernames.spellcheck = false;
    const channelId = html('input');
    channelId.inputMode = 'numeric';
    channelId.value = settings.channelId;
    channelId.placeholder = '17 to 20 digits';
    const watchesLabel = html('label', 'bot-check');
    const watches = html('input');
    watches.type = 'checkbox';
    watches.checked = settings.includeWatches;
    watchesLabel.append(watches, html('span', '', 'Also post films logged without a review'));
    const minutes = html('input');
    minutes.type = 'number';
    minutes.min = '1';
    minutes.max = '1440';
    minutes.step = '1';
    minutes.inputMode = 'numeric';
    minutes.value = String(settings.checkMinutes);
    // Beside the minutes: when the feeds were last checked and when the next check is.
    const lastCheck = html('span', 'letterboxd-last-check');
    lastCheck.setAttribute('aria-live', 'polite');
    const minutesRow = html('div', 'letterboxd-minutes-row');
    minutesRow.append(minutes, lastCheck);
    const messageText = html('textarea', 'bot-message');
    messageText.rows = 3;
    messageText.maxLength = 1000;
    messageText.value = settings.message || '';
    messageText.placeholder = 'Optional';

    const save = html('button', 'button-primary', 'Save');
    save.type = 'submit';
    const saveNote = html('span', 'bot-save-note');
    saveNote.setAttribute('role', 'status');
    const saveRow = html('div', 'bot-save');
    saveRow.append(save, saveNote);

    form.append(
      field('Letterboxd usernames', usernames, 'As in letterboxd.com/username. For more than one, separate them with commas (up to 10). Each account’s public RSS feed is read, and an account you add starts with its next entry: what’s already in its feed isn’t posted.'),
      field('Channel ID', channelId, 'Right-click the channel in Discord → Copy Channel ID (with Developer Mode on). The bot needs View Channel, Send Messages and Embed Links there: if it joined the server before these posts were added, open "Invite to a server" again for that server.'),
      wide(field('Message with each post', messageText, 'Sent above every film’s embed, with Discord formatting (**bold**, *italic*). Mentions show but don’t ping anyone. Up to 1000 characters.')),
      wide(field('Check the feed every (minutes)', minutesRow, '1 to 1440. A new entry posts at the next check after it shows up in the feed.')),
      wide(watchesLabel),
      saveRow
    );

    async function refresh() {
      try {
        const fresh = await request('GET', null, '?letterboxd');
        if (fresh.configured) ({ settings, status, log = [], logTotal = 0 } = fresh);
      } catch {
        // Keeps what it had.
      }
      showStatus();
      if (blobsToggle.checked) loadBlobs();
    }

    // The log's ✕: out of the log, and back to 'new' for the next check.
    async function removeEntry(entry, button) {
      if (!window.confirm(`Take "${entry.title}" out of the log?

It will be posted again at the next check, if it's still in the feed.`)) return;
      button.disabled = true;
      saveNote.textContent = 'Removing…';
      try {
        await request('POST', { action: 'letterboxd-remove', guid: entry.guid });
        saveNote.textContent = `Took "${entry.title}" out of the log.`;
        await refresh();
      } catch (failure) {
        saveNote.textContent = failure.message;
        button.disabled = false;
      }
    }

    // ---------- Blob status ----------

    // The blobs as stored (?letterboxd=blobs), loaded when ticked and again after every
    // change on the panel: every film in the posted log (not just the newest the panel
    // shows), each with ✕ to take it out so it's posted again, then the raw settings,
    // status and log.
    const blobsLabel = html('label', 'bot-check');
    const blobsToggle = html('input');
    blobsToggle.type = 'checkbox';
    blobsLabel.append(blobsToggle, html('span', '', 'Show current blob status'));
    const blobsLogTitle = html('div', 'letterboxd-heading');
    const blobsLog = html('div', 'bot-log letterboxd-blobs-log');
    const blobsRaw = html('pre', 'bot-log letterboxd-blobs-output');
    const blobsRawBox = html('details', 'letterboxd-blobs-raw');
    blobsRawBox.append(html('summary', '', 'Raw blobs (settings, status and log)'), blobsRaw);
    const blobsContent = html('div', 'letterboxd-blobs-content');
    blobsContent.hidden = true;
    blobsContent.append(blobsLogTitle, blobsLog, blobsRawBox);
    const blobsBox = html('div', 'letterboxd-blobs');
    blobsBox.append(blobsLabel, blobsContent);
    let blobsVersion = 0;
    async function loadBlobs() {
      const shownVersion = ++blobsVersion;
      if (!blobsRaw.textContent) blobsLogTitle.textContent = 'Loading…';
      try {
        const blobs = await request('GET', null, '?letterboxd=blobs');
        if (shownVersion !== blobsVersion) return;
        const all = Array.isArray(blobs['letterboxd-log']) ? blobs['letterboxd-log'] : [];
        blobsLogTitle.textContent = `Every film in the posted log (${all.length})`;
        blobsLog.replaceChildren(...(all.length
          ? all.map(logLine)
          : [html('div', 'bot-log-line bot-log-empty', 'The log is empty.')]));
        blobsRaw.textContent = JSON.stringify(blobs, null, 2);
      } catch (failure) {
        if (shownVersion === blobsVersion) blobsLogTitle.textContent = `Could not load: ${failure.message}`;
      }
    }
    blobsToggle.addEventListener('change', () => {
      blobsContent.hidden = !blobsToggle.checked;
      blobsRaw.textContent = '';
      blobsLog.replaceChildren();
      if (blobsToggle.checked) loadBlobs();
    });

    async function send(changes, button) {
      button.disabled = true;
      saveNote.textContent = 'Saving…';
      try {
        settings = (await request('POST', { action: 'letterboxd-settings', settings: changes })).settings;
        saveNote.textContent = settings.enabled ? 'Saved. Checked within a minute.' : 'Saved.';
        await refresh();
        // The preview's "not saved yet" note no longer applies.
        if (previewed) previewEntry(previewed, true);
      } catch (failure) {
        saveNote.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    }

    form.addEventListener('submit', event => {
      event.preventDefault();
      send({ usernames: usernames.value, channelId: channelId.value, includeWatches: watches.checked, checkMinutes: Number(minutes.value), message: messageText.value }, save);
    });
    toggle.addEventListener('click', () => send({ enabled: !settings.enabled }, toggle));
    test.addEventListener('click', async () => {
      test.disabled = true;
      saveNote.textContent = 'Posting…';
      try {
        const result = await request('POST', { action: 'letterboxd-test' });
        saveNote.textContent = `Posted "${result.title}".`;
        await refresh();
      } catch (failure) {
        saveNote.textContent = failure.message;
      } finally {
        test.disabled = false;
      }
    });

    // ---------- Preview: steps, the feed, the post ----------

    const previewPane = html('section', 'letterboxd-preview');
    const previewEmpty = html('p', 'letterboxd-empty', 'Press Preview to read the feeds and see the next post exactly as it will look in Discord.');
    const steps = html('ol', 'letterboxd-steps');
    steps.setAttribute('aria-live', 'polite');
    const feedTitle = html('div', 'bot-field-name');
    const feedList = html('ul', 'letterboxd-feed');
    feedTitle.className = 'letterboxd-heading';
    feedTitle.textContent = 'In the feed now';
    const feedNote = html('p', 'letterboxd-empty', 'Every entry in the feeds appears here after Preview, marked new, old, posted or skipped.');
    const feedSection = html('section', 'letterboxd-feed-section');
    feedList.hidden = true;
    feedSection.append(feedTitle, feedNote, feedList);
    const messageBox = html('div', 'letterboxd-message');
    previewPane.append(html('div', 'letterboxd-heading', 'Preview'), previewEmpty, steps, messageBox);

    // A line in the steps list; answers with done(text) and fail(text) to finish it.
    function step(text) {
      const item = html('li', 'letterboxd-step is-working');
      const label = html('span', '', text);
      const time = html('span', 'letterboxd-step-time');
      item.append(label, time);
      steps.append(item);
      const started = performance.now();
      const finish = (className, finalText) => {
        item.className = `letterboxd-step ${className}`;
        label.textContent = finalText;
        time.textContent = `${((performance.now() - started) / 1000).toFixed(1)} s`;
      };
      return { done: finalText => finish('is-done', finalText), fail: finalText => finish('is-failed', finalText) };
    }

    const STATE_LABELS = { new: 'New', old: 'Old', posted: 'Posted', skipped: 'Skipped' };
    let feed = [];
    let previewVersion = 0;

    function showFeed(selected) {
      const counts = Object.keys(STATE_LABELS).map(state => [state, feed.filter(entry => entry.state === state).length]);
      feedTitle.textContent = `In the feed now (${feed.length})`;
      feedNote.textContent = feed.length
        ? `${counts.filter(([, count]) => count).map(([state, count]) => `${count} ${STATE_LABELS[state].toLowerCase()}`).join(', ')}. Click one to preview it.`
        : 'The feeds are empty.';
      feedList.hidden = !feed.length;
      feedList.replaceChildren(...feed.map(entry => {
        const row = html('li');
        const button = html('button', `letterboxd-entry${entry.guid === selected ? ' is-selected' : ''}`);
        button.type = 'button';
        button.title = entry.reason;
        const name = html('span', 'letterboxd-entry-title', entry.year ? `${entry.title} (${entry.year})` : entry.title);
        const details = [
          (settings.usernames || []).length > 1 ? entry.user : null,
          entry.rating ? stars(entry.rating) : null,
          entry.liked ? '♥' : null,
          entry.rewatch ? 'Rewatch' : null,
          entry.kind === 'list' ? 'List' : entry.kind === 'watch' ? 'No review' : null,
          entry.publishedAt ? dayFormat.format(entry.publishedAt) : null
        ].filter(Boolean).join(' · ');
        button.append(
          html('span', `letterboxd-state is-${entry.state}`, STATE_LABELS[entry.state]),
          name,
          html('span', 'letterboxd-entry-details', details),
          html('span', 'letterboxd-entry-reason', entry.reason)
        );
        button.addEventListener('click', () => previewEntry(entry));
        row.append(button);
        return row;
      }));
    }

    // The entry being previewed, so typing in the message box can build it again.
    let previewed = null;

    // Built on the server by the same code as the real post, with the message box's
    // text as it is now (saved or not). rebuild is a rebuild after typing: no new step,
    // and the old post stays up until the new one arrives.
    async function previewEntry(entry, rebuild = false) {
      const shown = ++previewVersion;
      previewed = entry;
      const draft = messageText.value;
      if (!rebuild) {
        showFeed(entry.guid);
        messageBox.replaceChildren();
      }
      const building = rebuild ? null : step(`Building the post for "${entry.title}" and asking Discord for the bot's name and avatar…`);
      try {
        const preview = await request('GET', null, `?letterboxd=preview&guid=${encodeURIComponent(entry.guid)}&message=${encodeURIComponent(draft)}`);
        if (shown !== previewVersion) return;
        building?.done(`Built the post for "${preview.film}", exactly as the bot sends it`);
        const unsaved = draft.trim() !== (settings.message || '');
        messageBox.replaceChildren(
          html('p', 'bot-field-hint', {
            new: 'This is posted at the next check.',
            posted: 'Already posted, so it won’t be posted again: shown as an example.',
            old: 'This was in the feed before the posts were turned on, so it won’t be posted: shown as an example.',
            skipped: `${entry.reason}: shown as it would look.`
          }[entry.state] || ''),
          ...(unsaved ? [html('p', 'bot-field-hint letterboxd-unsaved', 'Shown with the message as typed, which isn’t saved yet: press Save for the bot to use it.')] : []),
          renderPreview(preview)
        );
      } catch (failure) {
        if (shown !== previewVersion) return;
        if (building) building.fail(`Couldn't build the post: ${failure.message}`);
        else messageBox.prepend(html('p', 'bot-error', `Couldn't rebuild the post: ${failure.message}`));
      }
    }

    // Typing in the message box rebuilds the post shown, once typing pauses.
    let rebuildTimer = null;
    messageText.addEventListener('input', () => {
      if (!previewed) return;
      clearTimeout(rebuildTimer);
      rebuildTimer = setTimeout(() => previewEntry(previewed, true), 700);
    });

    async function runPreview() {
      previewVersion++;
      previewButton.disabled = true;
      previewEmpty.hidden = true;
      steps.replaceChildren();
      messageBox.replaceChildren();
      feedNote.textContent = 'Reading…';
      feedList.hidden = true;
      const names = settings.usernames || [];
      const reading = step(names.length === 1
        ? `Reading the RSS feed at letterboxd.com/${names[0]}/rss/…`
        : `Reading ${names.length} RSS feeds (${names.join(', ')})…`);
      try {
        const answer = await request('GET', null, '?letterboxd=feed');
        feed = answer.entries;
        const fresh = feed.filter(entry => entry.state === 'new').length;
        reading.done(`Read ${names.length === 1 ? 'the feed' : 'the feeds'}: ${feed.length} ${feed.length === 1 ? 'entry' : 'entries'}, ${fresh} new`);
        // The others were read, so these are noted and the preview carries on.
        for (const { user, message } of answer.failed || []) step(`Reading ${user}’s feed…`).fail(`Couldn't read ${user}’s feed: ${message}`);
        // The next one the check would post (the oldest new one), else the newest
        // that could be posted, else the newest entry of all.
        const pick = feed.filter(entry => entry.state === 'new').at(-1)
          || feed.find(entry => entry.state === 'posted' || entry.state === 'old')
          || feed[0];
        if (!pick) {
          step('Picking an entry…').fail('The feed is empty: nothing to preview');
          showFeed(null);
          return;
        }
        step('Picking an entry…').done(pick.state === 'new'
          ? `Picked "${pick.title}": the next one to be posted`
          : `Nothing new to post, so showing "${pick.title}" as an example`);
        await previewEntry(pick);
      } catch (failure) {
        reading.fail(`Couldn't read the feed: ${failure.message}`);
      } finally {
        previewButton.disabled = false;
        previewButton.textContent = 'Preview again';
      }
    }
    previewButton.addEventListener('click', runPreview);

    showStatus();
    // Settings and the posted log side by side, then the preview and the feed list
    // (css/profile.css lays them out, stacking them on narrow screens).
    const settingsSection = html('section', 'letterboxd-settings');
    settingsSection.append(html('div', 'letterboxd-heading', 'Settings'), form);
    const postedSection = html('section', 'letterboxd-posted');
    postedSection.append(logTitle, logBox);
    const grid = html('div', 'letterboxd-grid');
    grid.append(settingsSection, postedSection, previewPane, feedSection);
    container.replaceChildren(head, error, grid, blobsBox);
    // Keeps "x min ago" current; stops once the panel is drawn again or taken away.
    const ticker = setInterval(() => {
      if (!lastCheck.isConnected) clearInterval(ticker);
      else showLastCheck();
    }, 20000);
  }

  window.letterboxdBot = { show };
})();
