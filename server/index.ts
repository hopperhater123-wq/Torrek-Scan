// Torrek Scan — Edge Function (Supabase, Deno).
// ÜBERGANGSLÖSUNG, bewusst isoliert:
//   - Schreibt AUSSCHLIESSLICH in scan_erfassung. Kein Schreibzugriff auf
//     geraet/projekt/einsatz (DryTrack-Tabellen bleiben unberührt).
//   - geraetetyp wird NUR gelesen, damit die Typ-Liste dieselbe ist.
//   - Abschaltbar per: drop table scan_erfassung, scan_einstellung;
//
// Diese Datei dokumentiert die Function im Repo. Sie ist deploybar als
// Function-Slug „torrek-scan" im Supabase-Projekt zkuawtrwtmxhayshuxzv.
//
// NEU (Archiv): aktion "verlauf" — liest zu einer Projektnummer ALLE
// Erfassungen (Aufbau + Abbau, geräteübergreifend) rein aus scan_erfassung,
// inkl. serverseitig berechneter Differenz. Read-only, additiv.
//
// v4 (Feld-Helfer): Notiz je Gerät (Spalte scan_erfassung.notiz, additiv)
// wird gespeichert und im Verlauf ausgegeben; "stammdaten" liefert zusätzlich
// Büro-Einstellungen (foto_pflicht: aus | hinweis | pflicht) aus scan_einstellung.
//
// v6 (Korrektur): aktion "korrigieren" — vertippten kWh-Stand einer Erfassung
// ändern (Spalten kwh_alt + korrigiert_am, additiv). Der ursprüngliche Wert
// bleibt in kwh_alt nachvollziehbar; der Verlauf kennzeichnet Korrekturen.
//
// v7: "korrigieren" kann zusätzlich die Etikettennummer (code) ändern —
// mit Doppel-Wächter je Projekt+Modus; code_alt behält die erste Nummer.
//
// v8 (mehrere Mieter je Liste): "projekt" (offen) liefert den Mieter des
// Aufbaus mit, damit der Abbau ihn je Gerät erbt; Einstellungen zusätzlich
// buero_email (optional) für den E-Mail-Entwurf der App.
//
// v13 (Runden): Dasselbe Gerät darf im selben Projekt nach dem Abbau erneut
// aufgebaut werden. Spalte runde (Standard 1); offen, Differenz und Doppel
// zählen je Runde. Regeln in zielAufbau/zielAbbau.

import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-app-code",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const norm = (s: unknown) => String(s ?? "").trim();
// v12: dieselbe Baustelle trotz anderer Schreibweise — „2026042205", „2026 042205"
// und „2026042205-MUC" sind eins. Ziffern-Endungen („-167") bleiben getrennt.
// Gespeichert wird weiterhin genau das, was eingegeben wurde.
const kern = (s: unknown) => {
  const t = norm(s).replace(/\s+/g, ""), m = /^(\d{10})-?[a-z]+$/i.exec(t);
  return (m ? m[1] : t).toLowerCase();
};
// deno-lint-ignore no-explicit-any
async function projektZeilen(spalten: string, pn: string): Promise<any[]> {
  const k = kern(pn), q = db.from("scan_erfassung").select(spalten + ", projektnummer");
  const { data, error } = await (/^\d{10}$/.test(k)
    ? q.like("projektnummer", `${k.slice(0, 4)}%${k.slice(4)}%`)
    : q.eq("projektnummer", norm(pn))).order("erfasst_am");
  if (error) throw new Error(error.message);
  // deno-lint-ignore no-explicit-any
  return ((data ?? []) as any[]).filter((r) => kern(r.projektnummer) === k);
}
// v11: echter Erfassungszeitpunkt vom Handy (offline Erfasstes kommt oft Tage später an).
// Unplausibles (ungültig, Zukunft, vor 2026) wird ignoriert → Standardwert now().
const zeitpunkt = (s: unknown) => {
  const t = Date.parse(String(s ?? ""));
  return isFinite(t) && t <= Date.now() + 3600e3 && t >= Date.UTC(2026, 0, 1) ? new Date(t).toISOString() : null;
};

// v13 — Runden. zeilen: alle Erfassungen EINES Geräts in einem Projekt, nach Zeit.
type Zeile = { local_id: string; modus: string; runde: number; kwh: number; erfasst_am: string; foto_ref?: string | null };
const ms = (s: string) => Date.parse(s);
const hat = (z: Zeile[], modus: string, runde: number) => z.find((r) => r.modus === modus && r.runde === runde);
const hoechster = (z: Zeile[]) =>
  z.filter((r) => r.modus === "aufbau").reduce<Zeile | null>((h, r) => !h || r.runde > h.runde ? r : h, null);

// Wohin gehört ein Aufbau? offen = das Gerät steht noch; runde null = gehört zu einer schon erfassten Runde.
function zielAufbau(z: Zeile[], zeit: number): { runde: number | null; offen?: Zeile } {
  const letzter = hoechster(z);
  if (letzter) {
    const ab = hat(z, "abbau", letzter.runde);
    if (!ab) return { runde: null, offen: letzter };
    if (zeit <= ms(ab.erfasst_am)) return { runde: null };
  }
  // Abbau ohne Aufbau (entsteht nur durch Nummern-Korrektur): gehört dazu, wenn er später war.
  const wartend = z.find((r) => r.modus === "abbau" && !hat(z, "aufbau", r.runde) && ms(r.erfasst_am) > zeit);
  return { runde: wartend ? wartend.runde : Math.max(0, ...z.map((r) => r.runde)) + 1 };
}
// Wohin gehört ein Abbau? Zum offenen Aufbau, aber ab Runde 2 nur, wenn er danach war:
// ein verspätet gesendeter alter Abbau darf die neue Runde nicht schließen.
function zielAbbau(z: Zeile[], zeit: number): Zeile | null {
  const offene = z.filter((r) => r.modus === "aufbau" && !hat(z, "abbau", r.runde)).sort((a, b) => b.runde - a.runde);
  return offene.find((r) => zeit > ms(r.erfasst_am)) ?? offene.find((r) => r.runde === 1) ?? null;
}

async function pruefeCode(code: string) {
  const { data } = await db.from("scan_einstellung")
    .select("wert").eq("schluessel", "app_code").maybeSingle();
  return !!data?.wert && norm(code) === norm(data.wert);
}

async function fotoAblegen(dataUrl: string, pfad: string) {
  const m = /^data:(image\/\w+);base64,(.+)$/.exec(dataUrl ?? "");
  if (!m) return null;
  const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
  const { error } = await db.storage.from("zaehlerfotos")
    .upload(pfad, bytes, { contentType: m[1], upsert: true });
  return error ? null : pfad;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ fehler: "Nur POST" }, 405);
  try {
    if (!await pruefeCode(req.headers.get("x-app-code") ?? "")) {
      return json({ fehler: "Zugangscode stimmt nicht" }, 401);
    }
    const b = await req.json();

    // Typ-Liste (nur lesend aus geraetetyp) + bisher gescannte Typen aus der EIGENEN Tabelle
    // + Büro-Einstellungen (z. B. foto_pflicht), damit die App sie offline cachen kann.
    if (b.aktion === "stammdaten") {
      const { data: typen } = await db.from("geraetetyp")
        .select("id, bezeichnung").order("bezeichnung");
      const { data: gesehen } = await db.from("scan_erfassung")
        .select("code, typ_id").not("typ_id", "is", null);
      const bekannt: Record<string, string> = {};
      for (const g of gesehen ?? []) bekannt[g.code] = g.typ_id!;
      const { data: einst } = await db.from("scan_einstellung")
        .select("schluessel, wert").in("schluessel", ["foto_pflicht", "buero_email"]);
      const einstellungen: Record<string, string> = {};
      for (const e of einst ?? []) einstellungen[e.schluessel] = e.wert;
      return json({ typen: typen ?? [], bekannt, einstellungen });
    }

    // Offene Aufbäuten eines Projekts = Aufbau vorhanden, Abbau fehlt.
    if (b.aktion === "projekt") {
      const pn = norm(b.projektnummer);
      const alle = await projektZeilen("code, modus, runde, kwh, erfasst_am, typ_id, standort, mieter", pn);
      const auf = (alle ?? []).filter((r) => r.modus === "aufbau");
      const ab = new Set((alle ?? []).filter((r) => r.modus === "abbau").map((r) => `${r.code}|${r.runde}`));
      return json({
        offen: auf.filter((r) => !ab.has(`${r.code}|${r.runde}`)).map((r) => ({
          geraet_inventarnummer: r.code,
          zaehlerstand_start: Number(r.kwh),
          aufbau_datum: r.erfasst_am,
          standort: r.standort ?? null,
          mieter: r.mieter ?? null,
        })),
      });
    }

    // NEU — Archiv/Verlauf: alle Erfassungen zu einer Projektnummer,
    // geräteübergreifend, rein aus scan_erfassung. Read-only.
    if (b.aktion === "verlauf") {
      const pn = norm(b.projektnummer);
      if (!pn) return json({ fehler: "Projektnummer fehlt" }, 400);
      const rows = await projektZeilen("local_id, code, modus, runde, kwh, mieter, typ_id, foto_ref, erfasst_am, standort, notiz, kwh_alt, code_alt, korrigiert_am", pn);
      // Typ-Bezeichnungen (read-only aus geraetetyp)
      const { data: typen } = await db.from("geraetetyp").select("id, bezeichnung");
      const typName: Record<string, string> = {};
      for (const t of typen ?? []) typName[t.id] = t.bezeichnung;
      // Aufbau-Stände je Gerät und Runde für die Differenz
      const aufKwh: Record<string, number> = {};
      for (const r of rows) if (r.modus === "aufbau") aufKwh[`${r.code}|${r.runde}`] = Number(r.kwh);
      const erfassungen = rows.map((r) => ({
        local_id: r.local_id,
        code: r.code,
        modus: r.modus,
        runde: r.runde,
        kwh: Number(r.kwh),
        mieter: r.mieter,
        typ_id: r.typ_id,
        typ: r.typ_id ? (typName[r.typ_id] ?? null) : null,
        erfasst_am: r.erfasst_am,
        standort: r.standort ?? null,
        notiz: r.notiz ?? null,
        differenz: r.modus === "abbau" && aufKwh[`${r.code}|${r.runde}`] != null
          ? +(Number(r.kwh) - aufKwh[`${r.code}|${r.runde}`]).toFixed(2) : null,
        hat_foto: !!r.foto_ref,
        korrigiert: r.korrigiert_am != null,
        kwh_alt: r.kwh_alt != null ? Number(r.kwh_alt) : null,
        code_alt: r.code_alt ?? null,
      }));
      return json({ projektnummer: pn, erfassungen });
    }

    // v6/v7 — Korrektur: Zählerstand UND/ODER Etikettennummer einer bestehenden
    // Erfassung ändern. Nachvollziehbar: kwh_alt/code_alt behalten den ERSTEN
    // Wert, korrigiert_am den Zeitpunkt. Konsistenz: kein Doppel im Projekt,
    // Abbau-Stand nicht unter dem Aufbau-Stand des (ggf. neuen) Gegenstücks.
    if (b.aktion === "korrigieren") {
      const local_id = norm(b.local_id);
      if (!local_id) return json({ fehler: "local_id fehlt" }, 400);
      const { data: row } = await db.from("scan_erfassung")
        .select("local_id, projektnummer, code, modus, runde, erfasst_am, kwh, kwh_alt, code_alt")
        .eq("local_id", local_id).maybeSingle();
      if (!row) return json({ fehler: "Erfassung nicht gefunden" }, 404);

      const kwh = b.kwh === undefined ? Number(row.kwh) : Number(b.kwh);
      if (!isFinite(kwh) || kwh < 0) return json({ fehler: "Ungültiger Zählerstand" }, 400);
      const code = b.code === undefined ? row.code : norm(b.code);
      if (!/^\d{6,14}$/.test(code)) return json({ fehler: "Ungültige Etikettennummer" }, 400);

      const andere: Zeile[] = (await projektZeilen("local_id, modus, runde, kwh, code, erfasst_am", row.projektnummer))
        .filter((r) => r.local_id !== local_id && r.code === code);
      // Neue Nummer → die Runde richtet sich nach DIESEM Gerät, nicht nach dem alten.
      let runde: number | null = row.runde;
      if (code !== row.code) {
        const zeit = ms(row.erfasst_am);
        runde = row.modus === "aufbau" ? zielAufbau(andere, zeit).runde
          : hoechster(andere) ? zielAbbau(andere, zeit)?.runde ?? null : 1;
      }
      // Doppel-Wächter: dieselbe Nummer im selben Modus und in derselben Runde existiert schon
      if (runde === null || hat(andere, row.modus, runde)) {
        return json({ fehler: `Für ${code} gibt es in diesem Projekt schon eine ${row.modus === "aufbau" ? "Aufbau" : "Abbau"}-Erfassung.` }, 409);
      }
      const gegen = hat(andere, row.modus === "aufbau" ? "abbau" : "aufbau", runde);
      if (gegen) {
        const start = row.modus === "aufbau" ? kwh : Number(gegen.kwh);
        const ende = row.modus === "abbau" ? kwh : Number(gegen.kwh);
        if (ende < start) return json({ fehler: "Endstand darf nicht kleiner als der Aufbau-Stand sein." }, 409);
      }

      const patch: Record<string, unknown> = {};
      if (code !== row.code) { patch.code = code; patch.code_alt = row.code_alt ?? row.code; patch.runde = runde; }
      if (kwh !== Number(row.kwh)) { patch.kwh = kwh; patch.kwh_alt = row.kwh_alt ?? row.kwh; }
      if (!Object.keys(patch).length) return json({ ok: true, unveraendert: true, kwh, code, differenz: null });
      patch.korrigiert_am = new Date().toISOString();
      const { error } = await db.from("scan_erfassung").update(patch).eq("local_id", local_id);
      if (error) throw new Error(error.message);

      const diff = gegen
        ? +((row.modus === "abbau" ? kwh : Number(gegen.kwh)) - (row.modus === "aufbau" ? kwh : Number(gegen.kwh))).toFixed(2)
        : null;
      const warnung = row.modus === "abbau" && !gegen
        ? "Für diese Nummer gibt es in diesem Projekt keinen Aufbau."
        : diff != null && diff < 0 ? "Differenz negativ — Zähler übergelaufen oder vertippt." : null;
      return json({
        ok: true, kwh, code, kwh_alt: Number(row.kwh_alt ?? row.kwh),
        code_alt: (patch.code_alt as string) ?? row.code_alt ?? null, differenz: diff, warnung,
      });
    }

    if (b.aktion !== "erfassen") return json({ fehler: "Unbekannte Aktion" }, 400);

    const code = norm(b.code);
    if (!/^\d{6,14}$/.test(code)) return json({ fehler: "Ungültige Etikettennummer" }, 400);
    const kwh = Number(b.kwh);
    if (!isFinite(kwh) || kwh < 0) return json({ fehler: "Ungültiger Zählerstand" }, 400);
    const pn = norm(b.projektnummer);
    if (!pn) return json({ fehler: "Projektnummer fehlt" }, 400);
    const modus = norm(b.modus);
    if (modus !== "aufbau" && modus !== "abbau") return json({ fehler: "Modus ungültig" }, 400);

    // Fachliche Prüfungen — gelten NUR hier, nicht für Torrek
    const vorhanden: Zeile[] = (await projektZeilen("local_id, code, modus, runde, kwh, foto_ref, erfasst_am", pn)).filter((r) => r.code === code);

    // Foto-Pfad: ab Runde 2 mit Runde im Namen, sonst würde das alte Foto überschrieben.
    const fotoPfad = (n: number) => `${pn.replace(/\W/g, "")}/${code}/${modus}${n > 1 ? "-" + n : ""}.jpg`;
    const doppelt = (foto_ok = false) => json({ ok: true, doppelt: true, hinweis: "War schon erfasst.", foto_ok });

    // Dieselbe Erfassung noch einmal gesendet (Antwort ging verloren): nie eine neue Runde.
    // v11: War die Zeile da, aber ohne Foto, wird es ergänzt. foto_ok sagt der App,
    // dass sie ihre Kopie löschen darf.
    const schon = vorhanden.find((r) => r.local_id === norm(b.local_id));
    if (schon) {
      if (!b.foto || schon.foto_ref) return doppelt();
      const ref = await fotoAblegen(b.foto, fotoPfad(schon.runde));
      if (!ref) return doppelt();
      const { error } = await db.from("scan_erfassung").update({ foto_ref: ref }).eq("local_id", schon.local_id);
      return doppelt(!error);
    }

    const erfasst_am = zeitpunkt(b.erfasst_am);
    const zeit = erfasst_am ? ms(erfasst_am) : Date.now();
    let runde: number, start: Zeile | null = null;
    if (modus === "aufbau") {
      const ziel = zielAufbau(vorhanden, zeit);
      // wieder = letzter Stand, von dem das Handy weiß, dass er vorbei ist. Steht genau der hier
      // noch offen, fehlt der Abbau davor: ablehnen statt „doppelt", sonst ginge der Aufbau verloren.
      const wieder = Date.parse(String(b.wieder ?? ""));
      if (ziel.offen && wieder >= ms(ziel.offen.erfasst_am)) {
        return json({ fehler: "Der Abbau davor ist noch nicht gesendet. Dieser Aufbau bleibt auf dem Handy und geht danach raus." }, 409);
      }
      // Ohne Zeitpunkt (App vor v27) ist neu und verspätet nicht zu unterscheiden → wie bisher doppelt.
      if (ziel.runde === null || (!b.erfasst_am && hoechster(vorhanden))) return doppelt();
      runde = ziel.runde;
    } else {
      if (!hoechster(vorhanden)) {
        return json({ fehler: "Für dieses Gerät gibt es in diesem Projekt keinen Aufbau." }, 409);
      }
      start = zielAbbau(vorhanden, zeit);
      if (!start) return doppelt();
      runde = start.runde;
    }

    const local_id = norm(b.local_id) || crypto.randomUUID();
    const foto = b.foto ? await fotoAblegen(b.foto, fotoPfad(runde)) : null;

    const { error } = await db.from("scan_erfassung").upsert({
      local_id, projektnummer: pn, mieter: norm(b.mieter) || null,
      code, typ_id: norm(b.typ_id) || null, modus, runde, kwh, foto_ref: foto,
      standort: norm(b.standort) || null,
      notiz: norm(b.notiz) || null,
      ...(erfasst_am ? { erfasst_am } : {}),
    }, { onConflict: "local_id" });
    if (error) throw new Error(error.message);

    const diff = start ? +(kwh - Number(start.kwh)).toFixed(2) : null;

    return json({
      ok: true, local_id, differenz: diff, foto_ok: !!foto,
      warnung: diff != null && diff < 0
        ? "Differenz negativ — Zähler übergelaufen oder vertippt." : null,
    });
  } catch (e) {
    return json({ fehler: String(e?.message ?? e) }, 500);
  }
});
