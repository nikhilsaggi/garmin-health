"""Upload tests against a local stand-in server."""

import json
import threading
from datetime import date
from http.server import BaseHTTPRequestHandler, HTTPServer

from garmin_health import push, store


def test_windows_cover_every_day_once():
    spans = list(push.windows(date(2026, 1, 1), date(2026, 12, 31)))
    assert spans[0][0] == "2026-01-01" and spans[-1][1] == "2026-12-31"
    for (_, end), (start, _) in zip(spans, spans[1:]):
        assert (date.fromisoformat(start) - date.fromisoformat(end)).days == 1


def test_push_sends_tidy_tables_only(tmp_path):
    db = store.connect(tmp_path / "t.db")
    with db:
        store.put(db, "run", "1", "2026-01-02", "2026-01-10", {"locationName": "Secret"})
        db.execute("INSERT INTO daily VALUES ('2026-01-01', 1, '{\"steps\": 5}')")
        db.execute("INSERT INTO runs VALUES ('1', '2026-01-02', '{\"distance_km\": 5}')")
        db.execute("INSERT INTO laps VALUES ('1', 1, '{\"lap\": 1}')")
        db.execute("INSERT INTO rides VALUES ('2', '2026-01-03', '{\"distance_km\": 9}')")
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"])).decode()
            seen.append((self.path, self.headers["Authorization"], body))
            p = json.loads(body)
            out = json.dumps({k: len(p[k]) for k in ("daily", "runs", "laps", "rides")}).encode()
            self.send_response(200)
            self.end_headers()
            self.wfile.write(out)

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        total = push.push(db, f"http://127.0.0.1:{server.server_port}", "tok", date(2026, 1, 5))
    finally:
        server.shutdown()
        server.server_close()
    assert total == {"daily": 1, "runs": 1, "laps": 1, "rides": 1}
    assert seen[0][:2] == ("/ingest", "Bearer tok")
    assert "Secret" not in seen[0][2]


def test_no_connector_yet_is_not_an_error(tmp_path):
    assert push.main(tmp_path / "none.json") == 0
