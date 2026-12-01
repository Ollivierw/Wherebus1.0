const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

// Wczytywanie statycznych danych GTFS do pamięci przy starcie serwera
let stops = [];
let routes = [];
let trips = [];
let stopTimes = [];

function zaladujGTFS() {
  const gtfsDir = path.join(__dirname, 'gtfs');
  try {
    if (fs.existsSync(path.join(gtfsDir, 'stops.txt'))) {
      stops = parse(fs.readFileSync(path.join(gtfsDir, 'stops.txt'), 'utf-8'), {
        columns: true,
        skip_empty_lines: true,
        trim: true
      });
    }
    if (fs.existsSync(path.join(gtfsDir, 'routes.txt'))) {
      routes = parse(fs.readFileSync(path.join(gtfsDir, 'routes.txt'), 'utf-8'), {
        columns: true,
        skip_empty_lines: true,
        trim: true
      });
    }
    if (fs.existsSync(path.join(gtfsDir, 'trips.txt'))) {
      trips = parse(fs.readFileSync(path.join(gtfsDir, 'trips.txt'), 'utf-8'), {
        columns: true,
        skip_empty_lines: true,
        trim: true
      });
    }
    if (fs.existsSync(path.join(gtfsDir, 'stop_times.txt'))) {
      stopTimes = parse(fs.readFileSync(path.join(gtfsDir, 'stop_times.txt'), 'utf-8'), {
        columns: true,
        skip_empty_lines: true,
        trim: true
      });
    }
    console.log(`Załadowano GTFS: ${stops.length} przystanków, ${routes.length} linii.`);
  } catch (err) {
    console.error('Błąd ładowania plików GTFS:', err);
  }
}

zaladujGTFS();

// Pomocnicza funkcja konwertująca "HH:MM:SS" na sekundy od północy
function czasNaSekundy(timeStr) {
  if (!timeStr) return 0;
  const [h, m, s] = timeStr.split(':').map(Number);
  return (h || 0) * 3600 + (m || 0) * 60 + (s || 0);
}

// Endpoint: Lista przystanków
app.get('/api/przystanki', (req, res) => {
  const lista = stops.map(s => ({
    id: s.stop_id,
    nazwa: s.stop_name,
    lat: parseFloat(s.stop_lat),
    lng: parseFloat(s.stop_lon)
  }));
  res.json(lista);
});

// Endpoint: Lista linii
app.get('/api/linie', (req, res) => {
  const lista = routes.map(r => ({
    id: r.route_id,
    numer: r.route_short_name || r.route_long_name,
    nazwa: r.route_long_name
  }));
  res.json(lista);
});

// Endpoint: Najbliższe odjazdy dla przystanku z uwzględnieniem Timezone użytkownika
app.get('/api/odjazdy/:stopId', (req, res) => {
  const stopId = req.params.stopId;
  const userTimeZone = req.query.tz || 'Europe/Warsaw';

  // Pobierz aktualną godzinę z parametru klienta lub wylicz według strefy czasowej użytkownika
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

  // Mapowanie kursów i linii dla szybkiego dostępu
  const tripsMap = new Map(trips.map(t => [t.trip_id, t]));
  const routesMap = new Map(routes.map(r => [r.route_id, r]));

  const nadchodzace = stopTimes
    .filter(st => String(st.stop_id) === String(stopId))
    .map(st => {
      const sekundyOdjazdu = czasNaSekundy(st.departure_time);
      const roznicaSekund = sekundyOdjazdu - terazSekundy;
      if (roznicaSekund < -60) return null; // Pomijamy odjazdy starsze niż 1 minuta

      const trip = tripsMap.get(st.trip_id);
      const route = trip ? routesMap.get(trip.route_id) : null;

      return {
        linia: route ? (route.route_short_name || route.route_id) : '?',
        kierunek: trip ? trip.trip_headsign : 'Kierunek nieznany',
        godzina: st.departure_time,
        minutDoOdjazdu: Math.max(0, Math.round(roznicaSekund / 60)),
        sekundyOdjazdu
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.sekundyOdjazdu - b.sekundyOdjazdu)
    .slice(0, 15);

  res.json(nadchodzace);
});

app.listen(PORT, () => {
  console.log(`Serwer WhereBus działa na porcie ${PORT}`);
});
