const $ = (q,root=document)=>root.querySelector(q);
const $$ = (q,root=document)=>Array.from(root.querySelectorAll(q));

// Заменяем смоджи на URL изображений
const AVATARS = [
  "https://i.pinimg.com/736x/16/ee/04/16ee04924d81c05382e2faa8f9964048.jpg",
  "https://media.tenor.com/gvjH24AtYM0AAAAi/minion-minions.gif",
  "https://tse1.mm.bing.net/th/id/OIP.MBnJ4AY-4PfMVnsMuN4CcwHaFj?r=0&rs=1&pid=ImgDetMain&o=7&rm=3",
  "https://media.tenor.com/sqtBgXVRR_4AAAAM/mellstroy.gif",
  "https://tse1.mm.bing.net/th/id/OIP.J5CP1f_vRKmjvN5TVxUZCQHaHa?rs=1&pid=ImgDetMain",
  "https://th.bing.com/th/id/OIP.FSZkHP8Ap50Tuczvzc2wSAHaJ4?rs=1&pid=ImgDetMain",
  "https://tse1.mm.bing.net/th/id/OIP.s04RQXfBUb7O7TuFRR00NQHaHa?rs=1&pid=ImgDetMain",
  "https://tse2.mm.bing.net/th/id/OIP.v9Ozf9Wtxg4oopibfTNqTwHaEK?r=0&rs=1&pid=ImgDetMain&o=7&rm=3",
  "https://i.kym-cdn.com/entries/icons/facebook/000/042/329/playboicarti.jpg",
  "https://th.bing.com/th?id=OIF.Ryf%2bRhE5t2xq7lit%2f7jstg&r=0&rs=1&pid=ImgDetMain&o=7&rm=3",
  "https://tse3.mm.bing.net/th/id/OIP.8nS95uAodjty0T4Te1lQ5gHaHw?r=0&rs=1&pid=ImgDetMain&o=7&rm=3",
  "https://i.pinimg.com/736x/16/ee/04/16ee04924d81c05382e2faa8f9964048.jpg",
  "https://giffiles.alphacoders.com/350/35095.gif",
  "https://i.pinimg.com/736x/c6/57/c9/c657c9a8e5d96481829a6dae8eca1a15.jpg",
  "https://th.bing.com/th/id/R.19321a3cd83c9f164e7fb36ff6d76c0b?rik=xnv2RHrUP0VL7Q&riu=http%3a%2f%2fpristor.ru%2fwp-content%2fuploads%2f2018%2f12%2f%d0%a1%d0%b0%d0%bc%d1%8b%d0%b5-%d0%ba%d1%80%d0%b0%d1%81%d0%b8%d0%b2%d1%8b%d0%b5-%d0%b0%d0%bd%d0%b8%d0%bc%d0%b5-%d0%ba%d0%b0%d1%80%d1%82%d0%b8%d0%bd%d0%ba%d0%b8-%d0%bd%d0%b0-%d0%b0%d0%b2%d1%83-%d0%bf%d0%be%d0%b4%d0%b1%d0%be%d1%80%d0%ba%d0%b0-26.jpg&ehk=tf4yeOAzseB1GttU3qcVlr5BnshqYk1q2o%2feRiFvSgc%3d&risl=&pid=ImgRaw&r=0",

];  

let ws = null;
let me = null; // {id,name,avatar}
let state = { players: [], stakes: {}, odds: {}, countdown: null, running: false, pot: 0, winner_id: null, promo_used: false };
let promoCooldownLeft = 0; // seconds
let promoCooldownTimer = null;

function fmt(n){ return (n||0).toLocaleString('en-US'); }

function renderLogin(){
  const app = document.getElementById('app');
  app.innerHTML = document.getElementById('tpl-login').innerHTML;
  const avRoot = document.getElementById('avatars');
  AVATARS.forEach((url, idx)=>{
    const img = document.createElement('img');
    img.className = 'avatar-option';
    img.src = url;
    img.dataset.avatar = url;
    img.onclick = ()=>{
      $$('.avatar-option').forEach(x=>x.classList.remove('selected'));
      img.classList.add('selected');
      avRoot.dataset.selected = url;
    };
    avRoot.appendChild(img);
  });
  
  // Выбираем первый аватар по умолчанию
  if (AVATARS.length > 0) {
    avRoot.querySelector('.avatar-option').classList.add('selected');
    avRoot.dataset.selected = AVATARS[0];
  }

  $('#applyPromoBtn').onclick = applyPromoCode;
  $('#promoCode').addEventListener('keypress', (e)=>{
    if(e.key === 'Enter') applyPromoCode();
  });

  $('#startBtn').onclick = async ()=>{
    const name = $('#nickname').value.trim() || `Player${Math.floor(Math.random()*1000)}`;
    const password = $('#password')?.value?.trim() || 'any';
    const avatar = avRoot.dataset.selected || AVATARS[0];
    localStorage.setItem('wheel_user', JSON.stringify({name, avatar, password}));
    connectWS(name, avatar, password);
  }
}

function applyPromoCode() {
  const code = $('#promoCode').value.trim();
  const status = $('#promoStatus');
  
  if (code.toUpperCase() === 'LITVIN') {
    status.innerHTML = '<span class="text-green-400">✅ Промокод активирован! +$10,000 на баланс</span>';
    status.classList.add('promo-success');
    setTimeout(() => status.classList.remove('promo-success'), 2000);
  } else if (code) {
    status.innerHTML = '<span class="text-red-400">❌ Неверный промокод</span>';
  } else {
    status.innerHTML = '<span class="text-yellow-400">ℹ️ Введите промокод LITVIN</span>';
  }
}

function connectWS(name, avatar, password){
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws?name=${encodeURIComponent(name)}&avatar=${encodeURIComponent(avatar)}&password=${encodeURIComponent(password||'any')}`);

  ws.onopen = ()=>{ me = {name, avatar}; renderGame(); };
  ws.onmessage = (ev)=>{
    const msg = JSON.parse(ev.data);
    if(msg.type==='state'){ applyState(msg.data); }
    else if(msg.type==='log'){ pushLog(msg.text); }
    else if(msg.type==='result'){ onSpinResult(msg.data); }
    else if(msg.type==='promo_result'){ 
      $('#gamePromoStatus').innerHTML = msg.success ? 
        '<span class="text-green-400">✅ +$10,000 начислено!</span>' : 
        '<span class="text-red-400">❌ ' + msg.message + '</span>';
      if (msg.success) {
        // запускаем локальный КД сразу (не ждём следующее состояние)
        promoCooldownLeft = Math.max(promoCooldownLeft, 40);
        startPromoCooldown();
        updatePromoUI();
      }
    }
  };
  ws.onclose = ()=>{ pushLog('❌ Соединение закрыто'); renderLogin(); };
}

function send(data){ if(ws && ws.readyState===1){ ws.send(JSON.stringify(data)); } }

function renderGame(){
  const app = document.getElementById('app');
  app.innerHTML = document.getElementById('tpl-game').innerHTML;
  $('#betBtn').onclick = ()=>{
    const amount = parseInt($('#betAmount').value,10);
    if(!amount || amount<=0){ return; }
    send({type:'bet', amount});
  };
  const betInput = document.getElementById('betAmount');
  if (betInput) {
    betInput.addEventListener('keydown', (e)=>{
      if (e.key === 'Enter' && !e.repeat) {
        e.preventDefault();
        const amount = parseInt($('#betAmount').value,10);
        if(!amount || amount<=0){ return; }
        const betBtn = document.getElementById('betBtn');
        if (betBtn && betBtn.disabled) { return; }
        send({type:'bet', amount});
      }
    });
  }
  $('#leaveBtn').onclick = ()=>{ if(ws){ ws.close(); } };
  $('#gameApplyPromoBtn').onclick = ()=>{
    const code = $('#gamePromoCode').value.trim();
    send({type:'promo', code});
  };
  // earn feature disabled
  const allIn = document.getElementById('allInBtn');
  if (allIn) {
    allIn.onclick = ()=>{ send({type:'all_in'}); };
  }
  pushLog('✅ Подключено. Добро пожаловать!');
  requestAnimationFrame(drawWheel);
  startStatsPolling();
}

function pushLog(t){
  const root = $('#log');
  const row = document.createElement('div');
  row.className='text-sm text-slate-300';
  row.textContent = `[${new Date().toLocaleTimeString()}] ${t}`;
  root.appendChild(row);
  root.scrollTop = root.scrollHeight;
}

function applyState(s){
  state = s;
  $('#myBalance').textContent = fmt(state.me_balance);
  $('#totalPot').textContent = ' + ' + fmt(state.pot || 0);
  $('#participantsCount').textContent = Object.keys(state.stakes || {}).length;
  $('#promoUsed').textContent = state.promo_used ? 'Да' : 'Нет';
  
  $('#roundTicker').textContent = state.running ? 'Идёт спин…' : (state.countdown>0 ? `Спин через ${state.countdown} с` : 'Ожидаем ставки…');
  const cd = $('#countdown');
  cd.textContent = state.countdown>0 ? `${state.countdown}` : '';

  // Блокируем ставки за 1.5с до спина (приближенно по целым секундам: при показе 1)
  const betBtn = $('#betBtn');
  const betInput = $('#betAmount');
  const allInBtn = $('#allInBtn');
  const freeze = state.running || (state.countdown > 0 && state.countdown <= 1);
  if (betBtn) betBtn.disabled = freeze;
  if (betInput) betInput.disabled = freeze;
  if (allInBtn) allInBtn.disabled = freeze;

  // Промокод: ограничения и локальный таймер КД
  const promoInput = $('#gamePromoCode');
  const promoBtn = $('#gameApplyPromoBtn');
  if (promoInput && promoBtn) {
    // синхронизируем локальный КД с серверным и обновляем UI
    promoCooldownLeft = Math.max(promoCooldownLeft, s.promo_cooldown_left || 0);
    startPromoCooldown();
    updatePromoUI();
  }

  // Online
  const online = $('#online');
  online.innerHTML = '';
  state.players.forEach(p=>{
    const pill = document.createElement('div');
    const isMe = p.id === me?.id;
    pill.className = `flex items-center gap-2 ${isMe ? 'bg-violet-600/70' : 'bg-slate-800/70'} border border-white/5 rounded-full px-3 py-1`;
    pill.innerHTML = `<img src="${p.avatar}" class="player-avatar" alt="${p.name}" /><span class="text-sm font-semibold">${isMe ? 'ТЫ' : p.name}</span>`;
    online.appendChild(pill);
  });

  // Odds
  const oddsRoot = $('#odds');
  oddsRoot.innerHTML = '';
  const entries = Object.entries(state.odds).sort((a,b)=>b[1]-a[1]);
  entries.forEach(([pid, perc])=>{
    const p = state.players.find(x=>x.id===pid);
    const isMe = pid === me?.id;
    const amount = state.stakes[pid]||0;
    const row = document.createElement('div');
    row.className = `flex items-center justify-between ${isMe ? 'bg-violet-600/20 border-violet-500/50' : 'bg-slate-800/60 border-white/5'} rounded-xl px-3 py-2 border`;
    row.innerHTML = `<div class="flex items-center gap-2"><img src="${p?.avatar||AVATARS[0]}" class="odds-avatar" alt="${p?.name||pid}" /><div><div class="font-semibold">${isMe ? 'ТЫ' : p?.name||pid}</div><div class="text-xs text-slate-400">Ставка: ${fmt(amount)}</div></div></div><div class="text-lg font-extrabold">${(perc*100).toFixed(1)}%</div>`;
    oddsRoot.appendChild(row);
  });
}

function startPromoCooldown(){
  if (promoCooldownTimer) return;
  promoCooldownTimer = setInterval(()=>{
    if (promoCooldownLeft > 0) {
      promoCooldownLeft -= 1;
      updatePromoUI();
    } else {
      clearInterval(promoCooldownTimer);
      promoCooldownTimer = null;
      updatePromoUI();
    }
  }, 1000);
}

function updatePromoUI(){
  const promoInput = $('#gamePromoCode');
  const promoBtn = $('#gameApplyPromoBtn');
  const status = $('#gamePromoStatus');
  if (!promoInput || !promoBtn || !status) return;
  const byBalance = (state.me_balance || 0) < 5000;
  const byCooldown = promoCooldownLeft === 0;
  const canUsePromo = byBalance && byCooldown;
  promoInput.disabled = !canUsePromo;
  promoBtn.disabled = !canUsePromo;
  if (!byBalance) {
    status.innerHTML = '<span class="text-yellow-400">Промокод доступен при балансе < $5000</span>';
  } else if (!byCooldown) {
    status.innerHTML = '<span class="text-yellow-400">Доступно через ' + promoCooldownLeft + ' с</span>';
  } else if (status.innerText.includes('начислено')) {
    // сохраняем успешное сообщение, если оно только что показано
  } else {
    status.innerHTML = '';
  }
}

// ---------------- Wheel rendering ----------------
let wheelAngle = 0; // radians
let spinning = false;

function drawWheel(){
  const canvas = $('#wheel');
  if(!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const size = Math.min(canvas.clientWidth, canvas.clientHeight);
  canvas.width = size * dpr; canvas.height = size * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr,0,0,dpr,0,0);

  const cx = size/2, cy = size/2, r = size*0.45;
  ctx.clearRect(0,0,size,size);

  // Base circle
  ctx.beginPath(); ctx.arc(cx,cy,r+15,0,Math.PI*2); ctx.fillStyle='#0b1220'; ctx.fill();

  const entries = Object.entries(state.odds);
  if(entries.length===0){
    ctx.fillStyle='#cbd5e1'; ctx.font='600 18px Inter'; ctx.textAlign='center'; ctx.fillText('Ставок нет', cx, cy);
  } else {
    let start = wheelAngle;
    entries.forEach(([pid, share], idx)=>{
      const angle = share * Math.PI*2;
      ctx.beginPath();
      ctx.moveTo(cx,cy);
      ctx.arc(cx,cy,r,start,start+angle);
      ctx.closePath();
      // auto color per index
      ctx.fillStyle = `hsl(${(idx*57)%360} 85% 55%)`;
      ctx.fill();
      start += angle;
    });
    
    // Labels with avatars
    start = wheelAngle;
    entries.forEach(([pid, share], idx)=>{
      const mid = start + share*Math.PI;
      const p = state.players.find(x=>x.id===pid);
      const isMe = pid === me?.id;
      ctx.save();
      ctx.translate(cx+Math.cos(mid)*r*0.7, cy+Math.sin(mid)*r*0.7);
      ctx.rotate(mid+Math.PI/2);
      ctx.fillStyle='#0b1220';
      ctx.fillRect(-45,-16,90,32);
      ctx.fillStyle='#fff';
      ctx.font='700 14px Inter';
      ctx.textAlign='center';
      ctx.fillText((isMe ? 'ТЫ' : p?.name||'')+` ${(share*100).toFixed(0)}%`, 0, 5);
      ctx.restore();
      start += share*Math.PI*2;
    });
  }

  // Pointer
  ctx.beginPath();
  ctx.moveTo(cx, cy - r - 8);
  ctx.lineTo(cx-15, cy - r - 35);
  ctx.lineTo(cx+15, cy - r - 35);
  ctx.closePath();
  ctx.fillStyle='#ffffff';
  ctx.fill();

  requestAnimationFrame(drawWheel);
}

function spinToWinner(winnerId){
  if(spinning) return;
  spinning = true;
  // Единый стартовый угол для всех клиентов
  wheelAngle = 0;
  
  const entries = Object.entries(state.odds);
  let acc = 0;
  let winnerStart = 0, winnerEnd = 0;
  
  for(const [pid, share] of entries){
    const start = acc * Math.PI*2;
    const end = (acc+share) * Math.PI*2;
    if(pid===winnerId){ winnerStart = start; winnerEnd = end; break; }
    acc += share;
  }
  
  // Псевдослучайная точка внутри сегмента победителя (детерминированно от winnerId)
  const segSize = winnerEnd - winnerStart;
  const rand01 = pseudoRandom01FromString(String(winnerId));
  const margin = Math.min(segSize * 0.08, 0.06); // избегаем краёв сегмента
  const winnerTarget = winnerStart + margin + (segSize - 2*margin) * rand01;
  
  // Указатель направлен вверх (на 3π/2)
  const targetAngle = (Math.PI * 1.5) - winnerTarget;
  
  // Фиксированное число оборотов и направление для одинаковой анимации у всех
  const fixedTurns = 12;
  const direction = 1;
  const totalRotation = Math.PI * 2 * fixedTurns * direction;
  const finalAngle = wheelAngle + totalRotation + targetAngle;

  // Фиксированная продолжительность анимации — 10 секунд
  const duration = 10000;
  
  const startTime = performance.now();
  const initialAngle = wheelAngle;

  // Фиксированная функция easing для единообразного замедления
  const easing = (t) => 1 - Math.pow(1 - t, 3);

  function tick(currentTime){
    const elapsed = currentTime - startTime;
    const progress = Math.min(1, elapsed / duration);
    
    // Применяем фиксированную easing функцию, без случайных толчков
    const easedProgress = easing(progress);
    wheelAngle = initialAngle + (finalAngle - initialAngle) * easedProgress;
    
    if(progress < 1) {
      requestAnimationFrame(tick);
    } else {
      wheelAngle = finalAngle;
      spinning = false;
      pushLog('🎉 Победитель определён!');
    }
  }
  
  requestAnimationFrame(tick);
}

function onSpinResult(data){
  // Server announces the winner & locks state
  spinToWinner(data.winner_id);
}

// Небольшой детерминированный генератор [0,1) из строки
function pseudoRandom01FromString(str){
  let h = 2166136261 >>> 0; // FNV-1a
  for(let i=0;i<str.length;i++){
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  // xorshift
  h ^= h << 13; h ^= h >>> 17; h ^= h << 5;
  return ((h >>> 0) % 100000) / 100000; // 0..0.99999
}

// ---------------- Stats ----------------
let statsTimer = null;
async function fetchStats(){
  try{
    const res = await fetch('/stats');
    if(!res.ok) return;
    const data = await res.json();
    const biggest = data.biggest||[];
    const luckiest = data.luckiest||[];
    const biggestRoot = $('#biggestWins');
    const luckiestRoot = $('#luckiestWins');
    if(biggestRoot){
      biggestRoot.innerHTML = '';
      biggest.forEach(item=>{
        const row = document.createElement('div');
        row.className = 'flex items-center justify-between bg-slate-900/60 rounded-lg px-3 py-2 border border-white/5';
        row.innerHTML = `<div class="flex items-center gap-2"><img src="${item.avatar}" class="odds-avatar" /><span class="font-semibold">${item.name}</span></div><div class="font-bold">$${fmt(item.amount_won)}</div>`;
        biggestRoot.appendChild(row);
      });
    }
    if(luckiestRoot){
      luckiestRoot.innerHTML = '';
      luckiest.forEach(item=>{
        const row = document.createElement('div');
        row.className = 'flex items-center justify-between bg-slate-900/60 rounded-lg px-3 py-2 border border-white/5';
        const perc = (item.odds_at_win*100).toFixed(2);
        row.innerHTML = `<div class="flex items-center gap-2"><img src="${item.avatar}" class="odds-avatar" /><span class="font-semibold">${item.name}</span></div><div class="text-sm">Шанс: ${perc}%</div>`;
        luckiestRoot.appendChild(row);
      });
    }
  }catch(e){}
}

function startStatsPolling(){
  if(statsTimer) return;
  fetchStats();
  statsTimer = setInterval(fetchStats, 5000);
}

// Boot
(function init(){
  const saved = localStorage.getItem('wheel_user');
  if(saved){ const u = JSON.parse(saved); connectWS(u.name, u.avatar, u.password||'any'); }
  else { renderLogin(); }
})();