const express = require('express');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

let aktualneMiastoCache = null;
let nazwaAktualnegoMiasta = null;

// Solidny parser CSV odporny na cudzysłowy i znaki nowej linii wewnątrz nazw przystanków
function parseCsvRobust(content) {
  const rows = [];
  let row = [];
  let inQuotes = false;
  let field = '';
  
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    const next = content[i + 1];
    
    if (c === '"') {
      if (inQuotes && next === '"') {
        field += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if ((c === ',' || c === ';') && !inQuotes) {
      row.push(field.trim());
      field = '';
    } else if ((c === '\r' || c === '\n') && !inQuotes) {
      if (c === '\r' && next === '\n') { i++; }
      row.push(field.trim());
      if (row.length > 1 || row[0] !== '') {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }

  if (rows.length === 0) return [];

  const headers = rows[0].map(h => h.replace(/^["']|["']$/g, '').trim());
  const result = [];

  for (let i = 1; i < rows.length; i++) {
    const values = rows[i];
    const obj = {};
    for (let j = 0; j < headers.length; j++) {
      obj[headers[j]] = (values[j] !== undefined ? values[j] : '').replace(/^["']|["']$/g, '').trim();
    }
    result.push(obj);
  }
  return result;
}

function zaladujGTFSDlaMiasta(city) {
  if (nazwaAktualnegoMiasta === city && aktualneMiastoCache) {
    return aktualneMiastoCache;
  }

  const nazwyPlikow = {
    walbrzych: 'gtfs.zip',
    wroclaw: 'wroclaw-gtfs.zip',
    krakow: 'GTFS_KRK.zip'
  };

  const fileName = nazwyPlikow[city];
  if (!fileName) return null;

  let zipPath = path.join(__dirname, fileName);
  if (!fs.existsSync(zipPath)) {
    zipPath = path.join(__dirname, 'Data', city, fileName);
  }

  if (!fs.existsSync(zipPath)) {
    console.warn(`[GTFS] Brak pliku ZIP dla miasta: ${city} (szukano: ${fileName})`);
    return null;
  }

  try {
    console.log(`[GTFS] Ładowanie danych dla: ${city} z pliku ${fileName}...`);
    const zip = new AdmZip(zipPath);
    const zipEntries = zip.getEntries();

    const findEntry = (name) => zipEntries.find(e => e.entryName.toLowerCase().split('/').pop() === name);
    const readCsvFromZip = (csvName) => {
      const entry = findEntry(csvName);
      if (!entry) return [];
      return parseCsvRobust(entry.getData().toString('utf8').replace(/^﻿/, ''));
    };

    const przystanki = readCsvFromZip('stops.txt').map(s => ({
      id: String(s.stop_id),
      nazwa: s.stop_name || 'Przystanek',
      lat: parseFloat(s.stop_lat),
      lng: parseFloat(s.stop_lon)
    })).filter(s => s.id && !isNaN(s.lat) && !isNaN(s.lng));

    const linie = readCsvFromZip('routes.txt').map(r => ({
      id: String(r.route_id),
      numer: r.route_short_name || r.route_long_name || r.route_id
    }));
    const routeMap = new Map(linie.map(l => [l.id, l.numer]));

    const tripMap = new Map();
    readCsvFromZip('trips.txt').forEach(t => {
      if (t.trip_id) {
        tripMap.set(String(t.trip_id), {
          routeId: String(t.route_id),
          linia: routeMap.get(String(t.route_id)) || String(t.route_id),
          serviceId: String(t.service_id),
          kierunek: t.trip_headsign || ''
        });
      }
    });

    const odjazdyPoPrzystanku = new Map();
    const przystankiPoLinii = new Map();

    // stop_times.txt bywa ogromny (Kraków ~99 MB), więc czytamy go linia po linii
    forEachCsvRow(findEntry('stop_times.txt'), (get) => {
      const trip = tripMap.get(get('trip_id'));
      if (!trip) return;
      const stopId = get('stop_id');
      if (!przystankiPoLinii.has(trip.routeId)) przystankiPoLinii.set(trip.routeId, new Set());
      przystankiPoLinii.get(trip.routeId).add(stopId);

      if (get('pickup_type') === '1') return; // bez wsiadania (np. koniec trasy)
      const czas = get('departure_time') || get('arrival_time');
      if (!czas) return;
      const [h, m] = czas.split(':');
      const godzina = String(Number(h) % 24).padStart(2, '0') + ':' + m;
      if (!odjazdyPoPrzystanku.has(stopId)) odjazdyPoPrzystanku.set(stopId, []);
      odjazdyPoPrzystanku.get(stopId).push({ trip, godzina });
    });

    aktualneMiastoCache = {
      przystanki,
      linie,
      tripMap,
      odjazdyPoPrzystanku,
      przystankiPoLinii,
      calendar: readCsvFromZip('calendar.txt'),
      calendarDates: readCsvFromZip('calendar_dates.txt')
    };
    nazwaAktualnegoMiasta = city;

    console.log(`[GTFS] Załadowano pomyślnie ${city}: ${przystanki.length} przystanków, ${linie.length} linii.`);
    return aktualneMiastoCache;
  } catch (err) {
    console.error(`[GTFS] Błąd krytyczny przy ładowaniu ${city}:`, err);
    return null;
  }
}

function podzielLinie(line) {
  if (!line.includes('"')) return line.split(',');
  const pola = [];
  let pole = '', cudzyslow = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (cudzyslow && line[i + 1] === '"') { pole += '"'; i++; }
      else cudzyslow = !cudzyslow;
    } else if (c === ',' && !cudzyslow) { pola.push(pole); pole = ''; }
    else pole += c;
  }
  pola.push(pole);
  return pola;
}

function forEachCsvRow(entry, callback) {
  if (!entry) return;
  const tekst = entry.getData().toString('utf8').replace(/^﻿/, '');
  let kolumny = null, pola = null, start = 0;
  const get = (nazwa) => (pola[kolumny.get(nazwa)] || '').trim();
  while (start < tekst.length) {
    let koniec = tekst.indexOf('\n', start);
    if (koniec === -1) koniec = tekst.length;
    const line = tekst.slice(start, koniec).replace(/\r$/, '');
    start = koniec + 1;
    if (!line) continue;
    pola = podzielLinie(line);
    if (!kolumny) kolumny = new Map(pola.map((n, i) => [n.trim(), i]));
    else callback(get);
  }
}

// Najbliższa data (od dziś, czas polski) pasująca do wybranego typu dnia
function dataDlaTypu(typ) {
  const dzis = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw' }).format(new Date());
  const data = new Date(dzis + 'T12:00:00Z');
  const pasuje = d => typ === 'sobota' ? d === 6 : typ === 'niedziela' ? d === 0 : d >= 1 && d <= 5;
  while (!pasuje(data.getUTCDay())) data.setUTCDate(data.getUTCDate() + 1);
  return data;
}

// Kursy aktywne danego dnia: calendar.txt + wyjątki z calendar_dates.txt
function aktywneSerwisy(dane, data) {
  const ymd = data.toISOString().slice(0, 10).replace(/-/g, '');
  const dzien = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][data.getUTCDay()];
  const aktywne = new Set(dane.calendar
    .filter(c => c[dzien] === '1' && c.start_date <= ymd && ymd <= c.end_date)
    .map(c => c.service_id));
  dane.calendarDates.filter(c => c.date === ymd).forEach(c => {
    if (c.exception_type === '1') aktywne.add(c.service_id);
    else aktywne.delete(c.service_id);
  });
  return aktywne;
}

app.get('/api/przystanki', (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dane = zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json([]);
  res.json(dane.przystanki);
});

app.get('/api/linie', (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dane = zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json([]);
  res.json(dane.linie);
});

app.get('/api/linia/:routeId', (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dane = zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json({ przystankiDlaLinii: [] });

  // ta sama linia może mieć kilka route_id (np. różne wersje rozkładu)
  const wybrana = dane.linie.find(l => l.id === String(req.params.routeId));
  const set = new Set();
  dane.linie
    .filter(l => wybrana && l.numer === wybrana.numer)
    .forEach(l => (dane.przystankiPoLinii.get(l.id) || []).forEach(id => set.add(id)));
  res.json({ przystankiDlaLinii: Array.from(set) });
});

app.get('/api/odjazdy/:stopId', (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dateType = req.query.date || 'roboczy';
  const dane = zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json([]);

  const aktywne = aktywneSerwisy(dane, dataDlaTypu(dateType));
  const wynik = (dane.odjazdyPoPrzystanku.get(String(req.params.stopId)) || [])
    .filter(o => aktywne.has(o.trip.serviceId))
    .map(o => ({ linia: o.trip.linia, kierunek: o.trip.kierunek, godzina: o.godzina }));

  const unikalne = [];
  const widziane = new Set();
  wynik.forEach(o => {
    const klucz = `${o.linia}|${o.godzina}|${o.kierunek}`;
    if (!widziane.has(klucz)) {
      widziane.add(klucz);
      unikalne.push({ linia: o.linia, kierunek: o.kierunek, godzina: o.godzina });
    }
  });

  unikalne.sort((a, b) => a.godzina.localeCompare(b.godzina));
  res.json(unikalne);
});

// Minimalny dekoder GTFS-Realtime (protobuf), bez dodatkowych bibliotek
function polaProto(buf) {
  const pola = {};
  let i = 0;
  const varint = () => {
    let w = 0n, shift = 0n, b;
    do { b = buf[i++]; w |= BigInt(b & 0x7f) << shift; shift += 7n; } while (b & 0x80);
    return Number(BigInt.asIntN(64, w));
  };
  while (i < buf.length) {
    const klucz = varint();
    const nr = Math.floor(klucz / 8), typ = klucz & 7;
    let v;
    if (typ === 0) v = varint();
    else if (typ === 1) { v = buf.subarray(i, i + 8); i += 8; }
    else if (typ === 2) { const n = varint(); v = buf.subarray(i, i + n); i += n; }
    else if (typ === 5) { v = buf.subarray(i, i + 4); i += 4; }
    else throw new Error('Nieznany typ pola protobuf: ' + typ);
    (pola[nr] = pola[nr] || []).push(v);
  }
  return pola;
}

function dekodujPojazdy(buffer) {
  return (polaProto(buffer)[2] || []).map(surowy => {
    const e = polaProto(surowy);
    if (!e[4]) return null;
    const v = polaProto(e[4][0]);
    if (!v[2]) return null;
    const poz = polaProto(v[2][0]);
    const trip = v[1] ? polaProto(v[1][0]) : {};
    const opis = v[8] ? polaProto(v[8][0]) : {};
    const tekst = (p, n) => p[n] ? p[n][0].toString('utf8') : '';
    return {
      id: tekst(e, 1),
      numer: tekst(opis, 2) || tekst(opis, 1),
      tripId: tekst(trip, 1),
      routeId: tekst(trip, 5),
      lat: poz[1][0].readFloatLE(0),
      lng: poz[2][0].readFloatLE(0)
    };
  }).filter(Boolean);
}

function dekodujTripUpdates(buffer) {
  const tekst = (p, n) => p[n] ? p[n][0].toString('utf8') : '';
  return (polaProto(buffer)[2] || []).map(surowy => {
    const e = polaProto(surowy);
    if (!e[3]) return null;
    const tu = polaProto(e[3][0]);
    const trip = tu[1] ? polaProto(tu[1][0]) : {};
    const stopy = new Map();
    let pierwszeOpoznienie = null;
    (tu[2] || []).forEach(raw => {
      const u = polaProto(raw);
      const zdarzenie = u[2] ? polaProto(u[2][0]) : (u[3] ? polaProto(u[3][0]) : {});
      const stopId = tekst(u, 4);
      const opoznienie = zdarzenie[1] ? zdarzenie[1][0] : null;
      if (pierwszeOpoznienie === null && opoznienie !== null) pierwszeOpoznienie = opoznienie;
      if (stopId) stopy.set(stopId, { czas: zdarzenie[2] ? zdarzenie[2][0] : null, opoznienie });
    });
    return {
      tripId: tekst(trip, 1),
      routeId: tekst(trip, 5),
      opoznienie: tu[5] ? tu[5][0] : pierwszeOpoznienie,
      stopy
    };
  }).filter(Boolean);
}

// MPK autobusy (A), tramwaje (T), Mobilis (M)
const GRUPY_FEEDOW = ['A', 'T', 'M'];
const cacheFeedow = {};

async function pobierzFeed(nazwa, dekoduj) {
  const c = cacheFeedow[nazwa];
  if (c && Date.now() - c.t < 8000) return c.dane;
  const wyniki = await Promise.all(GRUPY_FEEDOW.map(async g => {
    const url = `https://gtfs.ztp.krakow.pl/${nazwa}_${g}.pb`;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return dekoduj(Buffer.from(await response.arrayBuffer()));
    } catch (err) {
      console.warn(`[GTFS-RT] ${url}: ${err.message}`);
      return [];
    }
  }));
  const dane = wyniki.flat();
  cacheFeedow[nazwa] = { t: Date.now(), dane };
  return dane;
}

// Kurs z rozkładu dla trip_id z feedu (pełny identyfikator albo sam numer przed "_")
function znajdzKurs(dane, tripId) {
  if (!dane || !tripId) return null;
  if (!dane.poNumerze) {
    dane.poNumerze = new Map();
    dane.tripMap.forEach((t, id) => dane.poNumerze.set(id.split('_')[0], t));
  }
  return dane.tripMap.get(tripId) || dane.poNumerze.get(String(tripId).split('_')[0]) || null;
}

function numerLinii(dane, p, kurs) {
  if (kurs && kurs.linia) return kurs.linia;
  if (!dane) return '?';
  const l = dane.linie.find(x => x.id === p.routeId || x.id.replace(/\D/g, '') === String(p.routeId).replace(/\D/g, ''));
  return (l && l.numer) || '?';
}

// Godzina HH:MM z rozkładu (czas polski, dzisiejsza data) jako sekundy epoch
function epochPlanowany(hhmm) {
  const dzis = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw' }).format(new Date());
  const zgadniete = Date.parse(dzis + 'T' + hhmm + ':00Z');
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Warsaw', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(new Date(zgadniete)).reduce((o, p) => (o[p.type] = Number(p.value), o), {});
  const przesuniecie = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second) - zgadniete;
  return Math.round((zgadniete - przesuniecie) / 1000);
}

app.get('/api/pojazdy', async (req, res) => {
  const city = req.query.city || 'krakow';
  if (city !== 'krakow') return res.json([]);

  const [pozycje, aktualizacje] = await Promise.all([
    pobierzFeed('VehiclePositions', dekodujPojazdy),
    pobierzFeed('TripUpdates', dekodujTripUpdates)
  ]);
  const dane = zaladujGTFSDlaMiasta('krakow');

  // ?debug=1 pokazuje surowe identyfikatory z feedów (do diagnozy dopasowania)
  if (req.query.debug) {
    return res.json({
      pojazdy: pozycje.length, probkaPojazdow: pozycje.slice(0, 3),
      aktualizacje: aktualizacje.length,
      probkaAktualizacji: aktualizacje.slice(0, 2).map(t => ({ ...t, stopy: Array.from(t.stopy).slice(0, 3) }))
    });
  }

  const opoznieniaKursow = new Map(aktualizacje.map(t => [t.tripId, t.opoznienie]));
  res.json(pozycje.map(p => {
    const kurs = znajdzKurs(dane, p.tripId);
    const opoznienie = opoznieniaKursow.has(p.tripId) ? opoznieniaKursow.get(p.tripId) : null;
    return { id: p.id, numer: p.numer, linia: numerLinii(dane, p, kurs), kierunek: kurs ? kurs.kierunek : '', opoznienie, lat: p.lat, lng: p.lng };
  }));
});

// Pojazdy, które dojadą na przystanek w ciągu 5 minut (z opóźnieniem lub przyspieszeniem)
app.get('/api/nadjezdzajace/:stopId', async (req, res) => {
  if ((req.query.city || 'krakow') !== 'krakow') return res.json([]);
  const stopId = String(req.params.stopId);

  const [pozycje, aktualizacje] = await Promise.all([
    pobierzFeed('VehiclePositions', dekodujPojazdy),
    pobierzFeed('TripUpdates', dekodujTripUpdates)
  ]);
  const dane = zaladujGTFSDlaMiasta('krakow');
  const poKursie = new Map(pozycje.map(p => [p.tripId, p]));
  const odjazdy = dane ? (dane.odjazdyPoPrzystanku.get(stopId) || []) : [];
  const teraz = Math.floor(Date.now() / 1000);
  const wynik = [];

  aktualizacje.forEach(t => {
    const s = t.stopy.get(stopId);
    if (!s) return;
    const kurs = znajdzKurs(dane, t.tripId);
    const wpis = kurs && odjazdy.find(o => o.trip === kurs);
    const planowany = wpis ? epochPlanowany(wpis.godzina) : null;

    let czas = s.czas;
    if (!czas && planowany !== null && s.opoznienie !== null) czas = planowany + s.opoznienie;
    if (!czas) return;
    const za = czas - teraz;
    if (za < -30 || za > 300) return;

    let opoznienie = s.opoznienie !== null ? s.opoznienie : (planowany !== null ? czas - planowany : t.opoznienie);
    const p = poKursie.get(t.tripId);
    wynik.push({
      linia: numerLinii(dane, t, kurs),
      kierunek: kurs ? kurs.kierunek : '',
      numer: p ? p.numer : '',
      id: p ? p.id : '',
      za: Math.max(0, Math.round(za / 60)),
      opoznienie,
      lat: p ? p.lat : null,
      lng: p ? p.lng : null
    });
  });

  wynik.sort((a, b) => a.za - b.za);
  res.json(wynik);
});

app.listen(PORT, () => {
  console.log(`Serwer WhereBus działa poprawnie na porcie ${PORT}`);
});


    
