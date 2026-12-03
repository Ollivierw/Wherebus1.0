const express = require('express');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { parse } = require('csv-parse/sync');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static('public'));

// Pamięć podręczna danych GTFS dla poszczególnych miast
const gtfsCache = {};

function zaladujGTFSDlaMiasta(city) {
  if (gtfsCache[city]) return gtfsCache[city];

  // Ścieżka do pliku gtfs.zip w folderze Data/<miasto>/gtfs.zip lub w katalogu głównym jako <miasto>.zip
  let zipPath = path.join(__dirname, 'Data', city, 'gtfs.zip');
  if (!fs.existsSync(zipPath)) {
    zipPath = path.join(__dirname, `${city}.zip`);
  }

  if (!fs.existsSync(zipPath)) {
    console.warn(`[GTFS] Brak pliku ZIP dla miasta: ${city} (szukano w ${zipPath})`);
    return null;
  }

  try {
    console.log(`[GTFS] Ładowanie danych dla miasta: ${city} z ${zipPath}...`);
    const zip = new AdmZip(zipPath);
    const zipEntries = zip.getEntries();

    const readCsv = (fileName) => {
      const entry = zipEntries.find(e => e.entryName.endsWith(fileName));
      if (!entry) return [];
      const content = entry.getData().toString('utf8').replace(/^\uFEFF/, ''); // Usuwa BOM
      return parse(content, { columns: true, skip_empty_lines: true, trim: true });
    };

    const stopsRaw = readCsv('stops.txt');
    const routesRaw = readCsv('routes.txt');
    const tripsRaw = readCsv('trips.txt');
    const stopTimesRaw = readCsv('stop_times.txt');
    const calendarRaw = readCsv('calendar.txt');
    const calendarDatesRaw = readCsv('calendar_dates.txt');

    const przystanki = stopsRaw.map(s => ({
      id: String(s.stop_id),
      nazwa: s.stop_name,
      lat: parseFloat(s.stop_lat),
      lng: parseFloat(s.stop_lon)
    }));

    const linie = routesRaw.map(r => ({
      id: String(r.route_id),
      numer: r.route_short_name || r.route_long_name || r.route_id
    }));

    const routeMap = new Map(linie.map(l => [l.id, l.numer]));
    const tripMap = new Map();
    tripsRaw.forEach(t => {
      tripMap.set(String(t.trip_id), {
        routeId: String(t.route_id),
        serviceId: String(t.service_id),
        kierunek: t.trip_headsign || ''
      });
    });

    // Mapowanie typów dni (roboczy, sobota, niedziela) na service_id
    const serviceTypes = { roboczy: new Set(), sobota: new Set(), niedziela: new Set() };
    calendarRaw.forEach(c => {
      const sid = String(c.service_id);
      if (c.monday === '1' || c.tuesday === '1' || c.wednesday === '1' || c.thursday === '1' || c.friday === '1') {
        serviceTypes.roboczy.add(sid);
      }
      if (c.saturday === '1') serviceTypes.sobota.add(sid);
      if (c.sunday === '1') serviceTypes.niedziela.add(sid);
    });

    // Jeśli miasto używa tylko calendar_dates.txt (częste np. w Wałbrzychu/Krakowie)
    if (calendarRaw.length === 0 && calendarDatesRaw.length > 0) {
      calendarDatesRaw.forEach(cd => {
        if (cd.exception_type === '1' && cd.date && cd.date.length === 8) {
          const y = parseInt(cd.date.substring(0, 4), 10);
          const m = parseInt(cd.date.substring(4, 6), 10) - 1;
          const d = parseInt(cd.date.substring(6, 8), 10);
          const dayOfWeek = new Date(y, m, d).getDay();
          const sid = String(cd.service_id);
          if (dayOfWeek === 0) serviceTypes.niedziela.add(sid);
          else if (dayOfWeek === 6) serviceTypes.sobota.add(sid);
          else serviceTypes.roboczy.add(sid);
        }
      });
    }

    // Indeksowanie odjazdów po stop_id
    const odjazdyPoPrzystanku = new Map();
    const przystankiPoLinii = new Map();

    stopTimesRaw.forEach(st => {
      const stopId = String(st.stop_id);
      const tripId = String(st.trip_id);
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

    gtfsCache[city] = {
      przystanki,
      linie,
      odjazdyPoPrzystanku,
      przystankiPoLinii,
      serviceTypes
    };

    console.log(`[GTFS] Załadowano ${city}: ${przystanki.length} przystanków, ${linie.length} linii.`);
    return gtfsCache[city];
  } catch (err) {
    console.error(`[GTFS] Błąd ładowania ${city}:`, err);
    return null;
  }
}

// Endpoint: Przystanki
app.get('/api/przystanki', (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dane = zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json([]);
  res.json(dane.przystanki);
});

// Endpoint: Linie
app.get('/api/linie', (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dane = zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json([]);
  res.json(dane.linie);
});

// Endpoint: Przystanki dla konkretnej linii
app.get('/api/linia/:routeId', (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dane = zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json({ przystankiDlaLinii: [] });

  const set = dane.przystankiPoLinii.get(String(req.params.routeId));
  res.json({ przystankiDlaLinii: set ? Array.from(set) : [] });
});

// Endpoint: Odjazdy dla przystanku
app.get('/api/odjazdy/:stopId', (req, res) => {
  const city = req.query.city || 'walbrzych';
  const dateType = req.query.date || 'roboczy';
  const dane = zaladujGTFSDlaMiasta(city);
  if (!dane) return res.json([]);

  const wszystkie = dane.odjazdyPoPrzystanku.get(String(req.params.stopId)) || [];
  const dozwoloneSerwisy = dane.serviceTypes[dateType];

  // Jeśli rozpoznano service_id dla danego typu dnia, filtruj; w przeciwnym razie zwróć wszystkie
  let wynik = wszystkie;
  if (dozwoloneSerwisy && dozwoloneSerwisy.size > 0) {
    const filtrowane = wszystkie.filter(o => dozwoloneSerwisy.has(o.serviceId));
    if (filtrowane.length > 0) wynik = filtrowane;
  }

  // Usuwanie duplikatów o tej samej godzinie i linii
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

// Endpoint: Pozycje pojazdów na żywo (GTFS-RT dla Krakowa)
app.get('/api/pojazdy', async (req, res) => {
  const city = req.query.city || 'krakow';
  if (city !== 'krakow') return res.json([]);

  try {
    // Opcja 1: Odczyt z lokalnego pliku vehicle_position.pb w Data/krakow/ lub głównym katalogu
    let pbPath = path.join(__dirname, 'Data', 'krakow', 'VehiclePositionskrk.pb');
    if (!fs.existsSync(pbPath)) pbPath = path.join(__dirname, 'VehiclePositionskrk.pb');

    let buffer = null;
    if (fs.existsSync(pbPath)) {
      buffer = fs.readFileSync(pbPath);
    } else {
      // Opcja 2: Pobieranie na żywo z oficjalnego feedu ZTP Kraków (GTFS-RT)
      const response = await fetch('https://gtfs.ztp.krakow.pl/VehiclePositions.pb');
      if (response.ok) {
        const arrayBuf = await response.arrayBuffer();
        buffer = Buffer.from(arrayBuf);
      }
    }

    if (!buffer) return res.json([]);

    // Dekodowanie Protobuf jeśli zainstalowano gtfs-realtime-bindings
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
    console.warn('[GTFS-RT] Błąd pobierania pojazdów:', err.message);
    res.json([]);
  }
});

app.listen(PORT, () => {
  console.log(`Serwer WhereBus działa na porcie ${PORT}`);
});
                
