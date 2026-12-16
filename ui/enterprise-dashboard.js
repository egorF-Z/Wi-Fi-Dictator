const ZONES = [
  ['open_a','Open Space A'],['open_b','Open Space B'],['meeting_01','Переговорная 1'],['meeting_02','Переговорная 2'],['meeting_03','Переговорная 3'],
  ['meeting_04','Переговорная 4'],['meeting_05','Переговорная 5'],['meeting_06','Переговорная 6'],['meeting_07','Переговорная 7'],['meeting_08','Переговорная 8'],
  ['meeting_09','Переговорная 9'],['meeting_10','Переговорная 10'],['kitchen','Кухня'],['entrance','Вход'],['server_room','Серверная'],
  ['accounting','Бухгалтерия'],['focus_01','Фокус 1'],['focus_02','Фокус 2'],['focus_03','Фокус 3'],['focus_04','Фокус 4'],
];
const token = localStorage.getItem('ruview-api-token');
const headers = token ? { authorization: `Bearer ${token}` } : {};
const byId = id => document.getElementById(id);
let analytics = { daily: [], by_weekday: [], peak_hours: [] };

function roleFromToken(value) {
  try { const payload = JSON.parse(atob(value.split('.')[1].replace(/-/g,'+').replace(/_/g,'/'))); const r = payload.role ?? payload.roles?.[0] ?? payload.groups?.[0]; return String(r ?? 'Viewer').split('/').at(-1); }
  catch { return 'Viewer'; }
}
const role = roleFromToken(token ?? '');
const viewer = role === 'Viewer';
const admin = role === 'Admin';
const facility = role === 'FacilityManager';
const security = role === 'Security';
if (!admin) byId('fleet-panel').hidden = true;
if (!admin && !facility) byId('analytics-panel').hidden = true;
if (security) byId('security-panel').hidden = false;

function drawFloorplan() {
  const svg = byId('floorplan');
  const ns = 'http://www.w3.org/2000/svg';
  ZONES.forEach(([id,label], index) => {
    const col = index % 5, row = Math.floor(index / 5), x = 14 + col * 196, y = 16 + row * 134;
    const group = document.createElementNS(ns,'g'); group.dataset.zone = id;
    const rect = document.createElementNS(ns,'rect'); rect.setAttribute('x',x); rect.setAttribute('y',y); rect.setAttribute('width',180); rect.setAttribute('height',116); rect.setAttribute('class','zone unknown');
    const title = document.createElementNS(ns,'title'); title.textContent = label; rect.append(title);
    const name = document.createElementNS(ns,'text'); name.setAttribute('x',x+12); name.setAttribute('y',y+42); name.setAttribute('class','zone-label'); name.textContent = label;
    const state = document.createElementNS(ns,'text'); state.setAttribute('x',x+12); state.setAttribute('y',y+72); state.setAttribute('class','zone-state'); state.textContent = 'Нет данных';
    group.append(rect,name,state); svg.append(group);
  });
}
function roomStatus(status) { return status === 'occupied' ? 'Занято' : status === 'free' ? 'Свободно' : 'Нет данных'; }
function updateMap(zonePayload, roomPayload) {
  const zones = Array.isArray(zonePayload?.zones) ? zonePayload.zones : [];
  const rooms = new Map((roomPayload?.rooms ?? []).map(room => [room.room_id, room]));
  for (const [id] of ZONES) {
    const element = byId('floorplan').querySelector(`[data-zone="${CSS.escape(id)}"]`);
    const item = zones.find(zone => zone.zone === id || zone.room === id);
    const room = rooms.get(id);
    const status = room?.status ?? (item?.presence_probability >= .65 ? 'occupied' : item?.presence_probability <= .35 ? 'free' : 'unknown');
    const klass = status === 'occupied' ? 'busy' : status === 'free' ? 'free' : 'unknown';
    element.querySelector('rect').setAttribute('class',`zone ${klass}`);
    const state = element.querySelector('.zone-state');
    const bookingGhost = room?.booking_status === 'no_show_confirmed';
    state.textContent = bookingGhost ? 'Бронь без людей' : roomStatus(status);
  }
}
async function get(path) {
  const response = await fetch(path,{headers,credentials:'same-origin',signal:AbortSignal.timeout(6000)});
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}
function renderFleet(payload, rollout) {
  const nodes = Array.isArray(payload?.nodes) ? payload.nodes : [];
  const groups = { canary:[], 'prod-group-1':[], 'prod-group-2':[] };
  nodes.forEach(node => groups[node.rollout_group in groups ? node.rollout_group : 'prod-group-1'].push(node));
  byId('fleet-groups').replaceChildren(...Object.entries(groups).map(([name,list]) => {
    const card=document.createElement('div'); card.className='fleet-group';
    const live=list.filter(node=>node.status==='active').length;
    const title=document.createElement('strong'); title.textContent=name;
    const text=document.createElement('span'); text.textContent=`${live}/${list.length} онлайн · ошибок движка: ${list.reduce((sum,node)=>sum+(node.engine_error_count??0),0)}`;
    card.append(title,text); return card;
  }));
  if (rollout) byId('ota-progress').textContent=`OTA: ${rollout.status} · ${rollout.group ?? '—'} · этапы ${rollout.completedGroups?.length ?? 0}/3`;
  const last = nodes.map(node=>node.last_calibration_at).filter(Boolean).sort().at(-1);
  byId('calibration-summary').textContent=`Последняя калибровка: ${last ? new Date(last).toLocaleString() : 'нет данных от API'}`;
}
function renderAnalytics(payload) {
  analytics = { daily: payload?.daily ?? [], by_weekday: payload?.by_weekday ?? [], peak_hours: payload?.peak_hours ?? [] };
  const chartRows = analytics.by_weekday.length ? analytics.by_weekday : analytics.daily;
  const chart=byId('analytics-chart'); chart.replaceChildren();
  const max=Math.max(1,...chartRows.map(row=>Number(row.occupancy_ratio)||0));
  for(const row of chartRows.slice(-7)) {
    const wrap=document.createElement('div'); wrap.className='bar-wrap';
    const value=document.createElement('span'); value.className='bar-value'; value.textContent=`${Math.round((row.occupancy_ratio||0)*100)}%`;
    const bar=document.createElement('div'); bar.className='bar'; bar.style.height=`${Math.max(2,(row.occupancy_ratio||0)/max*130)}px`;
    const label=document.createElement('span'); label.className='bar-label'; label.textContent=row.weekday ?? row.date ?? '';
    wrap.append(value,bar,label); chart.append(wrap);
  }
  byId('peak-hours').textContent=payload?.peak_hours?.length ? `Пиковые часы: ${payload.peak_hours.map(item=>`${String(item.hour).padStart(2,'0')}:00 (${Math.round(item.occupancy_ratio*100)}%)`).join(' · ')}` : '';
  byId('analytics-state').textContent=chartRows.length ? 'Показаны агрегаты API; индивидуальные данные не загружаются.' : 'Исторические агрегаты появятся после накопления данных.';
}
function download(name, type, content) { const a=document.createElement('a'); a.href=URL.createObjectURL(new Blob([content],{type})); a.download=name; a.click(); URL.revokeObjectURL(a.href); }
byId('export-json').addEventListener('click',()=>download('ruview-office-analytics.json','application/json',JSON.stringify(analytics,null,2)));
byId('export-csv').addEventListener('click',()=>download('ruview-office-analytics.csv','text/csv;charset=utf-8',['series,period,occupancy_ratio',...analytics.daily.map(row=>`daily,${row.date},${row.occupancy_ratio}`),...analytics.by_weekday.map(row=>`weekday,${row.weekday},${row.occupancy_ratio}`),...analytics.peak_hours.map(row=>`peak_hour,${String(row.hour).padStart(2,'0')}:00,${row.occupancy_ratio}`)].join('\n')));

async function refresh() {
  const tasks=[admin || facility ? get('/api/v1/zones') : Promise.resolve({zones:[]}),get('/api/v1/zones/rooms')];
  if(admin) tasks.push(get('/api/v1/fleet/status').catch(()=>({nodes:[]})));
  if(admin || facility) tasks.push(get('/api/v1/analytics/history?days=30').catch(()=>null));
  if(security) tasks.push(get('/api/v1/security/alerts').catch(()=>({alerts:[]})));
  const results=await Promise.all(tasks);
  updateMap(results[0],results[1]);
  let index=2;
  if(admin){renderFleet(results[index],results[index]?.rollout);index++;}
  if(admin || facility) renderAnalytics(results[index++]);
  if(security){const alerts=results[index]?.alerts??[];byId('security-alerts').textContent=alerts.length?alerts.map(alert=>`${alert.severity}: ${alert.zone_id} · ${alert.occurred_at}`).join('\n'):'Охранных событий нет или API недоступен.';}
  byId('live-state').textContent=`Обновлено ${new Date().toLocaleTimeString()} · роль ${role}`;
}
drawFloorplan();
refresh().catch(error=>{byId('live-state').textContent=`Нет связи: ${error.message}`;});
setInterval(()=>refresh().catch(error=>{byId('live-state').textContent=`Нет связи: ${error.message}`;}),10_000);
