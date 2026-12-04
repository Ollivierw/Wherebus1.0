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

// Solidny parser CSV odporny na cudzysłowy, znaki nowej linii i wielkość liter w nagłówkach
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

  // Konwersja nagłówków na małe litery uodparnia kod na różnice między miastami (np. STOP_ID vs stop_id)
  const headers = rows[0].map(h => h.replace(/^["']|["']$/g, '').trim().toLowerCase());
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

    const readCsvFromZip = (csvName) => {
      const entry = zipEntries.find(e => e.entryName.toLowerCase().endsWith(csvName.toLowerCase()));
      if (!entry) return [];
      const content = entry.getData().toString('utf8').replace(/^\uFEFF/, '');
      return parseCsvRobust(content);
    };

    const stopsRaw = readCsvFromZip('stops.txt');
    const routesRaw = readCsvFromZip('routes.txt');
    const tripsRaw = readCsvFromZip('trips.txt');
    const stopTimesRaw = readCsvFromZip('stop_times.txt');
    const calendarRaw = readCsvFromZip('calendar.txt');
    const calendarDatesRaw = readCsvFromZip('calendar_dates.txt');

    const przystanki = stopsRaw.map(s => ({
      id: String(s.stop_id || s.id || ''),
      nazwa: s.stop_name || s.name || 'Przystanek',
      lat: parseFloat(s.stop_lat || s.lat || 0),
      lng: parseFloat(s.stop_lon || s.lon || s.lng || 0)
    })).filter(s => s.id && !isNaN(s.lat) && !isNaN(s.lng));

    const linie = routesRaw.map(r => ({
      id: String(r.route_id || r.id || ''),
      numer: r.route_short_name || r.route_long_name || r.route_id || '?'
    }));

    const routeMap = new Map(linie.map(l => [l.id, l.numer]));
    const tripMap = new Map();
    tripsRaw.forEach(t => {
      const tid = t.trip_id || t.id;
      if (tid) {
        tripMap.set(String(tid), {
          routeId: String(t.route_id || ''),
          serviceId: String(t.service_id || ''),
          kierunek: t.trip_headsign || t.headsign || ''
        });
      }
    });

    const serviceTypes = { roboczy: new Set(), sobota: new Set(), niedziela: new Set() };
    calendarRaw.forEach(c => {
      const sid = String(c.service_id || '');
      if (c.monday === '1' || c.tuesday === '1' || c.wednesday === '1' || c.thursday === '1' || c.friday === '1') {
        serviceTypes.roboczy.add(sid);
      }
      if (c.saturday === '1') serviceTypes.sobota.add(sid);
      if (c.sunday === '1') serviceTypes.niedziela.add(sid);
    });

    if (calendarRaw.length === 0 && calendarDatesRaw.length > 0) {
      calendarDatesRaw.forEach(cd => {
        const dateStr = cd.date;
        if (dateStr && dateStr.length === 8) {
          const y = parseInt(dateStr.substring(0, 4), 10);
          const m = parseInt(dateStr.substring(4, 6), 10) - 1;
          const d = parseInt(dateStr.substring(6, 8), 10);
          const dayOfWeek = new Date(y, m, d).getDay();
          const sid = String(cd.service_id || '');
          if (dayOfWeek === 0) serviceTypes.niedziela.add(sid);
          else if (dayOfWeek === 6) serviceTypes.sobota.add(sid);
          else serviceTypes.roboczy.add(sid);
        }
      });
    }

    const odjazdyPoPrzystanku = new Map();
    const przystankiPoLinii = new Map();

    stopTimesRaw.forEach(st => {
      const stopId = String(st.stop_id || '');
      const tripId = String(st.trip_id || '');
      const trip = tripMap.get(tripId);
      if (!trip) return;

      const numerLinii = routeMap.get(trip.routeId) || trip.routeId;
      const godzina = (st.departure_time || st.arrival_time || '').substring(0, 5);

      if (!odjazdyPoPrzystanku.has(stopId)) odjazdyPoPrzystanku.set(stopId, []);
      odjazdyPoPrzystanku.get(stopId).push({
        linia: numerLinii,
        kierunek: trip.kierunek,
        godzina: godzina,
        serviceId: trip.serviceId
      });

      if (!przystankiPoLinii.has(trip.routeId)) przystankiPoLinii.set(trip.routeId, new Set());
      przystankiPoLinii.get(trip.routeId).add(stopId);
    });

    aktualneMiastoCache = {
      przystanki,
      linie,
      odjazdyPoPrzystanku,
      przystankiPoLinii,
      serviceTypes
    };
    nazwaAktualnegoMiasta = city;

    console.log(`[GTFS] Załadowano pomyślnie ${city}: ${przystanki.length} przystanków, ${linie.length} linii.`);
    return aktualneMiastoCache;
  } catch (err) {
    console.error(`[GTFS] Błąd krytyczny przy ładowaniu ${city}:`, err);
    return null;
  }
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

  const set = dane.przystankiPoLinii.get(String(req.params.routeId));
  res.json({ przystankiDlaLinii: set ? Array.from(set) : [] });
});

app.get('/api/odjazdy/:stopId', (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dateType = req.query.date || 'roboczy';
  const dane = zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json([]);

  const wszystkie = dane.odjazdyPoPrzystanku.get(String(req.params.stopId)) || [];
  const dozwoloneSerwisy = dane.serviceTypes[dateType];

  let wynik = wszystkie;
  if (dozwoloneSerwisy && dozwoloneSerwisy.size > 0) {
    const filtrowane = wszystkie.filter(o => dozwoloneSerwisy.has(o.serviceId));
    if (filtrowane.length > 0) wynik = filtrowane;
  }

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

app.get('/api/pojazdy', async (req, res) => {
  const city = req.query.city || 'krakow';
  if (city !== 'krakow') return res.json([]);

  try {
    let pbPath = path.join(__dirname, 'VehiclePositionskrk.pb');
    if (!fs.existsSync(pbPath)) {
      pbPath = path.join(__dirname, 'Data', 'krakow', 'VehiclePositionskrk.pb');
    }

    let buffer = null;
    if (fs.existsSync(pbPath)) {
      buffer = fs.readFileSync(pbPath);
    } else {
      const response = await fetch('https://gtfs.ztp.krakow.pl/VehiclePositions.pb');
      if (response.ok) {
        const arrayBuf = await response.arrayBuffer();
        buffer = Buffer.from(arrayBuf);
      }
    }

    if (!buffer) return res.json([]);

    const GtfsRealtimeBindings = require('gtfs-realtime-bindings');
    const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(buffer);

    const pojazdy = [];
    feed.entity.forEach(entity => {
      if (entity.vehicle && entity.vehicle.position) {
        pojazdy.push({
          id: entity.id,
          linia: entity.vehicle.trip ? (entity.vehicle.trip.routeId || '?') : '?',
          lat: entity.vehicle.position.latitude,
          lng: entity.vehicle.position.longitude
        });
      }
    });

    res.json(pojazdy);
  } catch (err) {
    console.warn('[GTFS-RT] Błąd pozycji pojazdów:', err.message);
    res.json([]);
  }
});

app.listen(PORT, () => {
  console.log(`Serwer WhereBus działa poprawnie na porcie ${PORT}`);
});
        
