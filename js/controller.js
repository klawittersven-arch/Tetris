/*
 * Handy: verbindet sich über den eigenen Cloudflare-Dienst mit dem Beamer.
 * Runde 1: eigenes Tetris läuft auf dem Handy, nur der Punktestand geht an den Beamer.
 * Runde 2: die beiden Finalisten senden nur Tastendrücke, das Duell läuft am Beamer.
 */
(function () {
  'use strict';

  const $ = s => document.querySelector(s);
  const params = new URLSearchParams(location.search);
  const transport = params.get('transport') || '';   // nur für Tests: 'poll'
  const HOST_TIMEOUT = 9000;   // ms ohne Antwort vom Beamer = Verbindung verloren
  const HELLO_WAIT = 4000;     // ms warten auf die Antwort beim Beitreten

  const SCORE_EVERY = 1500;     // ms: Punktestand höchstens so oft an den Beamer
  let net = null;              // Verbindung zum Cloudflare-Dienst
  let helloTimer = null;
  let helloTries = 0;
  let joining = false;
  let code = (params.get('room') || '').toUpperCase();
  let welcomed = false;
  let stopped = false;      // Raum voll / entfernt / geschlossen → nicht neu verbinden
  let lastPong = 0;
  let hostLost = false;
  let st = null;            // letzter Zustand vom Beamer

  // Runde 1: lokales Spiel
  const { Game, COLS, VISIBLE } = window.Tetris;
  const { drawBoard, miniPiece } = window.TetrisRender;
  const DAS = 170, ARR = 50;
  let game = null;
  let gameSeed = null;       // Seed der aktuellen Runde 1 (vom Beamer)
  let running = false;
  let flash = null;          // kurze Einblendung { text, color, t }
  const rep = { left: false, right: false, dir: 0, das: 0, arr: 0 };

  let clientId = null;
  try {
    clientId = localStorage.getItem('tetrisClientId');
    if (!clientId) {
      clientId = Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem('tetrisClientId', clientId);
    }
    $('#name').value = localStorage.getItem('tetrisName') || '';
  } catch (e) {
    clientId = Math.random().toString(36).slice(2);
  }

  // Persönlicher QR-Code vom Beamer (Wiedereinstieg nach Verbindungsabbruch)
  let rejoinToken = (params.get('rejoin') || '').toUpperCase();
  if (code) $('#codeLabel').hidden = true;
  else $('#code').value = '';

  function vibrate(p) {
    try { if (navigator.vibrate) navigator.vibrate(p); } catch (e) { /* egal */ }
  }

  function joinMsg(text, err) {
    const m = $('#joinMsg');
    m.textContent = text;
    m.className = 'msg' + (err ? ' err' : '');
  }

  // ---------- Verbindung ----------
  function join() {
    if (joining) return;
    const name = $('#name').value.trim().slice(0, 16);
    if (!code) code = $('#code').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{5}$/.test(code)) {
      code = '';
      $('#codeLabel').hidden = false;
      joinMsg('Bitte den 5-stelligen Code vom Beamer eingeben.', true);
      return;
    }
    if (!rejoinToken) { try { localStorage.setItem('tetrisName', name); } catch (e) { /* egal */ } }
    $('#btnJoin').disabled = true;
    joinMsg(rejoinToken ? 'Verbindung wird wiederhergestellt …' : 'Verbinde …');
    stopped = false;
    joining = true;
    helloTries = 0;
    requestWakeLock();
    connect();
  }

  function connect() {
    if (net) net.close();
    let opened = false;
    const n = TetrisNet.player(code, clientId, {
      onOpen() {
        opened = true;
        if (net !== n) return;
        sendHello();
        if (!welcomed) armHelloTimeout();
      },
      onStatus(state) {
        if (net !== n) return;
        if (state === 'lost' && welcomed) connectionLost();
      },
      onMessage(msg) {
        if (net !== n) return;
        lastPong = Date.now();
        handleMessage(msg);
      },
    }, { transport });
    net = n;
    // Server gar nicht erreichbar → Hinweis (es wird im Hintergrund weiter versucht)
    setTimeout(() => {
      if (!opened && net === n && !welcomed && !stopped) {
        joinMsg('Der Server ist gerade nicht erreichbar. Bitte WLAN bzw. mobile Daten prüfen – es wird weiter versucht …', true);
      }
    }, 9000);
  }

  function sendHello() {
    if (stopped) return;
    send({
      type: 'hello', name: rejoinToken ? '' : $('#name').value.trim().slice(0, 16),
      rejoin: rejoinToken || undefined,
      score: game ? game.score : 0, lines: game ? game.lines : 0,
    });
  }

  // Beim Beitreten: antwortet der Beamer nicht, erneut versuchen bzw. aufgeben
  function armHelloTimeout() {
    clearTimeout(helloTimer);
    helloTimer = setTimeout(() => {
      if (welcomed || stopped) return;
      helloTries++;
      if (helloTries >= 3) {
        stopClient();
        backToJoin('Raum nicht gefunden. Ist die Beamer-Seite geöffnet und der Code richtig?');
        return;
      }
      joinMsg('Verbindung zum Beamer …');
      sendHello();
      armHelloTimeout();
    }, HELLO_WAIT);
  }

  function stopClient() {
    clearTimeout(helloTimer);
    if (net) net.close();
    net = null;
  }

  function backToJoin(text) {
    $('#pad').hidden = true;
    $('#join').hidden = false;
    $('#btnJoin').disabled = false;
    joining = false;
    if (!params.get('room')) { code = ''; $('#codeLabel').hidden = false; }
    joinMsg(text, true);
    welcomed = false;
  }

  function connectionLost() {
    if (hostLost) return;
    hostLost = true;
    setConnected(false);
    releaseAll(false);
    setStatus('Verbindung verloren …<small>verbinde neu</small>');
  }

  // Lebenszeichen: Ping an den Beamer, und erkennen, wenn er nicht mehr antwortet
  setInterval(() => {
    if (!welcomed || stopped || !net) return;
    send({ type: 'ping', t: Date.now() });
    if (Date.now() - lastPong > HOST_TIMEOUT) {
      connectionLost();
      sendHello();
    }
  }, 3000);

  // Punktestand gedrosselt melden: höchstens alle 1,5 s, und nur wenn er sich geändert hat
  let sentScore = -1;
  function sendScore(force) {
    if (!game || !welcomed) return;
    if (!force && game.score === sentScore) return;
    sentScore = game.score;
    send({ type: 'score', score: game.score, lines: game.lines });
  }
  setInterval(() => { if (running) sendScore(false); }, SCORE_EVERY);

  window.addEventListener('pagehide', () => {
    if (welcomed) send({ type: 'bye' });
  });

  function setConnected(on) {
    $('#pdot').className = on ? 'on' : 'off';
  }

  function send(msg) {
    if (net) net.send(msg);
  }

  // ---------- Nachrichten vom Beamer ----------
  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'welcome':
        if (rejoinToken) {
          // Ab jetzt wird dieses Handy normal wiedererkannt; Link aufräumen
          rejoinToken = '';
          try {
            const u = new URL(location.href);
            u.searchParams.delete('rejoin');
            history.replaceState(null, '', u.toString());
          } catch (e) { /* egal */ }
          try { if (msg.name) localStorage.setItem('tetrisName', msg.name); } catch (e) { /* egal */ }
        }
        welcomed = true;
        hostLost = false;
        joining = false;
        clearTimeout(helloTimer);
        $('#pname').textContent = msg.name;
        $('#join').hidden = true;
        $('#pad').hidden = false;
        setConnected(true);
        vibrate(30);
        break;
      case 'nohost':
        if (!welcomed) {
          stopped = true;
          stopClient();
          backToJoin('Raum nicht gefunden. Ist die Beamer-Seite geöffnet und der Code richtig?');
        }
        break;
      case 'rehello':
        if (welcomed || joining) sendHello();
        break;
      case 'closed':
        stopped = true;
        stopClient();
        backToJoin('Die Lehrkraft hat einen neuen Raum geöffnet – bitte den neuen QR-Code scannen.');
        break;
      case 'full':
        stopped = true;
        stopClient();
        backToJoin('Das Spiel ist schon voll (30 Spieler/innen).');
        break;
      case 'kicked':
        stopped = true;
        stopClient();
        backToJoin('Sie wurden von der Lehrkraft entfernt.');
        break;
      case 'state':
        applyState(msg);
        break;
      case 'score':
        $('#info').textContent = `${msg.score.toLocaleString('de-DE')} Pkt`;
        break;
      case 'fx':
        if (msg.k === 'clear') vibrate(msg.n >= 4 ? [60, 40, 60, 40, 120] : [40]);
        if (msg.k === 'hit') { vibrate([120]); hitFlash(); }
        break;
    }
  }

  function hitFlash() {
    const pad = $('#pad');
    pad.classList.remove('hit');
    void pad.offsetWidth;
    pad.classList.add('hit');
  }

  function setStatus(html, big, overlay) {
    const s = $('#status');
    s.innerHTML = html;
    s.classList.toggle('big', !!big);
    $('#stage').classList.toggle('overlay', !!overlay && !!html);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Ansicht: 'field' = eigenes Spielfeld + Knöpfe, 'pad' = nur Knöpfe, 'msg' = nur Text
  function setView(view) {
    $('#field').hidden = view !== 'field';
    $('#controls').hidden = view === 'msg';
    if (view === 'field') resize();
  }

  function applyState(s) {
    const prev = st ? st.phase : null;
    st = s;
    const pad = $('#pad');
    const finalist = s.slot >= 0;
    pad.classList.remove('win', 'lose');
    document.documentElement.style.setProperty('--accent', s.color || '#a78bfa');
    const fin = (s.finalists || []).map(n => `<span class="hl">${escapeHtml(n)}</span>`).join(s.finalists && s.finalists.length > 2 ? ' · ' : ' vs. ');
    const targetTxt = Number(s.target).toLocaleString('de-DE');

    // Runde 1: lokales Spiel anlegen (gleiche Steinfolge für alle)
    if ((s.phase === 'r1-countdown' || s.phase === 'r1') && !s.qualified && gameSeed !== s.seed) {
      gameSeed = s.seed;
      game = new Game(s.seed);
      sentScore = 0;
      releaseAll(false);
    }
    if (s.phase === 'lobby') { game = null; gameSeed = null; }
    running = s.phase === 'r1' && !s.qualified;
    // Im Finale schneller abfragen, falls das Handy ohne Dauerverbindung läuft
    if (net) net.setFast(s.slot >= 0 && (s.phase === 'countdown' || s.phase === 'playing'));
    if (!running) releaseAll(true);
    pad.classList.toggle('inactive', !(running || (finalist && s.phase === 'playing')));

    switch (s.phase) {
      case 'lobby':
        setView('msg');
        $('#info').textContent = `${s.players} dabei`;
        setStatus('Sie sind dabei! 🎮<small>Warten Sie, bis die Lehrkraft Runde 1 startet …</small>');
        break;
      case 'r1-countdown':
        setView('field');
        updateInfo();
        setStatus(s.count ? `${s.count}<small>Tipp aufs Spielfeld = Stein fallen lassen</small>` : '', true, true);
        if (s.count) vibrate(20);
        break;
      case 'r1':
        if (s.qualified) {
          setView('msg');
          setStatus(`🎉 Geschafft!<small>Sie haben ${targetTxt} Punkte erreicht und sind im Finale! Einen Moment …</small>`);
          if (prev === 'r1') vibrate([80, 60, 80, 60, 200]);
        } else {
          setView('field');
          updateInfo();
          setStatus('');
          if (prev === 'r1-countdown') vibrate(80);
        }
        break;
      case 'r1-done':
        setView('msg');
        $('#info').textContent = '';
        if (finalist) {
          setStatus(`🏆 Sie sind im FINALE!<small>gegen ${opponents(s)} – schauen Sie auf den Beamer.<br>Gleich steuern Sie mit diesem Handy.</small>`);
          vibrate([80, 60, 200]);
        } else {
          setStatus(`Runde 1 ist vorbei!<small>Finale: ${fin}<br>Schauen Sie auf den Beamer 👀</small>`);
        }
        break;
      case 'countdown':
      case 'playing':
      case 'over':
        duelView(s, prev, fin);
        break;
      case 'paused':
        if (s.pausedFrom === 'r1' && game && !s.qualified) {
          setView('field');
          setStatus('PAUSE', false, true);
        } else if (s.pausedFrom === 'playing') {
          duelView(s, prev, fin);
        } else {
          setView('msg');
          setStatus('PAUSE');
        }
        break;
    }
  }

  function opponents(s) {
    return (s.finalists || []).filter((n, i) => i !== s.slot).map(escapeHtml).join(', ');
  }

  function standText(s) {
    const names = s.finalists || [], wins = s.wins || [];
    if (names.length === 2) return `Stand ${wins[0] || 0} : ${wins[1] || 0} – ${escapeHtml(names[0])} vs. ${escapeHtml(names[1])}`;
    return 'Siege: ' + names.map((n, i) => `${escapeHtml(n)} ${wins[i] || 0}`).join(' · ');
  }

  function duelView(s, prev, fin) {
    const finalist = s.slot >= 0;
    const pad = $('#pad');
    if (!finalist) {
      setView('msg');
      $('#info').textContent = 'Zuschauer/in';
      let t = `Schauen Sie auf den Beamer 👀<small>Finale: ${fin}</small>`;
      if (s.phase === 'paused') t = `PAUSE<small>Finale: ${fin}</small>`;
      if (s.phase === 'over') t = `Runde vorbei!<small>${standText(s)}</small>`;
      setStatus(t);
      return;
    }
    setView('pad');
    const wins = s.wins || [];
    $('#info').textContent = wins.length === 2
      ? `Runden ${wins[s.slot] || 0} : ${wins[1 - s.slot] || 0}`
      : `Ihre Siege: ${wins[s.slot] || 0}`;
    const opp = opponents(s);
    if (s.phase === 'countdown') {
      setStatus(s.count ? String(s.count) : '', true);
      if (s.count) vibrate(20);
    } else if (s.phase === 'playing' && s.place) {
      setStatus(`Ausgeschieden – Platz ${s.place}<small>Schauen Sie auf den Beamer, wer gewinnt!</small>`);
      pad.classList.add('lose');
      vibrate(300);
    } else if (s.phase === 'playing') {
      setStatus(`FINALE<small>gegen ${opp} – schau auf den Beamer!<br><br>👆 Hier tippen = Stein fallen lassen</small>`);
      if (prev === 'countdown') vibrate(80);
    } else if (s.phase === 'paused') {
      setStatus(s.pauseReason === 'disconnect' ? 'PAUSE<small>Verbindung wird wiederhergestellt …</small>' : 'PAUSE');
    } else if (s.phase === 'over') {
      if (s.result === 'win') {
        pad.classList.add('win');
        setStatus('🏆 GEWONNEN!');
        vibrate([80, 60, 80, 60, 200]);
      } else if (s.result === 'lose') {
        pad.classList.add('lose');
        const pl = wins.length > 2 && s.place ? `Platz ${s.place}` : 'Verloren …';
        setStatus(`${pl}<small>Vielleicht gibt es eine Revanche!</small>`);
        vibrate(300);
      } else {
        setStatus('Unentschieden!');
      }
    }
  }

  function updateInfo() {
    if (!st) return;
    const sc = game ? game.score : 0;
    $('#info').textContent = `${sc.toLocaleString('de-DE')} / ${Number(st.target).toLocaleString('de-DE')} Pkt`;
  }

  // ---------- Runde 1: Spielschleife & Zeichnen ----------
  const canvas = $('#field');
  const ctx = canvas.getContext('2d');
  const SIDE = 3.6;
  let cell = 20;

  function resize() {
    const stage = $('#stage').getBoundingClientRect();
    cell = Math.max(8, Math.floor(Math.min(stage.height / VISIBLE, stage.width / (COLS + SIDE))));
    const dpr = window.devicePixelRatio || 1;
    const w = (COLS + SIDE) * cell, h = VISIBLE * cell;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  window.addEventListener('resize', () => { if (!$('#field').hidden) resize(); });

  function localPress(action, down) {
    if (action === 'left' || action === 'right') {
      rep[action] = down;
      const d = action === 'left' ? -1 : 1;
      if (down) {
        rep.dir = d; rep.das = 0; rep.arr = 0;
        if (running && game) game.move(d);
      } else if (rep.dir === d) {
        const other = action === 'left' ? 'right' : 'left';
        rep.dir = rep[other] ? -d : 0;
        rep.das = 0; rep.arr = 0;
      }
    } else if (action === 'cw' && down && running && game) {
      game.rotate(1);
    }
  }

  let last = performance.now();
  function loop(now) {
    const dt = Math.min(now - last, 100);
    last = now;
    if (running && game) {
      if (rep.dir) {
        rep.das += dt;
        if (rep.das >= DAS) {
          rep.arr += dt;
          while (rep.arr >= ARR) {
            rep.arr -= ARR;
            if (!game.move(rep.dir)) { rep.arr = 0; break; }
          }
        }
      }
      game.update(dt);
      for (const ev of game.takeEvents()) {
        if (ev.type === 'lock') {
          // Ziel erreicht → sofort melden (es zählt, wer zuerst da ist)
          if (st && game.score >= st.target) sendScore(false);
          updateInfo();
        } else if (ev.type === 'clear') {
          vibrate(ev.lines >= 4 ? [60, 40, 60, 40, 120] : [40]);
          const words = ['', '+1 Reihe', 'DOPPEL!', 'TRIPLE!', 'TETRIS!'];
          flash = { text: words[ev.lines], color: '#facc15', t: 0 };
        } else if (ev.type === 'gameover') {
          // Neues Feld, Punkte zurück auf 0
          vibrate(400);
          hitFlash();
          flash = { text: 'Neustart: 0 Punkte', color: '#ff4d5e', t: -600 };
          game = new Game((Math.random() * 2 ** 32) >>> 0);
          sentScore = 0;
          send({ type: 'reset' });
          updateInfo();
        }
      }
    }
    if (flash) { flash.t += dt; if (flash.t > 1300) flash = null; }
    if (!$('#field').hidden) draw();
    requestAnimationFrame(loop);
  }

  function draw() {
    const c = cell;
    const W = (COLS + SIDE) * c, H = VISIBLE * c;
    ctx.clearRect(0, 0, W, H);
    drawBoard(ctx, game, 0, 0, c);
    ctx.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#a78bfa';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, COLS * c - 2, H - 2);

    const sx = COLS * c + c * 0.3, sw = (SIDE - 0.3) * c;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#8a97b8';
    ctx.font = `700 ${Math.round(c * 0.6)}px system-ui, sans-serif`;
    ctx.fillText('NÄCHSTE', sx + sw / 2, c * 0.6);
    ctx.fillStyle = '#0d1424';
    ctx.fillRect(sx, c * 1.1, sw, c * 3);
    if (game) miniPiece(ctx, game.nextPieces(1)[0], sx + sw / 2, c * 2.6, c * 0.7);

    ctx.fillStyle = '#8a97b8';
    ctx.font = `700 ${Math.round(c * 0.6)}px system-ui, sans-serif`;
    ctx.fillText('PUNKTE', sx + sw / 2, c * 5.4);
    ctx.fillStyle = '#e8ecf8';
    ctx.font = `800 ${Math.round(c * 0.95)}px system-ui, sans-serif`;
    ctx.fillText(game ? game.score.toLocaleString('de-DE') : '0', sx + sw / 2, c * 6.5);
    ctx.fillStyle = '#8a97b8';
    ctx.font = `700 ${Math.round(c * 0.6)}px system-ui, sans-serif`;
    ctx.fillText('ZIEL', sx + sw / 2, c * 8);
    ctx.fillStyle = '#facc15';
    ctx.font = `800 ${Math.round(c * 0.95)}px system-ui, sans-serif`;
    ctx.fillText(st ? Number(st.target).toLocaleString('de-DE') : '', sx + sw / 2, c * 9.1);

    // Fortschrittsbalken zum Ziel
    if (game && st) {
      const p = Math.min(1, game.score / st.target);
      ctx.fillStyle = '#0d1424';
      ctx.fillRect(sx + sw * 0.3, c * 10.2, sw * 0.4, c * 9.5);
      ctx.fillStyle = '#facc15';
      ctx.fillRect(sx + sw * 0.3, c * (10.2 + 9.5 * (1 - p)), sw * 0.4, c * 9.5 * p);
    }

    if (flash && flash.t > 0) {
      ctx.globalAlpha = Math.max(0, 1 - flash.t / 1300);
      ctx.fillStyle = flash.color;
      ctx.font = `900 ${Math.round(c * 1.2)}px system-ui, sans-serif`;
      ctx.shadowColor = 'rgba(0,0,0,.9)';
      ctx.shadowBlur = 8;
      ctx.fillText(flash.text, COLS * c / 2, H * 0.4 - flash.t / 1300 * c, COLS * c * 0.92);
      ctx.shadowBlur = 0;
      ctx.globalAlpha = 1;
    }
  }

  // ---------- Tasten ----------
  const active = new Map(); // Button -> Anzahl Finger

  function route(btn, down) {
    const a = btn.dataset.a;
    if (st && st.phase === 'r1') localPress(a, down);
    else if (st && st.slot >= 0) send({ type: 'input', a, d: down });
  }

  function press(btn) {
    const n = (active.get(btn) || 0) + 1;
    active.set(btn, n);
    if (n > 1) return;
    btn.classList.add('pressed');
    route(btn, true);
    vibrate(8);
  }

  function release(btn) {
    const n = (active.get(btn) || 0) - 1;
    if (n > 0) { active.set(btn, n); return; }
    if (!active.has(btn)) return;
    active.delete(btn);
    btn.classList.remove('pressed');
    route(btn, false);
  }

  function releaseAll(notify) {
    for (const btn of Array.from(active.keys())) {
      active.delete(btn);
      btn.classList.remove('pressed');
      if (notify && st && st.slot >= 0) send({ type: 'input', a: btn.dataset.a, d: false });
    }
    rep.left = rep.right = false;
    rep.dir = 0;
  }

  document.querySelectorAll('.btn').forEach(btn => {
    btn.addEventListener('pointerdown', e => {
      e.preventDefault();
      try { btn.setPointerCapture(e.pointerId); } catch (err) { /* egal */ }
      press(btn);
    });
    const up = e => { e.preventDefault(); release(btn); };
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointercancel', up);
    btn.addEventListener('lostpointercapture', () => {
      if (active.has(btn)) { active.set(btn, 1); release(btn); }
    });
    btn.addEventListener('contextmenu', e => e.preventDefault());
  });

  // Scrollen, Zoomen und Doppeltipp-Zoom unterbinden
  ['touchstart', 'touchmove', 'touchend', 'gesturestart'].forEach(t => {
    $('#pad').addEventListener(t, e => e.preventDefault(), { passive: false });
  });
  document.addEventListener('contextmenu', e => { if (!$('#pad').hidden) e.preventDefault(); });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') releaseAll(true);
    else {
      requestWakeLock();
      if (welcomed && net) sendHello();
    }
  });

  let wakeLock = null;
  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch (e) { /* nicht unterstützt */ }
  }

  // Tippen in die Bildschirmmitte (Spielfeld bzw. Statusfläche) = Stein sofort fallen lassen
  $('#stage').addEventListener('pointerdown', e => {
    e.preventDefault();
    if (!st) return;
    let dropped = false;
    if (st.phase === 'r1' && running && game && !game.over) {
      game.hardDrop();
      dropped = true;
    } else if (st.phase === 'playing' && st.slot >= 0) {
      send({ type: 'input', a: 'drop', d: true });
      dropped = true;
    }
    if (dropped) {
      vibrate(15);
      const stage = $('#stage');
      stage.classList.remove('tap');
      void stage.offsetWidth;
      stage.classList.add('tap');
    }
  });

  // Zugriff für automatische Tests
  window.__tetris = { get game() { return game; }, send };

  $('#btnJoin').addEventListener('click', join);
  ['#name', '#code'].forEach(s => $(s).addEventListener('keydown', e => { if (e.key === 'Enter') join(); }));
  requestAnimationFrame(loop);

  // Mit persönlichem Wiedereinstiegs-Code direkt verbinden, ohne Namenseingabe
  if (rejoinToken && code) {
    $('#name').closest('label').hidden = true;
    join();
  }
})();
