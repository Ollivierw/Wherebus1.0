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

function zainicjalizujGTFSISerwer() {
  const zipPath = path.join(__dirname, 'gtfs.zip');
  const gtfsDir = path.join(__dirname, 'gtfs');

  console.log('Sprawdzanie i rozpakowywanie GTFS...');
  if (fs.existsSync(zipPath)) {
    try {
      const zip = new AdmZip(zipPath);
      zip.extractAllTo(gtfsDir, true);
      console.log('Rozpakowano pomyślnie do:', gtfsDir);
    } catch (e) {
      console.error('Błąd rozpakowywania ZIP:', e);
    }
  } else {
    console.warn('Uwaga: Nie znaleziono pliku gtfs.zip w katalogu głównym!');
  }

  try {
    const stopsPath = path.join(gtfsDir, 'stops.txt');
    if (fs.existsSync(stopsPath)) {
      stops = parse(fs.readFileSync(stopsPath, 'utf-8'), { columns: true, skip_empty_lines: true, trim: true });
      console.log(`Załadowano przystanków: ${stops.length}`);
    }

    const routesPath = path.join(gtfsDir, 'routes.txt');
    if (fs.existsSync(routesPath)) {
      routes = parse(fs.readFileSync(routesPath, 'utf-8'), { columns: true, skip_empty_lines: true, trim: true });
      console.log(`Załadowano linii: ${routes.length}`);
    }

    const tripsPath = path.join(gtfsDir, 'trips.txt');
    if (fs.existsSync(tripsPath)) {
      trips = parse(fs.readFileSync(tripsPath, 'utf-8'), { columns: true, skip_empty_lines: true, trim: true });
    }

    const stopTimesPath = path.join(gtfsDir, 'stop_times.txt');
    if (fs.existsSync(stopTimesPath)) {
      stopTimes = parse(fs.readFileSync(stopTimesPath, 'utf-8'), { columns: true, skip_empty_lines: true, trim: true });
      console.log(`Załadowano czasów odjazdów: ${stopTimes.length}`);
    }
  } catch (err) {
    console.error('Błąd parsowania plików GTFS:', err);
  }

  // Uruchomienie nasłuchiwania dopiero PO załadowaniu danych
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Serwer WhereBus działa na porcie ${PORT}`);
  });
}

function czasNaSekundy(timeStr) {
  if (!timeStr) return 0;
  const parts = timeStr.split(':').map(Number);
  return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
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

  const nadchodzace = stopTimes
    .filter(st => String(st.stop_id) === String(stopId))
    .map(st => {
      const sekundyOdjazdu = czasNaSekundy(st.departure_time);
      const roznicaSekund = sekundyOdjazdu - terazSekundy;
      if (roznicaSekund < -60) return null;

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

// Start całego procesu
zainicjalizujGTFSISerwer();
