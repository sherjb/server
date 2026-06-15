const express  = require('express');
const cors     = require('cors');
const https    = require('https');
const path     = require('path');
const Database = require('better-sqlite3');
const db       = new Database(path.join(__dirname, 'data.db'));

// ─── DB Schema ────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    balance REAL DEFAULT 0,
    held_balance REAL DEFAULT 0,
    token TEXT NOT NULL UNIQUE,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS bets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    match_name TEXT NOT NULL,
    selection TEXT NOT NULL,
    odds REAL NOT NULL,
    stake REAL NOT NULL,
    status TEXT DEFAULT 'pending',
    bet_type TEXT DEFAULT 'single',
    express_legs TEXT DEFAULT NULL,
    placed_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS withdrawals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount REAL NOT NULL,
    details TEXT NOT NULL,
    status TEXT DEFAULT 'pending',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);
try { db.exec('ALTER TABLE users ADD COLUMN held_balance REAL DEFAULT 0'); } catch(e) {}
try { db.exec("ALTER TABLE bets ADD COLUMN bet_type TEXT DEFAULT 'single'"); } catch(e) {}
try { db.exec('ALTER TABLE bets ADD COLUMN express_legs TEXT DEFAULT NULL'); } catch(e) {}

// ─── Constants ────────────────────────────────────────────────────────────────
const ADMIN_TOKEN = 'kontora150124';
const PORT        = 3002;
const ODDS_API_BASE = 'https://api.odds-api.io/v3';

// Спорты для загрузки матчей и расчёта ставок
const ODDS_API_SPORTS = ['football', 'esports'];

// ─── Фильтр лиг ──────────────────────────────────────────────────────────────
// Если массив непустой — в кэш попадают ТОЛЬКО матчи лиг, чьё название (league.name)
// содержит одну из этих подстрок (регистр не важен). Если массив пуст — фильтр отключён,
// загружаются все лиги (как раньше).
const LEAGUE_WHITELIST = [
  // 'FIFA World Cup',
  // 'Premier League',
  // 'Champions League',
  // 'La Liga',
  // 'Serie A',
  // 'Bundesliga',
];

function isLeagueAllowed(leagueName) {
  if (!LEAGUE_WHITELIST.length) return true;
  const name = (leagueName || '').toLowerCase();
  return LEAGUE_WHITELIST.some(l => name.includes(l.toLowerCase()));
}

// Интервалы обновления (мс)
const INTERVAL_MATCHES  = 30 * 60 * 1000; // матчи — каждые 30 минут
const INTERVAL_RESULTS  = 30 * 60 * 1000; // расчёт ставок — каждые 30 минут
const INTERVAL_ODDS_UPD = 30 * 60 * 1000; // live-кэфы — каждые 30 минут

// ─── Key Manager ──────────────────────────────────────────────────────────────
// 20 ключей разделены на 3 пула по задачам:
//   POOL_MATCHES  — получение списка матчей и кэфов
//   POOL_RESULTS  — получение результатов / расчёт ставок
//   POOL_RESERVE  — резерв / ротация при исчерпании основных пулов

const ALL_KEYS = [
  '45ca405e7e67550f446385db0c8483e29dfb3fa6d16a5f08e18be4c9bc08e73d',
  'c2887f5daaa5ce2bcf6f86e563cea5b18fab9024afc642918e38fc8346187b1b',
  '2f6a052521c2d8e288c0e56347074e2904958c213deabd955b2ca48c9140b56c',
  'f6c6bb1cb61c1ae0184f16053136b8d4f1e93760a6c08e3c0d1b7773a090bd3e',
  '11980e54eb5eef72f26a1834305aa564adadab944d93d791b9b91719e71fb0e0',
  '3337af91bf4eb5f6db97136f7e9104e202643f7a49fa26799e5c1fcbd60bdce4',
  '711aac19afb65fa8e51ca1bc012cc7fb4f70dcdc0056634352bf902d73b9cd5d',
  '4b7a4f2416162f9e131bed87bb3b1886cf48afda3c4665ffb9a1ce5a0e2740a3',
  '52f1db3b45a6c8dd9406a1af3c27995056c12ae575a07163b2b4f49e42580aa9',
  '7f940c2e06edd961f5334123692ed31ff180f35f9b53f1a1d15bf2e55138c719',
  '1b974d20cc89cd4ec8156f470cfffb0eaa51f1d818e0d31d9c30c38158fec9ac',
  '0957fb0034eb3561d89924af771adb82b20924b2ace54eae2c26e4e5a5ed960f',
  '0e560a39946998503a6bae9540663964c606783754601e37090a8c08d5b4f68c',
  '7276eda20f1b418f64d020361e4b1b8080641cfaa0f58db4210c84256c08db17',
  'bbd49020746f42a75224a7c5311be1825dec6b948532921ee5fe11297e6821e3',
  '48d3a2d01978c3c9eded493ff786f9190f7cd1c6f0121a8c7887996f01759041',
  '393f0dbf21f780a45a68ff26c8263ac4961028ef5f830c3a9e29ba9aa79909c3',
  'f17c0e290b49f57ea737a85ea8bcfaa3840977be0559d7b6c143d6f69410ccb7',
  '33fd0945ffbde8a4f9ed1af7cd519928b15fe26d19c839d5826299cdf6d20833',
  '0540ca9126b95d5df849e755ff2090deb2f21912b1fa62897a7b726970c8006d',
];

// Разделяем ключи на пулы
// Пул матчей: ключи 0–6 (7 штук)
// Пул результатов: ключи 7–13 (7 штук)
// Резерв (общий fallback): ключи 14–19 (6 штук)
const POOL_MATCHES = ALL_KEYS.slice(0, 7);
const POOL_RESULTS = ALL_KEYS.slice(7, 14);
const POOL_RESERVE = ALL_KEYS.slice(14);

class KeyPool {
  constructor(name, keys) {
    this.name    = name;
    this.keys    = keys.map(k => ({ key: k, usage: 0, exhausted: false, resetAt: null }));
    this.current = 0;
  }

  // Возвращает активный ключ
  get() {
    return this.keys[this.current]?.key || null;
  }

  // Отмечаем использование; если near-limit или exhaust → переключаем
  onUsed(usage) {
    if (usage != null) {
      this.keys[this.current].usage = usage;
    } else {
      this.keys[this.current].usage++;
    }
  }

  // Текущий ключ исчерпан — переключить на следующий
  markExhausted() {
    this.keys[this.current].exhausted = true;
    this.keys[this.current].resetAt   = Date.now() + 60 * 60 * 1000; // через час
    return this._rotate();
  }

  // Возможно, стоит переключиться (near-limit >= 90)
  maybeRotate() {
    const cur = this.keys[this.current];
    if (cur.usage >= 90) {
      console.warn(`[key-pool:${this.name}] Ключ #${this.current + 1} достиг ${cur.usage}/100 — ротация`);
      return this._rotate();
    }
    return true;
  }

  _rotate() {
    // Попытка найти следующий не-exhausted ключ
    const total = this.keys.length;
    for (let i = 1; i <= total; i++) {
      const next = (this.current + i) % total;
      const k = this.keys[next];
      // Восстановление: если час прошёл — сбрасываем exhausted
      if (k.exhausted && k.resetAt && Date.now() > k.resetAt) {
        k.exhausted = false;
        k.usage     = 0;
        k.resetAt   = null;
        console.log(`[key-pool:${this.name}] Ключ #${next + 1} восстановлен после лимита`);
      }
      if (!k.exhausted) {
        console.warn(`[key-pool:${this.name}] Переключение: #${this.current + 1} → #${next + 1}`);
        this.current = next;
        return true;
      }
    }
    console.error(`[key-pool:${this.name}] ВСЕ ключи исчерпаны!`);
    return false;
  }

  status() {
    return this.keys.map((k, i) => ({
      index: i + 1,
      usage: k.usage,
      exhausted: k.exhausted,
      active: i === this.current,
    }));
  }
}

const poolMatches = new KeyPool('matches', POOL_MATCHES);
const poolResults = new KeyPool('results', POOL_RESULTS);
const poolReserve = new KeyPool('reserve', POOL_RESERVE);

// Универсальный HTTP-запрос к API с ротацией ключей из пула
function apiRequest(pool, urlFn, retried = false) {
  return new Promise((resolve, reject) => {
    const key = pool.get();
    if (!key) return reject(new Error(`[${pool.name}] Нет доступных ключей`));

    const url = urlFn(key);
    const req = https.request(url, { method: 'GET' }, (res) => {
      // Заголовки с usage (если API их отдаёт)
      const used = parseInt(res.headers['x-requests-used'] || res.headers['x-ratelimit-used'] || '');
      if (!isNaN(used)) pool.onUsed(used);

      if (res.statusCode === 429 || res.statusCode === 402) {
        res.resume();
        console.warn(`[${pool.name}] HTTP ${res.statusCode} — лимит на ключе #${pool.current + 1}`);
        if (!retried) {
          // Пробуем резервный пул
          if (pool !== poolReserve) {
            console.warn(`[${pool.name}] Пробуем резервный пул...`);
            return resolve(apiRequest(poolReserve, urlFn, true));
          }
          pool.markExhausted();
          if (pool.get()) return resolve(apiRequest(pool, urlFn, true));
        }
        return reject(new Error(`Rate limit exceeded on all keys (HTTP ${res.statusCode})`));
      }

      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          // API может вернуть лимит в теле
          if (parsed?.error && /limit|quota|rate/i.test(parsed.error)) {
            console.warn(`[${pool.name}] Лимит в теле ответа: ${parsed.error}`);
            pool.markExhausted();
            if (!retried && pool.get()) return resolve(apiRequest(pool, urlFn, true));
            if (!retried && pool !== poolReserve && poolReserve.get()) {
              return resolve(apiRequest(poolReserve, urlFn, true));
            }
            return reject(new Error('Rate limit exceeded on all keys'));
          }
          // Отмечаем использование (инкремент, если заголовок не пришёл)
          if (isNaN(used)) pool.onUsed(null);
          pool.maybeRotate();
          resolve(parsed);
        } catch (e) {
          reject(new Error('JSON parse error: ' + data.slice(0, 200)));
        }
      });
    });
    req.setTimeout(20000, () => { req.destroy(); reject(new Error('Timeout')); });
    req.on('error', reject);
    req.end();
  });
}

// ─── Кэш матчей и коэффициентов ───────────────────────────────────────────────
let matchesCache   = [];   // [{id, home, away, sport, startTime, odds: {home, draw, away}, ...}]
let lastCacheUpdate = 0;

// Получить список предстоящих матчей с коэффициентами
// Букмекер в ключе API
const BOOKMAKER = 'Stake';

// Парсит ответ /odds — формат:
// { id, bookmakers: { "Stake": [ { name: "ML", odds: [{ home: "2.10", draw: "3.40", away: "3.20" }] } ] } }
function parseH2hOdds(bookmakers) {
  if (!bookmakers || typeof bookmakers !== 'object' || Array.isArray(bookmakers)) {
    return { home: null, draw: null, away: null };
  }
  // Сначала пробуем Stake, потом любой доступный букмекер
  const keys = [BOOKMAKER, ...Object.keys(bookmakers).filter(k => k !== BOOKMAKER)];
  for (const bk of keys) {
    const markets = bookmakers[bk];
    if (!Array.isArray(markets)) continue;
    const mlMarket = markets.find(m => /^(ML|1X2|Match Result|Match Winner|H2H|Moneyline)$/i.test(m.name || ''));
    if (!mlMarket) continue;
    const o = mlMarket.odds?.[0];
    if (!o) continue;
    const home = parseFloat(o.home) || null;
    const away = parseFloat(o.away) || null;
    const draw = parseFloat(o.draw) || null;
    if (home && away) return { home, draw, away };
  }
  return { home: null, draw: null, away: null };
}

// Парсит все дополнительные маркеты из bookmakers — тотал, ТС, BTTS, гандикап, двойной шанс
function parseAllMarkets(bookmakers) {
  const result = {
    totals:       [],  // [{line: 2.5, over: 1.90, under: 1.90}]
    correctScore: [],  // [{home: 1, away: 0, odds: 5.50}]
    btts:         null, // {yes: 1.75, no: 2.05}
    asianHandicap:[],  // [{hdp: -0.5, home: 1.95, away: 1.85}]
    doubleChance: null, // {'1X': 1.30, '12': 1.20, 'X2': 1.35}
    dnb:          null, // {home: 1.85, away: 1.95} — Ничья ставок нет (Draw No Bet)
  };

  if (!bookmakers || typeof bookmakers !== 'object' || Array.isArray(bookmakers)) return result;

  const keys = [BOOKMAKER, ...Object.keys(bookmakers).filter(k => k !== BOOKMAKER)];
  for (const bk of keys) {
    const markets = bookmakers[bk];
    if (!Array.isArray(markets)) continue;

    for (const mkt of markets) {
      const name = (mkt.name || '').toLowerCase();
      const odds = mkt.odds || [];

      // Over/Under / Totals
      if (/over.under|^totals?$/i.test(mkt.name) && !result.totals.length) {
        for (const o of odds) {
          const line = parseFloat(o.hdp ?? o.max ?? o.line ?? o.points ?? o.total ?? '');
          const over = parseFloat(o.over ?? o.home ?? '');
          const under = parseFloat(o.under ?? o.away ?? '');
          if (!isNaN(line) && over > 1 && under > 1) {
            result.totals.push({ line, over, under });
          }
        }
      }

      // Correct Score
      if (/correct.score|exact.score/i.test(mkt.name) && !result.correctScore.length) {
        for (const o of odds) {
          // Формат может быть: {home: "1", away: "0", odds: "5.50"} или ключи вида "1:0": "5.50"
          if (o.home !== undefined && o.away !== undefined && o.odds !== undefined) {
            const h = parseInt(o.home);
            const a = parseInt(o.away);
            const v = parseFloat(o.odds);
            if (!isNaN(h) && !isNaN(a) && v > 1) result.correctScore.push({ home: h, away: a, odds: v });
          } else {
            // Ключи вида {"1:0": "5.50"}
            for (const [key, val] of Object.entries(o)) {
              const m = key.match(/^(\d+)[:\-](\d+)$/);
              if (m) {
                const v = parseFloat(val);
                if (v > 1) result.correctScore.push({ home: parseInt(m[1]), away: parseInt(m[2]), odds: v });
              }
            }
          }
        }
      }

      // Both Teams to Score
      if (/both.teams?.to.score|btts|gg\/ng/i.test(mkt.name) && !result.btts) {
        const o = odds[0];
        if (o) {
          const yes = parseFloat(o.yes ?? o.home ?? '');
          const no  = parseFloat(o.no  ?? o.away ?? '');
          if (yes > 1 && no > 1) result.btts = { yes, no };
        }
      }

      // Asian Handicap / Spread
      if (/asian.handicap|asian.spread|handicap|spread/i.test(mkt.name) && !result.asianHandicap.length) {
        for (const o of odds) {
          const hdp  = parseFloat(o.hdp ?? o.handicap ?? o.spread ?? '');
          const home = parseFloat(o.home ?? '');
          const away = parseFloat(o.away ?? '');
          if (!isNaN(hdp) && home > 1 && away > 1) result.asianHandicap.push({ hdp, home, away });
        }
      }

      // Double Chance
      if (/double.chance/i.test(mkt.name) && !result.doubleChance) {
        const o = odds[0];
        if (o) {
          const dc = {};
          if (parseFloat(o['1X'] ?? o.home_draw ?? '') > 1)  dc['1X'] = parseFloat(o['1X'] ?? o.home_draw);
          if (parseFloat(o['12'] ?? o.home_away ?? '') > 1)  dc['12'] = parseFloat(o['12'] ?? o.home_away);
          if (parseFloat(o['X2'] ?? o.draw_away ?? '') > 1)  dc['X2'] = parseFloat(o['X2'] ?? o.draw_away);
          if (Object.keys(dc).length) result.doubleChance = dc;
        }
      }

      // Draw No Bet (Ничья ставок нет)
      if (/draw.no.bet|\bdnb\b|ничья ставок нет|нсн/i.test(mkt.name) && !result.dnb) {
        const o = odds[0];
        if (o) {
          const home = parseFloat(o.home ?? o['1'] ?? '');
          const away = parseFloat(o.away ?? o['2'] ?? '');
          if (home > 1 && away > 1) result.dnb = { home, away };
        }
      }
    }
    // Если нашли хотя бы тотал и ТС от этого букмекера — стоп
    if (result.totals.length && result.correctScore.length) break;
  }

  return result;
}

// Загружает коэффициенты для массива eventId батчами по 10 через /odds/multi
async function fetchOddsMulti(eventIds) {
  const oddsMap = {}; // eventId → {bookmakers, odds}
  const batches = [];
  for (let i = 0; i < eventIds.length; i += 10) {
    batches.push(eventIds.slice(i, i + 10));
  }
  for (const batch of batches) {
    try {
      const data = await apiRequest(
        poolMatches,
        key => `${ODDS_API_BASE}/odds/multi?eventIds=${batch.join(',')}&bookmakers=${BOOKMAKER}&apiKey=${key}`
      );
      // Ответ: массив объектов [{id, bookmakers:{...}}]
      const items = Array.isArray(data) ? data : (data.data || data.odds || []);
      for (const item of items) {
        const id = String(item.id || item.eventId || '');
        if (!id) continue;
        const bookmakers = item.bookmakers || {};
        oddsMap[id] = { bookmakers, odds: parseH2hOdds(bookmakers), markets: parseAllMarkets(bookmakers) };
      }
      console.log(`[odds/multi] Батч [${batch.join(',')}]: ${items.length} ответов`);
    } catch (err) {
      console.error(`[odds/multi] Ошибка батча [${batch.join(',')}]:`, err.message);
    }
  }
  return oddsMap;
}

async function fetchMatches() {
  const results = [];
  for (const sport of ODDS_API_SPORTS) {
    try {
      // Получаем события со статусом upcoming + live, начиная с сегодня
      const fromDate = new Date().toISOString();
      const PAGE_SIZE = 100;
      let skip = 0;
      let events = [];
      while (true) {
        const data = await apiRequest(
          poolMatches,
          key => `${ODDS_API_BASE}/events?sport=${sport}&apiKey=${key}&limit=${PAGE_SIZE}&skip=${skip}&from=${encodeURIComponent(fromDate)}`
        );
        const page = Array.isArray(data) ? data : (data.data || data.events || []);
        events = events.concat(page);
        if (page.length < PAGE_SIZE) break; // последняя страница
        skip += PAGE_SIZE;
        if (skip >= 5000) break; // защита от бесконечного цикла (hard cap API)
      }

      // Фильтруем завершённые + матчи не из whitelist лиг
      const active = events.filter(ev => {
        const home = ev.home || '';
        const away = ev.away || '';
        if (!home || !away) return false;
        if (ev.status === 'settled' || ev.status === 'finished') return false;
        if (!isLeagueAllowed(ev.league?.name)) return false;
        return true;
      });

      // Получаем кэфы батчами
      const eventIds = active.map(ev => ev.id).filter(Boolean);
      const oddsMap  = eventIds.length ? await fetchOddsMulti(eventIds) : {};

      for (const ev of active) {
        const home = ev.home || '';
        const away = ev.away || '';

        // Пробуем кэфы из /odds/multi, затем из самого события (если API их вдруг включил)
        const oddsData   = oddsMap[String(ev.id)];
        const bookmakers = oddsData?.bookmakers || {};
        const parsedOdds = oddsData?.odds || { home: null, draw: null, away: null };
        const markets    = oddsData?.markets || {};

        const leagueName = ev.league?.name || '';
        const game = sport === 'esports'
          ? (leagueName.toLowerCase().includes('counter-strike') || leagueName.toLowerCase().includes('cs2') ? 'CS2'
           : leagueName.toLowerCase().includes('dota') ? 'Dota 2'
           : leagueName.toLowerCase().includes('league of legends') || leagueName.toLowerCase().includes('lol') ? 'LoL'
           : leagueName.toLowerCase().includes('valorant') ? 'Valorant'
           : leagueName.toLowerCase().includes('overwatch') ? 'Overwatch'
           : 'Esports')
          : null;

        results.push({
          id:        ev.id,
          sport,
          game,
          home,
          away,
          league:    leagueName,
          matchName: `${home} — ${away}`,
          startTime: ev.date || null,
          status:    ev.status || 'upcoming',
          odds:      parsedOdds,
          markets:   markets,
          rawMarkets: bookmakers,
        });
      }
      console.log(`[matches] ${sport}: ${active.length} событий, кэфы получены для ${Object.keys(oddsMap).length}`);
    } catch (err) {
      console.error(`[matches] Ошибка ${sport}:`, err.message);
    }
  }
  return results;
}

// (удалено — эндпоинт /events/:id/odds не поддерживается API)

// Получить завершённые события (для расчёта ставок)
async function fetchResults(sport) {
  return apiRequest(
    poolResults,
    key => `${ODDS_API_BASE}/events?sport=${sport}&apiKey=${key}&status=settled&limit=100`
  );
}

// ─── Периодические задачи ─────────────────────────────────────────────────────

// 1. Обновление списка матчей и кэфов
async function updateMatchesCache() {
  console.log('[scheduler] Обновление списка матчей...');
  try {
    const fresh = await fetchMatches();
    matchesCache    = fresh;
    lastCacheUpdate = Date.now();
    console.log(`[scheduler] Кэш обновлён: ${fresh.length} матчей`);
  } catch (err) {
    console.error('[scheduler] Ошибка обновления матчей:', err.message);
  }
}

// 2. Обновление коэффициентов live-матчей через /events/live + /odds/multi
async function updateLiveOdds() {
  const hasLive = matchesCache.some(m => m.status === 'live' || m.status === 'inprogress');
  if (!hasLive) return;

  console.log('[live-odds] Обновление кэфов через /events/live...');
  try {
    const data = await apiRequest(
      poolMatches,
      key => `${ODDS_API_BASE}/events/live?apiKey=${key}`
    );
    const events = Array.isArray(data) ? data : (data.data || data.events || []);
    console.log(`[live-odds] /events/live вернул ${events.length} событий`);

    // Обновляем статусы в кэше
    for (const ev of events) {
      const cached = matchesCache.find(m => m.id === ev.id);
      if (cached) cached.status = ev.status || 'live';
    }

    // Получаем кэфы для live-событий
    const liveIds = events.map(e => e.id).filter(Boolean);
    if (!liveIds.length) return;

    const oddsMap = await fetchOddsMulti(liveIds);
    for (const [eventId, oddsData] of Object.entries(oddsMap)) {
      const cached = matchesCache.find(m => m.id === eventId);
      if (!cached) continue;
      cached.odds       = oddsData.odds;
      cached.markets    = oddsData.markets;
      cached.rawMarkets = oddsData.bookmakers;
    }
    console.log(`[live-odds] Кэфы обновлены для ${Object.keys(oddsMap).length} live-матчей`);
  } catch (err) {
    console.error('[live-odds] Ошибка:', err.message);
  }
}

// ─── Расчёт ставок ────────────────────────────────────────────────────────────
function normalizeName(name) {
  return (name || '')
    .toLowerCase()
    .replace(/^the\s+/i, '')
    .replace(/\s+fc$/i, '')
    .replace(/^fc\s+/i, '')
    .replace(/\s+esports?$/i, '')
    .replace(/\s+gaming$/i, '')
    .replace(/\s+team$/i, '')
    .replace(/[^a-zа-яё0-9]/gi, '')
    .trim();
}

function namesMatch(a, b) {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 3 && nb.includes(na)) return true;
  if (nb.length >= 3 && na.includes(nb)) return true;
  const naNoNum = na.replace(/[0-9]/g, '');
  const nbNoNum = nb.replace(/[0-9]/g, '');
  if (naNoNum.length >= 3 && naNoNum === nbNoNum) return true;
  return false;
}

function checkLegResult(selection, homeScore, awayScore) {
  const sel     = (selection || '').trim();
  const selCode = sel.split(/\s*[—–-]\s*/)[0].trim().toUpperCase();

  // Точный счёт
  const csMatch = sel.match(/(?:ТС|CS|Счёт|Точный счёт)[:\s]+(\d+)[:\-](\d+)/i)
               || selCode.match(/^(\d+)[:\-](\d+)$/);
  if (csMatch) return parseInt(csMatch[1]) === homeScore && parseInt(csMatch[2]) === awayScore;

  // Тотал
  if (/^(тотал|total|over|under|больше|меньше)/i.test(sel)) {
    const totalMatch = sel.match(/(больше|меньше|over|under)[^\d]*([\d.]+)/i);
    if (totalMatch) {
      const dir  = totalMatch[1].toLowerCase();
      const line = parseFloat(totalMatch[2]);
      const total = homeScore + awayScore;
      if (dir === 'больше' || dir === 'over')  return total > line;
      if (dir === 'меньше' || dir === 'under') return total < line;
    }
    return false;
  }

  // BTTS
  if (/^(обе забьют|btts|gg|ng|обе не забьют)/i.test(sel)) {
    const bothScored = homeScore > 0 && awayScore > 0;
    return /да|yes|gg|обе забьют(?! нет)/i.test(sel) ? bothScored : !bothScored;
  }

  // 1X2 / Double Chance
  if (homeScore > awayScore) {
    if (selCode === '1') return true;
    if (selCode === '1X' || sel.includes('1X')) return true;
    if (selCode === '12' || sel.startsWith('Двойной шанс: 12')) return true;
  } else if (homeScore < awayScore) {
    if (selCode === '2') return true;
    if (selCode === 'X2' || sel.includes('X2')) return true;
    if (selCode === '12' || sel.startsWith('Двойной шанс: 12')) return true;
  } else {
    if (selCode === 'X' || selCode === 'НИЧЬЯ') return true;
    if (selCode === '1X' || sel.includes('1X')) return true;
    if (selCode === 'X2' || sel.includes('X2')) return true;
  }
  return false;
}

function settleBet(bet, homeScore, awayScore) {
  if (bet.bet_type === 'express') return;

  const sel     = (bet.selection || '').trim();
  const selCode = sel.split(/\s*[—–-]\s*/)[0].trim().toUpperCase();
  console.log(`[auto-settle] Bet #${bet.id} sel="${sel}" selCode="${selCode}" score=${homeScore}:${awayScore}`);
  let won = false;

  // ── Точный счёт (Correct Score) ──
  const csMatch = sel.match(/(?:ТС|CS|Счёт|Точный счёт)[:\s]+(\d+)[:\-](\d+)/i)
               || selCode.match(/^(\d+)[:\-](\d+)$/);
  if (csMatch) {
    won = (parseInt(csMatch[1]) === homeScore && parseInt(csMatch[2]) === awayScore);

  // ── Тотал (Over/Under) ──
  } else if (/^(тотал|total|over|under|больше|меньше)/i.test(sel)) {
    const totalMatch = sel.match(/(больше|меньше|over|under)[^\d]*([\d.]+)/i);
    if (totalMatch) {
      const dir  = totalMatch[1].toLowerCase();
      const line = parseFloat(totalMatch[2]);
      const total = homeScore + awayScore;
      if (dir === 'больше' || dir === 'over')  won = total > line;
      if (dir === 'меньше' || dir === 'under') won = total < line;
    }

  // ── BTTS (Обе забьют) ──
  } else if (/^(обе забьют|btts|gg|ng|обе не забьют)/i.test(sel)) {
    const bothScored = homeScore > 0 && awayScore > 0;
    if (/да|yes|gg|обе забьют(?! нет)/i.test(sel)) won = bothScored;
    else won = !bothScored;

  // ── Азиатский гандикап ──
  } else if (/^(гандикап|handicap|фора|asian)/i.test(sel)) {
    const hdpMatch = sel.match(/(гандикап|handicap|фора|asian)[^\d\-]*([\-\d.]+)/i);
    if (hdpMatch) {
      const hdp   = parseFloat(hdpMatch[2]);
      const teamIs1 = /\b(хозяев|home|1)\b/i.test(sel);
      const adj   = teamIs1 ? homeScore + hdp - awayScore : awayScore + hdp - homeScore;
      if (adj > 0) won = true;
      else if (adj === 0) {
        // Push — возврат
        db.prepare('UPDATE bets SET status=? WHERE id=?').run('cancelled', bet.id);
        db.prepare('UPDATE users SET balance=balance+? WHERE id=?').run(bet.stake, bet.user_id);
        console.log(`[auto-settle] Bet #${bet.id} Handicap PUSH — refund ${bet.stake}`);
        return;
      }
    }

  // ── 1X2 / Double Chance / DNB ──
  } else if (homeScore > awayScore) {
    if (selCode === '1') won = true;
    else if (selCode === '1X' || sel.includes('1X') || sel.startsWith('Двойной шанс: 1X')) won = true;
    else if (selCode === '12' || sel.startsWith('Двойной шанс: 12')) won = true;
    else if (sel.startsWith('НСН 1') || (sel.startsWith('Ничья ставок нет') && sel.includes(bet.match_name?.split('—')[0]?.trim() || ''))) won = true;
  } else if (homeScore < awayScore) {
    if (selCode === '2') won = true;
    else if (selCode === 'X2' || sel.includes('X2') || sel.startsWith('Двойной шанс: X2')) won = true;
    else if (selCode === '12' || sel.startsWith('Двойной шанс: 12')) won = true;
    else if (sel.startsWith('НСН 2') || (sel.startsWith('Ничья ставок нет') && sel.includes(bet.match_name?.split('—')[1]?.trim() || ''))) won = true;
  } else {
    if (selCode === 'X' || selCode === 'НИЧЬЯ' || sel.toLowerCase().includes('ничья')) won = true;
    else if (selCode === '1X' || sel.includes('1X') || sel.startsWith('Двойной шанс: 1X')) won = true;
    else if (selCode === 'X2' || sel.includes('X2') || sel.startsWith('Двойной шанс: X2')) won = true;
    else if (sel.startsWith('НСН') || sel.startsWith('Ничья ставок нет')) {
      db.prepare('UPDATE bets SET status=? WHERE id=?').run('cancelled', bet.id);
      db.prepare('UPDATE users SET balance=balance+? WHERE id=?').run(bet.stake, bet.user_id);
      console.log(`[auto-settle] Bet #${bet.id} DNB DRAW — refund ${bet.stake}`);
      return;
    }
  }

  const status = won ? 'won' : 'lost';
  db.prepare('UPDATE bets SET status=? WHERE id=?').run(status, bet.id);
  if (won) {
    const payout = Math.round(bet.stake * bet.odds * 100) / 100;
    db.prepare('UPDATE users SET balance=balance+? WHERE id=?').run(payout, bet.user_id);
    console.log(`[auto-settle] Bet #${bet.id} WON (${homeScore}:${awayScore}, "${sel}") — payout ${payout}`);
  } else {
    console.log(`[auto-settle] Bet #${bet.id} LOST (${homeScore}:${awayScore}, "${sel}")`);
  }
}

async function runOddsApiSettle() {
  const pendingCount = db.prepare("SELECT COUNT(*) as c FROM bets WHERE status='pending'").get().c;
  if (pendingCount === 0) {
    console.log('[odds-settler] Нет pending ставок, пропуск.');
    return { settled: 0, checked: 0 };
  }
  console.log(`[odds-settler] ${pendingCount} pending ставок — загрузка результатов...`);

  const allEvents = [];
  for (const sport of ODDS_API_SPORTS) {
    try {
      const data = await fetchResults(sport);
      const events = Array.isArray(data) ? data : (data.data || data.events || []);
      console.log(`[odds-settler] ${sport}: ${events.length} завершённых событий`);
      allEvents.push(...events.map(e => ({ ...e, _sport: sport })));
    } catch (err) {
      console.error(`[odds-settler] Ошибка ${sport}:`, err.message);
    }
  }

  if (!allEvents.length) {
    console.log('[odds-settler] Нет завершённых событий.');
    return { settled: 0, checked: 0 };
  }

  const pendingBets = db.prepare("SELECT * FROM bets WHERE status='pending'").all();
  let settledCount  = 0;

  for (const event of allEvents) {
    const scores = event.scores;
    if (!scores) continue;

    const isSoccer   = event._sport === 'football' || event.sport?.slug === 'football';
    let homeScore, awayScore;
    if (isSoccer) {
      const ft = scores.periods?.ft;
      homeScore = ft ? ft.home : scores.home;
      awayScore = ft ? ft.away : scores.away;
    } else {
      homeScore = scores.home;
      awayScore = scores.away;
    }
    if (homeScore == null || awayScore == null) continue;

    const homeName = event.home || '';
    const awayName = event.away || '';
    if (!homeName || !awayName) continue;

    for (const bet of pendingBets) {
      if (bet.status !== 'pending') continue;
      const matchParts = (bet.match_name || '').split('—').map(s => s.trim());
      if (matchParts.length < 2) continue;
      if (!namesMatch(matchParts[0], homeName) || !namesMatch(matchParts[1], awayName)) continue;

      console.log(`[odds-settler] Матч найден для ставки #${bet.id} "${bet.match_name}" → ${homeName} ${homeScore}:${awayScore} ${awayName}`);

      if (bet.bet_type === 'express') {
        const legs = JSON.parse(bet.express_legs || '[]');
        const currentLegLost = legs.some(leg => {
          const parts = (leg.match_name || '').split('—').map(s => s.trim());
          if (!namesMatch(parts[0], homeName) || !namesMatch(parts[1], awayName)) return false;
          return !checkLegResult(leg.selection, homeScore, awayScore);
        });

        if (currentLegLost) {
          db.prepare("UPDATE bets SET status='lost' WHERE id=?").run(bet.id);
          console.log(`[odds-settler] Экспресс #${bet.id} ПРОИГРАН`);
          bet.status = 'lost';
          settledCount++;
        } else {
          const updatedLegs = legs.map(leg => {
            const parts = (leg.match_name || '').split('—').map(s => s.trim());
            if (namesMatch(parts[0], homeName) && namesMatch(parts[1], awayName)) {
              return { ...leg, _settled: true, _won: true };
            }
            return leg;
          });
          const allLegsSettled = updatedLegs.every(l => l._settled === true);
          if (allLegsSettled) {
            db.prepare("UPDATE bets SET status='won', express_legs=? WHERE id=?").run(JSON.stringify(updatedLegs), bet.id);
            const payout = Math.round(bet.stake * bet.odds * 100) / 100;
            db.prepare('UPDATE users SET balance=balance+? WHERE id=?').run(payout, bet.user_id);
            console.log(`[odds-settler] Экспресс #${bet.id} ВЫИГРАН — выплата ${payout}`);
            bet.status = 'won';
            settledCount++;
          } else {
            db.prepare("UPDATE bets SET express_legs=? WHERE id=?").run(JSON.stringify(updatedLegs), bet.id);
            const done = updatedLegs.filter(l => l._settled).length;
            console.log(`[odds-settler] Экспресс #${bet.id}: нога выиграна (${done}/${updatedLegs.length})`);
          }
        }
      } else {
        settleBet(bet, homeScore, awayScore);
        bet.status = 'settled';
        settledCount++;
      }
    }
  }

  console.log(`[odds-settler] Готово. Рассчитано ${settledCount} ставок из ${allEvents.length} событий.`);
  return { settled: settledCount, checked: allEvents.length };
}

// ─── Express App ──────────────────────────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname)));

function checkAdmin(req, res) {
  if (req.headers['x-admin-token'] !== ADMIN_TOKEN) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

function getUser(req, res) {
  const token = req.headers['x-user-token'];
  if (!token) { res.status(401).json({ error: 'No token' }); return null; }
  const user = db.prepare('SELECT * FROM users WHERE token=?').get(token);
  if (!user) { res.status(401).json({ error: 'Invalid token' }); return null; }
  return user;
}

// ─── Public: матчи и коэффициенты ────────────────────────────────────────────

// Совместимый эндпоинт для dashboard.html — отдаёт данные в старом формате
app.get('/api/events', (req, res) => {
  const toFrontend = (m) => ({
    id:          m.id,
    home:        m.home,
    away:        m.away,
    league:      m.league || m.sport,
    sport:       m.sport === 'football' ? 'soccer' : 'cs2',
    date:        m.startTime,
    isLive:      m.status === 'live' || m.status === 'inprogress',
    isEnded:     m.status === 'settled' || m.status === 'finished',
    matchStatus: m.status,
    score:       null,
    odds:        { home: m.odds.home, draw: m.odds.draw, away: m.odds.away },
    markets:     m.markets || {},
  });

  // Из esports берём ТОЛЬКО CS2
  const allowed = matchesCache.filter(m =>
    m.sport === 'football' || (m.sport === 'esports' && m.game === 'CS2')
  );

  const liveEvents = allowed
    .filter(m => m.status === 'live' || m.status === 'inprogress')
    .map(toFrontend);

  const events = allowed
    .filter(m => m.status !== 'live' && m.status !== 'inprogress' && m.status !== 'settled' && m.status !== 'finished')
    .map(toFrontend);

  res.json({ liveEvents, events, total: liveEvents.length + events.length, lastUpdated: lastCacheUpdate ? new Date(lastCacheUpdate).toISOString() : null });
});

// Список матчей с кэфами (из кэша)
app.get('/api/matches', (req, res) => {
  const { sport, status } = req.query;
  let list = matchesCache;
  if (sport)  list = list.filter(m => m.sport === sport);
  if (status) list = list.filter(m => m.status === status);
  res.json({
    matches:     list,
    total:       list.length,
    lastUpdated: lastCacheUpdate ? new Date(lastCacheUpdate).toISOString() : null,
  });
});

// Принудительное обновление кэша матчей (для фронтенда)
app.post('/api/matches/refresh', async (req, res) => {
  try {
    await updateMatchesCache();
    res.json({ ok: true, total: matchesCache.length, lastUpdated: new Date(lastCacheUpdate).toISOString() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Коэффициенты конкретного матча (свежие с API)
app.get('/api/matches/:eventId/odds', async (req, res) => {
  const { eventId } = req.params;
  const { sport = 'football' } = req.query;

  // Ищем в кэше
  const cached = matchesCache.find(m => m.id === eventId);

  try {
    const data = await fetchOddsForEvent(eventId, sport);
    if (!data) {
      if (cached) return res.json({ eventId, ...cached.odds, rawMarkets: cached.rawMarkets });
      return res.status(404).json({ error: 'Матч не найден' });
    }
    const markets = data.markets || data.odds || {};
    const h2h     = markets['h2h'] || markets['1x2'] || markets['moneyline'] || {};

    // Обновляем кэш
    if (cached) {
      cached.odds = {
        home: parseFloat(h2h.home || h2h['1'] || 0) || null,
        draw: parseFloat(h2h.draw || h2h['X'] || 0) || null,
        away: parseFloat(h2h.away || h2h['2'] || 0) || null,
      };
      cached.rawMarkets = markets;
    }

    res.json({ eventId, odds: cached?.odds || {}, rawMarkets: markets });
  } catch (err) {
    if (cached) return res.json({ eventId, ...cached.odds, rawMarkets: cached.rawMarkets, cached: true });
    res.status(500).json({ error: err.message });
  }
});

// ─── User API ─────────────────────────────────────────────────────────────────
app.get('/api/user/me', (req, res) => {
  const user = getUser(req, res);
  if (!user) return;
  const bets = db.prepare('SELECT * FROM bets WHERE user_id=? ORDER BY placed_at DESC').all(user.id);
  res.json({ id: user.id, name: user.name, balance: user.balance, held_balance: user.held_balance || 0, bets });
});

app.get('/api/user/bets', (req, res) => {
  const user = getUser(req, res);
  if (!user) return;
  const bets = db.prepare('SELECT * FROM bets WHERE user_id=? ORDER BY placed_at DESC').all(user.id);
  res.json(bets);
});

app.post('/api/user/bets', (req, res) => {
  const user = getUser(req, res);
  if (!user) return;
  const { match_name, selection, odds, stake } = req.body;
  if (!match_name || !selection || !odds || !stake) return res.status(400).json({ error: 'Missing fields' });
  if (stake > user.balance) return res.status(400).json({ error: 'Недостаточно средств' });
  db.prepare('UPDATE users SET balance=balance-? WHERE id=?').run(stake, user.id);
  const r = db.prepare('INSERT INTO bets (user_id, match_name, selection, odds, stake, bet_type) VALUES (?,?,?,?,?,?)').run(user.id, match_name, selection, odds, stake, 'single');
  res.json({ id: r.lastInsertRowid, ok: true });
});

app.post('/api/user/bets/express', (req, res) => {
  const user = getUser(req, res);
  if (!user) return;
  const { legs, stake } = req.body;
  if (!legs || !Array.isArray(legs) || legs.length < 2) return res.status(400).json({ error: 'Экспресс должен содержать минимум 2 исхода' });
  if (legs.length > 20) return res.status(400).json({ error: 'Максимум 20 исходов в экспрессе' });
  if (!stake || stake <= 0) return res.status(400).json({ error: 'Укажите сумму ставки' });
  if (stake > user.balance) return res.status(400).json({ error: 'Недостаточно средств' });

  const uniqueMatches = new Set(legs.map(l => l.match_name));
  if (uniqueMatches.size < legs.length) return res.status(400).json({ error: 'Нельзя добавить два исхода одного матча в экспресс' });

  for (const leg of legs) {
    if (!parseFloat(leg.odds) || parseFloat(leg.odds) < 1.01) return res.status(400).json({ error: `Недопустимый коэффициент: ${leg.selection}` });
  }

  const totalOdds        = legs.reduce((acc, l) => acc * l.odds, 1);
  const totalOddsRounded = Math.round(totalOdds * 100) / 100;
  const match_name       = legs.map(l => l.match_name).join(' / ');
  const selection        = legs.map(l => l.selection).join(' / ');

  db.prepare('UPDATE users SET balance=balance-? WHERE id=?').run(stake, user.id);
  const r = db.prepare('INSERT INTO bets (user_id, match_name, selection, odds, stake, bet_type, express_legs) VALUES (?,?,?,?,?,?,?)').run(user.id, match_name, selection, totalOddsRounded, stake, 'express', JSON.stringify(legs));
  res.json({ id: r.lastInsertRowid, ok: true, totalOdds: totalOddsRounded });
});

app.delete('/api/user/bets/:id', (req, res) => {
  const user = getUser(req, res);
  if (!user) return;
  const bet = db.prepare("SELECT * FROM bets WHERE id=? AND user_id=? AND status='pending'").get(req.params.id, user.id);
  if (!bet) return res.status(404).json({ error: 'Ставка не найдена или уже завершена' });
  db.prepare('UPDATE users SET balance=balance+? WHERE id=?').run(bet.stake, user.id);
  db.prepare("UPDATE bets SET status='cancelled' WHERE id=?").run(bet.id);
  res.json({ ok: true });
});

app.post('/api/user/withdraw', (req, res) => {
  const user = getUser(req, res);
  if (!user) return;
  const { amount, details } = req.body;
  if (!amount || amount <= 0) return res.status(400).json({ error: 'Неверная сумма' });
  if (!details) return res.status(400).json({ error: 'Укажите реквизиты' });
  if (amount > user.balance) return res.status(400).json({ error: 'Недостаточно средств' });
  db.prepare('UPDATE users SET balance=balance-?, held_balance=held_balance+? WHERE id=?').run(amount, amount, user.id);
  db.prepare('INSERT INTO withdrawals (user_id, amount, details) VALUES (?,?,?)').run(user.id, amount, details);
  res.json({ ok: true });
});

// ─── Admin API ────────────────────────────────────────────────────────────────
app.get('/api/admin/stats', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const totalUsers  = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
  const totalBets   = db.prepare('SELECT COUNT(*) as c FROM bets').get().c;
  const pendingBets = db.prepare("SELECT COUNT(*) as c FROM bets WHERE status='pending'").get().c;
  const totalStaked = db.prepare('SELECT SUM(stake) as s FROM bets').get().s || 0;
  const totalWon    = db.prepare("SELECT SUM(stake) as s FROM bets WHERE status='won'").get().s || 0;
  res.json({ totalUsers, totalBets, pendingBets, totalStaked, totalWon });
});

app.get('/api/admin/users', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const users = db.prepare(`
    SELECT u.*,
      COUNT(b.id) as bet_count,
      SUM(CASE WHEN b.status='pending' THEN 1 ELSE 0 END) as pending_bets,
      SUM(CASE WHEN b.status='pending' THEN b.stake ELSE 0 END) as pending_stake
    FROM users u LEFT JOIN bets b ON b.user_id = u.id
    GROUP BY u.id ORDER BY u.created_at DESC
  `).all();
  res.json(users);
});

app.post('/api/admin/users', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const { name, balance = 0 } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  const token = require('crypto').randomBytes(16).toString('hex');
  const r = db.prepare('INSERT INTO users (name, balance, token) VALUES (?,?,?)').run(name, balance, token);
  res.json({ id: r.lastInsertRowid, token });
});

app.patch('/api/admin/users/:id', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const { name, balance } = req.body;
  db.prepare('UPDATE users SET name=?, balance=? WHERE id=?').run(name, balance, req.params.id);
  res.json({ ok: true });
});

app.delete('/api/admin/users/:id', (req, res) => {
  if (!checkAdmin(req, res)) return;
  db.prepare('DELETE FROM bets WHERE user_id=?').run(req.params.id);
  db.prepare('DELETE FROM users WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

app.post('/api/admin/users/:id/regen-token', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const token = require('crypto').randomBytes(16).toString('hex');
  db.prepare('UPDATE users SET token=? WHERE id=?').run(token, req.params.id);
  res.json({ token });
});

app.get('/api/admin/bets', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const bets = db.prepare(`
    SELECT b.*, u.name as user_name FROM bets b
    JOIN users u ON u.id = b.user_id
    ORDER BY b.placed_at DESC
  `).all();
  res.json(bets);
});

app.patch('/api/admin/bets/:id', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const { status } = req.body;
  if (!['pending','won','lost','cancelled'].includes(status))
    return res.status(400).json({ error: 'invalid status' });

  const bet = db.prepare('SELECT * FROM bets WHERE id=?').get(req.params.id);
  if (!bet) return res.status(404).json({ error: 'Ставка не найдена' });

  const prevStatus = bet.status;
  db.prepare('UPDATE bets SET status=? WHERE id=?').run(status, bet.id);

  if (status === 'won' && prevStatus !== 'won') {
    const payout = Math.round(bet.stake * bet.odds * 100) / 100;
    db.prepare('UPDATE users SET balance=balance+? WHERE id=?').run(payout, bet.user_id);
  } else if (status === 'cancelled' && prevStatus !== 'cancelled') {
    db.prepare('UPDATE users SET balance=balance+? WHERE id=?').run(bet.stake, bet.user_id);
  }

  res.json({ ok: true });
});

app.post('/api/admin/bets/:id/fix', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const bet = db.prepare('SELECT * FROM bets WHERE id=?').get(req.params.id);
  if (!bet) return res.status(404).json({ error: 'Ставка не найдена' });
  if (bet.status !== 'won') return res.status(400).json({ error: 'Ставка не имеет статус won' });
  const payout = Math.round(bet.stake * bet.odds * 100) / 100;
  db.prepare('UPDATE users SET balance=balance+? WHERE id=?').run(payout, bet.user_id);
  res.json({ ok: true, payout });
});

// Выплаты
app.get('/api/admin/withdrawals', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const list = db.prepare(`
    SELECT w.*, u.name as user_name FROM withdrawals w
    JOIN users u ON u.id = w.user_id
    ORDER BY w.created_at DESC
  `).all();
  res.json(list);
});

app.patch('/api/admin/withdrawals/:id', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const { status } = req.body;
  if (!['done','rejected'].includes(status)) return res.status(400).json({ error: 'invalid status' });
  const w = db.prepare("SELECT * FROM withdrawals WHERE id=? AND status='pending'").get(req.params.id);
  if (!w) return res.status(404).json({ error: 'Заявка не найдена или уже обработана' });
  if (status === 'done') {
    db.prepare('UPDATE users SET held_balance=held_balance-? WHERE id=?').run(w.amount, w.user_id);
  } else {
    db.prepare('UPDATE users SET balance=balance+?, held_balance=held_balance-? WHERE id=?').run(w.amount, w.amount, w.user_id);
  }
  db.prepare('UPDATE withdrawals SET status=? WHERE id=?').run(status, req.params.id);
  res.json({ ok: true });
});

// Ручной расчёт ставок
app.post('/api/admin/odds-settle', async (req, res) => {
  if (!checkAdmin(req, res)) return;
  try {
    const result = await runOddsApiSettle();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Принудительное обновление матчей (admin)
app.post('/api/admin/matches-refresh', async (req, res) => {
  if (!checkAdmin(req, res)) return;
  try {
    await updateMatchesCache();
    res.json({ ok: true, total: matchesCache.length });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Диагностика: найти матч в API
app.get('/api/admin/odds-find', async (req, res) => {
  if (!checkAdmin(req, res)) return;
  const { match_name } = req.query;
  if (!match_name) return res.status(400).json({ error: 'match_name required' });
  const parts = match_name.split('—').map(s => s.trim());
  if (parts.length < 2) return res.status(400).json({ error: 'Формат: Команда1 — Команда2' });

  const found = [];
  for (const sport of ODDS_API_SPORTS) {
    try {
      const data = await fetchResults(sport);
      const events = Array.isArray(data) ? data : (data.data || data.events || []);
      for (const ev of events) {
        const h = ev.home || '';
        const a = ev.away || '';
        if (namesMatch(parts[0], h) || namesMatch(parts[1], a)) {
          found.push({ sport, home: h, away: a, scores: ev.scores });
        }
      }
    } catch (err) { console.error(`[odds-find] ${sport}:`, err.message); }
  }
  res.json({ found, query: match_name });
});

// Диагностика: сырой ответ /odds для первого матча из кэша
app.get('/api/admin/debug-odds', async (req, res) => {
  if (!checkAdmin(req, res)) return;
  const sample = matchesCache.slice(0, 3);
  if (!sample.length) return res.json({ error: 'кэш пуст — подождите обновления' });
  const ids = sample.map(m => m.id);
  try {
    // Одиночный запрос для первого события
    const single = await apiRequest(
      poolMatches,
      key => `${ODDS_API_BASE}/odds?eventId=${ids[0]}&apiKey=${key}`
    );
    // Мульти-запрос
    const multi = await apiRequest(
      poolMatches,
      key => `${ODDS_API_BASE}/odds/multi?eventIds=${ids.join(',')}&apiKey=${key}`
    );
    res.json({
      sampleIds: ids,
      singleOddsRaw: single,
      multiOddsRaw: multi,
      cacheOdds: sample.map(m => ({ id: m.id, matchName: m.matchName, odds: m.odds, rawMarkets: m.rawMarkets })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Статус ключей API
app.get('/api/admin/api-keys-status', (req, res) => {
  if (!checkAdmin(req, res)) return;
  res.json({
    matches: poolMatches.status(),
    results: poolResults.status(),
    reserve: poolReserve.status(),
    matchesCache: { total: matchesCache.length, lastUpdated: lastCacheUpdate ? new Date(lastCacheUpdate).toISOString() : null },
  });
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, async () => {
  console.log(`\nСервер запущен: http://localhost:${PORT}`);

  // Первая загрузка матчей через 5 сек после старта
  setTimeout(updateMatchesCache, 5000);

  // Первый расчёт ставок через 30 сек после старта
  setTimeout(runOddsApiSettle, 30000);

  // Периодические задачи
  setInterval(updateMatchesCache, INTERVAL_MATCHES);       // обновление матчей + кэфов
  setInterval(updateLiveOdds,     INTERVAL_ODDS_UPD);      // live-кэфы чаще
  setInterval(runOddsApiSettle,   INTERVAL_RESULTS);       // расчёт ставок

  console.log('Планировщик задач:');
  console.log(`  Матчи/кэфы:      каждые ${INTERVAL_MATCHES / 60000} мин`);
  console.log(`  Live кэфы:       каждые ${INTERVAL_ODDS_UPD / 60000} мин`);
  console.log(`  Расчёт ставок:   каждые ${INTERVAL_RESULTS / 60000} мин`);
  console.log(`  Пул MATCHES:     ${poolMatches.keys.length} ключей`);
  console.log(`  Пул RESULTS:     ${poolResults.keys.length} ключей`);
  console.log(`  Пул RESERVE:     ${poolReserve.keys.length} ключей`);
});