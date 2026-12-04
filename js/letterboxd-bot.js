// The Letterboxd posts' controls, in the admin panel on Kiwamari's profile page
// (js/profile.js), full width below the electricity and the Discord nickname bot. The
// posting itself runs on Netlify (netlify/lib/letterboxd.mjs): the scheduled job checks
// the Letterboxd RSS feed every few minutes and the same Discord bot posts each new
// review to a channel. Here: the username and channel, on or paused, the log of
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
    body.append(header, card);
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
    const { checkMinutes } = panel;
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
    const logTitle = html('div', 'bot-field-name bot-log-title');
    const logBox = html('div', 'bot-log');
    logBox.setAttribute('aria-label', 'Letterboxd posts');

    function showStatus() {
      badge.textContent = settings.enabled ? 'On' : 'Paused';
      badge.classList.toggle('is-on', settings.enabled);
      summary.textContent = !settings.enabled
        ? 'New reviews aren’t posted while paused'
        : [
          `Checks every ${checkMinutes} minutes`,
          status?.checkedAt ? `last checked ${timeFormat.format(status.checkedAt)}` : 'first check within a minute',
          status?.checkedAt && status.seededAt === status.checkedAt ? 'existing reviews noted, new ones will post' : null
        ].filter(Boolean).join(' · ');
      toggle.textContent = settings.enabled ? 'Pause' : 'Turn on';
      error.textContent = status?.lastError ? `${timeFormat.format(status.lastError.at)}: ${status.lastError.message}` : '';
      logTitle.textContent = logTotal > log.length ? `Posted (${logTotal}, newest ${log.length} shown)` : `Posted (${logTotal})`;
      logBox.replaceChildren(...(log.length
        ? log.map(entry => {
          const line = html('div', 'bot-log-line');
          const text = html('span');
          text.append(link(entry.title, entry.url), entry.rating ? ` ${stars(entry.rating)}` : '');
          line.append(html('time', 'bot-log-time', dayFormat.format(entry.at)), text);
          return line;
        })
        : [html('div', 'bot-log-line bot-log-empty', 'Nothing posted yet. Every post is kept here, and nothing in it is posted again.')]));
    }

    // ---------- Settings ----------

    const form = html('form', 'bot-form');
    const username = html('input');
    username.value = settings.username;
    username.placeholder = 'username';
    username.autocomplete = 'off';
    const channelId = html('input');
    channelId.inputMode = 'numeric';
    channelId.value = settings.channelId;
    channelId.placeholder = '17 to 20 digits';
    const watchesLabel = html('label', 'bot-check');
    const watches = html('input');
    watches.type = 'checkbox';
    watches.checked = settings.includeWatches;
    watchesLabel.append(watches, html('span', '', 'Also post films logged without a review'));

    const save = html('button', 'button-primary', 'Save');
    save.type = 'submit';
    const saveNote = html('span', 'bot-save-note');
    saveNote.setAttribute('role', 'status');
    const saveRow = html('div', 'bot-save');
    saveRow.append(save, saveNote);

    form.append(
      field('Letterboxd username', username, 'As in letterboxd.com/username. Its public RSS feed is read.'),
      field('Channel ID', channelId, 'Right-click the channel in Discord → Copy Channel ID (with Developer Mode on). The bot needs View Channel, Send Messages and Embed Links there: if it joined the server before these posts were added, open "Invite to a server" again for that server.'),
      watchesLabel,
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
    }

    async function send(changes, button) {
      button.disabled = true;
      saveNote.textContent = 'Saving…';
      try {
        settings = (await request('POST', { action: 'letterboxd-settings', settings: changes })).settings;
        saveNote.textContent = settings.enabled ? 'Saved. Checked within a minute.' : 'Saved.';
        await refresh();
      } catch (failure) {
        saveNote.textContent = failure.message;
      } finally {
        button.disabled = false;
      }
    }

    form.addEventListener('submit', event => {
      event.preventDefault();
      send({ username: username.value, channelId: channelId.value, includeWatches: watches.checked }, save);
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

    const previewPane = html('div', 'letterboxd-preview');
    previewPane.hidden = true;
    const steps = html('ol', 'letterboxd-steps');
    steps.setAttribute('aria-live', 'polite');
    const feedTitle = html('div', 'bot-field-name');
    const feedList = html('ul', 'letterboxd-feed');
    const feedSection = html('div', 'letterboxd-feed-section');
    feedSection.hidden = true;
    feedSection.append(feedTitle, feedList);
    const messageBox = html('div', 'letterboxd-message');
    previewPane.append(html('div', 'bot-field-name', 'Preview'), steps, messageBox, feedSection);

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
      feedTitle.textContent = `In the feed now (${feed.length}): ${counts.filter(([, count]) => count).map(([state, count]) => `${count} ${STATE_LABELS[state].toLowerCase()}`).join(', ')}. Click one to preview it.`;
      feedList.replaceChildren(...feed.map(entry => {
        const row = html('li');
        const button = html('button', `letterboxd-entry${entry.guid === selected ? ' is-selected' : ''}`);
        button.type = 'button';
        button.title = entry.reason;
        const name = html('span', 'letterboxd-entry-title', entry.year ? `${entry.title} (${entry.year})` : entry.title);
        const details = [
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

    async function previewEntry(entry) {
      const shown = ++previewVersion;
      showFeed(entry.guid);
      messageBox.replaceChildren();
      const building = step(`Building the post for "${entry.title}" and asking Discord for the bot's name and avatar…`);
      try {
        const preview = await request('GET', null, `?letterboxd=preview&guid=${encodeURIComponent(entry.guid)}`);
        if (shown !== previewVersion) return;
        building.done(`Built the post for "${preview.film}", exactly as the bot sends it`);
        messageBox.replaceChildren(
          html('p', 'bot-field-hint', {
            new: 'This is posted at the next check.',
            posted: 'Already posted, so it won’t be posted again: shown as an example.',
            old: 'This was in the feed before the posts were turned on, so it won’t be posted: shown as an example.',
            skipped: `${entry.reason}: shown as it would look.`
          }[entry.state] || ''),
          renderPreview(preview)
        );
      } catch (failure) {
        if (shown === previewVersion) building.fail(`Couldn't build the post: ${failure.message}`);
      }
    }

    async function runPreview() {
      previewVersion++;
      previewButton.disabled = true;
      previewPane.hidden = false;
      steps.replaceChildren();
      messageBox.replaceChildren();
      feedSection.hidden = true;
      const reading = step(`Reading the RSS feed at letterboxd.com/${settings.username || '…'}/rss/…`);
      try {
        const answer = await request('GET', null, '?letterboxd=feed');
        feed = answer.entries;
        const fresh = feed.filter(entry => entry.state === 'new').length;
        reading.done(`Read the feed: ${feed.length} ${feed.length === 1 ? 'entry' : 'entries'}, ${fresh} new`);
        feedSection.hidden = false;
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

    // TEMPORARY: "Test ratings page" (?letterboxd=probe) shows what the Netlify function
    // gets from the member's public films pages, as text to copy into a chat about it.
    const probeButton = html('button', 'profile-button', 'Test ratings page');
    probeButton.type = 'button';
    actions.prepend(probeButton);
    const probeBox = html('div', 'letterboxd-probe');
    probeBox.hidden = true;
    probeButton.addEventListener('click', async () => {
      probeButton.disabled = true;
      probeBox.hidden = false;
      const output = html('pre', 'bot-log letterboxd-probe-output', 'Asking Netlify to fetch your films pages from Letterboxd…');
      const copy = html('button', 'profile-button', 'Copy');
      copy.type = 'button';
      copy.hidden = true;
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(output.textContent);
          copy.textContent = 'Copied';
        } catch {
          copy.textContent = 'Select the text and copy it';
        }
      });
      probeBox.replaceChildren(html('div', 'bot-field-name', 'Ratings page test (temporary)'), output, copy);
      try {
        const result = await request('GET', null, '?letterboxd=probe');
        output.textContent = JSON.stringify(result, null, 2);
        copy.hidden = false;
      } catch (failure) {
        output.textContent = `The test failed: ${failure.message}`;
      } finally {
        probeButton.disabled = false;
      }
    });

    showStatus();
    const side = html('div', 'letterboxd-side');
    side.append(logTitle, logBox, form);
    const grid = html('div', 'letterboxd-grid');
    grid.append(side, previewPane);
    container.replaceChildren(head, error, probeBox, grid);
  }

  window.letterboxdBot = { show };
})();
