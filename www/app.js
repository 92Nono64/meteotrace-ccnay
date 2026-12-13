(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const form = $('mtForm'), fileInput = $('gpxInput'), speedSelect = $('speedSelect');
  const status = document.createElement('div'); status.id='appStatus'; status.className='status'; status.setAttribute('role','status'); status.setAttribute('aria-live','polite');
  form.prepend(status);
  const speeds = {cyclotouriste:[18,20,22,24,26], cyclosportive:[24,26,28,30,32], brm:[15,18,20,22,24], gravel:[14,16,18,20,22], pedestre:[3,4,5,6,7]};
  let track = null;
  let lastAnalysis = null;
  let refreshTimer = null;
  let lastRefreshAt = 0;
  let refreshInProgress = false;
  let routeMap = null;
  let routeLayer = null;
  let weatherLayer = null;
  let baseMapLayer = null;
  let selectedMapStyle = 'topo';
  const mapMarkersByKm = new Map();
  const REFRESH_INTERVAL_MS = 15 * 60 * 1000;
  // Thème jour/nuit mémorisé sur l'appareil.
  const themeToggle = $('themeToggle');
  function applyTheme(theme){
    const night = theme === 'night';
    document.documentElement.dataset.theme = night ? 'night' : 'day';
    document.documentElement.style.colorScheme = night ? 'dark' : 'light';
    if(themeToggle){themeToggle.setAttribute('aria-pressed',String(night));themeToggle.setAttribute('aria-label',night?'Activer le mode jour':'Activer le mode nuit');themeToggle.innerHTML=night?'<span class="theme-icon" aria-hidden="true">☀</span><span class="theme-label">Mode jour</span>':'<span class="theme-icon" aria-hidden="true">☾</span><span class="theme-label">Mode nuit</span>';}
    try{localStorage.setItem('meteotrace-theme',theme);}catch(_e){}
  }
  let savedTheme='day';try{savedTheme=localStorage.getItem('meteotrace-theme')||'day';}catch(_e){}
  applyTheme(savedTheme);
  themeToggle?.addEventListener('click',()=>applyTheme(document.documentElement.dataset.theme==='night'?'day':'night'));
  function setStatus(message, type='info') { status.textContent=message; status.className=`status ${type}`; status.hidden=!message; }
  function setSpeeds() { const vals=speeds[$('practiceSelect').value]||speeds.cyclotouriste; const old=Number(speedSelect.value); speedSelect.innerHTML=vals.map(v=>`<option value="${v}">${v} km/h</option>`).join('')+'<option value="custom">Personnalisée…</option>'; if(vals.includes(old)) speedSelect.value=String(old); }
  $('practiceSelect').addEventListener('change',setSpeeds); setSpeeds();
  speedSelect.addEventListener('change',()=>{$('customSpeedWrap').hidden=speedSelect.value!=='custom';});
  const today=new Date(); $('dateInput').value=`${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
  function parseGPX(text) {
    const xml=new DOMParser().parseFromString(text,'application/xml');
    if(xml.querySelector('parsererror')) throw Error('Le fichier GPX est illisible ou mal formé.');
    const nodes=[...xml.getElementsByTagNameNS('*','trkpt'),...xml.getElementsByTagNameNS('*','rtept')];
    if(!nodes.length) throw Error('Aucun point GPS trouvé. Vérifiez que le fichier contient une trace ou un itinéraire.');
    const points=nodes.map(n=>({lat:Number(n.getAttribute('lat')),lon:Number(n.getAttribute('lon')),ele:Number(n.getElementsByTagNameNS('*','ele')[0]?.textContent)})).filter(p=>Number.isFinite(p.lat)&&Number.isFinite(p.lon)&&Math.abs(p.lat)<=90&&Math.abs(p.lon)<=180);
    if(points.length<2) throw Error('La trace doit contenir au moins deux points GPS valides.');
    let distance=0, gain=0, loss=0; points[0].km=0;
    for(let i=1;i<points.length;i++){ distance+=haversine(points[i-1],points[i]); points[i].km=distance; if(Number.isFinite(points[i].ele)&&Number.isFinite(points[i-1].ele)){const d=points[i].ele-points[i-1].ele;if(d>0)gain+=d;else loss-=d;} }
    if(distance<0.05) throw Error('La distance de la trace est trop courte.');
    return {points,distance,gain,loss,min:Math.min(...points.map(p=>Number.isFinite(p.ele)?p.ele:Infinity)),max:Math.max(...points.map(p=>Number.isFinite(p.ele)?p.ele:-Infinity))};
  }
  function haversine(a,b){const r=Math.PI/180, dLat=(b.lat-a.lat)*r,dLon=(b.lon-a.lon)*r,x=Math.sin(dLat/2)**2+Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin(dLon/2)**2;return 6371*2*Math.atan2(Math.sqrt(x),Math.sqrt(1-x));}
  function bearing(a,b){const r=Math.PI/180,y=Math.sin((b.lon-a.lon)*r)*Math.cos(b.lat*r),x=Math.cos(a.lat*r)*Math.sin(b.lat*r)-Math.sin(a.lat*r)*Math.cos(b.lat*r)*Math.cos((b.lon-a.lon)*r);return (Math.atan2(y,x)/r+360)%360;}
  function samplePoints(points,max=100){if(points.length<=max)return points;return Array.from({length:max},(_,i)=>points[Math.round(i*(points.length-1)/(max-1))]);}
  // Pas météo automatique : plus le parcours est long, plus on espace les relevés.
  function weatherInterval(distance){return distance<=30?1:distance<=100?2:distance<=300?5:10;}
  function pointAtDistance(points,km){
    if(km<=0)return {...points[0],km:0};
    let lo=1,hi=points.length-1;
    while(lo<hi){const mid=(lo+hi)>>1;if(points[mid].km<km)lo=mid+1;else hi=mid;}
    const a=points[lo-1],b=points[lo],span=b.km-a.km,t=span>0?(km-a.km)/span:0;
    return {lat:a.lat+(b.lat-a.lat)*t,lon:a.lon+(b.lon-a.lon)*t,ele:Number.isFinite(a.ele)&&Number.isFinite(b.ele)?a.ele+(b.ele-a.ele)*t:(Number.isFinite(a.ele)?a.ele:b.ele),km};
  }
  function makeWeatherSamples(t,interval){const kms=[];for(let km=0;km<t.distance;km+=interval)kms.push(Number(km.toFixed(3)));if(!kms.length||t.distance-kms[kms.length-1]>0.15)kms.push(t.distance);else kms[kms.length-1]=t.distance;return kms.map(km=>pointAtDistance(t.points,km));}
  function fmt(n,d=0){return Number.isFinite(n)?n.toLocaleString('fr-FR',{maximumFractionDigits:d}):'—';}
  function weatherIcon(code){if(code===0)return '☀️';if([1,2].includes(code))return '🌤️';if(code===3)return '☁️';if([45,48].includes(code))return '🌫️';if([51,53,55,56,57].includes(code))return '🌦️';if([61,63,65,66,67,80,81,82].includes(code))return '🌧️';if([71,73,75,77,85,86].includes(code))return '❄️';if([95,96,99].includes(code))return '⛈️';return '🌡️';}
  function weatherLabel(code){if(code===0)return 'Ciel dégagé';if([1,2].includes(code))return 'Peu nuageux';if(code===3)return 'Couvert';if([45,48].includes(code))return 'Brouillard';if(code>=51&&code<=67)return 'Bruine / pluie';if(code>=71&&code<=77)return 'Neige';if(code>=80&&code<=82)return 'Averses';if(code>=95)return 'Orage';return 'Conditions variables';}
  async function getWeather(lat,lon,date){const url=new URL('https://api.open-meteo.com/v1/forecast');url.search=new URLSearchParams({latitude:lat,longitude:lon,hourly:'temperature_2m,apparent_temperature,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m',daily:'sunrise,sunset',timezone:'auto',start_date:date,end_date:date}).toString();const res=await fetch(url);if(!res.ok)throw Error(`Service météo indisponible (HTTP ${res.status}). Réessayez dans quelques instants.`);const data=await res.json();if(!data.hourly?.time?.length)throw Error('Aucune prévision disponible pour cette date et ce secteur.');return data;}
  function closestHour(data,iso){const times=data.hourly.time;let best=0,delta=Infinity;times.forEach((t,i)=>{const d=Math.abs(new Date(t).getTime()-iso.getTime());if(d<delta){delta=d;best=i;}});return best;}
  function windBadge(speed,dir,head){const rel=((dir-head+540)%360)-180, headwind=Math.cos(rel*Math.PI/180)*speed; if(headwind>12)return ['Défavorable','wind-bad'];if(headwind>4)return ['De face','wind-side'];if(headwind< -5)return ['Favorable','wind-good'];return ['Latéral','wind-side'];}
  function renderSummary(t,speed,start){const end=new Date(start.getTime()+t.distance/speed*3600000);const duration=(end-start)/3600000;const elevation=t.max!==-Infinity?`${fmt(t.min)}–${fmt(t.max)} m`: 'Non renseignée';$('summaryBox').innerHTML=`<div class="route-summary-top"><div><span class="eyebrow">VOTRE PARCOURS</span><h2>Résumé de l’itinéraire</h2><p class="route-date">📅 ${start.toLocaleDateString('fr-FR',{weekday:'long',day:'numeric',month:'long',year:'numeric'})} · Départ ${start.toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'})}</p></div><div class="route-distance"><strong>${fmt(t.distance,1)}</strong><span>kilomètres</span></div></div><div class="route-stats-grid"><div class="route-stat route-stat-primary"><span class="route-stat-icon">⛰️</span><div><small>Dénivelé positif</small><b>+${fmt(t.gain)} m</b></div></div><div class="route-stat"><span class="route-stat-icon">⏱️</span><div><small>Durée estimée</small><b>${fmt(Math.floor(duration))} h ${String(Math.round((duration%1)*60)).padStart(2,'0')}</b></div></div><div class="route-stat"><span class="route-stat-icon">🚴</span><div><small>Allure moyenne</small><b>${fmt(speed)} km/h</b></div></div><div class="route-stat"><span class="route-stat-icon">🏁</span><div><small>Arrivée estimée</small><b>${end.toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'})}</b></div></div></div><div class="route-extra"><span>Altitude min. / max.</span><strong>${elevation}</strong></div>`;$('summaryBox').hidden=false;}
  function renderProfile(t,rows,interval){
    const pts=samplePoints(t.points,180), elevations=pts.map(p=>p.ele).filter(Number.isFinite);
    if(elevations.length<2){$('profileWrap').hidden=true;return;}
    const min=Math.min(...elevations),max=Math.max(...elevations),range=Math.max(1,max-min);
    const left=48,right=674,top=30,bottom=188;
    const x=km=>left+km/t.distance*(right-left),y=e=>bottom-(e-min)/range*(bottom-top);
    let path='',started=false;pts.forEach(p=>{if(!Number.isFinite(p.ele))return;path+=(started?' L ':'M ')+x(p.km)+' '+y(p.ele);started=true;});
    const areaPath=path+` L ${right} ${bottom} L ${left} ${bottom} Z`;
    // On limite les pictogrammes sur la courbe pour éviter leur chevauchement sur smartphone.
    const markerStep=Math.max(1,Math.ceil(rows.length/12));
    const visibleRows=rows.filter((r,i)=>i%markerStep===0||i===rows.length-1);
    const markers=visibleRows.map(r=>{const p=pointAtDistance(t.points,r.km),yy=Number.isFinite(p.ele)?y(p.ele):bottom;return `<g class="profile-weather-point"><line x1="${x(r.km)}" y1="${yy}" x2="${x(r.km)}" y2="${bottom}" stroke="#8aa8c8" stroke-width="1.5" stroke-dasharray="4 4"/><circle cx="${x(r.km)}" cy="${yy}" r="7" fill="#fff" stroke="#1677d2" stroke-width="3"/><text x="${x(r.km)}" y="${Math.max(24,yy-14)}" text-anchor="middle" class="profile-weather-icon">${weatherIcon(r.code)}</text></g>`;}).join('');
    const mid=Math.round((min+max)/2);
    $('elevationSvg').innerHTML=`<defs><linearGradient id="area" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#36a3ff" stop-opacity=".42"/><stop offset="1" stop-color="#36a3ff" stop-opacity=".04"/></linearGradient></defs><line x1="${left}" y1="${top}" x2="${right}" y2="${top}" class="chart-grid"/><line x1="${left}" y1="${(top+bottom)/2}" x2="${right}" y2="${(top+bottom)/2}" class="chart-grid"/><line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" class="chart-grid"/><path d="${areaPath}" fill="url(#area)"/><path d="${path}" fill="none" stroke="#1685e8" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>${markers}<text x="${left-8}" y="${top+4}" text-anchor="end">${fmt(max)} m</text><text x="${left-8}" y="${(top+bottom)/2+4}" text-anchor="end">${fmt(mid)} m</text><text x="${left-8}" y="${bottom+4}" text-anchor="end">${fmt(min)} m</text><text x="${left}" y="226">0 km</text><text x="${right}" y="226" text-anchor="end">${fmt(t.distance,1)} km</text>`;
    $('profileMeta').textContent=`${fmt(t.distance,1)} km · Dénivelé de ${fmt(min)} à ${fmt(max)} m · Météo tous les ${fmt(interval)} km (${rows.length} relevés).`;
    $('profileWrap').hidden=false;
    $('elevationSvg').querySelectorAll('.profile-weather-point').forEach((el,i)=>{el.style.cursor='pointer';el.addEventListener('click',()=>{const row=rows.filter((r,j)=>{const step=Math.max(1,Math.ceil(rows.length/12));return j%step===0||j===rows.length-1;})[i];if(row)focusMapAtKm(row.km);});});
  }
  function renderResults(rows,interval){$('resultsTitle').textContent=`Prévisions tous les ${fmt(interval)} km`; $('resultsBox').innerHTML=`<div class="forecast-list">${rows.map(r=>`<article class="forecast-card"><div class="forecast-top"><span class="forecast-km">${fmt(r.km,1)} km</span><span class="forecast-time">${r.time.toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'})}</span></div><div class="weather-main"><span class="weather-icon">${weatherIcon(r.code)}</span><div><b>${fmt(r.temp)}°C</b><small>${weatherLabel(r.code)}</small></div><span class="wind-pill ${r.wind[1]}">${r.wind[0]}</span></div><div class="weather-details"><span>🌧️ ${fmt(r.rain)}% risque pluie</span><span>💧 ${fmt(r.mm,1)} mm</span><span>💨 ${fmt(r.windSpeed)} km/h · raf. ${fmt(r.gust)} km/h</span></div></article>`).join('')}</div>`;$('resultsWrap').hidden=false;}
  function setMapStyle(style){
    const styles={
      topo:{layer:()=>L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',{maxZoom:17,attribution:'© OpenStreetMap contributors · rendu <a href="https://opentopomap.org">OpenTopoMap</a>'}),label:'⛰ Relief'},
      cycling:{layer:()=>L.tileLayer('https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png',{maxZoom:20,attribution:'© OpenStreetMap contributors · <a href="https://www.cyclosm.org">CyclOSM</a>'}),label:'🚴 Cyclisme'},
      standard:{layer:()=>L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',{maxZoom:19,attribution:'Tiles © <a href="https://www.esri.com/">Esri</a> — Sources: Esri, HERE, Garmin, OpenStreetMap contributors'}),label:'🗺 Classique'},
      satellite:{layer:()=>L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{maxZoom:19,attribution:'Tiles © <a href="https://www.esri.com/">Esri</a> — Sources: Esri, Maxar, Earthstar Geographics'}),label:'🛰 Satellite'},
      ign:{layer:()=>L.tileLayer.wms('https://data.geopf.fr/wms-r/wms?',{layers:'GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2',styles:'normal',format:'image/png',transparent:false,version:'1.3.0',crs:L.CRS.EPSG3857,attribution:'© <a href="https://www.ign.fr/">IGN</a> — Géoplateforme'}),label:'🇫🇷 Plan IGN'}
    };
    if(!routeMap||!styles[style])return;
    if(baseMapLayer)routeMap.removeLayer(baseMapLayer);
    selectedMapStyle=style;
    baseMapLayer=styles[style].layer().addTo(routeMap);
    const badge=document.querySelector('.map-badge');if(badge)badge.textContent=styles[style].label;
    const select=$('mapStyleSelect');if(select&&select.value!==style)select.value=style;
    try{localStorage.setItem('meteotrace-map-style',style);}catch(_e){}
  }
  function initRouteMap(){
    if(!window.L){$('mapWrap').hidden=false;$('routeMap').innerHTML='<p class="map-error">La bibliothèque cartographique n’a pas pu être chargée. Vérifiez votre connexion Internet.</p>';return false;}
    if(!routeMap){
      routeMap=L.map('routeMap',{scrollWheelZoom:false,zoomControl:true,attributionControl:true});
      routeMap.createPane('gpxRoutePane');
      // Couche dédiée au GPX, au-dessus des tuiles et sous les marqueurs.
      // Le Canvas évite les conflits de dimensions SVG dans certaines WebView Android.
      routeMap.getPane('gpxRoutePane').style.zIndex=450;
      routeMap.getPane('gpxRoutePane').style.pointerEvents='none';
      routeMap.createPane('weatherMarkersPane');
      routeMap.getPane('weatherMarkersPane').style.zIndex=660;
      routeLayer=L.layerGroup().addTo(routeMap);
      weatherLayer=L.layerGroup().addTo(routeMap);
      routeMap.on('click',()=>routeMap.scrollWheelZoom.disable());
      const styleSelect=$('mapStyleSelect');
      try{selectedMapStyle=localStorage.getItem('meteotrace-map-style')||'topo';}catch(_e){}
      if(styleSelect){styleSelect.value=selectedMapStyle;styleSelect.addEventListener('change',()=>setMapStyle(styleSelect.value));}
      setMapStyle(selectedMapStyle);
    }
    $('mapWrap').hidden=false;
    setTimeout(()=>routeMap.invalidateSize(),120);
    return true;
  }
  // Affichage plein écran de la carte avec retour direct au menu principal.
  const mapFullscreenBtn=$('mapFullscreenBtn');
  const mapReturnBtn=$('mapReturnBtn');
  const mapSection=$('mapWrap');
  async function setMapFullscreen(active,returnToMenu=false){
    if(!mapSection)return;
    if(active){
      // Demande le vrai plein écran quand le navigateur/WebView le permet.
      // Le mode CSS reste le repli pour iOS/Safari et les WebView sans Fullscreen API.
      try{
        if(!document.fullscreenElement && mapSection.requestFullscreen){
          await mapSection.requestFullscreen({navigationUI:'hide'});
        }
      }catch(_err){ /* Le plein écran CSS prend le relais. */ }
      mapSection.classList.add('map-is-fullscreen');
      document.body.classList.add('map-view-active');
    }else{
      mapSection.classList.remove('map-is-fullscreen');
      document.body.classList.remove('map-view-active');
      if(document.fullscreenElement && document.exitFullscreen){
        try{await document.exitFullscreen();}catch(_err){ /* Déjà quitté par le système. */ }
      }
    }
    if(mapFullscreenBtn){mapFullscreenBtn.setAttribute('aria-pressed',String(active));mapFullscreenBtn.textContent=active?'↙ Réduire':'⛶ Plein écran';}
    if(routeMap){setTimeout(()=>{routeMap.invalidateSize({pan:false});},250);}
    if(!active && returnToMenu){
      const home=$('homeSection');
      if(home){home.scrollIntoView({behavior:'smooth',block:'start'});}
      document.querySelectorAll('.bottom-nav-item').forEach(item=>item.classList.toggle('is-active',item.dataset.nav==='home'));
    }
  }
  mapFullscreenBtn?.addEventListener('click',()=>setMapFullscreen(!mapSection.classList.contains('map-is-fullscreen')));
  mapReturnBtn?.addEventListener('click',()=>setMapFullscreen(false,true));
  document.addEventListener('fullscreenchange',()=>{
    if(!document.fullscreenElement && mapSection?.classList.contains('map-is-fullscreen')){
      mapSection.classList.remove('map-is-fullscreen');document.body.classList.remove('map-view-active');
      if(mapFullscreenBtn){mapFullscreenBtn.setAttribute('aria-pressed','false');mapFullscreenBtn.textContent='⛶ Plein écran';}
      if(routeMap)setTimeout(()=>routeMap.invalidateSize({pan:false}),180);
    }
  });
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&mapSection?.classList.contains('map-is-fullscreen'))setMapFullscreen(false,false);});

  function renderMap(t,rows){
    if(!initRouteMap())return;
    routeLayer.clearLayers();weatherLayer.clearLayers();mapMarkersByKm.clear();
    const latlngs=t.points.map(p=>[p.lat,p.lon]);
    // Double trait GPX : contour blanc + ligne bleu électrique.
    // Un renderer Canvas dédié évite que les règles CSS SVG du profil altimétrique
    // ou le moteur WebView Android ne masquent le tracé.
    const routeRenderer=L.canvas({pane:'gpxRoutePane',padding:0.5});
    L.polyline(latlngs,{pane:'gpxRoutePane',renderer:routeRenderer,color:'#ffffff',weight:12,opacity:1,lineCap:'round',lineJoin:'round',interactive:false}).addTo(routeLayer);
    const line=L.polyline(latlngs,{pane:'gpxRoutePane',renderer:routeRenderer,color:'#006fe6',weight:7,opacity:1,lineCap:'round',lineJoin:'round',interactive:false}).addTo(routeLayer);
    line.bringToFront();
    const start=t.points[0],end=t.points[t.points.length-1];
    L.marker([start.lat,start.lon],{icon:L.divIcon({className:'route-pin-wrap',html:'<span class="route-pin start-pin">D</span>',iconSize:[30,30],iconAnchor:[15,15]})}).bindPopup('<strong>Départ</strong><br>0 km').addTo(routeLayer);
    L.marker([end.lat,end.lon],{icon:L.divIcon({className:'route-pin-wrap',html:'<span class="route-pin finish-pin">A</span>',iconSize:[30,30],iconAnchor:[15,15]})}).bindPopup(`<strong>Arrivée</strong><br>${fmt(t.distance,1)} km`).addTo(routeLayer);
    rows.forEach(r=>{
      const p=pointAtDistance(t.points,r.km);
      const icon=L.divIcon({className:'weather-pin-wrap',html:`<span class="weather-pin">${weatherIcon(r.code)}</span>`,iconSize:[34,34],iconAnchor:[17,17]});
      const marker=L.marker([p.lat,p.lon],{icon,pane:'weatherMarkersPane'}).bindPopup(`<div class="map-popup"><strong>${fmt(r.km,1)} km</strong><br>${weatherIcon(r.code)} ${weatherLabel(r.code)}<br><b>${fmt(r.temp)} °C</b><br>🌧️ ${fmt(r.rain)} % · 💨 ${fmt(r.windSpeed)} km/h<br>Rafales ${fmt(r.gust)} km/h<br>Passage estimé : ${r.time.toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'})}</div>`).addTo(weatherLayer);
      mapMarkersByKm.set(Number(r.km.toFixed(2)),marker);
    });
    const routeBounds=line.getBounds();
    // La carte vient parfois d'être révélée après avoir été masquée : attendre
    // que le navigateur calcule sa vraie taille avant le cadrage du parcours.
    setTimeout(()=>{
      if(!routeMap || !routeMap.getContainer().isConnected)return;
      routeMap.invalidateSize({pan:false});
      routeMap.fitBounds(routeBounds,{padding:[28,28],maxZoom:13,animate:false});
    },180);
  }
  function focusMapAtKm(km){
    if(!routeMap)return;
    const key=Number(km.toFixed(2));let marker=mapMarkersByKm.get(key);
    if(!marker){let best=Infinity;for(const [k,m] of mapMarkersByKm){if(Math.abs(k-km)<best){best=Math.abs(k-km);marker=m;}}}
    if(marker){$('mapWrap').hidden=false;setTimeout(()=>{routeMap.invalidateSize();routeMap.setView(marker.getLatLng(),Math.max(routeMap.getZoom(),12));marker.openPopup();},100);}
  }
  function updateRefreshLabel(){
    const label=$('lastRefreshLabel');
    if(label) label.textContent=lastRefreshAt?`Dernière mise à jour : ${new Date(lastRefreshAt).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'})}`:'Dernière mise à jour : —';
  }
  async function fetchRouteWeather(t,speed,start,date,announce=true){
    if(refreshInProgress) return;
    refreshInProgress=true;
    const refreshBtn=$('refreshNowBtn'); if(refreshBtn) refreshBtn.disabled=true;
    const interval=weatherInterval(t.distance),samples=makeWeatherSamples(t,interval),rows=new Array(samples.length);
    try{
      let cursor=0,done=0;
      async function worker(){while(cursor<samples.length){const i=cursor++,p=samples[i],next=samples[Math.min(i+1,samples.length-1)],km=p.km,eta=new Date(start.getTime()+km/speed*3600000);const data=await getWeather(p.lat,p.lon,date),h=closestHour(data,eta),hour=data.hourly;rows[i]={km,time:eta,temp:hour.temperature_2m[h],code:hour.weather_code[h],rain:hour.precipitation_probability[h],mm:hour.precipitation[h],windSpeed:hour.wind_speed_10m[h],gust:hour.wind_gusts_10m[h],wind:windBadge(hour.wind_speed_10m[h],hour.wind_direction_10m[h],bearing(p,next))};done++;if(announce)setStatus(`Actualisation météo… ${done}/${samples.length}`);}}
      await Promise.all(Array.from({length:Math.min(4,samples.length)},worker));
      renderProfile(t,rows,interval);renderMap(t,rows);renderResults(rows,interval);lastRefreshAt=Date.now();updateRefreshLabel();
      $('weatherRefreshPanel').hidden=false;
      if(announce)setStatus(`Météo actualisée à ${new Date(lastRefreshAt).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'})}. ${rows.length} points vérifiés.`, 'success');
      return true;
    }catch(err){
      console.error(err);
      if(announce)setStatus(`Actualisation impossible : ${err.message}. Les dernières prévisions affichées sont conservées.`, 'error');
      return false;
    }finally{refreshInProgress=false;if(refreshBtn)refreshBtn.disabled=false;}
  }
  function startAutoRefresh(){
    if(refreshTimer)clearInterval(refreshTimer);
    refreshTimer=setInterval(()=>{if(document.visibilityState==='visible'&&lastAnalysis&&!refreshInProgress)fetchRouteWeather(lastAnalysis.track,lastAnalysis.speed,lastAnalysis.start,lastAnalysis.date,true);},REFRESH_INTERVAL_MS);
    $('weatherRefreshPanel').hidden=false;
    $('refreshStatus').textContent='Automatique toutes les 15 minutes · Wi-Fi et données mobiles';
    updateRefreshLabel();
  }
  $('refreshNowBtn')?.addEventListener('click',()=>{if(lastAnalysis)fetchRouteWeather(lastAnalysis.track,lastAnalysis.speed,lastAnalysis.start,lastAnalysis.date,true);});
  document.addEventListener('visibilitychange',()=>{
    if(document.visibilityState==='visible'&&lastAnalysis&&Date.now()-lastRefreshAt>=REFRESH_INTERVAL_MS&&!refreshInProgress){fetchRouteWeather(lastAnalysis.track,lastAnalysis.speed,lastAnalysis.start,lastAnalysis.date,true);}
  });

  form.addEventListener('submit',async e=>{e.preventDefault();$('summaryBox').hidden=true;$('profileWrap').hidden=true;$('resultsWrap').hidden=true;const file=fileInput.files?.[0];if(!file){setStatus('Sélectionnez un fichier GPX avant de lancer le calcul.','error');return;}const speed=speedSelect.value==='custom'?Number($('customSpeedInput').value):Number(speedSelect.value);if(!Number.isFinite(speed)||speed<=0||speed>60){setStatus('La vitesse doit être comprise entre 1 et 60 km/h.','error');return;}const date=$('dateInput').value,time=$('timeInput').value;if(!date||!time){setStatus('Renseignez la date et l’heure de départ.','error');return;}const start=new Date(`${date}T${time}:00`);if(Number.isNaN(start.getTime())){setStatus('Date ou heure invalide.','error');return;}const now=new Date();const days=(new Date(`${date}T12:00:00`)-new Date(`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}T12:00:00`))/86400000;if(days>16||days<0){setStatus('Les prévisions horaires sont disponibles pour aujourd’hui et jusqu’à 16 jours. Choisissez une date dans cette période.','error');return;}
    const btn=form.querySelector('[type=submit]');btn.disabled=true;btn.textContent='Analyse météo en cours…';setStatus('Lecture de la trace GPX…');try{track=parseGPX(await file.text());renderSummary(track,speed,start);lastAnalysis={track,speed,start,date};lastRefreshAt=0;renderMap(track,[]);setStatus('Trace GPX affichée sur la carte. Calcul des prévisions météo…');const refreshed=await fetchRouteWeather(track,speed,start,date,false);if(!refreshed)throw Error('La trace GPX est affichée, mais les prévisions météo sont indisponibles. Vérifiez la connexion puis actualisez.');startAutoRefresh();setStatus(`Analyse terminée : ${fmt(track.distance,1)} km. Trace GPX affichée sur la carte. Actualisation automatique toutes les 15 minutes. Prévisions fournies par Open-Meteo.`,'success');}catch(err){console.error(err);setStatus(err.message||'Une erreur inattendue est survenue.','error');}finally{btn.disabled=false;btn.textContent='Calculer la météo du parcours';}});
  fileInput.addEventListener('change',()=>{if(fileInput.files?.[0]){const f=fileInput.files[0];if(!f.name.toLowerCase().endsWith('.gpx')){fileInput.value='';setStatus('Format non reconnu : choisissez un fichier .gpx.','error');return;}setStatus(`Fichier sélectionné : ${f.name} (${(f.size/1024).toFixed(0)} Ko).`,'success');}});
  $('installBtn')?.addEventListener('click',async()=>{if(window.deferredPrompt){window.deferredPrompt.prompt();await window.deferredPrompt.userChoice;window.deferredPrompt=null;$('installBtn').hidden=true;}});
  // Navigation mobile : accès direct aux quatre espaces principaux.
  const navItems=[...document.querySelectorAll('.bottom-nav-item')];
  navItems.forEach(item=>item.addEventListener('click',()=>{navItems.forEach(x=>x.classList.toggle('is-active',x===item));}));
  const navTargets=[['home','homeSection'],['route','mapWrap'],['weather','resultsWrap'],['settings','settingsSection']];
  if('IntersectionObserver' in window){
    const navObserver=new IntersectionObserver(entries=>{
      const visible=entries.filter(entry=>entry.isIntersecting).sort((a,b)=>b.intersectionRatio-a.intersectionRatio)[0];
      if(!visible)return;
      const match=navTargets.find(([,id])=>id===visible.target.id);
      if(match)navItems.forEach(item=>item.classList.toggle('is-active',item.dataset.nav===match[0]));
    },{rootMargin:'-18% 0px -62% 0px',threshold:[0,.15,.35]});
    navTargets.forEach(([,id])=>{const el=$(id);if(el)navObserver.observe(el);});
  }

  // Suivi GPS à l'écran (le navigateur suspend ce suivi lorsque l'application est réellement arrêtée).
  let gpsWatchId=null, gpsPaused=false, gpsLastFix=null, gpsTotalMeters=0, gpsMarker=null, gpsAccuracyCircle=null;
  const gpsStart=$('gpsStartBtn'), gpsPause=$('gpsPauseBtn'), gpsStop=$('gpsStopBtn');
  const gpsMsg=$('gpsMessage');
  const gpsFmt=(n,d=1)=>Number.isFinite(n)?n.toFixed(d).replace('.',','):'—';
  function gpsState(label){$('gpsState').textContent=label;}
  function nearestRouteDistanceKm(lat,lon){
    if(!track?.points?.length)return null;
    let best=Infinity;
    for(let i=0;i<track.points.length;i+=Math.max(1,Math.floor(track.points.length/2500))){
      const p=track.points[i], d=haversine({lat,lon},{lat:p.lat,lon:p.lon})*1000;
      if(d<best)best=d;
    }
    return best/1000;
  }
  function gpsFix(pos){
    const c=pos.coords, lat=c.latitude, lon=c.longitude;
    if(!Number.isFinite(lat)||!Number.isFinite(lon))return;
    if(gpsLastFix){
      const dt=(pos.timestamp-gpsLastFix.time)/1000;
      const step=haversine(gpsLastFix,{lat,lon})*1000;
      // Écarte les sauts GPS manifestement aberrants.
      if(dt>0 && dt<120 && step<Math.max(250,dt*55))gpsTotalMeters+=step;
    }
    gpsLastFix={lat,lon,time:pos.timestamp};
    $('gpsSpeed').textContent=(Number.isFinite(c.speed)&&c.speed>=0?gpsFmt(c.speed*3.6,1):'—')+' km/h';
    $('gpsDistance').textContent=gpsFmt(gpsTotalMeters/1000,2)+' km';
    $('gpsAltitude').textContent=Number.isFinite(c.altitude)?gpsFmt(c.altitude,0)+' m':'— m';
    if(routeMap && window.L){
      if(!gpsMarker)gpsMarker=L.marker([lat,lon],{icon:L.divIcon({className:'',html:'<span class="gps-position-marker"></span>',iconSize:[20,20],iconAnchor:[10,10]}),zIndexOffset:1200}).addTo(routeMap);
      else gpsMarker.setLatLng([lat,lon]);
      if(c.accuracy && c.accuracy<500){
        if(!gpsAccuracyCircle)gpsAccuracyCircle=L.circle([lat,lon],{radius:c.accuracy,color:'#0878f9',weight:1,fillOpacity:.08,interactive:false}).addTo(routeMap);
        else gpsAccuracyCircle.setLatLng([lat,lon]).setRadius(c.accuracy);
      }
    }
    const deviation=nearestRouteDistanceKm(lat,lon);
    $('gpsDeviation').textContent=deviation===null?'Pas de GPX':gpsFmt(deviation*1000,0)+' m';
    if(deviation!==null && deviation>0.15)gpsMsg.textContent='Attention : vous semblez à plus de 150 m du tracé GPX.';
    else gpsMsg.textContent='Position GPS actualisée · précision ±'+gpsFmt(c.accuracy,0)+' m.';
  }
  function gpsError(err){
    const messages={1:'Autorisation de localisation refusée. Autorisez la position dans les réglages.',2:'Position GPS indisponible. Vérifiez le GPS du téléphone.',3:'Délai de localisation dépassé.'};
    gpsMsg.textContent=messages[err.code]||'Erreur de géolocalisation.';
    gpsState('GPS indisponible');
  }
  function stopGpsWatch(){if(gpsWatchId!==null){navigator.geolocation.clearWatch(gpsWatchId);gpsWatchId=null;}}
  gpsStart?.addEventListener('click',()=>{
    if(!('geolocation' in navigator)){gpsMsg.textContent='La géolocalisation n’est pas disponible dans ce navigateur.';return;}
    if(!window.isSecureContext && location.hostname!=='localhost'){gpsMsg.textContent='La géolocalisation exige HTTPS.';return;}
    stopGpsWatch();gpsPaused=false;gpsLastFix=null;gpsTotalMeters=0;
    gpsStart.disabled=true;gpsPause.disabled=false;gpsStop.disabled=false;gpsPause.textContent='Ⅱ Pause';gpsState('Recherche GPS…');
    gpsMsg.textContent='Recherche des satellites… Acceptez la demande d’autorisation.';
    gpsWatchId=navigator.geolocation.watchPosition(gpsFix,gpsError,{enableHighAccuracy:true,maximumAge:2000,timeout:20000});
  });
  gpsPause?.addEventListener('click',()=>{
    if(!gpsPaused){stopGpsWatch();gpsPaused=true;gpsPause.textContent='▶ Reprendre';gpsState('En pause');gpsMsg.textContent='Suivi mis en pause.';}
    else{gpsPaused=false;gpsState('Recherche GPS…');gpsPause.textContent='Ⅱ Pause';gpsWatchId=navigator.geolocation.watchPosition(gpsFix,gpsError,{enableHighAccuracy:true,maximumAge:1000,timeout:20000});}
  });
  gpsStop?.addEventListener('click',()=>{
    stopGpsWatch();gpsPaused=false;gpsStart.disabled=false;gpsPause.disabled=true;gpsStop.disabled=true;gpsPause.textContent='Ⅱ Pause';gpsState('GPS arrêté');gpsMsg.textContent='Suivi arrêté. Distance de cette session : '+gpsFmt(gpsTotalMeters/1000,2)+' km.';
  });
  window.addEventListener('pagehide',stopGpsWatch);

})();
