const express = require('express');
const cors = require('cors');
const AdmZip = require('adm-zip');
const { parse } = require('csv-parse/sync');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(express.static('public'));

let przystanki = [];
let linie = [];
let stopTimes = [];
let trips = [];
let routes = [];

function zaladujGTFS() {
  if (!fs.existsSync('./gtfs.zip')) {
    console.log('Brak pliku gtfs.zip w katalogu projektu!');
    return;
  }
  
  try {
    console.log('Wczytywanie danych GTFS...');
    const zip = new AdmZip('./gtfs.zip');
    
    if (zip.getEntry('stops.txt')) {
      const stopsCsv = zip.readAsText('stops.txt');
      const rawStops = parse(stopsCsv, { columns: true, skip_empty_lines: true });
      przystanki = rawStops.map(s => ({
        id: s.stop_id,
        nazwa: s.stop_name,
        lat: parseFloat(s.stop_lat),
        lng: parseFloat(s.stop_lon)
      })).filter(s => !isNaN(s.lat) && !isNaN(s.lng));
    }

    if (zip.getEntry('routes.txt')) {
      const routesCsv = zip.readAsText('routes.txt');
      routes = parse(routesCsv, { columns: true, skip_empty_lines: true });
      
      // Deduplikacja linii po numerze
      const unikalneLinieMap = new Map();
      routes.forEach(r => {
        const numer = r.route_short_name || r.route_id;
        if (!unikalneLinieMap.has(numer)) {
          unikalneLinieMap.set(numer, {
            id: r.route_id,
            numer: numer,
            opis: r.route_long_name || ''
          });
        }
      });
      linie = Array.from(unikalneLinieMap.values());
    }

    if (zip.getEntry('trips.txt')) {
      const tripsCsv = zip.readAsText('trips.txt');
      trips = parse(tripsCsv, { columns: true, skip_empty_lines: true });
    }

    if (zip.getEntry('stop_times.txt')) {
      const timesCsv = zip.readAsText('stop_times.txt');
      stopTimes = parse(timesCsv, { columns: true, skip_empty_lines: true });
    }

    console.log(`Załadowano: ${przystanki.length} przystanków, ${linie.length} unikalnych linii.`);
  } catch (err) {
    console.log('Błąd parsowania GTFS:', err.message);
  }
}

zaladujGTFS();

app.get('/api/przystanki', (req, res) => res.json(przystanki));
app.get('/api/linie', (req, res) => res.json(linie));

app.get('/api/linia/:numer/kierunki', (req, res) => {
  const numerLinii = req.params.numer;
  const route = routes.find(r => (r.route_short_name || r.route_id) === numerLinii);
  if (!route) return res.json([]);

  const lineTrips = trips.filter(t => t.route_id === route.route_id);
  const kierunkiMap = new Map();
  lineTrips.forEach(t => {
    if (t.trip_headsign && !kierunkiMap.has(t.trip_headsign)) {
      kierunkiMap.set(t.trip_headsign, {
        headsign: t.trip_headsign,
        trip_id: t.trip_id
      });
    }
  });

  res.json(Array.from(kierunkiMap.values()));
});

app.get('/api/kurs/:tripId/przystanki', (req, res) => {
  const tripId = req.params.tripId;
  const timesForTrip = stopTimes
    .filter(st => st.trip_id === tripId)
    .sort((a, b) => parseInt(a.stop_sequence) - parseInt(b.stop_sequence));

  const wynikPrzystanki = timesForTrip.map(st => {
    const p = przystanki.find(x => x.id === st.stop_id);
    return p ? { ...p, arrival_time: st.arrival_time } : null;
  }).filter(Boolean);

  res.json(wynikPrzystanki);
});

// Endpoint odjazdów z całkowitą deduplikacją wyników
app.get('/api/odjazdy/:stopId', (req, res) => {
  const stopId = req.params.stopId;
  const now = new Date();
  const currentTimeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;

  const odjazdyPrzystanku = stopTimes.filter(st => st.stop_id === stopId && st.arrival_time >= currentTimeStr);
  odjazdyPrzystanku.sort((a, b) => a.arrival_time.localeCompare(b.arrival_time));

  const suroweWyniki = odjazdyPrzystanku.slice(0, 40).map(st => {
    const trip = trips.find(t => t.trip_id === st.trip_id);
    let numerLinii = '---';
    let kierunek = 'Wałbrzych';
    if (trip) {
      const route = routes.find(r => r.route_id === trip.route_id);
      if (route) numerLinii = route.route_short_name || route.route_id;
      if (trip.trip_headsign) kierunek = trip.trip_headsign;
    }
    
    const [h, m] = st.arrival_time.split(':').map(Number);
    const departureMinutes = h * 60 + m;
    const currentTotalMinutes = now.getHours() * 60 + now.getMinutes();
    let diffMin = departureMinutes - currentTotalMinutes;
    if (diffMin < 0) diffMin += 24 * 60;

    return {
      godzina: st.arrival_time,
      minutDoOdjazdu: diffMin,
      linia: numerLinii,
      kierunek: kierunek
    };
  });

  // Usuwanie duplikatów (ta sama linia, kierunek i godzina)
  const unikalne = [];
  const widziane = new Set();
  for (const item of suroweWyniki) {
    const klucz = `${item.linia}-${item.kierunek}-${item.godzina}`;
    if (!widziane.has(klucz)) {
      widziane.add(klucz);
      unikalne.push(item);
    }
  }

  res.json(unikalne.slice(0, 15));
});

const PORT = 3000;
app.listen(PORT, () => {
  console.log(`WhereBus działa na porcie ${PORT}`);
});

