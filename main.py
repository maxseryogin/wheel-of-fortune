import asyncio
import json
import random
import time
import sqlite3
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware

app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Serve static files
app.mount("/static", StaticFiles(directory="static"), name="static")

# ----------------------------
# In-memory game state (single room)
# ----------------------------

class Player:
    def __init__(self, pid: str, name: str, avatar: str, ws: WebSocket):
        self.id = pid
        self.name = name
        self.avatar = avatar
        self.ws = ws
        self.balance = 10_000  # $10k starting balance
        self.used_promo = False  # Track if promo code was used
        self.last_promo_at: float = 0.0  # unix time of last successful promo activation
        self.user_uid: Optional[str] = None  # persistent user id from DB

class RoundState:
    def __init__(self):
        self.reset()

    def reset(self):
        self.stakes: Dict[str, int] = {}      # player_id -> total staked in this round
        self.countdown_started_at: Optional[float] = None
        self.countdown_seconds: int = 15
        self.running: bool = False            # spinning
        self.winner_id: Optional[str] = None
        self.snapshot_segments: List[Dict] = []  # snapshot at spin time for client-side wheel

    def participants(self) -> List[str]:
        return [pid for pid, amt in self.stakes.items() if amt > 0]

    def total_pot(self) -> int:
        return sum(self.stakes.values())

players: Dict[str, Player] = {}
connections: Dict[str, WebSocket] = {}  # player_id -> websocket
round_state = RoundState()
_broadcast_lock = asyncio.Lock()

# ----------------------------
# Database
# ----------------------------

DB_PATH = Path("app.db")

def db_connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn

def init_db():
    with db_connect() as conn:
        cur = conn.cursor()
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS users (
                uid TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                password TEXT NOT NULL,
                avatar TEXT NOT NULL,
                balance INTEGER NOT NULL DEFAULT 10000,
                created_at INTEGER NOT NULL
            )
            """
        )
        cur.execute(
            """
            CREATE TABLE IF NOT EXISTS wins (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_uid TEXT NOT NULL,
                amount_won INTEGER NOT NULL,
                odds_at_win REAL NOT NULL,
                created_at INTEGER NOT NULL,
                FOREIGN KEY(user_uid) REFERENCES users(uid)
            )
            """
        )
        conn.commit()

def upsert_user_and_get(uid_hint: Optional[str], name: str, password: str, avatar: str) -> Tuple[str, int, str, str]:
    """Find existing by password only; if not found, create new using provided name/avatar.
    Returns (uid, balance, db_name, db_avatar).
    """
    now_ts = int(time.time())
    with db_connect() as conn:
        cur = conn.cursor()
        cur.execute("SELECT uid, balance, name, avatar FROM users WHERE password=? LIMIT 1", (password,))
        row = cur.fetchone()
        if row:
            return (
                row["uid"],
                int(row["balance"]) if row["balance"] is not None else 10000,
                row["name"],
                row["avatar"],
            )
        # create new
        # uid can be hint or generated
        uid = uid_hint or f"u_{int(time.time()*1000)}_{random.randint(1000,9999)}"
        cur.execute(
            "INSERT INTO users(uid,name,password,avatar,balance,created_at) VALUES(?,?,?,?,?,?)",
            (uid, name, password, avatar, 10000, now_ts),
        )
        conn.commit()
        return uid, 10000, name, avatar

def persist_balance(uid: str, balance: int):
    with db_connect() as conn:
        conn.execute("UPDATE users SET balance=? WHERE uid=?", (int(balance), uid))
        conn.commit()

def get_balance(uid: str) -> int:
    with db_connect() as conn:
        cur = conn.cursor()
        cur.execute("SELECT balance FROM users WHERE uid=?", (uid,))
        row = cur.fetchone()
        return int(row["balance"]) if row and row["balance"] is not None else 0

def atomic_debit(uid: str, amount: int) -> Optional[int]:
    """Atomically subtract amount from user's balance if sufficient. Return new balance or None."""
    if amount <= 0:
        return get_balance(uid)
    with db_connect() as conn:
        cur = conn.cursor()
        cur.execute("BEGIN IMMEDIATE")
        cur.execute("UPDATE users SET balance = balance - ? WHERE uid = ? AND balance >= ?", (int(amount), uid, int(amount)))
        if cur.rowcount == 0:
            conn.rollback()
            return None
        cur.execute("SELECT balance FROM users WHERE uid=?", (uid,))
        row = cur.fetchone()
        new_balance = int(row["balance"]) if row and row["balance"] is not None else 0
        conn.commit()
        return new_balance

def atomic_credit(uid: str, amount: int) -> int:
    """Atomically add amount to user's balance. Return new balance."""
    if amount <= 0:
        return get_balance(uid)
    with db_connect() as conn:
        cur = conn.cursor()
        cur.execute("BEGIN IMMEDIATE")
        cur.execute("UPDATE users SET balance = balance + ? WHERE uid = ?", (int(amount), uid))
        cur.execute("SELECT balance FROM users WHERE uid=?", (uid,))
        row = cur.fetchone()
        new_balance = int(row["balance"]) if row and row["balance"] is not None else 0
        conn.commit()
        return new_balance

def sync_user_balance(uid: str, new_balance: int):
    """Update in-memory balances for all player sessions of the same user and persist."""
    persist_balance(uid, new_balance)
    for p in players.values():
        if p.user_uid == uid:
            p.balance = new_balance

def record_win(uid: str, amount: int, odds: float):
    with db_connect() as conn:
        conn.execute(
            "INSERT INTO wins(user_uid, amount_won, odds_at_win, created_at) VALUES(?,?,?,?)",
            (uid, int(amount), float(odds), int(time.time())),
        )
        conn.commit()

@app.on_event("startup")
async def _on_startup():
    init_db()

# ----------------------------
# Routes
# ----------------------------

@app.get("/")
async def index():
    with open("index.html", "r", encoding="utf-8") as f:
        html_content = f.read()
    return HTMLResponse(html_content)

@app.get("/health")
async def health():
    return {"ok": True}

@app.get("/stats")
async def stats():
    """Return top biggest wins and luckiest wins (lowest odds_at_win)."""
    with db_connect() as conn:
        cur = conn.cursor()
        cur.execute(
            """
            SELECT w.amount_won, w.odds_at_win, w.created_at, u.name, u.avatar
            FROM wins w
            JOIN users u ON u.uid = w.user_uid
            ORDER BY w.amount_won DESC
            LIMIT 3
            """
        )
        biggest = [dict(row) for row in cur.fetchall()]

        cur.execute(
            """
            SELECT w.amount_won, w.odds_at_win, w.created_at, u.name, u.avatar
            FROM wins w
            JOIN users u ON u.uid = w.user_uid
            WHERE w.odds_at_win > 0
            ORDER BY w.odds_at_win ASC, w.amount_won DESC
            LIMIT 3
            """
        )
        luckiest = [dict(row) for row in cur.fetchall()]

    return {"biggest": biggest, "luckiest": luckiest}

# ----------------------------
# WebSocket & Game logic
# ----------------------------

async def broadcast(payload: dict):
    async with _broadcast_lock:
        dead = []
        for pid, p in list(players.items()):
            try:
                await p.ws.send_text(json.dumps(payload))
            except Exception:
                dead.append(pid)
        for pid in dead:
            await disconnect_player(pid)

async def push_state():
    # Compute odds from stakes
    total = round_state.total_pot()
    odds = {pid: (amt/total if total>0 else 0.0) for pid, amt in round_state.stakes.items()}
    data = {
        "players": [{"id": p.id, "name": p.name, "avatar": p.avatar} for p in players.values()],
        "stakes": round_state.stakes,
        "odds": odds,
        "countdown": remaining_countdown_seconds(),
        "running": round_state.running,
        "winner_id": round_state.winner_id,
        "pot": total,
    }
    # Send per-client balance and promo status
    for pid, p in players.items():
        personal = data.copy()
        personal["me_balance"] = p.balance
        personal["promo_used"] = p.used_promo
        # остающееся время кд промокода, сек
        cooldown_left = 0
        if p.last_promo_at:
            cooldown_left = max(0, 40 - int(time.time() - p.last_promo_at))
        personal["promo_cooldown_left"] = cooldown_left
        try:
            await p.ws.send_text(json.dumps({"type":"state", "data": personal}))
        except Exception:
            pass

async def log_all(text: str):
    await broadcast({"type":"log", "text": text})

async def disconnect_player(pid: str):
    p = players.get(pid)
    if not p: return
    try:
        await p.ws.close()
    except Exception:
        pass
    players.pop(pid, None)
    connections.pop(pid, None)
    # Keep their stakes in pot (no refund) — simple rule
    await log_all(f"👋 {p.name} вышел из лобби")
    await push_state()

@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    params = ws.query_params
    name = params.get("name", "Player")[:24]
    avatar = params.get("avatar", "https://tse1.mm.bing.net/th/id/OIP.J5CP1f_vRKmjvN5TVxUZCQHaHa?rs=1&pid=ImgDetMain")[:200]
    password = params.get("password", "")[:100]
    pid = f"p_{int(time.time()*1000)}_{random.randint(1000,9999)}"

    player = Player(pid, name, avatar, ws)
    # Find or create persistent user record by password; override name/avatar from DB if found
    uid, saved_balance, db_name, db_avatar = upsert_user_and_get(None, name, password or "any", avatar)
    player.user_uid = uid
    player.balance = saved_balance
    player.name = db_name
    player.avatar = db_avatar
    players[pid] = player
    connections[pid] = ws

    await log_all(f"🟢 {player.name} присоединился")
    await push_state()

    try:
        while True:
            raw = await ws.receive_text()
            msg = json.loads(raw)
            if msg.get("type") == "bet":
                await handle_bet(player, int(msg.get("amount",0)))
            elif msg.get("type") == "promo":
                await handle_promo(player, msg.get("code", ""))
            # earning money by clicks disabled
            elif msg.get("type") == "all_in":
                await handle_all_in(player)
    except WebSocketDisconnect:
        await disconnect_player(pid)
    except Exception:
        await disconnect_player(pid)

async def handle_bet(p: Player, amount: int):
    if amount <= 0:
        return
    # Freeze bets during the last 1.5s before spin and once spinning
    if round_state.running:
        await p.ws.send_text(json.dumps({"type":"log", "text": "Спин начался — ставки закрыты"}))
        return
    if round_state.countdown_started_at is not None:
        elapsed = time.time() - round_state.countdown_started_at
        left_seconds = max(0.0, round_state.countdown_seconds - elapsed)
        if left_seconds < 1.5:
            await p.ws.send_text(json.dumps({"type":"log", "text": "Последние 1.5с — приём ставок закрыт"}))
            return
    # Deduct atomically from persistent balance to avoid multi-tab double spend
    if not p.user_uid:
        await p.ws.send_text(json.dumps({"type":"log", "text": "Профиль не инициализирован"}))
        return
    new_balance = atomic_debit(p.user_uid, amount)
    if new_balance is None:
        await p.ws.send_text(json.dumps({"type":"log", "text": "Недостаточно средств"}))
        return
    sync_user_balance(p.user_uid, new_balance)
    round_state.stakes[p.id] = round_state.stakes.get(p.id, 0) + amount
    # balance already persisted and synced by atomic_debit/sync

    await log_all(f"💰 {p.name} поставил ${amount:,}")
    await push_state()

    # Start countdown once we have at least two distinct players in pot
    if len(round_state.participants()) >= 2 and round_state.countdown_started_at is None and not round_state.running:
        round_state.countdown_started_at = time.time()
        asyncio.create_task(countdown_and_spin())

async def handle_promo(p: Player, code: str):
    if not code:
        await p.ws.send_text(json.dumps({
            "type": "promo_result", 
            "success": False, 
            "message": "Введите промокод"
        }))
        return
    
    # Разрешаем использование промокода только при балансе < $5000
    if p.balance >= 5000:
        await p.ws.send_text(json.dumps({
            "type": "promo_result",
            "success": False,
            "message": "Промокод доступен при балансе < $5000"
        }))
        return

    # Кулдаун 40 секунд с момента последней успешной активации
    now_ts = time.time()
    if p.last_promo_at and (now_ts - p.last_promo_at) < 40:
        left = int(40 - (now_ts - p.last_promo_at))
        await p.ws.send_text(json.dumps({
            "type": "promo_result",
            "success": False,
            "message": f"Промокод будет доступен через {left} с"
        }))
        return

    if code.upper() == "LITVIN":
        # Unlimited activations - always add $10,000, atomic credit
        if not p.user_uid:
            await p.ws.send_text(json.dumps({"type": "promo_result", "success": False, "message": "Профиль не инициализирован"}))
            return
        new_balance = atomic_credit(p.user_uid, 10000)
        sync_user_balance(p.user_uid, new_balance)
        p.used_promo = True
        p.last_promo_at = now_ts
        await p.ws.send_text(json.dumps({
            "type": "promo_result", 
            "success": True, 
            "message": "Промокод активирован! +$10,000"
        }))
        await log_all(f"🎁 {p.name} активировал промокод и получил +$10,000!")
        await push_state()
    else:
        await p.ws.send_text(json.dumps({
            "type": "promo_result", 
            "success": False, 
            "message": "Неверный промокод"
        }))

# earning money feature removed

async def handle_all_in(p: Player):
    # Place entire balance as a bet (if > 0)
    if p.balance <= 0:
        await p.ws.send_text(json.dumps({"type":"log", "text": "Баланс 0"}))
        return
    amount = p.balance
    await handle_bet(p, amount)

# Countdown helpers

def remaining_countdown_seconds() -> int:
    if round_state.countdown_started_at is None:
        return 0
    elapsed = time.time() - round_state.countdown_started_at
    left = max(0, round_state.countdown_seconds - int(elapsed))
    return left

async def countdown_and_spin():
    # Ticks every second until 0, then spin
    while True:
        left = remaining_countdown_seconds()
        await push_state()
        if left <= 0:
            break
        await asyncio.sleep(1)

    # Validate participants
    parts = round_state.participants()
    if len(parts) < 2:
        # Refund and reset (edge-case safety)
        for pid, amt in round_state.stakes.items():
            if pid in players:
                ref_p = players[pid]
                if ref_p.user_uid and amt > 0:
                    new_balance = atomic_credit(ref_p.user_uid, amt)
                    sync_user_balance(ref_p.user_uid, new_balance)
        await log_all("⚠️ Недостаточно игроков — ставки возвращены")
        round_state.reset()
        await push_state()
        return

    # Spin (choose winner weighted by stake)
    round_state.running = True
    await log_all("🎯 Спин начался…")
    await push_state()

    total = round_state.total_pot()
    r = random.uniform(0, total)
    cum = 0
    winner_id = None
    for pid, amt in round_state.stakes.items():
        cum += amt
        if r <= cum:
            winner_id = pid
            break
    if winner_id is None:
        winner_id = parts[-1]

    pot = total
    # Payout deferred until client animation completes — credit on next state after sleep

    round_state.winner_id = winner_id

    # Announce result for client spin animation
    await broadcast({"type":"result", "data": {"winner_id": winner_id}})

    # Small wait to let animation complete client-side
    await asyncio.sleep(10.5)  # Ожидание окончания 10-секундной анимации
    # Now credit winner after animation fully finished
    if winner_id in players:
        # Credit winnings atomically and sync all sessions
        winner_player = players[winner_id]
        if winner_player.user_uid:
            new_balance = atomic_credit(winner_player.user_uid, pot)
            sync_user_balance(winner_player.user_uid, new_balance)
        # Record win
        try:
            winner_uid = winner_player.user_uid
            if winner_uid:
                # odds at win
                winner_stake = round_state.stakes.get(winner_id, 0)
                odds = (winner_stake / pot) if pot > 0 else 0.0
                record_win(winner_uid, pot, odds)
        except Exception:
            pass
        await push_state()

    await log_all(f"🏆 Победитель: {players.get(winner_id).name if winner_id in players else winner_id} (+${pot:,})")

    # Reset for next round
    round_state.reset()
    await push_state()

# ----------------------------
# If launched via `python main.py`
# ----------------------------
if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)