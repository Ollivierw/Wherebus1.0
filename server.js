const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');
const AdmZip = require('adm-zip');

const app = express();
const PORT = process.env.PORT || 8080;

app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

let stops = [];
let routes = [];
let trips = [];
let stopTimes = [];
let calendar = [];
let calendarDates = [];

function zaladujGTFS() {
  const zipPath = path.join(__dirname, 'gtfs.zip');
  const gtfsDir = path.join(__dirname, 'gtfs');

  if (fs.existsSync(zipPath)) {
    try {
      const zip = new AdmZip(zipPath);
      zip.extractAllTo(gtfsDir, true);
    } catch (e) {
      console.error('Błąd ZIP:', e);
    }
  }

  try {
    const wczytajPlik = (nazwa) => {
      const p = path.join(gtfsDir, nazwa);
      return fs.existsSync(p) ? parse(fs.readFileSync(p, 'utf-8'), { columns: true, skip_empty_lines: true, trim: true }) : [];
    };

    stops = wczytajPlik('stops.txt');
    routes = wczytajPlik('routes.txt');
    trips = wczytajPlik('trips.txt');
    stopTimes = wczytajPlik('stop_times.txt');
    calendar = wczytajPlik('calendar.txt');
    calendarDates = wczytajPlik('calendar_dates.txt');
  } catch (err) {
    console.error('Błąd GTFS:', err);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`WhereBus działa na porcie ${PORT}`);
  });
}

function czasNaSekundy(timeStr) {
  if (!timeStr) return 0;
  const parts = timeStr.split(':').map(Number);
  return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
}

// Określanie typu dnia na podstawie daty (roboczy, sobota, niedziela/święto)
function pobierzTypDnia(dataStr) {
  const d = dataStr ? new Date(dataStr) : new Date();
  const dzienTygodnia = d.getDay(); // 0 = niedziela, 1-5 = robocze, 6 = sobota
  if (dzienTygodnia === 0) return 'niedziela';
  if (dzienTygodnia === 6) return 'sobota';
  return 'roboczy';
}

function sprawdzServiceIdDlaDnia(serviceId, typDnia) {
  const cal = calendar.find(c => c.service_id === serviceId);
  if (!cal) return true; // Jeśli brak kalendarza, traktuj jako dostępny

  if (typDnia === 'roboczy') {
    return cal.monday === '1' || cal.tuesday === '1' || cal.wednesday === '1' || cal.thursday === '1' || cal.friday === '1';
  } else if (typDnia === 'sobota') {
    return cal.saturday === '1';
  } else if (typDnia === 'niedziela') {
    return cal.sunday === '1';
  }
  return true;
}

app.get('/api/przystanki', (req, res) => {
  res.json(stops.map(s => ({
    id: s.stop_id,
    nazwa: s.stop_name,
    lat: parseFloat(s.stop_lat),
    lng: parseFloat(s.stop_lon)
  })));
});

app.get('/api/linie', (req, res) => {
  res.json(routes.map(r => ({
    id: r.route_id,
    numer: r.route_short_name || r.route_long_name,
    nazwa: r.route_long_name
  })));
});

app.get('/api/odjazdy/:stopId', (req, res) => {
  const stopId = req.params.stopId;
  const userTimeZone = req.query.tz || 'Europe/Warsaw';
  const typDnia = pobierzTypDnia(req.query.date);

  let aktualnaGodzina = req.query.time;
  if (!aktualnaGodzina) {
    aktualnaGodzina = new Date().toLocaleTimeString('pl-PL', {
      timeZone: userTimeZone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
  }

  const terazSekundy = czasNaSekundy(aktualnaGodzina);
  const tripsMap = new Map(trips.map(t => [t.trip_id, t]));
  const routesMap = new Map(routes.map(r => [r.route_id, r]));

  const suroweOdjazdy = stopTimes
    .filter(st => String(st.stop_id) === String(stopId))
    .map(st => {
      const trip = tripsMap.get(st.trip_id);
      if (!trip) return null;

      // Sprawdzenie kalendarza dla danego dnia
      if (!sprawdzServiceIdDlaDnia(trip.service_id, typDnia)) return null;

      const sekundyOdjazdu = czasNaSekundy(st.departure_time);
      const roznicaSekund = sekundyOdjazdu - terazSekundy;
      if (roznicaSekund < -60) return null;

      const route = routesMap.get(trip.route_id);

      return {
        linia: route ? (route.route_short_name || route.route_id) : '?',
        kierunek: trip.trip_headsign || 'Kierunek nieznany',
        godzina: st.departure_time,
        minutDoOdjazdu: Math.max(0, Math.round(roznicaSekund / 60)),
        sekundyOdjazdu
      };
    })
    .filter(Boolean);

  // Usuwanie duplikatów
  const unikalneMap = new Map();
  suroweOdjazdy.forEach(o => {
    const klucz = `${o.linia}-${o.kierunek}-${o.godzina}`;
    if (!unikalneMap.has(klucz)) {
      unikalneMap.set(klucz, o);
    }
  });

  const nadchodzace = Array.from(unikalneMap.values())
    .sort((a, b) => a.sekundyOdjazdu - b.sekundyOdjazdu)
    .slice(0, 15);

  res.json(nadchodzace);
});

app.get('/api/linia/:routeId', (req, res) => {
  const routeId = req.params.routeId;
  const tripIds = new Set(trips.filter(t => String(t.route_id) === String(routeId)).map(t => t.trip_id));
  
  const przystankiDlaLinii = stopTimes
    .filter(st => tripIds.has(st.trip_id))
    .map(st => st.stop_id);

  res.json({ routeId, przystankiDlaLinii: Array.from(new Set(przystankiDlaLinii)) });
});

zaladujGTFS();
