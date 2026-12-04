// The Letterboxd posts' controls, in the admin panel on Kiwamari's profile page
// (js/profile.js), under the Discord nickname bot. The posting itself runs on Netlify
// (netlify/lib/letterboxd.mjs): the scheduled job checks the Letterboxd RSS feed every
// few minutes and the same Discord bot posts each new review to a channel. Here: the
// username and channel, on or paused, the log of everything posted, a preview of the
// next post, and "Post newest now" to try it. The status is read when the panel opens
// and after each change; it isn't polled, as it only changes every few minutes.
//
// The preview draws the exact message the server would send (?letterboxd=preview
// answers with it, built by the same code as the real post) the way Discord's dark
// theme shows it, including the bits of Discord markdown the post uses.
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
    const previewBox = html('div', 'discord-preview');
    previewBox.hidden = true;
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
    previewButton.addEventListener('click', async () => {
      if (!previewBox.hidden) {
        previewBox.hidden = true;
        previewButton.textContent = 'Preview';
        return;
      }
      previewButton.disabled = true;
      previewBox.hidden = false;
      previewBox.replaceChildren(html('p', 'profile-admin-note', 'Reading the feed…'));
      try {
        const preview = await request('GET', null, '?letterboxd=preview');
        previewBox.replaceChildren(
          html('p', 'bot-field-hint', preview.posted
            ? `"${preview.film}" has already been posted; shown as an example, it won't be posted again.`
            : `The next post: "${preview.film}".`),
          renderPreview(preview)
        );
        previewButton.textContent = 'Hide preview';
      } catch (failure) {
        previewBox.replaceChildren(html('p', 'bot-error', failure.message));
        previewButton.textContent = 'Hide preview';
      } finally {
        previewButton.disabled = false;
      }
    });

    showStatus();
    container.replaceChildren(head, error, previewBox, logTitle, logBox, form);
  }

  window.letterboxdBot = { show };
})();
