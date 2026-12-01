"""Run the DESHMAN AUTO catalog with a shared SQLite database."""

import argparse
import base64
import binascii
import errno
import getpass
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from contextlib import closing
from datetime import date
from http import HTTPStatus
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
COOKIE = "deshman_session"
LOCAL_TOKEN_PREFIX = "local."
SESSION_AGE = 7 * 24 * 60 * 60
MAX_REQUEST_BYTES = 128 * 1024 * 1024
MAX_SAFE_INTEGER = 2**53 - 1
STATIC = {
    "/scripts/scripts.js": "text/javascript; charset=utf-8",
    "/styles/style.css": "text/css; charset=utf-8",
    "/images/deshman-auto-logo.png": "image/png",
    "/images/kolesa.jpg": "image/jpeg",
    "/images/v_doroge.jpg": "image/jpeg",
}
FIELDS = ("make", "model", "engine", "trans", "fuel", "body", "drive", "color", "mileage", "description", "tag", "note")
SCHEMA = """
CREATE TABLE IF NOT EXISTS cars (
    id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    fields TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS photos (
    car_id TEXT NOT NULL REFERENCES cars(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    jpeg BLOB NOT NULL,
    PRIMARY KEY (car_id, position)
);
CREATE TABLE IF NOT EXISTS reservations (
    car_id TEXT PRIMARY KEY REFERENCES cars(id) ON DELETE CASCADE,
    id TEXT NOT NULL UNIQUE,
    phone TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
    phone TEXT PRIMARY KEY,
    salt BLOB NOT NULL,
    password_hash BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash BLOB PRIMARY KEY,
    role TEXT NOT NULL,
    phone TEXT,
    expires INTEGER NOT NULL
);
"""


class RequestError(Exception):
    def __init__(self, message, status=HTTPStatus.BAD_REQUEST):
        super().__init__(message)
        self.status = status


def require(condition, message, status=HTTPStatus.BAD_REQUEST):
    if not condition:
        raise RequestError(message, status)


def connect(path):
    db = sqlite3.connect(path, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    return db


def normalize_phone(value):
    require(isinstance(value, str) and re.fullmatch(r"\+?[0-9]+", value),
            "Для номера используйте цифры. Знак + можно поставить в начале.")
    if value.startswith("+"):
        return value[1:]
    if len(value) == 10:
        return "7" + value
    if len(value) == 11 and value.startswith("8"):
        return "7" + value[1:]
    return value


def password_hash(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 300_000)


def token_hash(token):
    return hashlib.sha256(token.encode("utf-8")).digest()


def car_id(value):
    require(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,96}", value),
            "Некорректный номер объявления.")
    return value


def read_session(db, token):
    row = db.execute(
        "SELECT role, phone FROM sessions WHERE token_hash = ? AND expires > ?",
        (token_hash(token), int(time.time())),
    ).fetchone() if token else None
    if not row:
        return {"role": "guest"}
    if row["role"] == "client":
        return {"role": "client", "buyer": row["phone"]}
    return {"role": "admin"}


def login(db, token, command, admin_password, local_demo=False):
    mode = command.get("mode")
    require(mode in ("admin", "client", "register"), "Выберите режим входа.")
    password = command.get("password")
    require(isinstance(password, str), "Введите пароль.")

    if mode == "admin":
        require(command.get("login") == "admin"
                and hmac.compare_digest(password.encode("utf-8"), admin_password),
                "Логин или пароль не совпадают.", HTTPStatus.UNAUTHORIZED)
        actor = {"role": "admin"}
    else:
        require(password, "Введите пароль.")
        phone = normalize_phone(command.get("login"))
        account = db.execute("SELECT salt, password_hash FROM accounts WHERE phone = ?", (phone,)).fetchone()
        if mode == "register":
            require(not account, "Этот номер уже зарегистрирован. Войдите с вашим паролем.", HTTPStatus.CONFLICT)
            salt = secrets.token_bytes(16)
            db.execute("INSERT INTO accounts VALUES (?, ?, ?)", (phone, salt, password_hash(password, salt)))
        else:
            require(account and hmac.compare_digest(password_hash(password, account["salt"]), account["password_hash"]),
                    "Номер или пароль не совпадают. Для первого входа выберите «Регистрация».",
                    HTTPStatus.UNAUTHORIZED)
        actor = {"role": "client", "buyer": phone}

    if token:
        db.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(token),))
    now = int(time.time())
    db.execute("DELETE FROM sessions WHERE expires <= ?", (now,))
    token = (LOCAL_TOKEN_PREFIX if local_demo else "") + secrets.token_urlsafe(32)
    db.execute("INSERT INTO sessions VALUES (?, ?, ?, ?)",
               (token_hash(token), actor["role"], actor.get("buyer"), now + SESSION_AGE))
    return actor, token


def validated_fields(values, previous=None):
    require(isinstance(values, dict), "Заполните характеристики автомобиля.")
    fields = {}
    for key in FIELDS:
        value = values.get(key, (previous or {}).get(key, ""))
        require(isinstance(value, str), "Проверьте характеристики автомобиля.")
        fields[key] = value.strip()
    require(fields["make"] and fields["model"] and fields["engine"], "Заполните марку, модель и объём двигателя.")

    year = values.get("year")
    price = values.get("price")
    power = values.get("power")
    require(type(year) is int and 1980 <= year <= max(2035, date.today().year), "Проверьте год выпуска.")
    require(type(price) is int and 0 < price <= MAX_SAFE_INTEGER, "Укажите цену в рублях целым числом.")
    require(power is None or (type(power) is int and 0 < power <= MAX_SAFE_INTEGER), "Проверьте мощность двигателя.")
    return {**fields, "year": year, "price": price, "power": power}


def decoded_photos(values):
    require(isinstance(values, list), "Добавьте фотографии автомобиля.")
    prefix = "data:image/jpeg;base64,"
    photos = []
    for value in values:
        require(isinstance(value, str) and value.startswith(prefix), "Не удалось прочитать фотографию.")
        try:
            photo = base64.b64decode(value[len(prefix):], validate=True)
        except (ValueError, binascii.Error) as error:
            raise RequestError("Не удалось прочитать фотографию.") from error
        require(photo.startswith(b"\xff\xd8\xff"), "Не удалось прочитать фотографию.")
        photos.append(photo)
    return photos


def retain_car_photos(db, identifier, positions):
    require(isinstance(positions, list) and all(type(position) is int for position in positions),
            "Проверьте выбранные фотографии.")
    existing = [row["position"] for row in db.execute(
        "SELECT position FROM photos WHERE car_id = ? ORDER BY position", (identifier,)
    )]
    keep = set(positions)
    require(positions == [position for position in existing if position in keep],
            "Фотографии объявления изменились. Откройте карточку заново.", HTTPStatus.CONFLICT)

    db.executemany("DELETE FROM photos WHERE car_id = ? AND position = ?",
                   ((identifier, position) for position in existing if position not in keep))
    # Move retained photos from left to right so each target position is free.
    db.executemany("UPDATE photos SET position = ? WHERE car_id = ? AND position = ?",
                   ((index, identifier, position) for index, position in enumerate(positions) if index != position))


def save_car(db, command, importing=False):
    identifier = car_id(command.get("id"))
    existing = db.execute("SELECT revision, fields FROM cars WHERE id = ?", (identifier,)).fetchone()
    create = command.get("create") is True
    if create:
        require(existing is None, "Объявление уже сохранено. Обновите каталог.", HTTPStatus.CONFLICT)
    else:
        require(existing is not None, "Объявление уже удалено.", HTTPStatus.NOT_FOUND)
        require(existing["revision"] == command.get("revision"),
                "Объявление изменилось. Откройте его заново.", HTTPStatus.CONFLICT)

    fields = validated_fields(command.get("fields"), json.loads(existing["fields"]) if existing else None)
    photos = decoded_photos(command.get("photos"))
    photo_positions = command.get("photoPositions")
    require(photo_positions is None or (not create and not photos), "Проверьте выбранные фотографии.")
    if not importing and create:
        require(photos, "Добавьте фотографии автомобиля.")

    payload = json.dumps(fields, ensure_ascii=False)
    if create:
        db.execute("INSERT INTO cars VALUES (?, 1, ?)", (identifier, payload))
    else:
        db.execute("UPDATE cars SET fields = ?, revision = revision + 1 WHERE id = ?", (payload, identifier))

    if photo_positions is not None:
        retain_car_photos(db, identifier, photo_positions)
    elif photos:
        db.execute("DELETE FROM photos WHERE car_id = ?", (identifier,))
        db.executemany("INSERT INTO photos VALUES (?, ?, ?)",
                       ((identifier, index, photo) for index, photo in enumerate(photos)))


def import_cars(db, cars):
    require(isinstance(cars, list), "В браузере нет объявлений для переноса.")
    existing = {row["id"] for row in db.execute("SELECT id FROM cars")}
    for car in reversed(cars):
        require(isinstance(car, dict), "Объявление повреждено.")
        identifier = car_id(car.get("id"))
        if identifier in existing:
            continue
        gallery = car.get("images") or []
        require(isinstance(gallery, list), "Не удалось прочитать фотографии для переноса.")
        photos = [value for value in [car.get("image"), *gallery] if value]
        save_car(db, {"id": identifier, "create": True, "fields": car, "photos": photos}, importing=True)
        existing.add(identifier)


def manage_catalog(db, actor, command):
    action = command.get("action")
    if action == "cancel-reservation":
        identifier = car_id(command.get("id"))
        reservation = db.execute("SELECT * FROM reservations WHERE car_id = ?", (identifier,)).fetchone()
        require(reservation and reservation["id"] == command.get("reservationId"),
                "Бронирование больше недоступно.", HTTPStatus.CONFLICT)
        require(actor["role"] == "admin" or actor.get("buyer") == reservation["phone"],
                "Отменить бронь может администратор или её покупатель.", HTTPStatus.FORBIDDEN)
        db.execute("DELETE FROM reservations WHERE car_id = ?", (identifier,))
        return

    require(actor["role"] == "admin", "Войдите как администратор.", HTTPStatus.FORBIDDEN)
    if action == "import-cars":
        import_cars(db, command.get("cars"))
    elif action == "save-car":
        save_car(db, command)
    elif action == "delete-car":
        deleted = db.execute("DELETE FROM cars WHERE id = ?", (car_id(command.get("id")),))
        require(deleted.rowcount, "Объявление уже удалено.", HTTPStatus.NOT_FOUND)
    elif action == "confirm-reservation":
        identifier = car_id(command.get("id"))
        phone = normalize_phone(command.get("phone"))
        require(db.execute("SELECT 1 FROM cars WHERE id = ?", (identifier,)).fetchone(),
                "Объявление больше недоступно.", HTTPStatus.NOT_FOUND)
        saved = db.execute("INSERT OR IGNORE INTO reservations VALUES (?, ?, ?)",
                           (identifier, secrets.token_urlsafe(18), phone))
        require(saved.rowcount, "Автомобиль уже забронирован.", HTTPStatus.CONFLICT)
    else:
        raise RequestError("Неизвестное действие.", HTTPStatus.NOT_FOUND)


def catalog_state(db, actor):
    cars = []
    for row in db.execute("""
        SELECT cars.*, (SELECT COUNT(*) FROM photos WHERE car_id = cars.id) AS photo_count
        FROM cars ORDER BY cars.rowid DESC
    """):
        photos = [f"/api/photos/{row['id']}/{position}?v={row['revision']}" for position in range(row["photo_count"])]
        cars.append({
            **json.loads(row["fields"]), "id": row["id"], "revision": row["revision"],
            "image": photos[0] if photos else "", "images": photos[1:],
        })

    reservations = []
    for row in db.execute("SELECT * FROM reservations"):
        reservation = {"carId": row["car_id"], "id": row["id"]}
        if actor["role"] == "admin" or actor.get("buyer") == row["phone"]:
            reservation["buyer"] = row["phone"]
        reservations.append(reservation)
    return {"cars": cars, "reservations": reservations, "session": actor}


class RequestHandler(BaseHTTPRequestHandler):
    @property
    def cookie_name(self):
        return COOKIE + "_local" if self.server.local_demo else COOKIE

    def allowed_host(self):
        if not self.server.local_demo:
            return True
        port = self.server.server_port
        return self.headers.get("Host") in {f"127.0.0.1:{port}", f"localhost:{port}"}

    def reply(self, status, body, media_type, cookie=None, cache="no-store"):
        self.send_response(status)
        self.send_header("Content-Type", media_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", cache)
        if cookie is not None:
            age = SESSION_AGE if cookie else 0
            secure = "; Secure" if self.server.secure_cookie else ""
            self.send_header("Set-Cookie", f"{self.cookie_name}={cookie}; Path=/; Max-Age={age}; HttpOnly; SameSite=Strict{secure}")
        self.end_headers()
        self.wfile.write(body)

    def json_reply(self, status, data, cookie=None):
        self.reply(status, json.dumps(data, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8", cookie)

    def session_token(self):
        try:
            cookies = SimpleCookie(self.headers.get("Cookie", ""))
        except CookieError:
            return ""
        if self.cookie_name not in cookies:
            return ""
        token = cookies[self.cookie_name].value
        return token if token.startswith(LOCAL_TOKEN_PREFIX) == self.server.local_demo else ""

    def do_GET(self):
        if not self.allowed_host():
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        path = urlsplit(self.path).path
        if path in ("/", "/index.html"):
            storage = b'data-storage="local-server"' if self.server.local_demo else b'data-storage="server"'
            page = (ROOT / "index.html").read_bytes().replace(b'data-storage="browser"', storage, 1)
            self.reply(HTTPStatus.OK, page, "text/html; charset=utf-8")
        elif path in STATIC:
            self.reply(HTTPStatus.OK, (ROOT / path.lstrip("/")).read_bytes(), STATIC[path])
        elif path == "/api/state":
            with closing(connect(self.server.database_path)) as db, db:
                db.execute("BEGIN")
                state = catalog_state(db, read_session(db, self.session_token()))
            self.json_reply(HTTPStatus.OK, state)
        else:
            photo = re.fullmatch(r"/api/photos/([A-Za-z0-9_-]{1,96})/([0-9]{1,9})", path)
            if photo:
                with closing(connect(self.server.database_path)) as db:
                    row = db.execute("SELECT jpeg FROM photos WHERE car_id = ? AND position = ?",
                                     (photo[1], int(photo[2]))).fetchone()
                if row:
                    self.reply(HTTPStatus.OK, row["jpeg"], "image/jpeg", cache="public, max-age=300")
                    return
            self.send_error(HTTPStatus.NOT_FOUND)

    def do_POST(self):
        if not self.allowed_host():
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        if urlsplit(self.path).path != "/api/action":
            self.send_error(HTTPStatus.NOT_FOUND)
            return

        try:
            origin = self.headers.get("Origin")
            require(not origin or urlsplit(origin).netloc == self.headers.get("Host"),
                    "Действие доступно со страницы сайта.", HTTPStatus.FORBIDDEN)
            require(self.headers.get_content_type() == "application/json", "Ожидается запрос в формате JSON.")
            length = int(self.headers.get("Content-Length", "0"))
            require(0 < length <= MAX_REQUEST_BYTES, "Размер запроса превышает доступный объём.",
                    HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
            command = json.loads(self.rfile.read(length))
            require(isinstance(command, dict), "Некорректный запрос.")
            token = self.session_token()
            cookie = None
            with closing(connect(self.server.database_path)) as db, db:
                db.execute("BEGIN IMMEDIATE")
                actor = read_session(db, token)
                if command.get("action") == "login":
                    actor, cookie = login(db, token, command, self.server.admin_password, self.server.local_demo)
                elif command.get("action") == "logout":
                    if token:
                        db.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(token),))
                    actor, cookie = {"role": "guest"}, ""
                else:
                    manage_catalog(db, actor, command)
                state = catalog_state(db, actor)
            self.json_reply(HTTPStatus.OK, state, cookie)
        except RequestError as error:
            self.json_reply(error.status, {"error": str(error)})
        except (ValueError, UnicodeError):
            self.json_reply(HTTPStatus.BAD_REQUEST, {"error": "Некорректный запрос."})
        except sqlite3.Error:
            self.json_reply(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "База данных недоступна. Повторите попытку."})


def create_server(host, port, local_demo):
    try:
        return ThreadingHTTPServer((host, port), RequestHandler)
    except OSError as error:
        blocked_port = error.errno in (errno.EADDRINUSE, errno.EACCES) or getattr(error, "winerror", None) in (10013, 10048)
        if not local_demo or not blocked_port or port == 0:
            raise
        return ThreadingHTTPServer((host, 0), RequestHandler)


def open_browser(url):
    import webbrowser

    try:
        opened = webbrowser.open(url)
    except OSError:
        opened = False
    if not opened:
        print(f"Откройте адрес в браузере: {url}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--database", type=Path, default=ROOT / "data" / "deshman-auto.sqlite3")
    parser.add_argument("--secure-cookie", action="store_true", help="Use when the site is served over HTTPS")
    parser.add_argument("--local-demo", action="store_true", help="Run a demo on this computer with an empty admin password")
    parser.add_argument("--open-browser", action="store_true", help="Open the local address in a browser")
    args = parser.parse_args()

    if args.local_demo:
        if args.host != "127.0.0.1" or args.secure_cookie:
            parser.error("Локальная версия запускается на 127.0.0.1 через HTTP.")
        password = ""
    else:
        password = os.environ.get("DESHMAN_ADMIN_PASSWORD") or getpass.getpass("Задайте пароль администратора: ")
        if not password:
            parser.error("Для общего сервера задайте пароль администратора.")

    args.database.parent.mkdir(parents=True, exist_ok=True)
    with closing(connect(args.database)) as db, db:
        db.execute("PRAGMA journal_mode = WAL")
        db.executescript(SCHEMA)

    with create_server(args.host, args.port, args.local_demo) as server:
        server.database_path = args.database
        server.admin_password = password.encode("utf-8")
        server.secure_cookie = args.secure_cookie
        server.local_demo = args.local_demo
        browse_host = "127.0.0.1" if args.host == "0.0.0.0" else args.host
        url = f"http://{browse_host}:{server.server_port}"
        print(f"DESHMAN AUTO · {url}", flush=True)
        if args.local_demo:
            print("Логин: admin. Оставьте пароль пустым. Для остановки закройте это окно.", flush=True)
        if args.open_browser:
            threading.Thread(target=open_browser, args=(url,), daemon=True).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
