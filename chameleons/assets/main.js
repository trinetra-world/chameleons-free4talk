/**
 * main.js — Free4Talk UI controller for Chameleons & Modern Girgit.
 *
 * Best practices enforced:
 * - Zero raw innerHTML interpolation (XSS-safe DOM builder)
 * - Every participant name & avatar rendered via Free4Talk's external-app-client.html iframe
 * - Iframe nodes cached by type+id+size so timers never reload/flicker profile iframes
 * - Audio strictly muted when DISPLAY_MODE === 'MINIMIZED'
 * - Graceful owner-disconnect overlay
 * - Safe Solo Preview mode ONLY when opened directly outside an iframe
 */
(function () {
  'use strict';

  const SDK = window.Free4TalkSDK;
  const AudioFX = window.ChameleonAudio;
  const Words = window.ChameleonWords;
  const EngineMod = window.ChameleonEngine;

  const appRoot = document.getElementById('app');

  const bridge = SDK.createBridge();
  let engine = null;
  let snapshot = {
    state: null,
    myReveal: null,
    cluePeek: null,
    roomChat: [],
    girgitChat: [],
    ownerConnected: true,
  };

  let activeChatTab = 'room'; // 'room' | 'girgit'
  let tickTimer = null;
  let lastPhaseSeen = null;
  let lastTickSecond = null;
  let previewMode = false;
  let previewParticipants = [];
  let draftClue = '';
  let draftChat = '';
  let draftGuess = '';

  const MOCK_NAMES = {
    'you': 'You (Host)',
    'bot-1': 'Maya',
    'bot-2': 'Leo',
    'bot-3': 'Zara',
  };
  const MOCK_COLORS = {
    'you': '#2dd4bf',
    'bot-1': '#fb923c',
    'bot-2': '#60a5fa',
    'bot-3': '#c084fc',
  };
  const BOT_CLUES = ['Wild', 'Classic', 'Bold', 'Bright', 'Fast', 'Deep', 'Sharp', 'Warm'];

  // Profile iframe cache so timer re-renders never flicker Free4Talk iframes
  const profileCache = new Map();

  function getProfileIframe(type, id, size) {
    const key = type + ':' + id + ':' + (size || 'sm');
    if (profileCache.has(key)) return profileCache.get(key);

    let iframe;
    if (type === 'avatar') {
      const px = size === 'lg' ? '32px' : '24px';
      iframe = bridge.createProfileIframe(
        'avatar',
        id,
        { width: px, height: px, overflow: 'hidden' },
        size === 'lg' ? 'f4t-avatar-frame lg' : 'f4t-avatar-frame'
      );
    } else {
      const fs = size === 'lg' ? '13px' : '12px';
      iframe = bridge.createProfileIframe(
        'name',
        id,
        {
          fontSize: fs,
          fontWeight: '700',
          color: '#f8fafc',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          lineHeight: size === 'lg' ? '18px' : '16px',
        },
        size === 'lg' ? 'f4t-name-frame' : 'f4t-name-frame sm'
      );
    }
    profileCache.set(key, iframe);
    return iframe;
  }

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach((k) => {
        const v = props[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = String(v);
        else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k === 'checked' || k === 'disabled' || k === 'selected') {
          node[k] = Boolean(v);
        } else if (k === 'value') {
          node.value = String(v);
        } else {
          node.setAttribute(k, String(v));
        }
      });
    }
    if (children) {
      (Array.isArray(children) ? children : [children]).forEach((c) => {
        if (c === null || c === undefined || c === false) return;
        if (typeof c === 'string' || typeof c === 'number') {
          node.appendChild(document.createTextNode(String(c)));
        } else {
          node.appendChild(c);
        }
      });
    }
    return node;
  }

  function renderProfileChip(id, opts) {
    const size = (opts && opts.size) || 'sm';
    const showAvatar = !opts || opts.avatar !== false;
    const isMe = id === getMyId();
    const wrap = el('span', { class: 'profile-chip' });

    if (previewMode) {
      const label = MOCK_NAMES[id] || id;
      if (showAvatar) {
        wrap.appendChild(
          el('span', {
            class: size === 'lg' ? 'mock-avatar lg' : 'mock-avatar',
            style: 'background:' + (MOCK_COLORS[id] || '#34d399'),
            text: label.charAt(0).toUpperCase(),
          })
        );
      }
      wrap.appendChild(el('span', { class: 'mock-name', text: isMe ? label : label }));
      return wrap;
    }

    if (showAvatar) wrap.appendChild(getProfileIframe('avatar', id, size));
    wrap.appendChild(getProfileIframe('name', id, size));
    return wrap;
  }

  function getMyId() {
    if (previewMode) return 'you';
    return bridge.getMe().id;
  }

  function amIOwner() {
    if (previewMode) return true;
    return bridge.isOwner();
  }

  function getTimeLeft() {
    const s = snapshot.state;
    if (!s || !s.deadlineTs) return 0;
    return Math.max(0, Math.ceil((s.deadlineTs - Date.now()) / 1000));
  }

  function formatTimer(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function outcomeLabel(state) {
    switch (state.outcome) {
      case 'chameleon_caught':
        return 'Agents caught the Chameleon!';
      case 'chameleon_caught_but_guessed':
        return 'Chameleon was caught but guessed the secret word!';
      case 'chameleon_escaped':
        return 'An innocent Agent was voted out — Chameleon escapes!';
      case 'tie_chameleon_escaped':
        return 'Vote tied — Chameleon escapes!';
      case 'girgit_eliminated':
        return 'A Girgit was eliminated!';
      case 'agent_eliminated':
        return 'An innocent Agent was eliminated!';
      case 'tie_no_elimination':
        return 'Vote tied — no one was eliminated.';
      case 'girgit_instant_win':
        return 'A Girgit typed the exact secret word as their clue — Instant Win!';
      case 'girgit_guessed_word':
        return 'The eliminated Girgit guessed the secret word!';
      default:
        return 'Round complete';
    }
  }

  function phaseLabel(state) {
    if (!state) return 'Waiting';
    switch (state.phase) {
      case 'LOBBY': return 'Lobby';
      case 'ROLE_REVEAL': return 'Role Reveal';
      case 'CLUE_TURNS': return state.mode === 'classic' ? 'Clue Phase' : 'Clue Turns';
      case 'DISCUSSION': return 'Discussion';
      case 'VOTING': return state.isRevote ? 'Sudden-Death Revote' : 'Voting';
      case 'CHAMELEON_GUESS': return 'Chameleon Guess';
      case 'REVEAL': return 'Round Reveal';
      case 'ELIMINATION': return 'Elimination';
      case 'GAME_OVER': return 'Game Over';
      default: return state.phase;
    }
  }

  // ── Audio & Timer Effects ───────────────────────────────────────────────

  function handlePhaseSound(state) {
    if (!state || state.phase === lastPhaseSeen) return;
    lastPhaseSeen = state.phase;
    lastTickSecond = null;
    if (state.phase === 'ROLE_REVEAL' || state.phase === 'CLUE_TURNS') {
      AudioFX.ding();
    } else if (state.phase === 'VOTING') {
      AudioFX.pop();
    } else if (state.phase === 'ELIMINATION' || state.phase === 'REVEAL') {
      AudioFX.sting();
    } else if (state.phase === 'GAME_OVER') {
      const reveal = snapshot.myReveal;
      const iAmImpostor = Boolean(reveal && reveal.isImpostor);
      const won =
        (state.winner === 'impostors' && iAmImpostor) ||
        (state.winner === 'agents' && !iAmImpostor);
      if (won) AudioFX.win();
      else AudioFX.lose();
    }
  }

  function ensureTicker() {
    if (tickTimer) return;
    tickTimer = setInterval(() => {
      const s = snapshot.state;
      if (!s || !s.deadlineTs) return;
      const left = getTimeLeft();
      if (left > 0 && left <= 5 && left !== lastTickSecond) {
        lastTickSecond = left;
        AudioFX.tick();
      }
      // Update timer pill text directly without full DOM thrash
      document.querySelectorAll('[data-timer-pill]').forEach((node) => {
        node.textContent = '⏱ ' + formatTimer(left);
        node.classList.toggle('urgent', left > 0 && left <= 10);
      });
    }, 500);
  }

  // ── Standalone Solo Preview (strictly outside iframe) ───────────────────

  function scheduleBots(state, secrets) {
    if (!previewMode || !engine || !state) return;
    const bots = ['bot-1', 'bot-2', 'bot-3'].filter(
      (id) => !state.eliminatedIds.includes(id)
    );

    if (state.phase === 'ROLE_REVEAL') {
      bots.forEach((id, i) => {
        setTimeout(() => engine.handleIncoming(id, { type: EngineMod.MSG.ACTION_READY }), 700 + i * 350);
      });
    } else if (state.phase === 'CLUE_TURNS') {
      const sequential = state.mode === 'girgit' || state.settings.turnBasedClues;
      if (sequential) {
        const cur = state.currentClueUserId;
        if (cur && cur.startsWith('bot-')) {
          setTimeout(() => {
            const word = BOT_CLUES[Math.floor(Math.random() * BOT_CLUES.length)];
            engine.handleIncoming(cur, { type: EngineMod.MSG.ACTION_CLUE, text: word });
          }, 900);
        }
      } else {
        bots.forEach((id, i) => {
          setTimeout(() => {
            const word = BOT_CLUES[Math.floor(Math.random() * BOT_CLUES.length)];
            engine.handleIncoming(id, { type: EngineMod.MSG.ACTION_CLUE, text: word });
          }, 800 + i * 450);
        });
      }
    } else if (state.phase === 'VOTING') {
      const alive = state.players
        .map((p) => p.id)
        .filter((id) => !state.eliminatedIds.includes(id));
      bots.forEach((id, i) => {
        setTimeout(() => {
          const choices = alive.filter((c) => c !== id);
          const pick = choices[Math.floor(Math.random() * choices.length)] || 'you';
          engine.handleIncoming(id, { type: EngineMod.MSG.ACTION_VOTE, targetId: pick });
        }, 700 + i * 450);
      });
    } else if (state.phase === 'CHAMELEON_GUESS' && secrets.chameleonId && secrets.chameleonId.startsWith('bot-')) {
      setTimeout(() => {
        const pick = state.boardWords[Math.floor(Math.random() * state.boardWords.length)];
        engine.handleIncoming(secrets.chameleonId, { type: EngineMod.MSG.ACTION_GUESS, guess: pick });
      }, 1400);
    } else if (
      state.phase === 'ELIMINATION' &&
      state.settings.lastChanceGuess &&
      state.lastEliminatedWasImpostor &&
      state.lastEliminatedId &&
      state.lastEliminatedId.startsWith('bot-')
    ) {
      setTimeout(() => {
        engine.handleIncoming(state.lastEliminatedId, { type: EngineMod.MSG.ACTION_GUESS, guess: '__SKIP__' });
      }, 1400);
    }
  }

  function startSoloPreview() {
    previewMode = true;
    previewParticipants = [
      { id: 'you', role: 'OWNER' },
      { id: 'bot-1', role: 'GUEST' },
      { id: 'bot-2', role: 'GUEST' },
      { id: 'bot-3', role: 'GUEST' },
    ];
    engine = EngineMod.createEngine({
      getMe: () => ({ id: 'you', role: 'OWNER' }),
      getOwnerId: () => 'you',
      getParticipants: () => previewParticipants,
      isOwner: (id) => !id || id === 'you',
      sendTcp: () => false,
      broadcastTcp: () => false,
      onScheduleBots: scheduleBots,
      onChange: (next) => {
        snapshot = next;
        handlePhaseSound(next.state);
        render();
      },
    });
    engine.initOwner();
    ensureTicker();
  }

  // ── UI Sections ─────────────────────────────────────────────────────────

  function renderTopbar(state) {
    const mode = state ? state.mode : 'classic';
    const isMin = bridge.getDisplayMode() === 'MINIMIZED';
    const timeLeft = getTimeLeft();

    const right = el('div', { class: 'topbar-right' });
    if (state && state.deadlineTs && !isMin) {
      right.appendChild(
        el('span', {
          class: 'timer-pill' + (timeLeft <= 10 && timeLeft > 0 ? ' urgent' : ''),
          'data-timer-pill': '1',
          text: '⏱ ' + formatTimer(timeLeft),
        })
      );
    }
    if (previewMode) {
      right.appendChild(el('span', { class: 'badge warn', text: 'Preview' }));
    }
    right.appendChild(
      el('button', {
        class: 'icon-btn',
        title: AudioFX.isUserMuted() ? 'Unmute sounds' : 'Mute sounds',
        text: AudioFX.isUserMuted() ? '🔇' : '🔊',
        onClick: () => {
          AudioFX.toggleUserMute();
          render();
        },
      })
    );

    return el('header', { class: 'topbar' }, [
      el('div', { class: 'brand' }, [
        el('img', { src: './icon.png', alt: 'Chameleons', width: 26, height: 26 }),
        el('div', { class: 'brand-text' }, [
          el('div', { class: 'brand-name', text: mode === 'girgit' ? 'MODERN GIRGIT' : 'CHAMELEONS' }),
          el('div', { class: 'brand-meta' }, [
            el('span', { text: phaseLabel(state) }),
            state && state.round > 0
              ? el('span', { text: '• Round ' + state.round + '/' + state.totalRounds })
              : null,
            state && state.category ? el('span', { text: '• ' + state.category }) : null,
          ]),
        ]),
      ]),
      right,
    ]);
  }

  function renderMinimized(state) {
    const timeLeft = getTimeLeft();
    const myTurn = state && state.currentClueUserId === getMyId();
    return el('div', { class: 'minimized-shell' }, [
      el('div', { class: 'minimized-left' }, [
        el('img', { src: './icon.png', alt: 'Chameleons', width: 28, height: 28 }),
        el('div', {}, [
          el('div', { class: 'brand-name', text: state && state.mode === 'girgit' ? 'MODERN GIRGIT' : 'CHAMELEONS' }),
          el('div', {
            class: 'subtext',
            text: myTurn ? 'Your turn to give a clue!' : phaseLabel(state) + ' (Audio muted)',
          }),
        ]),
      ]),
      state && state.deadlineTs
        ? el('span', {
            class: 'timer-pill' + (timeLeft <= 10 ? ' urgent' : ''),
            'data-timer-pill': '1',
            text: '⏱ ' + formatTimer(timeLeft),
          })
        : el('span', { class: 'badge', text: 'Muted' }),
    ]);
  }

  function renderLobby(state) {
    const s = state.settings;
    const owner = amIOwner();
    const maxG = EngineMod.maxGirgitsFor(Math.max(3, state.players.length));
    const catMeta = Words.getCategoryMeta();

    const modeGrid = el('div', { class: 'mode-grid' }, [
      el(
        'button',
        {
          class: 'mode-card' + (s.mode === 'classic' ? ' active' : ''),
          disabled: !owner,
          onClick: () => engine.updateSettings({ mode: 'classic' }),
        },
        [
          el('div', { class: 'mode-card-title', text: '🦎 Classic Chameleon' }),
          el('div', { class: 'mode-card-desc', text: '3×3 board · 1 blind impostor · Clue peek · Last-chance guess' }),
        ]
      ),
      el(
        'button',
        {
          class: 'mode-card' + (s.mode === 'girgit' ? ' active' : ''),
          disabled: !owner,
          onClick: () => engine.updateSettings({ mode: 'girgit' }),
        },
        [
          el('div', { class: 'mode-card-title', text: '🔥 Modern Girgit' }),
          el('div', { class: 'mode-card-desc', text: 'Decoy words · Multi-Girgit chat · Reactions · Instant win' }),
        ]
      ),
    ]);

    const settingsGrid = el('div', { class: 'settings-grid' }, [
      el('div', { class: 'field' }, [
        el('label', { text: 'Rounds' }),
        el(
          'select',
          {
            disabled: !owner,
            value: String(s.roundCount),
            onChange: (e) => engine.updateSettings({ roundCount: Number(e.target.value) }),
          },
          [1, 3, 5, 7].map((n) =>
            el('option', { value: String(n), selected: s.roundCount === n, text: n + (n === 1 ? ' Round' : ' Rounds') })
          )
        ),
      ]),
      el('div', { class: 'field' }, [
        el('label', { text: 'Clue Timer' }),
        el(
          'select',
          {
            disabled: !owner,
            value: String(s.clueTimerSeconds),
            onChange: (e) => engine.updateSettings({ clueTimerSeconds: Number(e.target.value) }),
          },
          [25, 45, 60, 90].map((n) =>
            el('option', { value: String(n), selected: s.clueTimerSeconds === n, text: n + 's' })
          )
        ),
      ]),
      el('div', { class: 'field' }, [
        el('label', { text: 'Discussion' }),
        el(
          'select',
          {
            disabled: !owner,
            value: String(s.discussionSeconds),
            onChange: (e) => engine.updateSettings({ discussionSeconds: Number(e.target.value) }),
          },
          [45, 90, 120, 180].map((n) =>
            el('option', { value: String(n), selected: s.discussionSeconds === n, text: n + 's' })
          )
        ),
      ]),
      s.mode === 'girgit'
        ? el('div', { class: 'field' }, [
            el('label', { text: 'Decoy Closeness' }),
            el(
              'select',
              {
                disabled: !owner,
                value: s.wordCloseness,
                onChange: (e) => engine.updateSettings({ wordCloseness: e.target.value }),
              },
              [
                el('option', { value: 'easy', selected: s.wordCloseness === 'easy', text: 'Easy (Very Close)' }),
                el('option', { value: 'medium', selected: s.wordCloseness === 'medium', text: 'Medium (Balanced)' }),
                el('option', { value: 'hard', selected: s.wordCloseness === 'hard', text: 'Hard (Distant)' }),
              ]
            ),
          ])
        : null,
      s.mode === 'girgit'
        ? el('div', { class: 'field' }, [
            el('label', { text: 'Girgits (max ' + maxG + ')' }),
            el(
              'select',
              {
                disabled: !owner,
                value: String(s.girgitCount),
                onChange: (e) => engine.updateSettings({ girgitCount: Number(e.target.value) }),
              },
              Array.from({ length: maxG }, (_, i) => i + 1).map((n) =>
                el('option', { value: String(n), selected: s.girgitCount === n, text: String(n) })
              )
            ),
          ])
        : null,
      s.mode === 'girgit'
        ? el('div', { class: 'field' }, [
            el('label', { text: 'Tie Breaker' }),
            el(
              'select',
              {
                disabled: !owner,
                value: s.tieVote,
                onChange: (e) => engine.updateSettings({ tieVote: e.target.value }),
              },
              [
                el('option', { value: 'revote', selected: s.tieVote === 'revote', text: '15s Revote' }),
                el('option', { value: 'no_elimination', selected: s.tieVote === 'no_elimination', text: 'No Elimination' }),
              ]
            ),
          ])
        : null,
    ]);

    const toggles =
      s.mode === 'classic'
        ? el('div', { class: 'toggle-row' }, [
            el('label', { class: 'toggle-label' }, [
              el('input', {
                type: 'checkbox',
                checked: s.turnBasedClues,
                disabled: !owner,
                onChange: (e) => engine.updateSettings({ turnBasedClues: e.target.checked }),
              }),
              'Turn-based clues',
            ]),
            el('label', { class: 'toggle-label' }, [
              el('input', {
                type: 'checkbox',
                checked: s.cluePeek,
                disabled: !owner,
                onChange: (e) => engine.updateSettings({ cluePeek: e.target.checked }),
              }),
              'Chameleon clue peek',
            ]),
          ])
        : el('div', { class: 'toggle-row' }, [
            el('label', { class: 'toggle-label' }, [
              el('input', {
                type: 'checkbox',
                checked: s.girgitAwareness === 'aware',
                disabled: !owner,
                onChange: (e) =>
                  engine.updateSettings({ girgitAwareness: e.target.checked ? 'aware' : 'blind' }),
              }),
              'Aware Girgits (unlocks Girgit Chat)',
            ]),
            el('label', { class: 'toggle-label' }, [
              el('input', {
                type: 'checkbox',
                checked: s.lastChanceGuess,
                disabled: !owner,
                onChange: (e) => engine.updateSettings({ lastChanceGuess: e.target.checked }),
              }),
              'Last-chance guess',
            ]),
          ]);

    const catPills = el(
      'div',
      { class: 'cat-pills' },
      catMeta.map((c) => {
        const active = s.enabledCategories.includes(c.name);
        return el('button', {
          class: 'cat-pill' + (active ? ' active' : ''),
          disabled: !owner,
          text: c.emoji + ' ' + c.name,
          onClick: () => {
            const set = new Set(s.enabledCategories);
            if (set.has(c.name)) set.delete(c.name);
            else set.add(c.name);
            engine.updateSettings({ enabledCategories: Array.from(set) });
          },
        });
      })
    );

    const canStart = state.players.length >= 3;

    return [
      el('div', { class: 'card' }, [
        el('div', { class: 'card-title' }, [
          el('span', { text: 'Choose Edition' }),
          el('span', { class: 'badge', text: owner ? 'You are Host' : 'Waiting for Host' }),
        ]),
        modeGrid,
      ]),
      el('div', { class: 'card' }, [
        el('div', { class: 'card-title', text: 'Game Settings' }),
        settingsGrid,
        toggles,
      ]),
      el('div', { class: 'card' }, [
        el('div', { class: 'card-title' }, [
          el('span', { text: 'Categories' }),
          el('span', {
            class: 'subtext',
            text: s.enabledCategories.length === 0 ? 'All 12 active' : s.enabledCategories.length + ' selected',
          }),
        ]),
        catPills,
      ]),
      owner
        ? el('button', {
            class: 'btn btn-primary btn-block',
            disabled: !canStart,
            text: canStart
              ? 'Start Game (' + state.players.length + ' players)'
              : 'Need at least 3 players in app (' + state.players.length + '/3)',
            onClick: () => {
              AudioFX.unlock();
              engine.startGame();
            },
          })
        : el('div', { class: 'card empty-note', text: 'Waiting for the room OWNER to start the match…' }),
    ];
  }

  function renderRoleBanner(state) {
    const r = snapshot.myReveal;
    if (!r) return null;
    if (state.eliminatedIds.includes(getMyId())) {
      return el('div', { class: 'role-banner' }, [
        el('div', {}, [
          el('div', { class: 'badge', text: 'Ghost Spectator' }),
          el('div', { class: 'subtext', text: 'You were eliminated this game. Watch and enjoy!' }),
        ]),
      ]);
    }

    if (r.mode === 'classic') {
      const isChamp = Boolean(r.isImpostor);
      return el('div', { class: 'role-banner' + (isChamp ? ' impostor' : '') }, [
        el('div', {}, [
          el('div', { class: 'badge ' + (isChamp ? 'danger' : 'accent'), text: isChamp ? 'You are the Chameleon' : 'Secret Agent' }),
          el('div', {
            class: 'role-word',
            text: isChamp ? 'Blend in! No word given.' : r.word || '—',
          }),
        ]),
        el('div', { class: 'subtext', text: 'Category: ' + (r.category || state.category) }),
      ]);
    }

    // Modern Girgit
    const showImpostor = r.isImpostor && !r.blindMode;
    return el('div', { class: 'role-banner' + (showImpostor ? ' impostor' : '') }, [
      el('div', {}, [
        el('div', {
          class: 'badge ' + (showImpostor ? 'danger' : r.blindMode ? 'info' : 'accent'),
          text: r.blindMode ? 'Your Word (Blind Mode)' : showImpostor ? 'You are a Girgit' : 'Secret Agent',
        }),
        el('div', { class: 'role-word', text: r.word || '—' }),
      ]),
      el('div', { class: 'subtext' }, [
        el('div', { text: 'Category: ' + (r.category || state.category) }),
        showImpostor && r.allyIds && r.allyIds.length > 1
          ? el('div', { text: 'Allies: ' + r.allyIds.length + ' Girgits (check Girgit Chat)' })
          : null,
      ]),
    ]);
  }

  function renderWordBoard(state, guessMode) {
    if (!state.boardWords || state.boardWords.length === 0) return null;
    const myWord = snapshot.myReveal && !snapshot.myReveal.isImpostor ? snapshot.myReveal.word : null;
    const girgitMyWord = snapshot.myReveal && state.mode === 'girgit' ? snapshot.myReveal.word : null;
    const highlight = state.mode === 'classic' ? myWord : girgitMyWord;

    return el('div', { class: 'card' }, [
      el('div', { class: 'card-title' }, [
        el('span', { text: (state.category || 'Category') + ' Board' }),
        guessMode ? el('span', { class: 'badge warn', text: 'Tap a word to guess!' }) : null,
      ]),
      el(
        'div',
        { class: 'word-board' + (state.mode === 'girgit' ? ' girgit' : '') },
        state.boardWords.map((word) => {
          const isMine =
            state.phase !== 'CHAMELEON_GUESS' &&
            highlight &&
            word.toLowerCase() === highlight.toLowerCase();
          return el('button', {
            class: 'word-cell' + (isMine ? ' secret' : '') + (guessMode ? ' guessable' : ''),
            disabled: !guessMode,
            text: word,
            onClick: guessMode ? () => engine.submitGuess(word) : null,
          });
        })
      ),
    ]);
  }

  function renderClueList(state) {
    if (!state.clues || state.clues.length === 0) {
      return el('div', { class: 'empty-note', text: 'No clues submitted yet.' });
    }
    const myId = getMyId();
    const allowReactions = state.mode === 'girgit' && ['CLUE_TURNS', 'DISCUSSION', 'VOTING'].includes(state.phase);
    const REACT_META = [
      { type: 'sus', emoji: '👀', label: 'Sus' },
      { type: 'vague', emoji: '❓', label: 'Vague' },
      { type: 'agree', emoji: '👍', label: 'Agree' },
    ];

    return el(
      'div',
      { class: 'clue-list' },
      state.clues.map((clue) => {
        const reactions = Array.isArray(clue.reactions) ? clue.reactions : [];
        return el('div', { class: 'clue-item' }, [
          renderProfileChip(clue.userId, { size: 'sm' }),
          el('span', { class: 'clue-text', text: clue.text }),
          allowReactions
            ? el(
                'div',
                { class: 'clue-reactions' },
                REACT_META.map((m) => {
                  const count = reactions.filter((r) => r.type === m.type).length;
                  const mine = reactions.some((r) => r.userId === myId && r.type === m.type);
                  return el('button', {
                    class: 'react-btn' + (mine ? ' active' : ''),
                    title: m.label,
                    text: m.emoji + (count > 0 ? ' ' + count : ''),
                    onClick: () => engine.reactClue(clue.userId, m.type),
                  });
                })
              )
            : null,
        ]);
      })
    );
  }

  function renderActiveStage(state) {
    const myId = getMyId();
    const owner = amIOwner();
    const isElim = state.eliminatedIds.includes(myId);
    const nodes = [];

    if (state.phase !== 'GAME_OVER') {
      nodes.push(renderRoleBanner(state));
    }

    if (snapshot.cluePeek && state.mode === 'classic' && snapshot.myReveal && snapshot.myReveal.isImpostor) {
      nodes.push(
        el('div', { class: 'peek-box' }, [
          '👁 Clue Peek: Someone hinted "',
          el('span', { text: snapshot.cluePeek.text }),
          '"',
        ])
      );
    }

    if (state.phase === 'ROLE_REVEAL') {
      const amReady = state.readyIds.includes(myId);
      nodes.push(
        el('div', { class: 'card' }, [
          el('div', { class: 'section-heading', text: 'Study your card' }),
          el('p', {
            class: 'subtext',
            text:
              state.mode === 'classic'
                ? 'Agents know the secret word. The Chameleon must bluff!'
                : 'Everyone got a word — but Girgits got a close decoy word.',
          }),
          el('div', { class: 'row-wrap', style: 'margin-top:10px;' }, [
            !isElim
              ? el('button', {
                  class: 'btn btn-primary',
                  disabled: amReady,
                  text: amReady ? 'Ready ✓' : "I'm Ready",
                  onClick: () => {
                    AudioFX.unlock();
                    engine.sendReady();
                  },
                })
              : null,
            owner
              ? el('button', {
                  class: 'btn',
                  text: 'Start Clues Now',
                  onClick: () => engine.forceEndPhase(),
                })
              : null,
            el('span', { class: 'badge', text: state.readyIds.length + ' ready' }),
          ]),
        ])
      );
      nodes.push(renderWordBoard(state, false));
      return nodes;
    }

    if (state.phase === 'CLUE_TURNS') {
      const sequential = state.mode === 'girgit' || state.settings.turnBasedClues;
      const already = state.clues.some((c) => c.userId === myId);
      const isMyTurn = !isElim && !already && (!sequential || state.currentClueUserId === myId);

      const inputCard = el('div', { class: 'card' }, [
        el('div', { class: 'card-title' }, [
          el('span', { text: sequential ? 'Sequential Clue Turn' : 'Submit Your Clue' }),
          state.currentClueUserId
            ? el('span', { class: 'row-wrap' }, [
                el('span', { text: 'Turn:' }),
                renderProfileChip(state.currentClueUserId, { size: 'sm', avatar: false }),
              ])
            : null,
        ]),
        isMyTurn
          ? el(
              'form',
              {
                class: 'inline-form',
                onSubmit: (e) => {
                  e.preventDefault();
                  const val = draftClue.trim();
                  if (!val) return;
                  AudioFX.unlock();
                  engine.submitClue(val);
                  draftClue = '';
                },
              },
              [
                el('input', {
                  class: 'text-input',
                  type: 'text',
                  maxlength: '28',
                  placeholder: 'One-word clue…',
                  value: draftClue,
                  onInput: (e) => {
                    draftClue = e.target.value;
                  },
                }),
                el('button', { class: 'btn btn-primary', type: 'submit', text: 'Send Clue' }),
              ]
            )
          : el('p', {
              class: 'subtext',
              text: isElim
                ? 'You are spectating this round.'
                : already
                ? 'Clue submitted! Waiting for others…'
                : 'Waiting for the active player to submit a clue…',
            }),
      ]);

      nodes.push(inputCard);
      nodes.push(renderWordBoard(state, false));
      nodes.push(el('div', { class: 'card' }, [el('div', { class: 'card-title', text: 'Clues' }), renderClueList(state)]));
      return nodes;
    }

    if (state.phase === 'DISCUSSION') {
      const amReady = state.discussionReadyIds.includes(myId);
      nodes.push(
        el('div', { class: 'card' }, [
          el('div', { class: 'card-title' }, [
            el('span', { text: 'Debate & Compare Clues' }),
            el('span', { class: 'badge info', text: 'Use voice room + reactions' }),
          ]),
          renderClueList(state),
          el('div', { class: 'row-wrap', style: 'margin-top:10px;' }, [
            !isElim
              ? el('button', {
                  class: 'btn',
                  disabled: amReady,
                  text: amReady ? 'Ready to Vote ✓' : 'Ready to Vote',
                  onClick: () => engine.markDiscussionReady(),
                })
              : null,
            !isElim
              ? el('button', {
                  class: 'btn btn-primary',
                  text: 'Call Vote Now',
                  onClick: () => engine.callVote(),
                })
              : null,
          ]),
        ])
      );
      nodes.push(renderWordBoard(state, false));
      return nodes;
    }

    if (state.phase === 'VOTING') {
      const myVote = state.votes.find((v) => v.voterId === myId);
      const alive = state.players.filter((p) => !state.eliminatedIds.includes(p.id));
      nodes.push(
        el('div', { class: 'card' }, [
          el('div', { class: 'card-title' }, [
            el('span', { text: state.isRevote ? 'Sudden-Death Revote (15s)' : 'Vote Out the Impostor' }),
            el('span', { class: 'badge', text: state.votes.length + '/' + alive.filter((p) => p.online).length + ' voted' }),
          ]),
          el(
            'div',
            { class: 'vote-grid' },
            alive.map((p) => {
              const selected = myVote && myVote.targetId === p.id;
              const votesFor = state.votes.filter((v) => v.targetId === p.id).length;
              return el(
                'button',
                {
                  class: 'vote-btn' + (selected ? ' selected' : ''),
                  disabled: isElim,
                  onClick: () => engine.submitVote(p.id),
                },
                [
                  renderProfileChip(p.id, { size: 'sm' }),
                  el('span', { class: 'badge', text: votesFor > 0 ? votesFor + ' vote' + (votesFor > 1 ? 's' : '') : selected ? 'Picked' : 'Vote' }),
                ]
              );
            })
          ),
          state.mode === 'girgit' && !isElim
            ? el('div', { class: 'row-wrap', style: 'margin-top:8px;' }, [
                el('button', {
                  class: 'btn btn-sm' + (myVote && myVote.targetId === 'skip' ? ' btn-danger' : ''),
                  text: 'Skip Vote',
                  onClick: () => engine.submitVote('skip'),
                }),
              ])
            : null,
          owner
            ? el('div', { class: 'row-wrap', style: 'margin-top:8px;' }, [
                el('button', { class: 'btn btn-sm', text: 'Tally Votes Now', onClick: () => engine.forceEndPhase() }),
              ])
            : null,
        ])
      );
      nodes.push(el('div', { class: 'card' }, [el('div', { class: 'card-title', text: 'Clues Recap' }), renderClueList(state)]));
      return nodes;
    }

    if (state.phase === 'CHAMELEON_GUESS') {
      const iAmChameleon = snapshot.myReveal && snapshot.myReveal.isImpostor;
      nodes.push(
        el('div', { class: 'reveal-box impostor-win' }, [
          el('div', { class: 'section-heading', text: 'Chameleon Caught!' }),
          el('p', {
            class: 'subtext',
            text: iAmChameleon
              ? 'One shot to save yourself — tap the secret word on the board!'
              : 'The Chameleon has 30 seconds to guess the secret word and steal the round.',
          }),
        ])
      );
      nodes.push(renderWordBoard(state, Boolean(iAmChameleon)));
      return nodes;
    }

    if (state.phase === 'REVEAL' || state.phase === 'ELIMINATION') {
      const canGirgitGuess =
        state.mode === 'girgit' &&
        state.phase === 'ELIMINATION' &&
        state.settings.lastChanceGuess &&
        state.lastEliminatedWasImpostor &&
        state.lastEliminatedId === myId;

      nodes.push(
        el('div', { class: 'reveal-box' + (state.winner === 'impostors' ? ' impostor-win' : '') }, [
          el('div', { class: 'section-heading', text: outcomeLabel(state) }),
          state.revealedSecretWord
            ? el('div', { class: 'row-wrap' }, [
                el('span', { class: 'badge accent', text: 'Secret: ' + state.revealedSecretWord }),
                state.revealedDecoyWord
                  ? el('span', { class: 'badge danger', text: 'Decoy: ' + state.revealedDecoyWord })
                  : null,
                state.chameleonGuess
                  ? el('span', { class: 'badge warn', text: 'Guess: ' + state.chameleonGuess })
                  : null,
              ])
            : null,
          state.lastEliminatedId
            ? el('div', { class: 'row-wrap' }, [
                el('span', { class: 'subtext', text: 'Voted out:' }),
                renderProfileChip(state.lastEliminatedId, { size: 'sm' }),
              ])
            : null,
          canGirgitGuess
            ? el(
                'form',
                {
                  class: 'inline-form',
                  onSubmit: (e) => {
                    e.preventDefault();
                    if (!draftGuess.trim()) return;
                    engine.submitGuess(draftGuess.trim());
                    draftGuess = '';
                  },
                },
                [
                  el('input', {
                    class: 'text-input',
                    placeholder: 'Last-chance guess for secret word…',
                    value: draftGuess,
                    onInput: (e) => { draftGuess = e.target.value; },
                  }),
                  el('button', { class: 'btn btn-primary btn-sm', type: 'submit', text: 'Guess' }),
                  el('button', {
                    class: 'btn btn-sm',
                    type: 'button',
                    text: 'Skip',
                    onClick: () => engine.submitGuess('__SKIP__'),
                  }),
                ]
              )
            : null,
          owner && !canGirgitGuess
            ? el('button', {
                class: 'btn btn-primary',
                text: 'Next Round',
                onClick: () => engine.nextRound(),
              })
            : null,
        ])
      );
      nodes.push(renderWordBoard(state, false));
      return nodes;
    }

    if (state.phase === 'GAME_OVER') {
      const sorted = state.players.slice().sort((a, b) => b.score - a.score);
      nodes.push(
        el('div', { class: 'reveal-box' + (state.winner === 'impostors' ? ' impostor-win' : '') }, [
          el('div', {
            class: 'badge ' + (state.winner === 'agents' ? 'accent' : 'danger'),
            text: state.winner === 'agents' ? 'Agents Victory' : state.mode === 'girgit' ? 'Girgits Victory' : 'Chameleon Victory',
          }),
          el('div', { class: 'section-heading', text: outcomeLabel(state) }),
          state.revealedSecretWord
            ? el('div', { class: 'row-wrap' }, [
                el('span', { class: 'badge accent', text: 'Secret: ' + state.revealedSecretWord }),
                state.revealedDecoyWord
                  ? el('span', { class: 'badge danger', text: 'Decoy: ' + state.revealedDecoyWord })
                  : null,
              ])
            : null,
          state.revealedImpostorIds && state.revealedImpostorIds.length > 0
            ? el('div', { class: 'row-wrap' }, [
                el('span', { class: 'subtext', text: state.mode === 'girgit' ? 'Girgit(s):' : 'Chameleon:' }),
                ...state.revealedImpostorIds.map((id) => renderProfileChip(id, { size: 'sm' })),
              ])
            : null,
          el(
            'div',
            { class: 'player-list', style: 'margin-top:6px;' },
            sorted.map((p, idx) =>
              el('div', { class: 'player-row' }, [
                el('div', { class: 'row-wrap' }, [
                  el('span', { class: 'badge', text: '#' + (idx + 1) }),
                  renderProfileChip(p.id, { size: 'sm' }),
                ]),
                el('div', { class: 'player-row-right' }, [
                  el('span', { class: 'score-val', text: p.score + ' pts' }),
                ]),
              ])
            )
          ),
          owner
            ? el('button', {
                class: 'btn btn-primary btn-block',
                text: 'Play Again',
                onClick: () => engine.playAgain(),
              })
            : el('div', { class: 'subtext', text: 'Waiting for Host to start a new game…' }),
        ])
      );
      return nodes;
    }

    return nodes;
  }

  function renderSidebar(state) {
    const canGirgitChat =
      state &&
      state.mode === 'girgit' &&
      state.settings.girgitAwareness === 'aware' &&
      snapshot.myReveal &&
      snapshot.myReveal.isImpostor &&
      state.phase !== 'LOBBY';

    if (!canGirgitChat && activeChatTab === 'girgit') {
      activeChatTab = 'room';
    }

    const playersCard = el('div', { class: 'card', style: 'padding:9px;' }, [
      el('div', { class: 'card-title' }, [
        el('span', { text: 'Players (' + (state ? state.players.length : 0) + ')' }),
      ]),
      el(
        'div',
        { class: 'player-list' },
        (state ? state.players : []).map((p) => {
          const isTurn = state && state.phase === 'CLUE_TURNS' && state.currentClueUserId === p.id;
          const isElim = state && state.eliminatedIds.includes(p.id);
          const delta = state && state.scoreDeltas ? state.scoreDeltas[p.id] : 0;
          return el(
            'div',
            {
              class:
                'player-row' +
                (isTurn ? ' active-turn' : '') +
                (isElim ? ' eliminated' : ''),
            },
            [
              renderProfileChip(p.id, { size: 'sm' }),
              el('div', { class: 'player-row-right' }, [
                p.role === 'OWNER' ? el('span', { class: 'badge accent', text: 'Host' }) : null,
                isElim ? el('span', { text: '👻' }) : null,
                !p.online ? el('span', { title: 'Left app', text: '•' }) : null,
                delta > 0 ? el('span', { class: 'score-delta', text: '+' + delta }) : null,
                el('span', { class: 'score-val', text: p.score }),
              ]),
            ]
          );
        })
      ),
    ]);

    const list = activeChatTab === 'girgit' ? snapshot.girgitChat : snapshot.roomChat;
    const chatMessages = el(
      'div',
      { class: 'chat-messages' },
      list.length === 0
        ? el('div', {
            class: 'empty-note',
            text:
              activeChatTab === 'girgit'
                ? 'Encrypted channel — only Girgits see this.'
                : 'Quick room chat',
          })
        : list.map((m) =>
            m.system
              ? el('div', { class: 'chat-msg system', text: m.text })
              : el('div', { class: 'chat-msg' }, [
                  el('div', { class: 'chat-msg-head' }, [
                    renderProfileChip(m.from, { size: 'sm', avatar: false }),
                  ]),
                  el('div', { text: m.text }),
                ])
          )
    );

    const chatPanel = el('div', { class: 'chat-panel' }, [
      el('div', { class: 'chat-tabs' }, [
        el('button', {
          class: 'chat-tab' + (activeChatTab === 'room' ? ' active' : ''),
          text: 'Room Chat',
          onClick: () => {
            activeChatTab = 'room';
            render();
          },
        }),
        canGirgitChat
          ? el('button', {
              class: 'chat-tab girgit-tab' + (activeChatTab === 'girgit' ? ' active' : ''),
              text: '🔒 Girgit Chat',
              onClick: () => {
                activeChatTab = 'girgit';
                render();
              },
            })
          : null,
      ]),
      chatMessages,
      el(
        'form',
        {
          class: 'chat-form',
          onSubmit: (e) => {
            e.preventDefault();
            const val = draftChat.trim();
            if (!val) return;
            if (activeChatTab === 'girgit') engine.sendGirgitChat(val);
            else engine.sendRoomChat(val);
            draftChat = '';
          },
        },
        [
          el('input', {
            class: 'text-input',
            type: 'text',
            maxlength: '160',
            placeholder: activeChatTab === 'girgit' ? 'Whisper…' : 'Message…',
            value: draftChat,
            onInput: (e) => {
              draftChat = e.target.value;
            },
          }),
          el('button', { class: 'btn btn-sm', type: 'submit', text: 'Send' }),
        ]
      ),
    ]);

    return el('aside', { class: 'sidebar' }, [playersCard, chatPanel]);
  }

  function renderStandaloneGate() {
    appRoot.innerHTML = '';
    appRoot.appendChild(
      el('div', { class: 'boot-screen' }, [
        el('img', { src: './icon.png', alt: 'Chameleons', width: 48, height: 48, class: 'boot-icon' }),
        el('div', { class: 'boot-title', text: 'CHAMELEONS' }),
        el('div', {
          class: 'boot-sub',
          text: 'Designed to run inside a Free4Talk room iframe. Open it in Free4Talk Developer Mode (?app-store-dev=true), or launch a local preview with bots below.',
        }),
        el('div', { class: 'boot-actions' }, [
          el('button', {
            class: 'btn btn-primary',
            text: 'Launch Solo Preview (with bots)',
            onClick: () => startSoloPreview(),
          }),
        ]),
      ])
    );
  }

  function render() {
    const state = snapshot.state;
    const mode = state ? state.mode : 'classic';
    document.body.setAttribute('data-mode', mode);

    if (!previewMode && !bridge.inIframe) {
      renderStandaloneGate();
      return;
    }

    if (!state) {
      appRoot.innerHTML = '';
      appRoot.appendChild(
        el('div', { class: 'boot-screen' }, [
          el('img', { src: './icon.png', alt: 'Chameleons', width: 48, height: 48, class: 'boot-icon' }),
          el('div', { class: 'boot-title', text: 'CHAMELEONS' }),
          el('div', {
            class: 'boot-sub',
            text: snapshot.ownerConnected
              ? 'Waiting for the room OWNER to sync the lobby…'
              : 'The room OWNER has left the app. Ask them to reopen Chameleons to continue.',
          }),
        ])
      );
      return;
    }

    // Preserve active input focus value across rerenders
    const activeEl = document.activeElement;
    const wasInput =
      activeEl &&
      activeEl.tagName === 'INPUT' &&
      (activeEl.placeholder || '');

    appRoot.innerHTML = '';

    if (bridge.getDisplayMode() === 'MINIMIZED') {
      appRoot.appendChild(renderMinimized(state));
      return;
    }

    appRoot.appendChild(renderTopbar(state));

    if (!snapshot.ownerConnected && !amIOwner()) {
      appRoot.appendChild(
        el('div', {
          class: 'owner-alert',
          text: '⚠ Host closed the app. Waiting for them to reopen Chameleons in this room…',
        })
      );
    }

    const stageContent =
      state.phase === 'LOBBY' ? renderLobby(state) : renderActiveStage(state);

    appRoot.appendChild(
      el('div', { class: 'main-layout' }, [
        el('main', { class: 'stage' }, stageContent),
        renderSidebar(state),
      ])
    );

    // Keep chat scrolled to latest message
    const chatBox = appRoot.querySelector('.chat-messages');
    if (chatBox) chatBox.scrollTop = chatBox.scrollHeight;

    // Restore focus if user was typing
    if (wasInput) {
      const inputs = appRoot.querySelectorAll('input.text-input');
      for (let i = 0; i < inputs.length; i++) {
        if (inputs[i].placeholder === wasInput) {
          inputs[i].focus();
          break;
        }
      }
    }
  }

  // ── Bootstrap ───────────────────────────────────────────────────────────

  if (!bridge.inIframe) {
    if (new URLSearchParams(window.location.search).get('preview') === '1') {
      startSoloPreview();
    } else {
      renderStandaloneGate();
    }
    return;
  }

  engine = EngineMod.createEngine({
    getMe: () => bridge.getMe(),
    getOwnerId: () => bridge.getOwnerId(),
    getParticipants: () => bridge.getParticipants(),
    isOwner: (id) => bridge.isOwner(id),
    sendTcp: (to, data) => bridge.sendTcp(to, data),
    broadcastTcp: (data) => bridge.broadcastTcp(data),
    onChange: (next) => {
      snapshot = next;
      handlePhaseSound(next.state);
      render();
    },
  });

  bridge.on('displayMode', (mode) => {
    AudioFX.setMinimized(mode === SDK.DISPLAY_MODE.MINIMIZED);
    render();
  });

  bridge.on('participantList', (list) => {
    if (bridge.isInitialized()) {
      engine.handleParticipantsChanged(list);
    }
  });

  bridge.on('message', ({ from, data }) => {
    engine.handleIncoming(from, data);
  });

  bridge.on('ready', () => {
    AudioFX.setMinimized(bridge.getDisplayMode() === SDK.DISPLAY_MODE.MINIMIZED);
    ensureTicker();
    if (bridge.isOwner()) {
      engine.initOwner();
    } else {
      engine.requestSync();
    }
    render();
  });

  // Notify Free4Talk exactly once after all listeners are attached
  bridge.sendReady();
})();
