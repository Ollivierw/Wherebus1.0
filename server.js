const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');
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

// Duże rozkłady (np. Warszawa) nie muszą leżeć w repozytorium: gdy w repo nie ma pliku ZIP miasta,
// a znamy jego adres, serwer pobiera go sam i odświeża raz na dobę.
// Adresy można nadpisać zmiennymi środowiskowymi (np. GZM_ZIP_URL dla Metropolii GZM).
const ZRODLA_ZIP = {
  warszawa: process.env.WARSZAWA_ZIP_URL || 'https://mkuran.pl/gtfs/warsaw.zip',
  // Wałbrzych: MZK i ŚKA z Otwartych Danych Transportowych, łączone w jeden rozkład i odświeżane co dobę
  // (inne adresy: WALBRZYCH_ZIP_URLS="adres1,adres2")
  walbrzych: process.env.WALBRZYCH_ZIP_URLS
    ? process.env.WALBRZYCH_ZIP_URLS.split(',').map(x => x.trim()).filter(Boolean)
    : ['https://api.odt.org.pl/feed/19/MUZK.zip', 'https://api.odt.org.pl/feed/20/SKA.zip'],
  szczecin: process.env.SZCZECIN_ZIP_URL || 'https://www.zditm.szczecin.pl/storage/gtfs/gtfs.zip',
  kielce: process.env.KIELCE_ZIP_URL || 'https://mkuran.pl/gtfs/kielce.zip',
  ...(process.env.GZM_ZIP_URL ? { gzm: process.env.GZM_ZIP_URL } : {}),
  // Zbiorczy rozkład pociągów w Polsce (Polregio, PKP IC, KŚ, KD i inni) — mkuran.pl, dane PKP PLK, CC BY 4.0
  koleje: process.env.KOLEJE_ZIP_URL || 'https://mkuran.pl/gtfs/polish_trains.zip',
  // KD udostępniają rozkład po zalogowaniu (dane testowe są na https://kolejedolnoslaskie.pl/rozklady-gtfs/).
  // Login i hasło ustaw zmiennymi KD_ZIP_LOGIN i KD_ZIP_HASLO - nie wpisujemy ich w kodzie.
  kd: process.env.KD_ZIP_URL || 'https://kd.kiedyprzyjedzie.pl/gtfs/kd_sample/google_transit.zip'
};
const bledyPobierania = {};

// Nagłówek logowania dla źródła ZIP: z adresu (user:haslo@host) albo ze zmiennych <MIASTO>_ZIP_LOGIN / _HASLO
function adresINaglowki(city, url) {
  const u = new URL(url);
  let login = decodeURIComponent(u.username), haslo = decodeURIComponent(u.password);
  u.username = ''; u.password = '';
  if (!login) { login = process.env[`${city.toUpperCase()}_ZIP_LOGIN`] || ''; haslo = process.env[`${city.toUpperCase()}_ZIP_HASLO`] || ''; }
  const naglowki = login ? { Authorization: 'Basic ' + Buffer.from(`${login}:${haslo}`).toString('base64') } : {};
  naglowki['User-Agent'] = 'WhereBus/1.0 (rozklady jazdy; github.com/Ollivierw/Wherebus1.0)';
  return { adres: u.toString(), naglowki };
}
const KATALOG_CACHE = process.env.GTFS_CACHE_DIR || path.join(os.tmpdir(), 'wherebus-gtfs');
const ODSWIEZANIE_ZIP_MS = 24 * 3600 * 1000;
const pobieranieZip = new Map();
const ostatniaProbaNieudana = {};

function sciezkaCache(city) { return path.join(KATALOG_CACHE, `${city}.zip`); }

function plikZRepo(city, fileName) {
  const kandydaci = [path.join(__dirname, fileName), path.join(__dirname, 'Data', city, fileName)];
  return kandydaci.find(p => fs.existsSync(p)) || null;
}

// Miasta, w których świeżo pobrany rozkład ma pierwszeństwo przed plikiem z repozytorium
// (plik z repo zostaje kopią zapasową, gdy pobieranie się nie uda)
const AUTO_AKTUALIZACJA = new Set(['walbrzych']);

const PLIKI_DO_LACZENIA = {
  'routes.txt': ['route_id'],
  'trips.txt': ['route_id', 'service_id', 'trip_id'],
  'stops.txt': ['stop_id', 'parent_station'],
  'stop_times.txt': ['trip_id', 'stop_id'],
  'calendar.txt': ['service_id'],
  'calendar_dates.txt': ['service_id']
};
const csvPole = v => /[",\r\n]/.test(v) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v);

// Skleja kilka rozkładów GTFS w jeden. Pierwszy zachowuje swoje identyfikatory (ulubione użytkowników),
// kolejne dostają prefiks, żeby numery linii/kursów/przystanków się nie zderzały.
function zlaczZipy(sciezki, wyjscie) {
  const zipy = sciezki.map(p => new AdmZip(p));
  const wynik = new AdmZip();
  const czytaj = (zip, nazwa) => {
    const e = zip.getEntries().find(x => path.basename(x.entryName) === nazwa);
    return e ? parseCsvRobust(e.getData().toString('utf8').replace(/^\uFEFF/, '')) : [];
  };
  const pierwszy = zipy[0].getEntries().find(x => path.basename(x.entryName) === 'agency.txt');
  if (pierwszy) wynik.addFile('agency.txt', pierwszy.getData());
  Object.entries(PLIKI_DO_LACZENIA).forEach(([nazwa, kolumny]) => {
    const naglowki = [];
    const wiersze = [];
    zipy.forEach((zip, i) => {
      const prefiks = i === 0 ? '' : `f${i}_`;
      czytaj(zip, nazwa).forEach(r => {
        Object.keys(r).forEach(k => { if (!naglowki.includes(k)) naglowki.push(k); });
        if (prefiks) kolumny.forEach(k => { if (r[k]) r[k] = prefiks + r[k]; });
        wiersze.push(r);
      });
    });
    if (!wiersze.length) return;
    const tekst = [naglowki.join(','), ...wiersze.map(r => naglowki.map(k => csvPole(r[k] === undefined ? '' : r[k])).join(','))].join('\n');
    wynik.addFile(nazwa, Buffer.from(tekst, 'utf8'));
  });
  wynik.writeZip(wyjscie);
}

async function pobierzDoPliku(city, url, cel) {
  const { adres, naglowki } = adresINaglowki(city, url);
  const response = await fetch(adres, { headers: naglowki, signal: AbortSignal.timeout(180000) });
  if (response.status === 401 || response.status === 403) {
    throw new Error(`HTTP ${response.status} - źródło wymaga logowania (ustaw ${city.toUpperCase()}_ZIP_LOGIN i ${city.toUpperCase()}_ZIP_HASLO)`);
  }
  if (!response.ok) throw new Error('HTTP ' + response.status);
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(cel));
}

async function zapewnijZip(city, wymus = false) {
  const zrodlo = ZRODLA_ZIP[city];
  const adresy = Array.isArray(zrodlo) ? zrodlo : (zrodlo ? [zrodlo] : []);
  const nazwa = NAZWY_PLIKOW[city];
  if (!adresy.length) return;
  if (nazwa && plikZRepo(city, nazwa) && !AUTO_AKTUALIZACJA.has(city)) return;
  const cel = sciezkaCache(city);
  const swiezy = fs.existsSync(cel) && Date.now() - fs.statSync(cel).mtimeMs < ODSWIEZANIE_ZIP_MS;
  if (!wymus && swiezy) return;
  if (!wymus && ostatniaProbaNieudana[city] && Date.now() - ostatniaProbaNieudana[city] < 3600 * 1000) return;
  if (pobieranieZip.has(city)) return pobieranieZip.get(city);

  const zadanie = (async () => {
    try {
      fs.mkdirSync(KATALOG_CACHE, { recursive: true });
      const czesci = [];
      for (let i = 0; i < adresy.length; i++) {
        console.log(`[GTFS] Pobieram rozkład dla ${city}: ${adresy[i]}`);
        const tmp = cel + (adresy.length > 1 ? `.${i}.tmp` : '.tmp');
        await pobierzDoPliku(city, adresy[i], tmp);
        czesci.push(tmp);
      }
      if (czesci.length === 1) fs.renameSync(czesci[0], cel);
      else {
        zlaczZipy(czesci, cel + '.tmp');
        fs.renameSync(cel + '.tmp', cel);
        czesci.forEach(p => fs.rmSync(p, { force: true }));
      }
      delete bledyPobierania[city];
      delete bledyMiast[city];
      if (nazwaAktualnegoMiasta === city) { aktualneMiastoCache = null; nazwaAktualnegoMiasta = null; }
      console.log(`[GTFS] Pobrano ${city} (${Math.round(fs.statSync(cel).size / 1048576)} MB).`);
    } catch (err) {
      bledyPobierania[city] = err.message;
      // nieudane pobranie: odczekaj godzinę zamiast ponawiać przy każdym zapytaniu, gdy mamy plik z repo
      if (AUTO_AKTUALIZACJA.has(city)) ostatniaProbaNieudana[city] = Date.now();
      console.warn(`[GTFS] Nie pobrano ${city}: ${err.message}` + (fs.existsSync(cel) ? ' (używam starszej kopii)' : ''));
    } finally {
      pobieranieZip.delete(city);
    }
  })();
  pobieranieZip.set(city, zadanie);
  return zadanie;
}

// Zanim zapytanie do /api trafi do obsługi, upewniamy się, że rozkład miasta jest na dysku
app.use('/api', async (req, res, next) => {
  try { await zapewnijZip(req.query.city || 'walbrzych', req.path === '/status' && req.query.odswiez === '1'); } catch (e) { console.warn('[GTFS]', e.message); }
  next();
});

const NAZWY_PLIKOW = {
  walbrzych: 'gtfs.zip',
  wroclaw: 'wroclaw-gtfs.zip',
  krakow: 'GTFS_KRK.zip',
  gzm: 'gzm-gtfs.zip',
  warszawa: 'warszawa-gtfs.zip',
  szczecin: 'szczecin-gtfs.zip',
  kielce: 'kielce-gtfs.zip',
  kd: 'kd-gtfs.zip',
  koleje: 'koleje-gtfs.zip'
};

// Ostatni błąd wczytywania per miasto (pokazywany w /api/status i w aplikacji)
// Miasta z wyszukiwarką połączeń „skąd - dokąd” (trzyma w pamięci kolejność przystanków każdego kursu,
// więc tylko dla mniejszych sieci, np. kolei). Dodatkowe miasta: zmienna PLANER_MIASTA="kd,gzm".
const MIASTA_Z_PLANEREM = new Set(['kd', 'koleje', ...String(process.env.PLANER_MIASTA || '').split(',').map(x => x.trim()).filter(Boolean)]);
const bledyMiast = {};
const ladowanieMiast = new Map();

// Odczyt wpisu ZIP jako strumienia (bez ładowania całego, rozpakowanego pliku do pamięci).
// Własny odczyt spisu ZIP, bo stop_times.txt dla dużych miast ma setki MB.
function otworzWpisZip(zipPath, nazwaPliku) {
  const fd = fs.openSync(zipPath, 'r');
  try {
    const rozmiar = fs.fstatSync(fd).size;
    const ogon = Buffer.alloc(Math.min(rozmiar, 65557));
    fs.readSync(fd, ogon, 0, ogon.length, rozmiar - ogon.length);
    let e = ogon.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (e < 0) throw new Error('Uszkodzony plik ZIP (brak spisu treści)');
    let liczba = ogon.readUInt16LE(e + 10);
    let spisRozmiar = ogon.readUInt32LE(e + 12);
    let spisOffset = ogon.readUInt32LE(e + 16);
    if (liczba === 0xffff || spisOffset === 0xffffffff) throw new Error('ZIP64 nieobsługiwany w trybie strumieniowym');
    const spis = Buffer.alloc(spisRozmiar);
    fs.readSync(fd, spis, 0, spisRozmiar, spisOffset);
    let p = 0;
    while (p + 46 <= spis.length && spis.readUInt32LE(p) === 0x02014b50) {
      const metoda = spis.readUInt16LE(p + 10);
      const skompresowany = spis.readUInt32LE(p + 20);
      const dlNazwy = spis.readUInt16LE(p + 28), dlExtra = spis.readUInt16LE(p + 30), dlKomentarz = spis.readUInt16LE(p + 32);
      const offsetLokalny = spis.readUInt32LE(p + 42);
      const nazwa = spis.toString('utf8', p + 46, p + 46 + dlNazwy);
      if (nazwa.toLowerCase().split('/').pop() === nazwaPliku) {
        const lh = Buffer.alloc(30);
        fs.readSync(fd, lh, 0, 30, offsetLokalny);
        if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error('Uszkodzony nagłówek pliku w ZIP');
        const start = offsetLokalny + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
        const surowy = fs.createReadStream(zipPath, { start, end: start + skompresowany - 1 });
        return metoda === 8 ? surowy.pipe(zlib.createInflateRaw()) : surowy;
      }
      p += 46 + dlNazwy + dlExtra + dlKomentarz;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

async function forEachCsvRowStream(strumien, callback) {
  if (!strumien) return;
  const dekoder = new StringDecoder('utf8');
  let reszta = '', kolumny = null, pola = null, pierwszy = true;
  const get = (nazwa) => (pola[kolumny.get(nazwa)] || '').trim();
  const linia = (tekst) => {
    if (!tekst) return;
    pola = podzielLinie(tekst);
    if (!kolumny) kolumny = new Map(pola.map((n, i) => [n.trim(), i]));
    else callback(get);
  };
  for await (const chunk of strumien) {
    let tekst = reszta + dekoder.write(chunk);
    if (pierwszy) { tekst = tekst.replace(/^\uFEFF/, ''); pierwszy = false; }
    let start = 0, koniec;
    while ((koniec = tekst.indexOf('\n', start)) !== -1) {
      linia(tekst.slice(start, koniec).replace(/\r$/, ''));
      start = koniec + 1;
    }
    reszta = tekst.slice(start);
  }
  linia((reszta + dekoder.end()).replace(/\r$/, ''));
}

// Wczytanie rozkładu miasta (asynchroniczne, jedno wczytywanie naraz per miasto)
function zaladujGTFSDlaMiasta(city) {
  if (nazwaAktualnegoMiasta === city && aktualneMiastoCache) return Promise.resolve(aktualneMiastoCache);
  if (ladowanieMiast.has(city)) return ladowanieMiast.get(city);
  const zadanie = zaladujGTFSDlaMiastaSync(city)
    .catch(err => { bledyMiast[city] = String(err && err.message || err); console.error(`[GTFS] Błąd krytyczny przy ładowaniu ${city}:`, err); return null; })
    .finally(() => ladowanieMiast.delete(city));
  ladowanieMiast.set(city, zadanie);
  return zadanie;
}

async function zaladujGTFSDlaMiastaSync(city) {
  if (nazwaAktualnegoMiasta === city && aktualneMiastoCache) {
    return aktualneMiastoCache;
  }

  const fileName = NAZWY_PLIKOW[city];
  if (!fileName) return null;

  let zipPath = plikZRepo(city, fileName);
  if (fs.existsSync(sciezkaCache(city)) && (!zipPath || AUTO_AKTUALIZACJA.has(city))) zipPath = sciezkaCache(city);

  if (!zipPath) {
    bledyMiast[city] = ZRODLA_ZIP[city]
      ? `Rozkład nie został pobrany: ${bledyPobierania[city] || 'sprawdź logi serwera'}`
      : `Brak pliku ${fileName} w repozytorium`;
    console.warn(`[GTFS] Brak pliku ZIP dla miasta: ${city} (szukano: ${fileName})`);
    return null;
  }

  {
    console.log(`[GTFS] Ładowanie danych dla: ${city} z pliku ${fileName}...`);
    const zip = new AdmZip(zipPath);
    const zipEntries = zip.getEntries();

    const findEntry = (name) => zipEntries.find(e => e.entryName.toLowerCase().split('/').pop() === name);
    const readCsvFromZip = (csvName) => {
      const entry = findEntry(csvName);
      if (!entry) return [];
      return parseCsvRobust(entry.getData().toString('utf8').replace(/^﻿/, ''));
    };

    const surowePrzystanki = readCsvFromZip('stops.txt');
    // Stacje nadrzędne (location_type=1), które mają perony/słupki, są duplikatem — odjazdy są na potomnych.
    const rodzice = new Set(surowePrzystanki.map(s => s.parent_station).filter(Boolean).map(String));
    const przystanki = surowePrzystanki
      .filter(s => !(String(s.location_type) === '1' && rodzice.has(String(s.stop_id))))
      .map(s => ({
        id: String(s.stop_id),
        nazwa: s.stop_name || 'Przystanek',
        lat: parseFloat(s.stop_lat),
        lng: parseFloat(s.stop_lon)
      })).filter(s => s.id && !isNaN(s.lat) && !isNaN(s.lng));

    const suroweTrasy = readCsvFromZip('routes.txt');
    const linie = suroweTrasy.map(r => ({
      id: String(r.route_id),
      numer: r.route_short_name || r.route_long_name || r.route_id
    }));
    const routeMap = new Map(linie.map(l => [l.id, l.numer]));
    // przewoźnik i pełna nazwa trasy (np. "Sprinter") — do filtrowania w wyszukiwarce połączeń
    const agencje = new Map(readCsvFromZip('agency.txt').map(g => [String(g.agency_id || ''), g.agency_name || '']));
    const opisTras = new Map(suroweTrasy.map(r => [String(r.route_id), {
      przewoznik: agencje.get(String(r.agency_id || '')) || (agencje.size === 1 ? [...agencje.values()][0] : ''),
      nazwa: r.route_long_name || ''
    }]));

    const tripMap = new Map();
    readCsvFromZip('trips.txt').forEach(t => {
      if (t.trip_id) {
        tripMap.set(String(t.trip_id), {
          routeId: String(t.route_id),
          linia: routeMap.get(String(t.route_id)) || String(t.route_id),
          serviceId: String(t.service_id),
          kierunek: t.trip_headsign || '',
          przewoznik: (opisTras.get(String(t.route_id)) || {}).przewoznik || '',
          nazwa: t.trip_short_name || (opisTras.get(String(t.route_id)) || {}).nazwa || ''
        });
      }
    });

    const odjazdyPoPrzystanku = new Map();
    const przystankiPoLinii = new Map();

    // stop_times.txt bywa ogromny (Kraków ~99 MB), więc czytamy go linia po linii
    const godzinyCache = new Map(); // te same napisy HH:MM współdzielone przez miliony wierszy
    const planer = MIASTA_Z_PLANEREM.has(city);
    const przejazdy = planer ? new Map() : null; // tripId -> { trip, stopy: [{ stopId, seq, arr, dep }] }
    const naMinuty = t => { const [h, m] = String(t).split(':'); return Number(h) * 60 + Number(m); };
    await forEachCsvRowStream(otworzWpisZip(zipPath, 'stop_times.txt'), (get) => {
      const trip = tripMap.get(get('trip_id'));
      if (!trip) return;
      const stopId = get('stop_id');
      if (planer) {
        const tid = get('trip_id');
        const dep = get('departure_time') || get('arrival_time'), arr = get('arrival_time') || dep;
        if (dep) {
          if (!przejazdy.has(tid)) przejazdy.set(tid, { trip, stopy: [] });
          przejazdy.get(tid).stopy.push({ stopId, seq: Number(get('stop_sequence')) || 0, arr: naMinuty(arr), dep: naMinuty(dep) });
        }
      }
      if (!przystankiPoLinii.has(trip.routeId)) przystankiPoLinii.set(trip.routeId, new Set());
      przystankiPoLinii.get(trip.routeId).add(stopId);

      if (get('pickup_type') === '1') return; // bez wsiadania (np. koniec trasy)
      const czas = get('departure_time') || get('arrival_time');
      if (!czas) return;
      const [h, m] = czas.split(':');
      const kluczGodziny = h + ':' + m;
      let godzina = godzinyCache.get(kluczGodziny);
      if (!godzina) { godzina = String(Number(h) % 24).padStart(2, '0') + ':' + m; godzinyCache.set(kluczGodziny, godzina); }
      if (!odjazdyPoPrzystanku.has(stopId)) odjazdyPoPrzystanku.set(stopId, []);
      odjazdyPoPrzystanku.get(stopId).push({ trip, godzina });
    });

    if (przejazdy) przejazdy.forEach(k => k.stopy.sort((a, b) => a.seq - b.seq));
    aktualneMiastoCache = {
      przejazdy,
      przystanki,
      linie,
      tripMap,
      odjazdyPoPrzystanku,
      przystankiPoLinii,
      calendar: readCsvFromZip('calendar.txt'),
      calendarDates: readCsvFromZip('calendar_dates.txt')
    };
    nazwaAktualnegoMiasta = city;

    delete bledyMiast[city];
    console.log(`[GTFS] Załadowano pomyślnie ${city}: ${przystanki.length} przystanków, ${linie.length} linii (RAM: ${Math.round(process.memoryUsage().rss / 1048576)} MB).`);
    return aktualneMiastoCache;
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

// Wyszukiwarka połączeń: bezpośrednie kursy i (na życzenie) z jedną przesiadką
const bezOgonkow = t => String(t || '').toLowerCase().replace(/ł/g, 'l').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
const normNazwy = t => String(t || '').trim().toLowerCase().replace(/\s+/g, ' ');
const hhmm = min => String(Math.floor(min / 60) % 24).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');
const MIN_PRZESIADKA = 3;

app.get('/api/polaczenia', async (req, res) => {
  const city = req.query.city || 'kd';
  const dane = await zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json({ blad: bledyMiast[city] || 'Brak rozkładu dla tego miasta', bezposrednie: [], przesiadki: [] });
  if (!dane.przejazdy) return res.json({ blad: 'Wyszukiwarka połączeń nie jest włączona dla tego miasta', bezposrednie: [], przesiadki: [] });

  const nazwaPo = new Map(dane.przystanki.map(p => [p.id, p.nazwa]));
  const idsDla = nazwa => new Set(dane.przystanki.filter(p => normNazwy(p.nazwa) === normNazwy(nazwa) || p.id === String(nazwa)).map(p => p.id));
  const skad = idsDla(req.query.from), dokad = idsDla(req.query.to);
  if (!skad.size || !dokad.size) return res.json({ blad: 'Nie znaleziono wybranej stacji', bezposrednie: [], przesiadki: [] });

  const aktywne = aktywneSerwisy(dane, dataDlaTypu(req.query.date || 'roboczy'));
  // filtr rodzaju/przewoźnika: ?rodzaj=intercity,sprinter (dowolne z fraz w przewoźniku, linii lub nazwie)
  const frazy = String(req.query.rodzaj || '').split(',').map(x => bezOgonkow(x)).filter(Boolean);
  const pasuje = k => !frazy.length || frazy.some(f => bezOgonkow(`${k.trip.przewoznik} ${k.trip.linia} ${k.trip.nazwa}`).includes(f));
  const kursy = [...dane.przejazdy.entries()].filter(([, k]) => aktywne.has(k.trip.serviceId) && pasuje(k)).map(([id, k]) => ({ id, ...k }));
  const odcinek = (k, i, j) => ({
    linia: k.trip.linia, kierunek: k.trip.kierunek, przewoznik: k.trip.przewoznik, nazwa: k.trip.nazwa,
    od: nazwaPo.get(k.stopy[i].stopId) || '', odjazd: hhmm(k.stopy[i].dep), odMin: k.stopy[i].dep,
    do: nazwaPo.get(k.stopy[j].stopId) || '', przyjazd: hhmm(k.stopy[j].arr), doMin: k.stopy[j].arr
  });

  const bezposrednie = [];
  kursy.forEach(k => {
    const i = k.stopy.findIndex(s => skad.has(s.stopId));
    if (i < 0) return;
    const j = k.stopy.findIndex((s, idx) => idx > i && dokad.has(s.stopId));
    if (j < 0) return;
    const o = odcinek(k, i, j);
    bezposrednie.push({ ...o, min: o.doMin - o.odMin, nastepnyDzien: o.doMin >= 1440 });
  });
  bezposrednie.sort((a, b) => a.odMin - b.odMin);

  let przesiadki = [];
  if (req.query.przesiadki === '1') {
    const poStacji = new Map(); // znormalizowana nazwa stacji -> [{ k, idx }]
    kursy.forEach(k => k.stopy.forEach((s, idx) => {
      const n = normNazwy(nazwaPo.get(s.stopId));
      if (!poStacji.has(n)) poStacji.set(n, []);
      poStacji.get(n).push({ k, idx });
    }));
    kursy.forEach(k1 => {
      const i = k1.stopy.findIndex(s => skad.has(s.stopId));
      if (i < 0) return;
      if (k1.stopy.some((s, idx) => idx > i && dokad.has(s.stopId))) return; // jedzie bezpośrednio
      let najlepsze = null;
      for (let x = i + 1; x < k1.stopy.length; x++) {
        const przyj1 = k1.stopy[x].arr;
        for (const { k: k2, idx } of poStacji.get(normNazwy(nazwaPo.get(k1.stopy[x].stopId))) || []) {
          if (k2 === k1 || k2.stopy[idx].dep < przyj1 + MIN_PRZESIADKA) continue;
          const t = k2.stopy.findIndex((s, id2) => id2 > idx && dokad.has(s.stopId));
          if (t < 0) continue;
          const koniec = k2.stopy[t].arr;
          if (!najlepsze || koniec < najlepsze.koniec) najlepsze = { x, k2, idx, t, koniec };
        }
      }
      if (najlepsze) {
        const a = odcinek(k1, i, najlepsze.x), b = odcinek(najlepsze.k2, najlepsze.idx, najlepsze.t);
        przesiadki.push({ odcinki: [a, b], odjazd: a.odjazd, odMin: a.odMin, przyjazd: b.przyjazd, min: b.doMin - a.odMin,
          stacjaPrzesiadki: a.do, czekanie: b.odMin - a.doMin, nastepnyDzien: b.doMin >= 1440 });
      }
    });
    // zostawiamy tylko te, które dojeżdżają wcześniej niż jakakolwiek opcja odjeżdżająca później
    przesiadki.sort((p, q) => q.odMin - p.odMin);
    let najwczesniejszyPrzyjazd = Infinity;
    przesiadki = przesiadki.filter(p => {
      const doMin = p.odMin + p.min;
      if (doMin < najwczesniejszyPrzyjazd) { najwczesniejszyPrzyjazd = doMin; return true; }
      return false;
    }).reverse().slice(0, 15);
  }
  res.json({ bezposrednie, przesiadki });
});

app.get('/api/status', async (req, res) => {
  const city = req.query.city || 'walbrzych';
  const nazwa = NAZWY_PLIKOW[city];
  const repo = nazwa ? plikZRepo(city, nazwa) : null;
  const cache = fs.existsSync(sciezkaCache(city)) ? sciezkaCache(city) : null;
  const plik = (cache && (!repo || AUTO_AKTUALIZACJA.has(city))) ? cache : (repo || cache);
  const dane = await zaladujGTFSDlaMiasta(city);
  res.json({
    miasto: city,
    znaneMiasto: !!nazwa,
    plik: plik ? path.basename(plik) : null,
    rozmiarMB: plik ? Math.round(fs.statSync(plik).size / 1048576) : null,
    zrodloZip: ZRODLA_ZIP[city] || null,
    dataPliku: plik ? fs.statSync(plik).mtime.toISOString() : null,
    autoAktualizacja: AUTO_AKTUALIZACJA.has(city),
    bladPobierania: bledyPobierania[city] || null,
    zaladowane: !!dane,
    przystanki: dane ? dane.przystanki.length : 0,
    linie: dane ? dane.linie.length : 0,
    blad: bledyMiast[city] || null,
    ramMB: Math.round(process.memoryUsage().rss / 1048576)
  });
});

app.get('/api/przystanki', async (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dane = await zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json([]);
  if (!MIASTA_Z_PLANEREM.has(city)) return res.json(dane.przystanki);
  // Stacje kolejowe: perony o tej samej nazwie scalamy w jedną pozycję (id oddzielone przecinkami)
  const grupy = new Map();
  dane.przystanki.forEach(p => {
    const g = grupy.get(p.nazwa) || { ids: [], lat: 0, lng: 0 };
    g.ids.push(p.id); g.lat += p.lat; g.lng += p.lng;
    grupy.set(p.nazwa, g);
  });
  res.json([...grupy].map(([nazwa, g]) => ({ id: g.ids.join(','), nazwa, lat: g.lat / g.ids.length, lng: g.lng / g.ids.length })));
});

app.get('/api/linie', async (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dane = await zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json([]);
  res.json(dane.linie);
});

app.get('/api/linia/:routeId', async (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dane = await zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json({ przystankiDlaLinii: [] });

  // ta sama linia może mieć kilka route_id (np. różne wersje rozkładu)
  const wybrana = dane.linie.find(l => l.id === String(req.params.routeId));
  const set = new Set();
  dane.linie
    .filter(l => wybrana && l.numer === wybrana.numer)
    .forEach(l => (dane.przystankiPoLinii.get(l.id) || []).forEach(id => set.add(id)));
  res.json({ przystankiDlaLinii: Array.from(set) });
});

app.get('/api/odjazdy/:stopId', async (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dateType = req.query.date || 'roboczy';
  const dane = await zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json([]);

  const aktywne = aktywneSerwisy(dane, dataDlaTypu(dateType));
  const wynik = String(req.params.stopId).split(',').flatMap(id => dane.odjazdyPoPrzystanku.get(id) || [])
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

// Diagnostyka: rozbija dowolną wiadomość protobuf na drzewo (napisy, floaty, zagnieżdżone pola)
function opisBajtow(b, glebokosc) {
  if (!b.length) return '';
  const t = b.toString('utf8');
  if (!t.includes('\ufffd') && /^[\x20-\x7e\u00a0-\uffff]+$/.test(t)) return t;
  if (b.length === 4) return { float: b.readFloatLE(0) };
  if (glebokosc < 4) { const n = drzewoProto(b, glebokosc + 1); if (n) return n; }
  return 'hex:' + b.toString('hex').slice(0, 32);
}
function drzewoProto(buf, glebokosc = 0) {
  try {
    const pola = polaProto(buf), wynik = {};
    if (!Object.keys(pola).length) return null;
    for (const [nr, wartosci] of Object.entries(pola)) {
      wynik[nr] = wartosci.map(v => typeof v === 'number' ? v : opisBajtow(v, glebokosc));
    }
    return wynik;
  } catch (e) { return null; }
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

// Źródła GTFS-Realtime per miasto. 'pozycje' = VehiclePositions, 'aktualizacje' = TripUpdates.
// Kraków: osobne feedy dla MPK autobusy (A), tramwaje (T) i Mobilis (M).
// GZM: jeden feed na rodzaj danych. Adres bazowy można zmienić zmienną GZM_RT_BASE
// (np. stary: http://gtfsrt.metropoliagzm.pl:1111/gtfsrt/gzm).
const GZM_RT_BASE = (process.env.GZM_RT_BASE || 'https://gtfsrt.transportgzm.pl:5443/gtfsrt/gzm').replace(/\/+$/, '');
const ZRODLA_RT = {
  krakow: {
    pozycje: ['A', 'T', 'M'].map(g => `https://gtfs.ztp.krakow.pl/VehiclePositions_${g}.pb`),
    aktualizacje: ['A', 'T', 'M'].map(g => `https://gtfs.ztp.krakow.pl/TripUpdates_${g}.pb`)
  },
  gzm: {
    pozycje: [`${GZM_RT_BASE}/vehiclePositions`],
    aktualizacje: [`${GZM_RT_BASE}/tripUpdates`]
  },
  // Koleje Dolnośląskie: jeden plik z pozycjami i opóźnieniami (kopia Otwartych Danych Transportowych, ok. 15 s)
  kd: {
    pozycje: [process.env.KD_RT_URL || 'https://api.odt.org.pl/feed/rt/4/trip_update/'],
    aktualizacje: [process.env.KD_RT_URL || 'https://api.odt.org.pl/feed/rt/4/trip_update/']
  },
  // Warszawa: tylko pozycje pojazdów (bez opóźnień), feed prowadzi mkuran.pl na danych m.st. Warszawy
  // Szczecin (ZDiTM): pozycje i opóźnienia, ok. 10 s, bez klucza
  szczecin: {
    pozycje: ['https://www.zditm.szczecin.pl/storage/gtfs/gtfs-rt-vehicles.pb'],
    aktualizacje: ['https://www.zditm.szczecin.pl/storage/gtfs/gtfs-rt-trips.pb']
  },
  warszawa: {
    pozycje: [process.env.WARSZAWA_RT_POZYCJE || 'https://mkuran.pl/gtfs/warsaw/vehicles.pb'],
    aktualizacje: []
  }
};
const cacheFeedow = {};

const cacheSurowychFeedow = new Map(); // url -> { t, bufor, obietnica }

// Jeden adres może zawierać kilka rodzajów danych (np. KD: pozycje i opóźnienia w jednym pliku),
// więc pobieramy go raz na 8 s, a dekodujemy osobno dla każdego rodzaju.
async function pobierzSurowyFeed(url) {
  const c = cacheSurowychFeedow.get(url);
  if (c && (c.obietnica || Date.now() - c.t < 8000)) return c.obietnica ? c.obietnica : c.bufor;
  const obietnica = (async () => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return Buffer.from(await response.arrayBuffer());
    } catch (err) {
      console.warn(`[GTFS-RT] ${url}: ${err.message}`);
      return null;
    }
  })();
  cacheSurowychFeedow.set(url, { t: Date.now(), bufor: null, obietnica });
  const bufor = await obietnica;
  cacheSurowychFeedow.set(url, { t: Date.now(), bufor, obietnica: null });
  return bufor;
}

async function pobierzFeed(city, rodzaj, dekoduj) {
  const adresy = (ZRODLA_RT[city] && ZRODLA_RT[city][rodzaj]) || [];
  const wyniki = await Promise.all(adresy.map(async url => {
    const bufor = await pobierzSurowyFeed(url);
    if (!bufor) return [];
    try { return dekoduj(bufor); } catch (err) { console.warn(`[GTFS-RT] dekodowanie ${url}: ${err.message}`); return []; }
  }));
  return wyniki.flat();
}

// Kurs z rozkładu z repozytorium (tylko dokładne trip_id)
function znajdzKurs(dane, tripId) {
  return dane && tripId ? (dane.tripMap.get(tripId) || null) : null;
}

// Oficjalny rozkład ZTP z tego samego źródła co feedy na żywo: identyfikatory kursów,
// linii i przystanków w plikach z repozytorium są inne, więc dopasowujemy po tym rozkładzie.
const OFICJALNE_ZIPY = ['A', 'T', 'M'].map(g => `https://gtfs.ztp.krakow.pl/GTFS_KRK_${g}.zip`);
let oficjalne = null;
let oficjalneCzas = 0;
let oficjalneLadowanie = null;

function zaladujOficjalne() {
  if (oficjalne && Date.now() - oficjalneCzas < 6 * 3600 * 1000) return Promise.resolve(oficjalne);
  if (oficjalneLadowanie) return oficjalneLadowanie;
  oficjalneLadowanie = (async () => {
    const wynik = { trasy: new Map(), kursy: new Map(), przystanki: [] };
    await Promise.all(OFICJALNE_ZIPY.map(async url => {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(40000) });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const wpisy = new AdmZip(Buffer.from(await response.arrayBuffer())).getEntries();
        const csv = nazwa => {
          const e = wpisy.find(x => x.entryName.toLowerCase().split('/').pop() === nazwa);
          return e ? parseCsvRobust(e.getData().toString('utf8').replace(/^﻿/, '')) : [];
        };
        csv('routes.txt').forEach(r => wynik.trasy.set(String(r.route_id), r.route_short_name || r.route_long_name || String(r.route_id)));
        csv('trips.txt').forEach(t => wynik.kursy.set(String(t.trip_id), { routeId: String(t.route_id), kierunek: t.trip_headsign || '' }));
        csv('stops.txt').forEach(p => {
          const lat = parseFloat(p.stop_lat), lng = parseFloat(p.stop_lon);
          if (p.stop_id && !isNaN(lat) && !isNaN(lng)) wynik.przystanki.push({ id: String(p.stop_id), lat, lng });
        });
      } catch (err) {
        console.warn(`[GTFS] Nie pobrano ${url}: ${err.message}`);
      }
    }));
    oficjalne = wynik;
    // przy porażce ponawiamy po 5 minutach, a nie po 6 godzinach
    oficjalneCzas = wynik.trasy.size ? Date.now() : Date.now() - (6 * 3600 - 300) * 1000;
    console.log(`[GTFS] Oficjalny rozkład ZTP: ${wynik.trasy.size} tras, ${wynik.kursy.size} kursów, ${wynik.przystanki.length} przystanków.`);
    oficjalneLadowanie = null;
    return wynik;
  })();
  return oficjalneLadowanie;
}

// Oficjalny rozkład z osobnego źródła mamy tylko dla Krakowa; dla pozostałych miast feedy
// na żywo muszą używać tych samych trip_id co plik ZIP w repozytorium.
function oficjalneDla(city) {
  return city === 'krakow' ? zaladujOficjalne() : Promise.resolve(null);
}

// Linia i kierunek dla pojazdu: rozkład z repozytorium, potem oficjalny, na końcu route_id z feedu
function opisKursu(dane, of, p) {
  const kurs = znajdzKurs(dane, p.tripId);
  if (kurs) return { linia: kurs.linia, kierunek: kurs.kierunek, kurs };
  const k = of && of.kursy.get(String(p.tripId));
  const routeId = (k && k.routeId) || p.routeId;
  const linia = (of && of.trasy.get(String(routeId))) || (routeId ? String(routeId) : '?');
  return { linia, kierunek: k ? k.kierunek : '', kurs: null };
}

// Identyfikatory przystanku z feedu odpowiadające przystankowi z repozytorium (to samo miejsce, <=40 m)
function idPrzystankowFeedu(dane, of, stopId) {
  const ids = new Set([stopId]);
  const p = dane && dane.przystanki.find(x => x.id === stopId);
  if (p && of) {
    of.przystanki.forEach(o => {
      const dLat = (o.lat - p.lat) * 111000;
      const dLng = (o.lng - p.lng) * 111000 * Math.cos(p.lat * Math.PI / 180);
      if (dLat * dLat + dLng * dLng <= 1600) ids.add(o.id);
    });
  }
  return ids;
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
  if (!ZRODLA_RT[city]) return res.json([]);

  const [pozycje, aktualizacje, of] = await Promise.all([
    pobierzFeed(city, 'pozycje', dekodujPojazdy),
    pobierzFeed(city, 'aktualizacje', dekodujTripUpdates),
    oficjalneDla(city)
  ]);
  const dane = await zaladujGTFSDlaMiasta(city);

  // ?debug=raw pokazuje surową zawartość pierwszych pojazdów z feedu (numery pól protobuf)
  if (req.query.debug === 'raw') {
    const url = ZRODLA_RT[city].pozycje[0];
    try {
      const odp = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const buf = Buffer.from(await odp.arrayBuffer());
      const encje = polaProto(buf)[2] || [];
      return res.json({ url, status: odp.status, bajtow: buf.length, encji: encje.length, probka: encje.slice(0, 3).map(e => drzewoProto(e)) });
    } catch (err) {
      return res.json({ url, blad: err.message });
    }
  }

  // ?debug=1 pokazuje surowe dane z feedów (do diagnozy dopasowania)
  if (req.query.debug) {
    return res.json({
      oficjalnyRozklad: of ? { trasy: of.trasy.size, kursy: of.kursy.size, przystanki: of.przystanki.length } : null,
      kursyZgodneZRozkladem: dane ? pozycje.filter(p => dane.tripMap.has(p.tripId)).length : 0,
      pojazdy: pozycje.length, probkaPojazdow: pozycje.slice(0, 3),
      aktualizacje: aktualizacje.length,
      probkaAktualizacji: aktualizacje.slice(0, 2).map(t => ({ ...t, stopy: Array.from(t.stopy).slice(0, 3) }))
    });
  }

  const opoznieniaKursow = new Map(aktualizacje.map(t => [t.tripId, t.opoznienie]));
  res.json(pozycje.map(p => {
    const o = opisKursu(dane, of, p);
    const opoznienie = opoznieniaKursow.has(p.tripId) ? opoznieniaKursow.get(p.tripId) : null;
    return { id: p.id, numer: p.numer, linia: o.linia, kierunek: o.kierunek, opoznienie, lat: p.lat, lng: p.lng };
  }));
});

// Pojazdy, które dojadą na przystanek w ciągu 5 minut (z opóźnieniem lub przyspieszeniem)
app.get('/api/nadjezdzajace/:stopId', async (req, res) => {
  const city = req.query.city || 'krakow';
  if (!ZRODLA_RT[city]) return res.json([]);
  const stopId = String(req.params.stopId);

  const [pozycje, aktualizacje, of] = await Promise.all([
    pobierzFeed(city, 'pozycje', dekodujPojazdy),
    pobierzFeed(city, 'aktualizacje', dekodujTripUpdates),
    oficjalneDla(city)
  ]);
  const dane = await zaladujGTFSDlaMiasta(city);
  const poKursie = new Map(pozycje.map(p => [p.tripId, p]));
  const czesci = stopId.split(',');
  const idy = new Set(czesci.flatMap(id => Array.from(idPrzystankowFeedu(dane, of, id))));
  const odjazdy = dane ? czesci.flatMap(id => dane.odjazdyPoPrzystanku.get(id) || []) : [];
  const teraz = Math.floor(Date.now() / 1000);
  const wynik = [];

  aktualizacje.forEach(t => {
    const s = Array.from(idy).map(id => t.stopy.get(id)).find(Boolean);
    if (!s) return;
    const o = opisKursu(dane, of, t);
    const wpis = o.kurs && odjazdy.find(x => x.trip === o.kurs);
    const planowany = wpis ? epochPlanowany(wpis.godzina) : null;

    let czas = s.czas || null; // 0 w feedzie oznacza brak czasu
    if (!czas && planowany !== null && s.opoznienie !== null) czas = planowany + s.opoznienie;
    if (!czas) return;
    const za = czas - teraz;
    if (za < -30 || za > 300) return;

    const opoznienie = s.opoznienie !== null ? s.opoznienie : (planowany !== null ? czas - planowany : t.opoznienie);
    const p = poKursie.get(t.tripId);
    wynik.push({
      linia: o.linia,
      kierunek: o.kierunek,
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

        
