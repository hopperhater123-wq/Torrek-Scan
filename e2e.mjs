/* Torrek Scan — hermetischer E2E-Golden-Path
   ------------------------------------------------------------------
   Startet einen eigenen statischen Server, fährt die App im echten
   Chromium und prüft Setup → Scan → Typ → Wert → Liste → Abschluss.
   HERMETISCH: Die Edge Function wird per Route abgefangen (gemockt bzw.
   blockiert) — es geht NIE ein echter Request an Supabase raus, damit
   Testläufe keine Daten in die geteilte Datenbank schreiben.

   Lauf:  node e2e.mjs           (aus dem Repo, nutzt playwright-core aus
                                  dem Wurzel-node_modules)
   Browser: /opt/pw-browsers/chromium  (oder $CHROMIUM_PATH)               */

import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize } from 'node:path';

const ROOT = dirname(fileURLToPath(import.meta.url));
const EXE = process.env.CHROMIUM_PATH || '/opt/pw-browsers/chromium';
const MIME = { '.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript',
  '.json':'application/json', '.webmanifest':'application/manifest+json',
  '.svg':'image/svg+xml', '.css':'text/css', '.mp4':'video/mp4', '.webp':'image/webp' };

const results = [];
const check = (name, cond) => { results.push([name, !!cond]); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); };

// ---- statischer Server (nur dieser Ordner) ----
const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/' || p === '') p = '/index.html';
    const file = normalize(join(ROOT, p));
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    const body = await readFile(file);
    const ext = file.slice(file.lastIndexOf('.'));
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(body);
  } catch { res.writeHead(404).end('not found'); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({ executablePath: EXE, headless: true,
  ignoreDefaultArgs: ['--headless=old'], args: ['--no-sandbox', '--headless=new'] });

// Intro-Film lässt sich in allen Szenarien nicht abspielen (→ kurzer Vorhang), außer mit { film: true }.
const neuerKontext = browser.newContext.bind(browser);
browser.newContext = async ({ film = false, ...opt } = {}) => {
  const ctx = await neuerKontext(opt);
  if (!film) await ctx.addInitScript(() => { const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { return this.closest('#intro') ? Promise.reject(new Error('Test')) : play.call(this); }; });
  return ctx;
};

// Mock-Antworten der Edge Function je nach aktion.
async function mockFn(ctx, { offen = [] } = {}) {
  const calls = [];                       // alle Requests an die (gemockte) Function
  await ctx.route('**/functions/v1/**', async route => {
    let body = {};
    try { body = JSON.parse(route.request().postData() || '{}'); } catch {}
    calls.push(body);
    // Wie der echte Server: was gerade aufgebaut wurde, steht danach als offen in der Liste.
    const neu = calls.filter((c, i) => c.aktion === 'erfassen' && c.modus === 'aufbau' && !calls.slice(i).some(x => x.modus === 'abbau' && x.code === c.code))
      .map(c => ({ geraet_inventarnummer: c.code, zaehlerstand_start: c.kwh, aufbau_datum: c.erfasst_am, standort: c.standort, mieter: c.mieter }));
    const bodies = {
      stammdaten: { typen: [{ id: 't1', bezeichnung: 'Kondenstrockner TK-30' }, { id: 't2', bezeichnung: 'Ventilator V-9' }], bekannt: {} },
      projekt: { offen: [...offen, ...neu] },
      erfassen: { geraet_neu_angelegt: true },
      korrigieren: { ok: true, kwh: body.kwh, code: body.code, kwh_alt: 0, differenz: null },
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(bodies[body.aktion] ?? {}) });
  });
  return calls;
}

const setup = async (page, { code = 'CODE1', projekt = '2026 033996', mieter = 'Wimmer', modus = 'aufbau' } = {}) => {
  await page.fill('#c', code); await page.fill('#p', projekt); await page.fill('#m', mieter);
  if (modus === 'abbau') await page.click('.seg button:has-text("Abbau")');
  await page.click('text=Loslegen');
};
const onScanScreen = page => page.waitForSelector('.stage', { timeout: 8000 });
// Field-Dialog (natives <dialog>) statt prompt(): Eingabe füllen, OK antippen.
const tippen = async (page, code) => {
  await onScanScreen(page);
  await page.click('button.btn:has-text("Nummer eintippen")');
  await page.fill('#dlgin', code);
  await page.click('#dlgok');
};
const crumb = page => page.$eval('.crumb', el => el.textContent.trim());

try {
  // ============ Szenario A — Aufbau (online, gemockt) ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const calls = await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);

    // Lokale Libs geladen (kein CDN)
    const libs = await page.evaluate(() => ({ z: typeof window.ZXing, x: typeof window.XLSX }));
    check('Libs lokal geladen (ZXing+XLSX)', libs.z === 'object' && libs.x === 'object');

    // Setup-Validierung: ohne Code/Projekt kein Start
    await page.fill('#c', ''); await page.fill('#p', '');
    await page.click('text=Loslegen'); await page.waitForTimeout(300);
    check('Setup: ohne Code/Projekt kein Start', await page.$('#c') !== null);

    await setup(page, {});
    await page.waitForTimeout(700);
    check('Scan-Screen erreicht', await page.$('.stage') !== null);

    // Neues Gerät → Typ-Screen zeigt die geladenen Typen (kein Leerzustand)
    await tippen(page, '123456789012');
    await page.waitForTimeout(500);
    const typBtns = await page.$$eval('.typen button', bs => bs.map(b => b.textContent.trim()));
    check('Typ-Screen listet geladene Typen', typBtns.some(t => t.includes('Kondenstrockner')));
    check('Kein Offline-Leerzustand bei geladenen Typen', await page.$('.banner.amber') === null);
    await page.click('.typen button:has-text("Kondenstrockner")');
    await page.waitForTimeout(400);

    // Wert eingeben
    for (const n of '4217') await page.click(`.pad button:has-text("${n}")`);
    await page.waitForTimeout(200);
    check('Readout zeigt eingegebenen Wert', (await page.$eval('.num', e => e.textContent.replace(/\s/g, ''))) === '4217');
    await page.click('text=Speichern');
    await page.waitForTimeout(900);

    check('Zurück im Scan, 1 erfasst', (await page.$eval('.sub b', e => e.textContent.trim())) === '1');

    // Sync erfolgreich (Mock) → Status synced (↑)
    await page.click('button:has-text("Liste")');
    await page.waitForTimeout(1200);
    check('Liste-Crumb Singular "1 Gerät"', (await crumb(page)) === '1 Gerät');
    check('Zeile nach Sync = synced (↑)', (await page.$eval('.row .st', e => e.textContent.trim())) === '↑');

    // Zweites Gerät → Plural
    await page.click('button:has-text("Weiter scannen")');
    await page.waitForTimeout(500);
    await tippen(page, '222333444555');
    await page.waitForTimeout(500);
    await page.click('.typen button:has-text("Ventilator")');
    await page.waitForTimeout(400);
    for (const n of '5000') await page.click(`.pad button:has-text("${n}")`);
    await page.click('text=Speichern');
    await page.waitForTimeout(800);
    await page.click('button:has-text("Liste")');
    await page.waitForTimeout(700);
    check('Liste-Crumb Plural "2 Geräte"', (await crumb(page)) === '2 Geräte');

    // Korrektur (vertippt): Wert antippen -> neuer Stand -> geht als "korrigieren" raus
    await page.click('.row .val.korr');
    await page.fill('#dlgin', '4300');
    await page.click('#dlgok');
    await page.waitForTimeout(1000);
    const valNeu = await page.$eval('.row .val', e => e.textContent.replace(/\s/g, ''));
    check('Korrektur: Liste zeigt neuen Wert (4.300)', valNeu.includes('4.300'));
    check('Korrektur ging als "korrigieren" an den Server', calls.some(c => c.aktion === 'korrigieren' && c.kwh === 4300));
    check('Korrigierte Zeile wieder synced (↑)', (await page.$eval('.row .st', e => e.textContent.trim())) === '↑');

    // Ungültige Eingabe wird abgewiesen, Wert bleibt
    await page.click('.row .val.korr');
    await page.fill('#dlgin', 'abc');
    await page.click('#dlgok');
    await page.waitForTimeout(500);
    check('Korrektur: Unsinn wird abgewiesen', (await page.$eval('.row .val', e => e.textContent.replace(/\s/g, ''))).includes('4.300'));

    // EAN-Prüfziffer: gültige 13. Ziffer wird abgeschnitten, ungültige bleibt
    const ean = await page.evaluate(() => [ohnePruefziffer('5100000026095'), ohnePruefziffer('5100000026094'), ohnePruefziffer('123456789012')]);
    check('EAN-13: gültige Prüfziffer wird abgeschnitten', ean[0] === '510000002609');
    check('EAN-13: falsche Prüfziffer bleibt unangetastet', ean[1] === '5100000026094');
    check('12-Steller bleibt unverändert', ean[2] === '123456789012');

    // Nummern-Korrektur: Code antippen -> neue Nummer (mit Prüfziffer, wird gestutzt)
    await page.click('.row .id .korr');
    await page.fill('#dlgin', '5100000026095');
    await page.click('#dlgok');
    await page.waitForTimeout(1000);
    const idNeu = await page.$eval('.row .id', e => e.textContent);
    check('Nummer korrigiert + Prüfziffer gestutzt (510000002609)', idNeu.includes('510000002609'));
    check('Nummern-Korrektur ging als "korrigieren" mit code raus', calls.some(c => c.aktion === 'korrigieren' && c.code === '510000002609'));

    // Doppel-Wächter: Nummer der zweiten Zeile auf die erste setzen -> abgelehnt
    await page.click('.row:nth-of-type(2) .id .korr');
    await page.fill('#dlgin', '510000002609');
    await page.click('#dlgok');
    await page.waitForTimeout(500);
    const zweite = await page.$eval('.row:nth-of-type(2) .id', e => e.textContent);
    check('Doppel-Wächter: Nummer bleibt bei Kollision unverändert', zweite.includes('222333444555'));

    // Excel-Erzeugung wirft nicht (Aufbau)
    const excelOk = await page.evaluate(() => { try { XLSX.write(wb(), { bookType: 'xlsx', type: 'array' }); return true; } catch { return false; } });
    check('Excel-Workbook baut ohne Fehler (Aufbau)', excelOk);

    // Archiv: erfasste Liste erscheint und Detail zeigt exaktes Datum + Uhrzeit
    await page.evaluate(() => go('archiv'));
    await page.waitForTimeout(400);
    const aids = await page.$$eval('.arow .aid', els => els.map(e => e.textContent.trim()));
    check('Archiv listet die erfasste Liste', aids.includes('2026 033996'));
    await page.click('.arow');
    await page.waitForTimeout(300);
    const dt = await page.$eval('.row .id small', e => e.textContent.trim()).catch(() => '');
    check('Archiv-Detail zeigt exaktes Datum + Uhrzeit', /^\d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}$/.test(dt));

    // Export „Excel erneut erzeugen": ohne Teilen-Ziel muss ein Download entstehen
    // (nie stillschweigend nichts) — Regression zum Feld-Bug.
    let archivDl = null;
    page.on('download', d => { archivDl = d.suggestedFilename(); });
    await page.evaluate(() => { navigator.canShare = () => false; });
    await page.click('button:has-text("Excel erneut erzeugen")');
    await page.waitForTimeout(800);
    check('Archiv-Export erzeugt eine Datei (kein stilles Nichts)', /^Geraeteliste_.*\.xlsx$/.test(archivDl || ''));

    await ctx.close();
  }

  // ============ Szenario B — Abbau (Differenz + Warnungen) ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctx, { offen: [{ geraet_inventarnummer: '999888777666', zaehlerstand_start: 1000 }] });
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, { modus: 'abbau' });
    await page.waitForTimeout(800);

    // Fremdes Gerät (nicht in offen) wird abgelehnt
    await tippen(page, '111111111111');
    await page.waitForTimeout(500);
    check('Abbau: fremdes Gerät abgelehnt (bleibt im Scan)', await page.$('.stage') !== null);

    // Offenes Gerät: Endstand < Startstand → negative Differenz
    await tippen(page, '999888777666');
    await page.waitForTimeout(500);
    // ggf. Typ fragen
    if (await page.$('.typen')) { await page.click('.typen button'); await page.waitForTimeout(400); }
    check('Abbau: Aufbau-Startstand wird angezeigt', (await page.$eval('.banner.amber', e => e.textContent).catch(() => '')).includes('1.000'));
    for (const n of '900') await page.click(`.pad button:has-text("${n}")`);
    // Neu (#3): kleiner-als-Aufbau löst eine Plausibilitäts-Rückfrage aus — bestätigen.
    await page.click('text=Speichern');
    await page.click('#dlgok');
    await page.waitForTimeout(800);
    await page.click('button:has-text("Liste")');
    await page.waitForTimeout(700);
    check('Abbau: negative Differenz wird gemeldet', (await page.$('.banner.red') !== null));
    const diffTxt = await page.$eval('.row .val', e => e.textContent).catch(() => '');
    check('Abbau: Differenz -100 in der Zeile', diffTxt.replace(/[^\d-]/g, '').includes('-100'));

    await ctx.close();
  }

  // ============ Szenario C — Offline-Leerzustand (FN blockiert) ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await ctx.route('**/functions/v1/**', r => r.abort());
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, {});
    await page.waitForTimeout(700);
    await tippen(page, '123456789012');
    await page.waitForTimeout(500);
    check('Offline: Typ-Leerzustand mit Hinweis', await page.$('.banner.amber') !== null);
    check('Offline: Button "Ohne Typ weiter"', (await page.$eval('.typen .unk', e => e.textContent.trim())) === 'Ohne Typ weiter');
    // Erfassung bleibt trotzdem lokal möglich
    await page.click('.typen .unk');
    await page.waitForTimeout(300);
    for (const n of '1234') await page.click(`.pad button:has-text("${n}")`);
    await page.click('text=Speichern');
    await page.waitForTimeout(800);
    await page.click('button:has-text("Liste")');
    await page.waitForTimeout(500);
    check('Offline: Erfassung lokal gespeichert (1 Gerät)', (await crumb(page)) === '1 Gerät');
    await ctx.close();
  }

  // ============ Szenario D — Darstellung (Hell/Dunkel) ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 }, colorScheme: 'light' });
    await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    check('Start hell (data-theme=light)', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'light');
    await page.fill('#p', '2026 000111');
    await page.click('.seg button:has-text("Dunkel")');
    await page.waitForTimeout(300);
    check('Umschalten auf Dunkel wirkt', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark');
    check('Theme-Wechsel behält getippte Felder', (await page.inputValue('#p')) === '2026 000111');
    const inpRgb = (await page.evaluate(() => getComputedStyle(document.getElementById('p')).color)).match(/\d+/g).map(Number);
    check('Dunkel: Eingabetext ist hell (lesbar)', inpRgb[0] > 150 && inpRgb[1] > 150 && inpRgb[2] > 150);
    await ctx.close();
  }

  // ============ Szenario E — Büro-Archiv (Server-Verlauf, gemockt) ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await ctx.route('**/functions/v1/**', async route => {
      let aktion = ''; try { aktion = JSON.parse(route.request().postData() || '{}').aktion; } catch {}
      if (aktion === 'verlauf') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ projektnummer: '2026 000999', erfassungen: [
          { code: '111111111111', modus: 'aufbau', kwh: 1000, differenz: null, erfasst_am: '2026-06-25T08:12:00Z', typ: 'TK-30', mieter: 'X' },
          { code: '111111111111', modus: 'abbau', kwh: 1217, differenz: 217, erfasst_am: '2026-07-16T09:00:00Z', typ: 'TK-30', mieter: 'X' },
        ] }) });
      } else await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await page.evaluate(() => go('archiv'));
    await page.waitForTimeout(300);
    await page.fill('#archivsuche', '2026 000999');
    await page.click('text=Büro-Archiv suchen');
    await page.waitForTimeout(500);
    check('Büro-Archiv: Gesamtverbrauch vom Server (217)', (await page.$eval('.total .big', e => e.textContent).catch(() => '')).includes('217'));
    check('Büro-Archiv: exaktes Datum + Uhrzeit vom Server', /^\d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}/.test(await page.$eval('.row .id small', e => e.textContent.trim()).catch(() => '')));
    await ctx.close();
  }

  // ============ Szenario F — Standort je Gerät ============
  {
    // F1: Aufbau speichert einen Standort → erscheint im Archiv
    const ctxA = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctxA);
    const pageA = await ctxA.newPage();
    await pageA.goto(base, { waitUntil: 'load' });
    await pageA.waitForTimeout(2600);
    await setup(pageA, {});
    await onScanScreen(pageA);
    await tippen(pageA, '123456789012');
    await pageA.waitForTimeout(400);
    if (await pageA.$('.typen')) { await pageA.click('.typen button'); await pageA.waitForTimeout(300); }
    await pageA.fill('input[placeholder*="Keller"]', 'Keller links');
    for (const n of '4217') await pageA.click(`.pad button:has-text("${n}")`);
    await pageA.click('text=Speichern');
    await pageA.waitForTimeout(500);
    await pageA.evaluate(() => go('archiv'));
    await pageA.waitForTimeout(300);
    await pageA.click('.arow');
    await pageA.waitForTimeout(300);
    check('Aufbau-Standort erscheint im Archiv', (await pageA.$eval('.row .id small', e => e.textContent).catch(() => '')).includes('Keller links'));
    await ctxA.close();

    // F2: Abbau-Warnung nennt den Standort des vergessenen Geräts (vom Server)
    const ctxB = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await ctxB.route('**/functions/v1/**', async route => {
      let aktion = ''; try { aktion = JSON.parse(route.request().postData() || '{}').aktion; } catch {}
      const bodies = { stammdaten: { typen: [], bekannt: {} }, erfassen: { ok: true },
        projekt: { offen: [{ geraet_inventarnummer: '999888777666', zaehlerstand_start: 1000, standort: 'Keller links' }] } };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(bodies[aktion] ?? {}) });
    });
    const pageB = await ctxB.newPage();
    await pageB.goto(base, { waitUntil: 'load' });
    await pageB.waitForTimeout(2600);
    await setup(pageB, { modus: 'abbau' });
    await onScanScreen(pageB);
    await pageB.click('button:has-text("Liste")');
    await pageB.waitForTimeout(500);
    check('Abbau-Warnung nennt den Standort', (await pageB.$eval('.banner.red', e => e.textContent.replace(/\s+/g, ' ')).catch(() => '')).includes('Keller links'));
    await ctxB.close();
  }

  // ============ Szenario G — Liste löschen (Warnung) + Papierkorb (Wiederherstellen) ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, {});
    await onScanScreen(page);
    await tippen(page, '123456789012');
    await page.waitForTimeout(400);
    if (await page.$('.typen')) { await page.click('.typen button'); await page.waitForTimeout(300); }
    for (const n of '4217') await page.click(`.pad button:has-text("${n}")`);
    await page.click('text=Speichern');
    await page.waitForTimeout(500);
    await page.evaluate(() => go('archiv'));
    await page.waitForTimeout(300);
    check('Vor Löschen: Liste im Archiv', (await page.$$('#archivliste .arow')).length >= 1);
    await page.click('.arow');
    await page.waitForTimeout(300);
    await page.click('text=Liste löschen');   // Warnung im Field-Dialog bestätigen
    await page.click('#dlgok');
    await page.waitForTimeout(400);
    check('Nach Löschen: Papierkorb-Button erscheint', await page.$('button:has-text("Papierkorb (")') !== null);
    check('Nach Löschen: Archiv-Liste leer', (await page.$$('#archivliste .arow')).length === 0);
    // Eindeutiger Button-Selektor: der Toast enthält ebenfalls „Papierkorb",
    // daher würde ein reiner Text-Selektor mehrdeutig treffen (Strict-Mode).
    await page.click('button:has-text("Papierkorb (")');
    await page.waitForTimeout(300);
    await page.click('button:has-text("Wiederherstellen")');
    await page.waitForTimeout(400);
    await page.evaluate(() => go('archiv'));
    await page.waitForTimeout(300);
    check('Wiederhergestellt: Liste zurück im Archiv', (await page.$$('#archivliste .arow')).length >= 1);
    await ctx.close();
  }

  // ============ Szenario H — Tippfehler-Warnung beim Zählerstand ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, {});
    await onScanScreen(page);
    await tippen(page, '123456789012');
    await page.waitForTimeout(400);
    if (await page.$('.typen')) { await page.click('.typen button'); await page.waitForTimeout(300); }
    // 7-stelliger Wert (≥ 1.000.000) → Plausibilitäts-Rückfrage
    for (const n of '1234567') await page.click(`.pad button:has-text("${n}")`);
    await page.click('text=Speichern');
    await page.waitForSelector('#dlg[open]', { timeout: 5000 });
    check('Zählerstand: unplausibler Wert fragt nach', await page.$('#dlg[open]') !== null);
    await page.click('#dlgok');
    await page.waitForTimeout(500);
    await page.click('button:has-text("Liste")');
    await page.waitForTimeout(500);
    check('Zählerstand: nach Bestätigung gespeichert', (await crumb(page)) === '1 Gerät');
    await ctx.close();
  }

  // ============ Szenario I — Taschenlampe (Knopf da, kein Absturz ohne Kamera) ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, {});
    await onScanScreen(page);
    check('Scanner: Taschenlampen-Knopf vorhanden', await page.$('#torchbtn') !== null);
    await page.click('#torchbtn');   // ohne echte Kamera → Hinweis-Toast statt Absturz
    await page.waitForTimeout(300);
    check('Taschenlampe: App bleibt bedienbar', await page.$('.stage') !== null);
    await ctx.close();
  }

  // ============ Szenario J — Projektnummer per Scan ins Feld ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    check('Setup: Projektnummer-Scan-Knopf vorhanden', await page.$('text=Projektnummer scannen') !== null);
    // Dekodierten Code einspeisen → füllt das Projektfeld (ohne echte Kamera)
    await page.evaluate(() => verarbeiteScan('2026 424242', 'projekt'));
    await page.waitForTimeout(200);
    check('Projektnummer-Scan füllt das Feld', (await page.inputValue('#p')) === '2026 424242');
    check('Projektnummer-Scan behält Leerzeichen (kein Ziffernfilter)', (await page.inputValue('#p')).includes(' '));
    await ctx.close();
  }

  // ============ Szenario K — Notiz je Gerät ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, {});
    await onScanScreen(page);
    await tippen(page, '123456789012');
    await page.waitForTimeout(400);
    if (await page.$('.typen')) { await page.click('.typen button'); await page.waitForTimeout(300); }
    await page.fill('input[placeholder*="defekt"]', 'läuft nicht');
    for (const n of '4217') await page.click(`.pad button:has-text("${n}")`);
    await page.click('text=Speichern');
    await page.waitForTimeout(600);
    await page.click('button:has-text("Liste")');
    await page.waitForTimeout(500);
    check('Notiz erscheint in der Liste', (await page.$eval('.row .id small', e => e.textContent).catch(() => '')).includes('läuft nicht'));
    const excelOk = await page.evaluate(() => { try { XLSX.write(wb(), { bookType: 'xlsx', type: 'array' }); return true; } catch { return false; } });
    check('Excel mit Notiz-Spalte baut ohne Fehler', excelOk);
    await page.evaluate(() => go('archiv'));
    await page.waitForTimeout(300);
    await page.click('.arow');
    await page.waitForTimeout(300);
    check('Notiz erscheint im Archiv-Detail', (await page.$eval('.row .id small', e => e.textContent).catch(() => '')).includes('läuft nicht'));
    await ctx.close();
  }

  // ============ Szenario L — Foto-Erinnerung (Büro-Einstellung "hinweis") ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await ctx.route('**/functions/v1/**', async route => {
      let aktion = ''; try { aktion = JSON.parse(route.request().postData() || '{}').aktion; } catch {}
      const bodies = {
        stammdaten: { typen: [{ id: 't1', bezeichnung: 'Kondenstrockner TK-30' }], bekannt: {}, einstellungen: { foto_pflicht: 'hinweis' } },
        projekt: { offen: [] }, erfassen: { ok: true },
      };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(bodies[aktion] ?? {}) });
    });
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, {});
    await onScanScreen(page);
    await tippen(page, '123456789012');
    await page.waitForTimeout(400);
    if (await page.$('.typen')) { await page.click('.typen button'); await page.waitForTimeout(300); }
    for (const n of '4217') await page.click(`.pad button:has-text("${n}")`);
    await page.click('text=Speichern');
    await page.waitForSelector('#dlg[open]', { timeout: 5000 });
    const fotoGefragt = (await page.$eval('#dlgtitel', e => e.textContent)).includes('Foto');
    check('Foto-Hinweis: ohne Foto wird nachgefragt', fotoGefragt);
    await page.click('#dlgok');
    await page.waitForTimeout(600);
    await page.click('button:has-text("Liste")');
    await page.waitForTimeout(500);
    check('Foto-Hinweis: nach Bestätigung gespeichert', (await crumb(page)) === '1 Gerät');
    await ctx.close();
  }

  // ============ Szenario M — „Alles gesendet?"-Check im Setup ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await ctx.route('**/functions/v1/**', r => r.abort());   // offline → Erfassung bleibt pending
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, {});
    await onScanScreen(page);
    await tippen(page, '123456789012');
    await page.waitForTimeout(400);
    if (await page.$('.typen')) { await page.click('.typen .unk'); await page.waitForTimeout(300); }
    for (const n of '1234') await page.click(`.pad button:has-text("${n}")`);
    await page.click('text=Speichern');
    await page.waitForTimeout(600);
    await page.evaluate(() => go('setup'));
    await page.waitForTimeout(400);
    const bannerTxt = await page.$eval('.banner.amber', e => e.textContent).catch(() => '');
    check('Setup: „Alles gesendet?"-Banner bei offenen Erfassungen', bannerTxt.includes('Alles gesendet?'));
    check('Setup: „Jetzt senden"-Knopf vorhanden', await page.$('button:has-text("Jetzt senden")') !== null);
    await ctx.close();
  }

  // ============ Szenario N — Letzte Baustellen (schneller Projektwechsel) ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, {});                       // merkt „2026 033996 · Wimmer"
    await onScanScreen(page);
    await page.evaluate(() => go('setup'));
    await page.waitForTimeout(400);
    check('Setup: Letzte-Baustellen-Chip erscheint', await page.$('button.chip:has-text("2026 033996")') !== null);
    await page.fill('#p', '');                   // Feld leeren, dann per Chip wechseln
    await page.click('button.chip:has-text("2026 033996")');
    await page.waitForTimeout(300);
    check('Chip füllt Projektnummer wieder ein', (await page.inputValue('#p')) === '2026 033996');
    check('Chip füllt Mieter wieder ein', (await page.inputValue('#m')) === 'Wimmer');
    await ctx.close();
  }

  // ============ Szenario O — Scanner-Kern: CODE-128-Roundtrip (speicherarmer Weg) ============
  // Erzeugt einen echten CODE-128 im Browser und prüft BEIDE neuen Pfade:
  // 1) leseCanvas (ZXing direkt vom Canvas, ohne dataURL) und
  // 2) den kompletten Foto-Weg barcodeAusBild(File) bis zum Typ-Screen.
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);

    const libOk = await page.evaluate(() =>
      typeof ZXing.HTMLCanvasElementLuminanceSource === 'function' &&
      typeof ZXing.MultiFormatReader === 'function' && typeof ZXing.HybridBinarizer === 'function');
    check('ZXing-Canvas-Bausteine im Bundle vorhanden', libOk);

    // CODE-128 (Zeichensatz C) zeichnen und direkt lesen
    const rt = await page.evaluate(() => {
      const T = ['212222','222122','222221','121223','121322','131222','122213','122312','132212','221213','221312','231212','112232','122132','122231','113222','123122','123221','223211','221132','221231','213212','223112','312131','311222','321122','321221','312212','322112','322211','212123','212321','232121','111323','131123','131321','112313','132113','132311','211313','231113','231311','112133','112331','132131','113123','113321','133121','313121','211331','231131','213113','213311','213131','311123','311321','331121','312113','312311','332111','314111','221411','431111','111224','111422','121124','121421','141122','141221','112214','112412','122114','122411','142112','142211','241211','221114','413111','241112','134111','111242','121142','121241','114212','124112','124211','411212','421112','421211','212141','214121','412121','111143','111341','131141','114113','114311','411113','411311','113141','114131','311141','411131','211412','211214','211232'];
      const code = '800000006120';
      const vals = [105];
      for (let i = 0; i < code.length; i += 2) vals.push(parseInt(code.slice(i, i + 2), 10));
      let ck = vals[0]; for (let i = 1; i < vals.length; i++) ck += vals[i] * i;
      vals.push(ck % 103);
      const widths = vals.map(v => T[v]).join('') + '2331112';
      const modul = 3, ruhe = 12 * modul, h = 100;
      const gesamt = widths.split('').reduce((a, c) => a + +c, 0) * modul + 2 * ruhe;
      const cv = document.createElement('canvas'); cv.width = gesamt; cv.height = h;
      const g = cv.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, gesamt, h);
      g.fillStyle = '#000';
      let x = ruhe, balken = true;
      for (const c of widths) { const w = +c * modul; if (balken) g.fillRect(x, 8, w, h - 16); x += w; balken = !balken; }
      window.__bcv = cv;                       // für Teil 2 aufheben
      return leseCanvas(cv);
    });
    check('leseCanvas dekodiert CODE-128 (800000006120)', rt === '800000006120');

    // Kompletter Foto-Weg: File → barcodeAusBild → Typ-Screen mit Chip
    await setup(page, {});
    await onScanScreen(page);
    await page.evaluate(async () => {
      const blob = await new Promise(r => window.__bcv.toBlob(r, 'image/png'));
      await barcodeAusBild(new File([blob], 'etikett.png', { type: 'image/png' }), 'geraet');
    });
    await page.waitForTimeout(700);
    const chipTxt = await page.$eval('.chip', e => e.textContent).catch(() => '');
    check('Foto-Weg: Barcode-Foto führt zum Typ-Screen', chipTxt.includes('800000006120'));
    await ctx.close();
  }

  // ============ Szenario P — Mehrere Mieter je Liste ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, {});                                  // Standard-Mieter „Wimmer"
    await onScanScreen(page);
    // Gerät 1 — Mieter unangetastet (bleibt Wimmer)
    await tippen(page, '111222333444');
    await page.waitForTimeout(400);
    if (await page.$('.typen')) { await page.click('.typen button'); await page.waitForTimeout(300); }
    check('Wert-Screen: Mieter vorbelegt mit Setup-Mieter', (await page.inputValue('input[placeholder="Mieter dieser Wohnung"]')) === 'Wimmer');
    for (const n of '4217') await page.click(`.pad button:has-text("${n}")`);
    await page.click('text=Speichern');
    await page.waitForTimeout(500);
    // Gerät 2 — andere Wohnung, Mieter „Meier"
    await tippen(page, '555666777888');
    await page.waitForTimeout(400);
    if (await page.$('.typen')) { await page.click('.typen button'); await page.waitForTimeout(300); }
    await page.fill('input[placeholder="Mieter dieser Wohnung"]', 'Meier');
    for (const n of '5000') await page.click(`.pad button:has-text("${n}")`);
    await page.click('text=Speichern');
    await page.waitForTimeout(500);
    // Gerät 3 — erbt den zuletzt genutzten Mieter (Meier), nicht den Setup-Mieter
    await tippen(page, '999000111222');
    await page.waitForTimeout(400);
    if (await page.$('.typen')) { await page.click('.typen button'); await page.waitForTimeout(300); }
    check('Nächstes Gerät erbt zuletzt genutzten Mieter', (await page.inputValue('input[placeholder="Mieter dieser Wohnung"]')) === 'Meier');
    await page.click('.back'); await page.waitForTimeout(300);   // Gerät 3 verwerfen
    await page.click('button:has-text("Liste")');
    await page.waitForTimeout(500);
    const smalls = (await page.$$eval('.row .id small', els => els.map(e => e.textContent))).join(' | ');
    check('Liste zeigt Mieter je Zeile (bei mehreren)', smalls.includes('Wimmer') && smalls.includes('Meier'));
    const csv = await page.evaluate(() => XLSX.utils.sheet_to_csv(wb().Sheets['Geräteliste']));
    check('Excel: Mieter je Zeile', csv.includes('Meier') && csv.includes('Wimmer'));
    check('Excel-Kopf sagt „mehrere"', csv.includes('mehrere'));
    await ctx.close();

    // Abbau erbt den Mieter des Aufbaus (vom Server)
    const ctxB = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await ctxB.route('**/functions/v1/**', async route => {
      let aktion = ''; try { aktion = JSON.parse(route.request().postData() || '{}').aktion; } catch {}
      const bodies = { stammdaten: { typen: [], bekannt: {}, einstellungen: {} }, erfassen: { ok: true },
        projekt: { offen: [{ geraet_inventarnummer: '999888777666', zaehlerstand_start: 1000, mieter: 'Huber' }] } };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(bodies[aktion] ?? {}) });
    });
    const pageB = await ctxB.newPage();
    await pageB.goto(base, { waitUntil: 'load' });
    await pageB.waitForTimeout(2600);
    await setup(pageB, { modus: 'abbau' });
    await onScanScreen(pageB);
    await tippen(pageB, '999888777666');
    await pageB.waitForTimeout(500);
    if (await pageB.$('.typen')) { await pageB.click('.typen .unk'); await pageB.waitForTimeout(300); }
    check('Abbau erbt Mieter des Aufbaus (Server)', (await pageB.inputValue('input[placeholder="Mieter dieser Wohnung"]')) === 'Huber');
    await ctxB.close();
  }

  // ============ Szenario Q — Per E-Mail senden ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await ctx.route('**/functions/v1/**', async route => {
      let aktion = ''; try { aktion = JSON.parse(route.request().postData() || '{}').aktion; } catch {}
      const bodies = { stammdaten: { typen: [], bekannt: {}, einstellungen: { buero_email: 'buero@example.de' } },
        projekt: { offen: [] }, erfassen: { ok: true } };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(bodies[aktion] ?? {}) });
    });
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, {});
    await onScanScreen(page);
    await tippen(page, '123456789012');
    await page.waitForTimeout(400);
    if (await page.$('.typen')) { await page.click('.typen .unk'); await page.waitForTimeout(300); }
    for (const n of '4217') await page.click(`.pad button:has-text("${n}")`);
    await page.click('text=Speichern');
    await page.waitForTimeout(500);
    await page.click('button:has-text("Liste")');
    await page.waitForTimeout(400);
    await page.click('text=Abschließen');
    await page.waitForTimeout(400);
    check('Abschluss: „Per E-Mail senden"-Knopf vorhanden', await page.$('button:has-text("Per E-Mail senden")') !== null);
    const href = await page.evaluate(() => mailtoFuer('2026 033996', 'aufbau', 'Wimmer'));
    check('Mail-Entwurf: Büro-Adresse vorausgefüllt', href.startsWith('mailto:buero%40example.de?'));
    const entwurf = decodeURIComponent(href);
    check('Mail-Entwurf: Betreff + Zählerstand im Text', href.includes('subject=') && entwurf.includes('4.217'));
    check('Mail-Entwurf: Gerät im Text', entwurf.includes('123456789012'));
    await ctx.close();
  }

  // ============ Szenario R — Android-Zurück-Taste (History) + ‹ zur Hauptseite ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' });
    await page.waitForTimeout(2600);
    await setup(page, {});
    await onScanScreen(page);
    // System-Zurück (Samsung-Taste) = history.back(): zurück ins Setup, NICHT aus der App
    await page.goBack();
    await page.waitForTimeout(500);
    check('System-Zurück: zurück im Setup statt App-Exit', await page.$('#c') !== null);
    check('System-Zurück: URL bleibt die App (kein Verlassen)', page.url().startsWith(base));
    // Wieder rein und tiefer: scan → Liste → System-Zurück → scan
    await page.click('text=Loslegen');
    await onScanScreen(page);
    await page.click('button:has-text("Liste")');
    await page.waitForTimeout(500);
    await page.goBack();
    await page.waitForTimeout(500);
    check('System-Zurück aus der Liste: zurück im Scanner', await page.$('.stage') !== null);
    // ‹-Pfeil im Scanner führt jetzt zur Hauptseite (Setup)
    await page.click('.back');
    await page.waitForTimeout(500);
    check('‹ im Scanner führt zur Hauptseite (Setup)', await page.$('#c') !== null);
    await ctx.close();
  }

  // ============ Szenario S — Kamera: Schleife, Streams, Meldungen (simuliert) ============
  {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const offen = [{ geraet_inventarnummer: '999888777666', zaehlerstand_start: 1000 }];
    // Simulierte Kamera: __k.bild = Code vor der Linse, __k.foto = Code im Foto.
    const starte = async (cfg = {}) => {
      const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
      await mockFn(ctx, { offen });
      await ctx.addInitScript(() => {
        const k = window.__k = { bild: null, foto: null, lesungen: 0, streams: [], toasts: [], vib: [] };
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
          await new Promise(r => setTimeout(r, 60));
          const cv = document.createElement('canvas'); cv.width = 320; cv.height = 240;
          const g = cv.getContext('2d'); let n = 0;
          setInterval(() => { g.fillStyle = n++ % 2 ? '#333' : '#444'; g.fillRect(0, 0, 320, 240); }, 50);
          const s = cv.captureStream(20); k.streams.push(s); return s;
        } } });
        navigator.vibrate = m => { k.vib.push(String(m)); return true; };
        window.BarcodeDetector = class {
          static async getSupportedFormats() { return ['code_128']; }
          async detect(q) {
            const live = q instanceof HTMLVideoElement; if (live) k.lesungen++;
            const c = live ? k.bild : k.foto; return c ? [{ rawValue: c }] : [];
          }
        };
        document.addEventListener('DOMContentLoaded', () => { const t = document.getElementById('toast');
          new MutationObserver(() => k.toasts.push(t.textContent)).observe(t, { childList: true }); });
      });
      const page = await ctx.newPage();
      await page.goto(base, { waitUntil: 'load' });
      await page.waitForTimeout(2600);
      await setup(page, cfg);
      await onScanScreen(page);
      await page.waitForTimeout(1000);
      return { ctx, page };
    };
    const zeige = (page, c) => page.evaluate(c => { __k.bild = c; }, c);
    const liest = async page => { const a = await page.evaluate(() => __k.lesungen);
      await page.waitForTimeout(1000); return (await page.evaluate(() => __k.lesungen)) - a; };
    const aktiv = page => page.evaluate(() => __k.streams.filter(s => s.getTracks().some(t => t.readyState === 'live')).length);
    const toasts = (page, t) => page.evaluate(t => __k.toasts.filter(x => x.startsWith(t)).length, t);
    const fehlVib = page => page.evaluate(() => __k.vib.filter(v => v === '90,80,90').length);
    const foto = async (page, code) => {
      await page.evaluate(c => { __k.foto = c; }, code);
      const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('text=Barcode vom Foto')]);
      await fc.setFiles({ name: 'etikett.png', mimeType: 'image/png', buffer: png });
    };

    { // Aufbau: speichern, dann dasselbe Gerät noch einmal vor der Kamera
      const { ctx, page } = await starte();
      await zeige(page, 'ABC-1'); await page.waitForTimeout(600);
      check('Kamera: liest nach stumm verworfenem Code weiter', await liest(page) >= 3);
      await zeige(page, '123456789012'); await page.waitForSelector('.typen'); await zeige(page, null);
      await page.click('.typen button:has-text("Kondenstrockner")');
      await page.click('.pad button:has-text("5")');
      await page.click('text=Speichern'); await page.waitForTimeout(1200);
      check('Kamera: keine falsche Fehlermeldung nach dem Speichern', (await page.$eval('#camerr', e => e.textContent.trim())) === '');
      check('Kamera: genau 1 Stream nach dem Speichern', await aktiv(page) === 1);
      const tempo = await liest(page);
      check('Kamera: genau eine Leseschleife nach dem Speichern', tempo >= 3 && tempo <= 6);

      await zeige(page, '123456789012'); await page.waitForTimeout(3500);
      check('Doppel-Scan im Bild: nur 1 Toast', await toasts(page, 'Schon erfasst') === 1);
      check('Doppel-Scan im Bild: Fehlersignal vibriert nur 1x', await fehlVib(page) === 1);
      check('Kamera: liest nach Doppel-Scan weiter', await liest(page) >= 3);
      await zeige(page, null); await page.waitForTimeout(2900);
      await zeige(page, '123456789012'); await page.waitForTimeout(600);
      check('Doppel-Scan: meldet sich nach 2,5 s Pause wieder', await toasts(page, 'Schon erfasst') === 2);

      await zeige(page, '222333444555');
      check('Kamera: neues Gerät nach Doppel-Scan wird angenommen', !!await page.waitForSelector('.typen', { timeout: 3000 }).catch(() => null));
      await zeige(page, null);
      await page.click('.back'); await page.waitForTimeout(800);

      // Handy hat die Kamera im Hintergrund beendet → beim nächsten Zeichnen neu anfordern
      const vorher = await page.evaluate(() => { __k.streams.at(-1).getTracks().forEach(t => t.stop()); return __k.streams.length; });
      await page.evaluate(() => render()); await page.waitForTimeout(1000);
      check('Kamera: beendeter Stream wird neu angefordert', await page.evaluate(() => __k.streams.length) === vorher + 1 && await aktiv(page) === 1 && await liest(page) >= 3);
      await page.evaluate(() => render()); await page.waitForTimeout(600);
      check('Kamera: lebender Stream wird weiterverwendet', await page.evaluate(() => __k.streams.length) === vorher + 1 && await liest(page) >= 3);

      await page.click('button:has-text("Liste")'); await page.waitForTimeout(600);
      check('Kamera: in der Liste aus', await aktiv(page) === 0);
      await page.evaluate(() => { go('scan'); go('liste'); }); await page.waitForTimeout(600);
      check('Kamera: aus, wenn der Scanner schon beim Start verlassen wird', await aktiv(page) === 0);
      await ctx.close();
    }
    { // Abbau: Gerät aus fremdem Projekt, live und per Foto
      const { ctx, page } = await starte({ modus: 'abbau' });
      await zeige(page, '111111111111'); await page.waitForTimeout(600); await zeige(page, null);
      check('Fremdes Projekt: gemeldet, Kamera liest weiter', await toasts(page, 'Gehört nicht') === 1 && await liest(page) >= 3);
      await foto(page, '111111111111'); await page.waitForTimeout(1200);
      check('Foto abgelehnt: Meldung trotz Sperre der Live-Kamera', await toasts(page, 'Gehört nicht') === 2);
      check('Foto abgelehnt: Kamera läuft wieder', await aktiv(page) === 1 && await liest(page) >= 3);
      const vorher = await page.evaluate(() => __k.streams.length);
      await foto(page, '999888777666'); await page.waitForSelector('.pad, .typen', { timeout: 3000 }); await page.waitForTimeout(400);
      check('Foto angenommen: Kamera startet nicht noch einmal', await page.evaluate(() => __k.streams.length) === vorher && await aktiv(page) === 0);
      await ctx.close();
    }
  }
  // ============ Szenario T — Intro-Film: bei jedem Laden, überspringbar, nie im Weg ============
  {
    // Test-Chromium kann evtl. kein H.264: Abspielen wird simuliert, Ende von Hand ausgelöst.
    const starte = async spielbar => {
      const ctx = await browser.newContext({ viewport: { width: 420, height: 900 }, film: true });
      await mockFn(ctx);
      await ctx.addInitScript(ok => { HTMLMediaElement.prototype.play = () => ok ? Promise.resolve() : Promise.reject(new Error('NotAllowed')); }, spielbar);
      const page = await ctx.newPage();
      await page.goto(base, { waitUntil: 'load' });
      return { ctx, page };
    };
    const da = page => page.$('#intro').then(Boolean);
    {
      const { ctx, page } = await starte(true);
      await page.waitForTimeout(2600);
      check('Film: läuft beim Öffnen', await page.evaluate(() => { const i = document.getElementById('intro'); return !!i && i.classList.contains('film') && !i.classList.contains('weg'); }));
      await page.click('#intro'); await page.waitForTimeout(1200);
      check('Film: Antippen überspringt, App ist bedienbar', !await da(page) && await page.$('#c') !== null);
      await page.reload(); await page.waitForTimeout(2600);
      check('Film: läuft bei jedem Neuladen wieder', await page.evaluate(() => { const i = document.getElementById('intro'); return !!i && i.classList.contains('film') && !i.classList.contains('weg'); }));
      await page.evaluate(() => document.querySelector('#intro video').dispatchEvent(new Event('ended'))); await page.waitForTimeout(1200);
      check('Film: nach dem Ende geht die App auf', !await da(page));
      await ctx.close();
    }
    {
      const { ctx, page } = await starte(false);
      await page.waitForTimeout(3400);
      check('Film: nicht abspielbar → kurzer Vorhang, App startet', !await da(page));
      await ctx.close();
    }
  }

  // ============ Szenario U — Räume, Abhakliste, Bericht, Baustellen, Ton, Warnung ============
  {
    const vor = t => new Date(Date.now() - t * 864e5).toISOString();
    const typ = 'button:has-text("Kondenstrockner")';
    const tippe = async (page, nr, kwh) => {
      await page.click('text=Nummer eintippen'); await page.fill('#dlgin', nr); await page.click('#dlgok');
      await page.waitForSelector('.typen, .pad');
      if (await page.$('.typen')) await page.click(typ);
      await page.waitForSelector('.pad');
      for (const z of String(kwh)) await page.click(`.pad button:text-is("${z}")`);
    };
    const neu = async (offen, cfg) => {
      const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
      await mockFn(ctx, { offen });
      await ctx.addInitScript(() => { window.__toene = []; const f = AudioContext.prototype.createOscillator;
        AudioContext.prototype.createOscillator = function () { const o = f.call(this); __toene.push(o); return o; };
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async t => { window.__kopie = t; } } }); });
      const page = await ctx.newPage();
      await page.goto(base, { waitUntil: 'load' }); await page.waitForTimeout(2600);
      await setup(page, cfg); await onScanScreen(page);
      return { ctx, page };
    };
    { // Aufbau
      const { ctx, page } = await neu([]);
      await tippe(page, '100000000001', 5);
      await page.click('.raeume button:has-text("Bad")');
      check('Räume: Antippen füllt den Standort', await page.inputValue('input[placeholder*="Keller"]') === 'Bad');
      await page.click('text=Speichern'); await onScanScreen(page);
      check('Ton: hoher Piep beim Erfassen', await page.evaluate(() => __toene.some(o => Math.round(o.frequency.value) === 1760)));
      await tippe(page, '100000000002', 7);
      check('Räume: bleibt beim nächsten Gerät stehen', await page.inputValue('input[placeholder*="Keller"]') === 'Bad');
      await page.fill('input[placeholder*="defekt"]', 'läuft laut');
      await page.click('text=Speichern'); await onScanScreen(page);
      await page.click('text=Nummer eintippen'); await page.fill('#dlgin', '100000000001'); await page.click('#dlgok'); await page.waitForTimeout(200);
      check('Ton: tiefer Ton bei abgelehntem Scan', await page.evaluate(() => __toene.some(o => Math.round(o.frequency.value) === 240)));
      await page.click('button:has-text("Liste (")'); await page.click('text=Abschließen');
      await page.click('text=Berichtstext für die TT-App');
      await page.click('text=Text kopieren'); await page.waitForTimeout(200);
      const b = await page.evaluate(() => window.__kopie || '');
      check('Bericht: Geräte je Raum gezählt', /Bad: TRO Aufbau 2x Kondenstrockner/.test(b) && b.includes('läuft laut') && b.includes('noch auszuführende Arbeiten:\nTRO Abbau'));
      check('Bericht: nichts dazugedichtet', !/Schutz und Bewegung|FM/.test(b));
      await page.evaluate(() => go('setup'));
      await ctx.setOffline(true);
      await page.click('text=Offene Baustellen'); await page.waitForSelector('.arow');
      check('Baustellen: ohne Netz zählt der Handy-Stand', /2 Geräte.*Bad/.test(await page.$eval('.arow', e => e.textContent.replace(/\s+/g, ' '))) && /Stand vom Handy/.test(await page.textContent('#app')));
      await ctx.setOffline(false);
      await page.evaluate(() => go('setup'));
      await page.click('.seg button:text-is("Aus")');
      const vorher = await page.evaluate(() => __toene.length);
      await page.evaluate(() => piep(true));
      check('Ton: abschaltbar', await page.evaluate(() => __toene.length) === vorher);
      await ctx.close();
    }
    { // Abbau
      const { ctx, page } = await neu([
        { geraet_inventarnummer: '200000000001', zaehlerstand_start: 100, standort: 'Bad', aufbau_datum: vor(10) },
        { geraet_inventarnummer: '200000000002', zaehlerstand_start: 100, standort: 'Keller', aufbau_datum: vor(10) }], { modus: 'abbau' });
      await page.click('.fehltbtn');
      check('Abhakliste: nach Räumen gruppiert', (await page.$$eval('.raum', e => e.map(x => x.textContent))).join() === 'Bad,Keller');
      await page.click('button.row[data-code="200000000001"]');
      await page.waitForSelector('.typen, .pad'); if (await page.$('.typen')) await page.click(typ);
      for (const z of '5000') await page.click(`.pad button:text-is("${z}")`);
      await page.click('text=Speichern'); await page.waitForTimeout(300);
      check('Warnung: mehr kWh als in der Standzeit möglich', /Steckdose/.test(await page.$eval('#dlgtext', e => e.textContent)));
      await page.click('#dlg button:has-text("Abbrechen")');
      await page.click('.pad button:text-is("C")'); for (const z of '400') await page.click(`.pad button:text-is("${z}")`);
      await page.click('text=Speichern'); await onScanScreen(page);
      check('Warnung: normaler Verbrauch läuft ohne Rückfrage durch', !await page.evaluate(() => document.getElementById('dlg').open));
      await page.click('.fehltbtn');
      check('Abhakliste: Erledigtes ist abgehakt', await page.$$eval('.row.fertig', e => e.length) === 1);
      await page.click('text=Weiter scannen'); await page.click('button:has-text("Liste (")'); await page.click('text=Abschließen');
      await page.click('text=Berichtstext für die TT-App');
      const b = await page.inputValue('#bericht');
      check('Bericht: Abbau mit Raum, Zähler und Rest', /Bad: TRO Abbau 1x/.test(b) && b.includes('200000000001: 400 kWh (Verbrauch 300 kWh)') && b.includes('TRO Abbau: 1 Gerät'));
      await page.evaluate(() => go('setup'));
      await page.click('text=Offene Baustellen'); await page.waitForSelector('.arow');
      check('Baustellen: Rest vom Server mit Standzeit', /10 Tage.*1 Gerät · Keller/.test(await page.$eval('.arow', e => e.textContent.replace(/\s+/g, ' '))));
      await page.click('.arow');
      check('Baustellen: Antippen bereitet den Abbau vor', await page.inputValue('#p') !== '' && await page.$('.seg button[aria-pressed="true"]:text-is("Abbau")') !== null);
      await ctx.close();
    }
  }

  // ============ Szenario V — Nachsenden mit falschem Code, Zeitpunkt, Fotos ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const anfragen = []; let fotoOk = false;
    await ctx.route('**/functions/v1/**', async r => {
      const h = r.request().headers()['x-app-code'], b = JSON.parse(r.request().postData() || '{}');
      if (h !== 'RICHTIG') return r.fulfill({ status: 401, contentType: 'application/json', body: '{"fehler":"Zugangscode stimmt nicht"}' });
      if (b.aktion === 'erfassen') anfragen.push(b);
      await r.fulfill({ contentType: 'application/json', body: JSON.stringify(b.aktion === 'stammdaten' ? { typen: [], bekannt: {} } : b.aktion === 'projekt' ? { offen: [] } : { ok: true, foto_ok: fotoOk }) });
    });
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' }); await page.waitForTimeout(2600);
    await page.fill('#c', 'Uu'); await page.fill('#p', 'P1'); await page.click('text=Loslegen'); await page.waitForTimeout(400);
    check('Falscher Code: App warnt vor dem Scannen', /Zugangscode stimmt nicht/.test(await page.textContent('#dlgtitel')));
    await page.click('#dlg button:has-text("Abbrechen")'); await page.waitForTimeout(200);
    check('Falscher Code: Hinweis auf dem Startbildschirm', /Zugangscode stimmt nicht/.test(await page.textContent('.banner.red')));
    const ts = Date.now() - 5 * 864e5;
    await page.evaluate(async ts => {
      for (const [i, foto] of [[1, 'data:image/jpeg;base64,AAAA'], [2, null], [3, null]]) {
        const r = { local_id: crypto.randomUUID(), code: '30000000000' + i, wert: i, foto, projekt: 'P1', modus: 'aufbau', status: 'error', fehler: 'Zugangscode stimmt nicht', ts: ts + i };
        S.rows.push(r); await DB.put(r); }
      render(); }, ts);
    await page.click('text=Jetzt senden'); await page.waitForTimeout(500);
    check('Falscher Code: nichts gilt als gesendet', await page.evaluate(() => S.rows.every(r => r.status !== 'synced')) && anfragen.length === 0);
    const [datei] = await Promise.all([page.waitForEvent('download'), page.click('text=Sicherung als Datei speichern')]);
    const { readFile: lies } = await import('node:fs/promises');
    check('Sicherung: enthält alles Ungesendete samt Foto', (j => j.erfassungen.length === 3 && j.erfassungen.some(r => r.foto))(JSON.parse(await lies(await datei.path(), 'utf8'))));
    await page.fill('#c', 'RICHTIG'); await page.click('text=Jetzt senden'); await page.waitForTimeout(900);
    check('Nachsenden: eingetippter Code gilt sofort, alles geht raus', anfragen.length === 3 && await page.evaluate(() => S.rows.every(r => r.status === 'synced')) && await page.inputValue('#c') === 'RICHTIG');
    check('Nachsenden: echter Erfassungszeitpunkt geht mit', anfragen[0] && anfragen[0].erfasst_am === new Date(ts + 1).toISOString());
    check('Foto bleibt auf dem Handy, bis der Server es bestätigt', await page.evaluate(() => !!S.rows[0].foto));
    await ctx.close();
  }

  // ============ Szenario W — Einrichtungslink und QR ============
  {
    const neu = async (hash = '') => {
      const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
      await ctx.route('**/functions/v1/**', async r => r.request().headers()['x-app-code'] === 'GE HEIM-1'
        ? r.fulfill({ contentType: 'application/json', body: '{"typen":[],"bekannt":{},"offen":[]}' })
        : r.fulfill({ status: 401, contentType: 'application/json', body: '{"fehler":"Zugangscode stimmt nicht"}' }));
      const page = await ctx.newPage();
      await page.goto(base + hash, { waitUntil: 'load' }); await page.waitForTimeout(2600);
      return { ctx, page };
    };
    const feld = page => page.$('input[type="text"]#c').then(Boolean);
    let link;
    {
      const { ctx, page } = await neu();
      check('Zugang: erster Start ohne Code zeigt keine Fehlermeldung', await feld(page) && await page.$('.banner.red') === null);
      await page.fill('#c', 'GE HEIM-1'); await page.fill('#p', 'P1'); await page.click('text=Loslegen'); await onScanScreen(page);
      await page.click('.back'); await page.waitForTimeout(300);
      check('Zugang: Feld verschwindet, wenn der Code stimmt', !await feld(page) && await page.$('.zugang') !== null);
      await page.click('.zugang button'); check('Zugang: Code lässt sich ändern', await feld(page));
      await page.click('text=Kollegen einrichten'); await page.waitForSelector('.qr svg');
      link = await page.evaluate(() => einladung());
      const gelesen = await page.evaluate(async () => { // QR rendern und mit dem Leser zurücklesen
        const svg = document.querySelector('.qr svg').outerHTML.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"');
        const img = new Image(); img.src = 'data:image/svg+xml,' + encodeURIComponent(svg); await img.decode();
        const cv = document.createElement('canvas'); cv.width = cv.height = 700; const g = cv.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, 700, 700); g.drawImage(img, 50, 50, 600, 600);
        const bild = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(cv)));
        return new ZXing.QRCodeReader().decode(bild).getText(); });
      check('QR-Code: enthält genau den Einrichtungslink', gelesen === link);
      await ctx.close();
    }
    {
      const { ctx, page } = await neu(link.slice(link.indexOf('#')));
      check('Link: richtet das Handy ohne Tippen ein', !await feld(page) && await page.evaluate(() => S.cfg.code) === 'GE HEIM-1');
      check('Link: Code steht danach nicht mehr in der Adresse', !page.url().includes('code='));
      check('Link: eingerichtete Kollegen können nicht weiter einladen', await page.$('text=Kollegen einrichten') === null);
      await ctx.close();
    }
    {
      const { ctx, page } = await neu('#code=ALT');
      check('Link: veralteter Code wird gemeldet', await feld(page) && /Zugangscode stimmt nicht/.test(await page.textContent('.banner.red')));
      await ctx.close();
    }
  }

  // ============ Szenario X — Schreibweisen, Ablegen, Baustelle ausblenden ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    let sendet = 0;
    await ctx.route('**/functions/v1/**', async r => {
      const b = JSON.parse(r.request().postData() || '{}');
      if (b.aktion === 'erfassen') { sendet++; return r.fulfill({ status: 409, contentType: 'application/json', body: '{"fehler":"Für dieses Gerät gibt es in diesem Projekt keinen Aufbau."}' }); }
      await r.fulfill({ contentType: 'application/json', body: JSON.stringify(b.aktion === 'projekt'
        ? { offen: [{ geraet_inventarnummer: '400000000009', zaehlerstand_start: 1, aufbau_datum: new Date(Date.now() - 864e5).toISOString() }] } : { typen: [], bekannt: {} }) });
    });
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' }); await page.waitForTimeout(2600);
    check('Schreibweise: mit/ohne -MUC und Leerzeichen gleich, -167 getrennt', await page.evaluate(() =>
      gleich('2026042205', '2026042205-MUC') && gleich('2026 042205', '2026042205-muc') && !gleich('2026033996', '2026033996-167') && !gleich('445', '446')));
    await page.fill('#c', 'X'); await page.fill('#p', '2026042205');
    await page.evaluate(async () => { sichereSetupFelder(); for (const [i, p] of [[1, '2026042205'], [2, '2026042205-MUC']]) {
      const r = { local_id: crypto.randomUUID(), code: '40000000000' + i, wert: i, projekt: p, modus: 'abbau', status: 'pending', ts: Date.now() + i }; S.rows.push(r); await DB.put(r); } render(); });
    check('Schreibweise: eine gemeinsame Liste', await page.evaluate(() => archivGruppen().length === 1 && rowsFuer('2026042205-MUC', 'abbau').length === 2));
    await page.click('text=Jetzt senden'); await page.waitForTimeout(700);
    await page.click('text=2 Abbauten ohne Aufbau ablegen'); await page.click('#dlgok'); await page.waitForTimeout(400);
    check('Ablegen: zählt nicht mehr als offen', /gesichert/.test(await page.textContent('.net')) && await page.$('text=Jetzt senden') === null);
    const vorher = sendet; await page.reload(); await page.waitForTimeout(2800);
    check('Ablegen: wird nicht mehr gesendet, bleibt aber erhalten', sendet === vorher && await page.evaluate(() => S.rows.length === 2 && archivGruppen()[0].n === 2));
    await page.click('text=Offene Baustellen'); await page.waitForSelector('.arow');
    check('Baustellen: Schreibweisen erscheinen nur einmal', await page.$$eval('.arow', e => e.length) === 1);
    await page.click('text=Schon erledigt, ausblenden'); await page.waitForTimeout(200);
    await page.evaluate(() => go('setup')); await page.click('text=Offene Baustellen'); await page.waitForTimeout(500);
    check('Baustellen: Erledigtes bleibt ausgeblendet', await page.$('.arow') === null);
    await ctx.close();
  }

  // ============ Szenario Y — zweiter Aufbau Monate später: nur der letzte Einsatz geht raus ============
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await mockFn(ctx);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'load' }); await page.waitForTimeout(2600);
    await setup(page); await onScanScreen(page);
    await page.evaluate(async () => { const alt = Date.now() - 90 * 864e5;
      for (const [c, ts] of [['500000000001', alt], ['500000000002', alt + 1], ['500000000003', Date.now()]]) {
        const r = { local_id: crypto.randomUUID(), code: c, wert: 5, projekt: S.cfg.projekt, mieter: 'M', modus: 'aufbau', status: 'synced', ts }; S.rows.push(r); await DB.put(r); }
      render(); });
    check('Einsatz: Scanner trennt heute und früher', /1 heute · 2 von früher/.test((await page.textContent('#app')).replace(/\s+/g, ' ')));
    await page.click('button:has-text("Liste (1)")');
    check('Einsatz: Liste zeigt nur den letzten Tag', await page.$$eval('.row', e => e.length) === 1);
    await page.click('text=Abschließen');
    const inhalt = () => page.evaluate(() => JSON.stringify(XLSX.utils.sheet_to_json(wb().Sheets['Geräteliste'], { header: 1 })));
    const x = await inhalt();
    check('Einsatz: Excel nur mit den neuen Geräten', x.includes('500000000003') && !x.includes('500000000001'));
    check('Einsatz: Mail nur mit den neuen Geräten', await page.evaluate(() => { const m = decodeURIComponent(mailtoFuer(S.cfg.projekt, 'aufbau', '')); return m.includes('Geräte: 1') && !m.includes('500000000001'); }));
    check('Einsatz: Dateiname trägt das Datum', await page.evaluate(() => /_Aufbau_\d{4}-\d\d-\d\d\.xlsx$/.test(fnameFuer(S.cfg.projekt, 'aufbau'))));
    await page.click('.raeume button:has-text("Alle (3)")');
    const y = await inhalt();
    check('Einsatz: „Alle" nimmt weiterhin die ganze Liste', y.includes('500000000001') && y.includes('500000000003'));
    await ctx.close();
  }

  // ============ Szenario Z — Runden: dasselbe Gerät im selben Projekt noch einmal ============
  {
    const G = '700000000001', P = '2026 033996', T = 864e5;
    // Kleiner Server mit Runden-Gedächtnis. z = Zeilen, netz = false → Verbindung bricht ab.
    const starte = async (zeilen = [], eigene = [], cfg = {}, offline = false) => {
      const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
      const srv = { z: zeilen, netz: true, calls: [], abweisen: null };
      await ctx.route('**/functions/v1/**', async r => {
        const b = JSON.parse(r.request().postData() || '{}'); srv.calls.push(b);
        if (!srv.netz) return r.abort();
        const antwort = (o, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(o) });
        const letzte = [...srv.z].reverse().find(x => x.code === b.code);
        if (b.aktion === 'stammdaten') return antwort({ typen: [], bekannt: { [G]: 't1' } });
        if (b.aktion === 'projekt') return antwort({ offen: srv.z.filter((x, i) => x.modus === 'aufbau' && !srv.z.slice(i).some(y => y.modus === 'abbau' && y.code === x.code))
          .map(x => ({ geraet_inventarnummer: x.code, zaehlerstand_start: x.kwh, aufbau_datum: x.erfasst_am, standort: x.standort || null, mieter: null })) });
        if (srv.abweisen && b.modus === srv.abweisen) return antwort({ fehler: 'kaputt' }, 500);
        if (letzte && letzte.modus === b.modus) return antwort({ ok: true, doppelt: true });
        srv.z.push(b);
        return antwort({ ok: true, differenz: b.modus === 'abbau' ? b.kwh - letzte.kwh : null });
      });
      const page = await ctx.newPage();
      await page.goto(base, { waitUntil: 'load' }); await page.waitForTimeout(2600);
      await page.evaluate(async ([l, p]) => { for (const x of l) { const r = { local_id: crypto.randomUUID(), projekt: p, mieter: 'M', status: 'synced', wert: 1, ...x }; S.rows.push(r); await DB.put(r); } }, [eigene, P]);
      if (offline) { srv.netz = false; await ctx.setOffline(true); }
      await setup(page, { projekt: P, ...cfg }); await onScanScreen(page);
      return { ctx, page, srv };
    };
    const vor = t => Date.now() - t * T, iso = t => new Date(vor(t)).toISOString();
    const nr = async (page, c = G) => { await page.evaluate(() => { document.getElementById('toast').textContent = ''; }); await tippen(page, c); await page.waitForTimeout(500); };
    const toast = page => page.$eval('#toast', e => e.textContent);
    const wert = async (page, kwh) => { for (const z of String(kwh)) await page.click(`.pad button:text-is("${z}")`);
      await page.click('text=Speichern'); await page.waitForTimeout(150);
      if (await page.evaluate(() => document.getElementById('dlg').open)) await page.click('#dlgok');
      await onScanScreen(page); await page.waitForTimeout(300); };
    const modus = async (page, m) => { await page.evaluate(() => go('setup')); await page.click(`.seg button:has-text("${m}")`); await page.click('text=Loslegen'); await onScanScreen(page); await page.waitForTimeout(200); };
    const pad = page => page.$('.pad').then(x => !!x);
    const dialog = page => page.evaluate(() => document.getElementById('dlg').open);
    const eigene = page => page.evaluate(c => S.rows.filter(r => r.code === c).sort((a, b) => a.ts - b.ts), G);

    { // Zwei volle Runden auf einem Handy, mit Netz
      const { ctx, page, srv } = await starte();
      await nr(page); await wert(page, 100);
      await nr(page);
      check('Runden: Doppel-Scan im Aufbau wird abgelehnt', /Schon erfasst/.test(await toast(page)) && !await pad(page));
      await modus(page, 'Abbau'); await nr(page); await wert(page, 150);
      await nr(page);
      check('Runden: Doppel-Scan im Abbau wird abgelehnt', /Schon erfasst/.test(await toast(page)) && !await pad(page));
      await modus(page, 'Aufbau'); await nr(page);
      check('Runden: zweiter Aufbau geht, ohne alten Startstand', await pad(page) && !/Aufbau-Stand/.test(await page.textContent('#app')));
      await wert(page, 200);
      const a2 = (await eigene(page))[2];
      check('Runden: zweiter Aufbau kommt an, ohne falsche Differenz', srv.z.length === 3 && a2.status === 'synced' && a2.diff == null && !!srv.z[2].wieder);
      await nr(page);
      check('Runden: Doppel-Scan in Runde 2 wird abgelehnt', /Schon erfasst/.test(await toast(page)) && !await pad(page));
      await modus(page, 'Abbau');
      check('Runden: Gerät gilt wieder als offen', await page.evaluate(() => fehlende().length) === 1);
      await page.click('.fehltbtn');
      check('Runden: Abhakliste zeigt es als offen', await page.$(`button.row[data-code="${G}"]`) !== null && await page.$('.row.fertig') === null);
      await page.click('text=Weiter scannen'); await nr(page);
      check('Runden: zweiter Abbau zeigt den neuen Startstand', /Aufbau-Stand: 200/.test(await page.textContent('#app')));
      await wert(page, 260);
      check('Runden: Differenz aus Runde 2', (await eigene(page))[3].diff === 60 && srv.z.length === 4);
      check('Runden: danach fehlt nichts mehr', await page.evaluate(() => fehlende().length) === 0);
      await ctx.close();
    }
    { // Kollege hat abgebaut: vor dem Start / während ich scanne / sein Gerät steht noch
      const ich = [{ code: G, modus: 'aufbau', ts: vor(30) }], auf = { code: G, modus: 'aufbau', kwh: 1, erfasst_am: iso(30) };
      let { ctx, page, srv } = await starte([auf, { code: G, modus: 'abbau', kwh: 5, erfasst_am: iso(20) }], ich);
      await nr(page);
      check('Kollege hat abgebaut: Wiederaufbau geht sofort', await pad(page));
      await ctx.close();
      ({ ctx, page, srv } = await starte([auf], ich));
      await nr(page);
      check('Steht noch: „Schon erfasst" mit Datum', /Schon erfasst am/.test(await toast(page)) && !await pad(page));
      srv.z.push({ code: G, modus: 'abbau', kwh: 5, erfasst_am: iso(0) });
      await nr(page);
      check('Kollege baut währenddessen ab: App fragt nach und lässt zu', await pad(page));
      await ctx.close();
      ({ ctx, page, srv } = await starte([auf]));
      await nr(page);
      check('Gerät vom Kollegen steht noch: „Schon erfasst"', /Schon erfasst/.test(await toast(page)) && !await pad(page));
      await ctx.close();
    }
    { // Ohne Netz: fragen statt blocken, Abbau danach gegen den eigenen neuen Aufbau
      const { ctx, page, srv } = await starte([], [{ code: G, modus: 'aufbau', ts: vor(30) }], {}, true);
      await nr(page);
      check('Ohne Netz: App fragt, ob schon abgebaut wurde', await dialog(page) && /Schon abgebaut\?/.test(await page.textContent('#dlgtitel')));
      await page.click('#dlg button:has-text("Abbrechen")'); await page.waitForTimeout(300);
      check('Ohne Netz: „Abbrechen" nimmt nichts auf', !await pad(page) && (await eigene(page)).length === 1);
      await nr(page); await page.click('#dlgok'); await page.waitForTimeout(400);
      if (await page.$('.typen')) { await page.click('.typen .unk'); await page.waitForTimeout(300); }   // ohne Netz ist der Typ unbekannt
      check('Ohne Netz: „Ja" führt zum Zählerstand', await pad(page));
      await wert(page, 300);
      await nr(page);
      check('Ohne Netz: Aufbau von heute wird ohne Rückfrage abgelehnt', !await dialog(page) && /Schon erfasst/.test(await toast(page)));
      await modus(page, 'Abbau'); await nr(page); if (await page.$('.typen')) await page.click('.typen .unk'); await wert(page, 340);
      check('Ohne Netz: Abbau rechnet gegen den neuen Aufbau', (await eigene(page))[2].diff === 40);
      await page.evaluate(() => go('setup')); await page.click('text=Offene Baustellen'); await page.waitForTimeout(400);
      check('Baustellen: nach Runde 2 steht nichts mehr', /Nichts offen/.test(await page.textContent('#app')));
      await ctx.close();
    }
    { // Offene Baustellen: eigener Abbau aus Runde 1 verdeckt Runde 2 nicht
      const { ctx, page } = await starte([], [{ code: G, modus: 'aufbau', ts: vor(30) }, { code: G, modus: 'abbau', ts: vor(20) }, { code: G, modus: 'aufbau', ts: vor(3), status: 'pending' }], {}, true);
      await page.evaluate(() => go('setup')); await page.click('text=Offene Baustellen'); await page.waitForSelector('.arow');
      check('Baustellen: Wiederaufbau zählt mit neuer Standzeit', /3 Tage.*1 Gerät/.test((await page.textContent('.arow')).replace(/\s+/g, ' ')));
      await ctx.close();
    }
    { // Warteschlange: hängt der Abbau, wartet der Aufbau danach
      const { ctx, page, srv } = await starte([{ code: G, modus: 'aufbau', kwh: 1, erfasst_am: iso(30) }],
        [{ code: G, modus: 'aufbau', ts: vor(30) }, { code: G, modus: 'abbau', ts: vor(2), status: 'pending', wert: 9 }, { code: G, modus: 'aufbau', ts: vor(1), status: 'pending', wert: 9 }], {}, true);
      await ctx.setOffline(false); srv.netz = true; srv.abweisen = 'abbau'; srv.calls.length = 0;
      await page.evaluate(() => syncen()); await page.waitForTimeout(300);
      check('Senden: hängt der Abbau, geht der Aufbau danach nicht raus', srv.z.length === 1 && !srv.calls.some(c => c.modus === 'aufbau'));
      srv.abweisen = null; await page.evaluate(() => syncen()); await page.waitForTimeout(300);
      check('Senden: danach kommen beide an', srv.z.map(x => x.modus).join() === 'aufbau,abbau,aufbau' && !await page.evaluate(() => S.rows.some(wartet)));
      await ctx.close();
    }
    { // Nummer korrigieren: Doppel zählt je Runde
      const H = '700000000002';
      const { ctx, page } = await starte([], [{ code: G, modus: 'aufbau', ts: vor(30) }, { code: G, modus: 'abbau', ts: vor(20) }, { local_id: 'falsch', code: H, modus: 'aufbau', ts: vor(1), status: 'pending' },
        { local_id: 'dritte', code: '700000000003', modus: 'aufbau', ts: vor(0.5), status: 'pending' }], {}, true);
      const korr = async id => { page.evaluate(id => { korrigiereCode(id); }, id); await page.waitForSelector('#dlgin'); await page.fill('#dlgin', G); await page.click('#dlgok'); await page.waitForTimeout(300);
        return page.evaluate(id => S.rows.find(r => r.local_id === id).code, id); };
      check('Korrektur: Nummer aus abgeschlossener Runde ist erlaubt', await korr('falsch') === G);
      check('Korrektur: Doppel in derselben Runde bleibt gesperrt', await korr('dritte') === '700000000003');
      await ctx.close();
    }
  }

} catch (e) {
  check('Testlauf ohne unerwartete Ausnahme', false);
  console.error('\nAusnahme:', e && e.message);
}

await browser.close();
await new Promise(r => server.close(r));

const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} Checks bestanden.`);
process.exit(failed.length ? 1 : 0);
