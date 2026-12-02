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

// Obiekt przechowujący dane GTFS dla poszczególnych miast w pamięci RAM
const db = {};

function znajdzPlikRekurencyjnie(dir, nazwaPliku) {
  if (!fs.existsSync(dir)) return null;
  const pliki = fs.readdirSync(dir);
  for (const plik of pliki) {
    const pelnaSciezka = path.join(dir, plik);
    if (fs.statSync(pelnaSciezka).isDirectory()) {
      const znaleziony = znajdzPlikRekurencyjnie(pelnaSciezka, nazwaPliku);
      if (znaleziony) return znaleziony;
    } else if (plik.toLowerCase() === nazwaPliku.toLowerCase()) {
      return pelnaSciezka;
    }
  }
  return null;
}

function wczytajGtfsDlaMiasta(nazwaMiasta, nazwaPlikuZip) {
  const zipPath = path.join(__dirname, nazwaPlikuZip);
  const gtfsDir = path.join(__dirname, `gtfs_${nazwaMiasta}`);

  if (fs.existsSync(zipPath)) {
    try {
      const zip = new AdmZip(zipPath);
      zip.extractAllTo(gtfsDir, true);
      console..log(`Rozpakowano ${nazwaPlikuZip} dla miasta: ${nazwaMiasta}`);
    } catch (e) {
      console.error(`Błąd ZIP dla ${nazwaMiasta}:`, e);
      return;
    }
  }

  if (!fs.existsSync(gtfsDir)) {
    console.log(`Brak folderu lub archiwum GTFS dla miasto: ${nazwaMiasta} (${nazwaPlikuZip})`);
    return;
  }

  const wczytajPlik = (nazwa) => {
    const sciezka = znajdzPlikRekurencyjnie(gtfsDir, nazwa);
    if (!sciezka) return [];
    let zawartosc = fs.readFileSync(sciezka, 'utf-8');
    if (zawartosc.charCodeAt(0) === 0xFEFF) zawartosc = zawartosc.slice(1);
    const separator = zawartosc.split('\n')[0].includes(';') ? ';' : ',';
    return parse(zawartosc, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      delimiter: separator,
      relax_column_count: true
    });
  };

  try {
    db[nazwaMiasta] = {
      stops: wczytajPlik('stops.txt'),
      routes: wczytajPlik('routes.txt'),
      trips: wczytajPlik('trips.txt'),
      stopTimes: wczytajPlik('stop_times.txt'),
      calendar: wczytajPlik('calendar.txt')
    };
    console.log(`GTFS Załadowany [${nazwaMiasta}]: Przystanki: ${db[nazwaMiasta].stops.length}, Linie: ${db[nazwaMiasta].routes.length}`);
  } catch (err) {
    console.error(`Błąd parsowania GTFS dla ${nazwaMiasta}:`, err);
  }
}

function zaladujWszystkieMiasta() {
  // Rejestracja miast – sprawdza pliki ZIP w katalogu głównym
  wczytajGtfsDlaMiasta('wroclaw', 'wroclaw-gtfs.zip');
  wczytajGtfsDlaMiasta('walbrzych', 'walbrzych-gtfs.zip');
  wczytajGtfsDlaMiasta('default', 'gtfs.zip'); // Awaryjny/domyślny plik
}

function czasNaSekundy(timeStr) {
  if (!timeStr) return 0;
  const parts = timeStr.split(':').map(Number);
  return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
}

function sprawdzServiceIdDlaDnia(calendar, serviceId, typDnia) {
  if (!calendar || !calendar.length) return true;
  const cal = calendar.find(c => String(c.service_id) === String(serviceId));
  if (!cal) return true;

  if (typDnia === 'roboczy') {
    return cal.monday === '1' || cal.tuesday === '1' || cal.wednesday === '1' || cal.thursday === '1' || cal.friday === '1';
  } else if (typDnia === 'sobota') {
    return cal.saturday === '1';
  } else if (typDnia === 'niedziela') {
    return cal.sunday === '1';
  }
  return true;
}

// Funkcja pomocnicza pobierająca dane dla odpowiedniego miasta (domyślnie wroclaw)
function getCityData(req) {
  const city = (req.query.city || 'wroclaw').toLowerCase();
  return db[city] || db['wroclaw'] || db['default'] || { stops: [], routes: [], trips: [], stopTimes: [], calendar: [] };
}

app.get('/api/przystanki', (req, res) => {
  const data = getCityData(req);
  res.json(data.stops.map(s => ({
    id: s.stop_id,
    nazwa: s.stop_name,
    lat: parseFloat(s.stop_lat),
    lng: parseFloat(s.stop_lon)
  })));
});

app.get('/api/linie', (req, res) => {
  const data = getCityData(req);
  res.json(data.routes.map(r => ({
    id: r.route_id,
    numer: r.route_short_name || r.route_long_name || r.route_id,
    nazwa: r.route_long_name || ''
  })));
});

app.get('/api/odjazdy/:stopId', (req, res) => {
  const stopId = req.params.stopId;
  const data = getCityData(req);
  const userTimeZone = req.query.tz || 'Europe/Warsaw';
  const typDnia = req.query.date || 'roboczy';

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
  const tripsMap = new Map(data.trips.map(t => [String(t.trip_id), t]));
  const routesMap = new Map(data.routes.map(r => [String(r.route_id), r]));

  const suroweOdjazdy = data.stopTimes
    .filter(st => String(st.stop_id) === String(stopId))
    .map(st => {
      const trip = tripsMap.get(String(st.trip_id));
      if (!trip) return null;
      if (!sprawdzServiceIdDlaDnia(data.calendar, trip.service_id, typDnia)) return null;

      const sekundyOdjazdu = czasNaSekundy(st.departure_time);
      const roznicaSekund = sekundyOdjazdu - terazSekundy;
      if (roznicaSekund < -60) return null;

      const route = routesMap.get(String(trip.route_id));

      return {
        linia: route ? (route.route_short_name || route.route_id) : '?',
        kierunek: trip.trip_headsign || 'Kierunek nieznany',
        godzina: st.departure_time,
        minutDoOdjazdu: Math.max(0, Math.round(roznicaSekund / 60)),
        sekundyOdjazdu
      };
    })
    .filter(Boolean);

  const unikalneMap = new Map();
  suroweOdjazdy.forEach(o => {
    const klucz = `${o.linia}-${o.kierunek}-${o.godzina}`;
    if (!unikalneMap.has(klucz)) unikalneMap.set(klucz, o);
  });

  const nadchodzace = Array.from(unikalneMap.values())
    .sort((a, b) => a.sekundyOdjazdu - b.sekundyOdjazdu)
    .slice(0, 15);

  res.json(nadchodzace);
});

app.get('/api/linia/:routeId', (req, res) => {
  const routeId = req.params.routeId;
  const data = getCityData(req);
  const tripIds = new Set(data.trips.filter(t => String(t.route_id) === String(routeId)).map(t => String(t.trip_id)));
  
  const przystankiDlaLinii = data.stopTimes
    .filter(st => tripIds.has(String(st.trip_id)))
    .map(st => st.stop_id);

  res.json({ routeId, przystankiDlaLinii: Array.from(new Set(przystankiDlaLinii)) });
});

// 1. URUCHAMIAMY SERWER NA PORCIE
app.listen(PORT, '0.0.0.0', () => {
  console.log(`WhereBus działa na porcie ${PORT}`);
});

// 2. WCZYTAMY DANE GTFS W TLE
zaladujWszystkieMiasta();
                          
