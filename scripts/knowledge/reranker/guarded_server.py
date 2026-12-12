"""Bounded TEI HTTP transport; model inference lives in a killable spawned process.

No request queue or automatic inference retry. Only aggregate counters are exposed;
queries, documents and exception details never appear in responses or access logs.
"""
import json
import math
import multiprocessing
import select
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Rejected(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status, self.code = status, code


def _worker(factory, connection):
    try:
        engine = factory()
        connection.send(("ready", None))
        while True:
            request = connection.recv()
            try:
                scores = engine(request)
                if len(scores) != len(request["texts"]) or not all(math.isfinite(s) for s in scores):
                    raise ValueError("invalid scores")
                connection.send(("result", scores))
            except Exception:
                connection.send(("error", None))
    except (EOFError, BrokenPipeError, OSError):
        pass
    except Exception:
        try:
            connection.send(("error", None))
        except (BrokenPipeError, OSError):
            pass
    finally:
        connection.close()


class InferenceGuard:
    def __init__(self, factory, timeout=6.0, startup_timeout=90.0, cooldown=2.0):
        if timeout <= 0 or startup_timeout <= 0 or cooldown < 0:
            raise ValueError("invalid inference budget")
        self.factory, self.timeout = factory, timeout
        self.startup_timeout, self.cooldown = startup_timeout, cooldown
        self.context = multiprocessing.get_context("spawn")
        self.gate = threading.Lock()
        self.start_lock = threading.Lock()
        self.closed = threading.Event()
        self.process = self.connection = None
        self.ready = False
        self.recovery = None
        self.counters = dict(completed=0, busy=0, timeout=0, cancelled=0, model_error=0)

    def status(self):
        process = self.process
        return {"ready": self.ready and process is not None and process.is_alive(),
                "busy": self.gate.locked(), "worker_pid": process.pid if process else None,
                "counters": dict(self.counters)}

    def start(self):
        # At most one recovery thread and one model process, including after a hang.
        with self.start_lock:
            if self.closed.is_set() or (self.recovery and self.recovery.is_alive()):
                return
            self.recovery = threading.Thread(target=self._recover, daemon=True)
            self.recovery.start()

    def _stop(self):
        self.ready = False
        if self.process:
            if self.process.is_alive():
                self.process.terminate()
                self.process.join(0.5)
            if self.process.is_alive():
                self.process.kill()
                self.process.join(0.5)
            if self.process.is_alive():
                # Never overlap a replacement with a process we could not reap.
                return False
            if self.process.pid is not None:
                self.process.join()
            self.process = None
        if self.connection:
            self.connection.close()
            self.connection = None
        return True

    def _recover(self):
        with self.gate:
            if self.closed.wait(self.cooldown) or not self._stop():
                return
            parent, child = self.context.Pipe()
            self.connection = parent
            self.process = self.context.Process(target=_worker, args=(self.factory, child), daemon=True)
            try:
                self.process.start()
                child.close()
                deadline = time.monotonic() + self.startup_timeout
                while not self.closed.is_set() and time.monotonic() < deadline:
                    if parent.poll(min(0.05, max(0, deadline - time.monotonic()))):
                        self.ready = parent.recv()[0] == "ready"
                        if self.ready:
                            return
                        break
            except (EOFError, OSError):
                pass
            finally:
                child.close()
            self._stop()
            # A failed cold start remains unready; no infinite model reload loop.

    def score(self, request, cancelled=lambda: False):
        if not self.gate.acquire(blocking=False):
            self.counters["busy"] += 1
            raise Rejected(503, "busy")
        recover = False
        transport = None
        try:
            if self.closed.is_set() or not self.status()["ready"]:
                recover = not self.closed.is_set()
                raise Rejected(503, "model_unavailable")
            # Keep both IPC writes and reads inside the deadline. A stopped
            # worker may not consume a large request, so Connection.send itself
            # can block before inference begins. Only one exchange thread exists.
            connection = self.connection
            complete = threading.Event()
            exchange = {}
            def transfer():
                try:
                    connection.send(request)
                    exchange["response"] = connection.recv()
                except (EOFError, BrokenPipeError, OSError):
                    exchange["response"] = ("worker_exited", None)
                finally:
                    complete.set()
            transport = threading.Thread(target=transfer, daemon=True)
            deadline = time.monotonic() + self.timeout
            transport.start()
            while True:
                if cancelled():
                    self.counters["cancelled"] += 1
                    recover = True
                    raise Rejected(499, "client_disconnected")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self.counters["timeout"] += 1
                    recover = True
                    raise Rejected(504, "inference_timeout")
                if complete.wait(min(0.05, remaining)):
                    kind, scores = exchange["response"]
                    if kind != "result":
                        self.counters["model_error"] += 1
                        recover = True
                        raise Rejected(502, "worker_exited" if kind == "worker_exited" else "model_error")
                    self.counters["completed"] += 1
                    return scores
        except (EOFError, BrokenPipeError, OSError):
            self.counters["model_error"] += 1
            recover = True
            raise Rejected(502, "worker_exited") from None
        finally:
            if recover:
                self._stop()
            if transport:
                transport.join(1)
                if transport.is_alive():
                    # A failed IPC cleanup must not accumulate daemon threads or
                    # permit a replacement to overlap the stuck exchange.
                    self.closed.set()
                    self.ready = False
            self.gate.release()
            if recover:
                self.start()

    def close(self):
        self.closed.set()
        with self.gate:
            self._stop()
        if self.recovery:
            self.recovery.join(2)


def validate_request(request, max_texts=64, max_chars=32768):
    if not isinstance(request, dict):
        raise Rejected(400, "invalid_request")
    query = request.get("query", request.get("prompt", ""))
    texts = request.get("texts", request.get("documents", []))
    if isinstance(texts, str):
        texts = [texts]
    instruction = request.get("instruction", "Given a web search query, retrieve relevant passages that answer the query")
    raw = request.get("raw_scores", False)
    if (not isinstance(query, str) or not query.strip() or len(query) > max_chars
            or not isinstance(instruction, str) or len(instruction) > max_chars
            or not isinstance(raw, bool) or not isinstance(texts, list) or not texts
            or any(not isinstance(text, str) or len(text) > max_chars for text in texts)):
        raise Rejected(400, "invalid_request")
    if len(texts) > max_texts:
        raise Rejected(413, "too_many_texts")
    return dict(query=query, texts=texts, instruction=instruction, raw_scores=raw)


class BoundedHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False
    allow_reuse_address = True
    request_queue_size = 8

    def __init__(self, address, guard, max_connections=8, read_timeout=2.0, max_body=1048576):
        self.guard, self.read_timeout, self.max_body = guard, read_timeout, max_body
        self.slots = threading.BoundedSemaphore(max_connections)
        super().__init__(address, Handler)

    def get_request(self):
        connection, address = super().get_request()
        connection.settimeout(self.read_timeout)
        return connection, address

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            try:
                request.settimeout(0.1)
                request.sendall(b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 2\r\nContent-Length: 0\r\n\r\n")
            except OSError:
                pass
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def handle_error(self, request, client_address):
        # Do not print raw request/exception data from client disconnects.
        pass


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        super().setup()
        self.read_lock = threading.Lock()
        self.reading = True
        self.read_expired = False
        # Socket timeout alone is only an idle timeout; a trickling body could
        # otherwise retain a handler forever. Bound total header/body read time.
        self.read_timer = threading.Timer(self.server.read_timeout, self._expire_read)
        self.read_timer.daemon = True
        self.read_timer.start()

    def _expire_read(self):
        with self.read_lock:
            if self.reading:
                self.read_expired = True
                try:
                    self.connection.shutdown(socket.SHUT_RD)
                except OSError:
                    pass

    def _end_read(self):
        with self.read_lock:
            self.reading = False
            self.read_timer.cancel()

    def finish(self):
        self._end_read()
        super().finish()

    def log_message(self, *args):
        pass

    def _send(self, code, payload):
        self._end_read()
        self.close_connection = True
        body = json.dumps(payload, allow_nan=False).encode()
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            if code == 503:
                self.send_header("Retry-After", "2")
            self.end_headers()
            self.wfile.write(body)
        except OSError:
            pass

    def do_GET(self):
        self._end_read()
        if self.read_expired:
            self._send(408, {"error": "read_timeout"})
            return
        if self.path not in ("/", "/health", "/ready"):
            self._send(404, {"error": "not_found"})
            return
        status = self.server.guard.status()
        self._send(503 if self.path == "/ready" and not status["ready"] else 200,
                   {"status": "ok", **status})

    def _disconnected(self):
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            return bool(readable) and self.connection.recv(1, socket.MSG_PEEK) == b""
        except OSError:
            return True

    def do_POST(self):
        self.close_connection = True
        if not self.path.rstrip("/").endswith("/rerank"):
            self._send(404, {"error": "not_found"})
            return
        try:
            lengths = self.headers.get_all("Content-Length", [])
            if self.headers.get("Transfer-Encoding") or len(lengths) != 1 or not lengths[0].isdigit():
                raise Rejected(400, "invalid_content_length")
            length = int(lengths[0])
            if not 0 < length <= self.server.max_body:
                raise Rejected(413, "body_too_large")
            data = self.rfile.read(length)
            self._end_read()
            if self.read_expired:
                raise Rejected(408, "read_timeout")
            if len(data) != length:
                raise Rejected(400, "incomplete_body")
            request = validate_request(json.loads(data))
            scores = self.server.guard.score(request, self._disconnected)
            self._send(200, [{"index": i, "score": float(score)} for i, score in enumerate(scores)])
        except Rejected as error:
            if error.status != 499:
                self._send(error.status, {"error": error.code})
        except (ValueError, UnicodeError, RecursionError):
            self._send(400, {"error": "invalid_json"})
        except (TimeoutError, OSError):
            self._send(408, {"error": "read_timeout"})
