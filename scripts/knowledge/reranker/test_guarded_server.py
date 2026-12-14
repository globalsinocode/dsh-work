"""Fault tests use a spawned synthetic engine; no torch, model or business data."""
import http.client
import json
import os
import signal
import socket
import threading
import time
import unittest

from guarded_server import BoundedHTTPServer, InferenceGuard, Rejected, validate_request


class SyntheticEngine:
    def __call__(self, request):
        if request["query"] == "hang":
            time.sleep(60)
        if request["query"] == "crash":
            os._exit(7)
        if request["query"] == "error":
            raise RuntimeError("sensitive internal text")
        if request["query"] == "nonfinite":
            return [float("nan")]
        return [0.9 if text == "relevant" else 0.1 for text in request["texts"]]


class HungLoadingEngine:
    def __init__(self):
        time.sleep(60)


class BrokenEngine:
    def __init__(self):
        raise RuntimeError("private model path")


def request(query="normal", texts=None):
    return validate_request({"query": query, "texts": texts or ["relevant", "other"]})


def wait_for(predicate, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError("condition did not converge")


class GuardTests(unittest.TestCase):
    def setUp(self):
        self.guard = InferenceGuard(SyntheticEngine, timeout=0.25, startup_timeout=3, cooldown=0)
        self.guard.start()
        wait_for(lambda: self.guard.status()["ready"])

    def tearDown(self):
        self.guard.close()

    def test_order_and_raw_protocol(self):
        self.assertEqual(self.guard.score(request()), [0.9, 0.1])
        self.assertEqual(self.guard.status()["counters"]["completed"], 1)

    def test_hung_worker_is_reaped_before_replacement(self):
        original = self.guard.process
        started = time.monotonic()
        with self.assertRaises(Rejected) as raised:
            self.guard.score(request("hang"))
        self.assertEqual((raised.exception.status, raised.exception.code), (504, "inference_timeout"))
        self.assertFalse(original.is_alive())
        self.assertLess(time.monotonic() - started, 2)
        wait_for(lambda: self.guard.status()["ready"])
        self.assertNotEqual(original.pid, self.guard.process.pid)
        self.assertEqual(self.guard.score(request()), [0.9, 0.1])

    @unittest.skipUnless(hasattr(signal, "SIGSTOP"), "requires POSIX process suspension")
    def test_stopped_worker_cannot_block_a_large_ipc_write_past_deadline(self):
        original = self.guard.process
        os.kill(original.pid, signal.SIGSTOP)
        started = time.monotonic()
        with self.assertRaises(Rejected) as raised:
            self.guard.score(request("normal", ["x" * 16000] * 64))
        self.assertEqual(raised.exception.code, "inference_timeout")
        self.assertLess(time.monotonic() - started, 2)
        self.assertFalse(original.is_alive())
        wait_for(lambda: self.guard.status()["ready"])
        self.assertEqual(self.guard.score(request()), [0.9, 0.1])

    def test_concurrent_request_is_rejected_without_queueing(self):
        outcome = []
        def run():
            try:
                self.guard.score(request("hang"))
            except Rejected as error:
                outcome.append(error.code)
        thread = threading.Thread(target=run)
        thread.start()
        wait_for(lambda: self.guard.gate.locked())
        started = time.monotonic()
        with self.assertRaises(Rejected) as raised:
            self.guard.score(request())
        self.assertEqual(raised.exception.code, "busy")
        self.assertLess(time.monotonic() - started, 0.1)
        thread.join(3)
        self.assertEqual(outcome, ["inference_timeout"])

    def test_disconnect_cancels_and_reaps_worker(self):
        original = self.guard.process
        with self.assertRaises(Rejected) as raised:
            self.guard.score(request("hang"), cancelled=lambda: True)
        self.assertEqual(raised.exception.code, "client_disconnected")
        self.assertFalse(original.is_alive())
        wait_for(lambda: self.guard.status()["ready"])
        self.assertEqual(self.guard.score(request()), [0.9, 0.1])

    def test_worker_exit_model_error_and_nonfinite_fail_closed(self):
        for query in ("crash", "error", "nonfinite"):
            with self.subTest(query=query):
                original = self.guard.process
                with self.assertRaises(Rejected) as raised:
                    self.guard.score(request(query, ["relevant"]))
                self.assertEqual(raised.exception.status, 502)
                self.assertNotIn("sensitive", raised.exception.code)
                self.assertFalse(original.is_alive())
                wait_for(lambda: self.guard.status()["ready"])

    def test_shutdown_reaps_child(self):
        original = self.guard.process
        self.guard.close()
        self.assertFalse(original.is_alive())
        self.assertFalse(self.guard.status()["ready"])


class HttpTests(unittest.TestCase):
    def setUp(self):
        self.guard = InferenceGuard(SyntheticEngine, timeout=0.4, startup_timeout=3, cooldown=0)
        self.guard.start()
        wait_for(lambda: self.guard.status()["ready"])
        self.server = BoundedHTTPServer(("127.0.0.1", 0), self.guard, max_connections=3, read_timeout=0.2, max_body=2048)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01})
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        self.guard.close()

    def call(self, method, path, data=None, headers=None):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        body = json.dumps(data) if data is not None else None
        connection.request(method, path, body, headers or {})
        response = connection.getresponse()
        result = response.status, dict(response.getheaders()), response.read()
        connection.close()
        return result

    def test_tei_response_and_connection_close(self):
        code, headers, body = self.call("POST", "/rerank", {"query": "q", "texts": ["relevant", "other"]})
        self.assertEqual(code, 200)
        self.assertEqual(headers["Connection"], "close")
        self.assertEqual(json.loads(body), [{"index": 0, "score": 0.9}, {"index": 1, "score": 0.1}])

    def test_input_limits_and_invalid_json(self):
        for data, code in (([], 400), ({"query": "q", "texts": [42]}, 400),
                           ({"query": "q", "texts": ["a"] * 65}, 413),
                           ({"query": "q", "texts": ["a" * 2100]}, 413)):
            with self.subTest(data_type=type(data).__name__, code=code):
                self.assertEqual(self.call("POST", "/rerank", data)[0], code)
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        connection.request("POST", "/rerank", "{")
        self.assertEqual(connection.getresponse().status, 400)
        connection.close()

    def test_socket_disconnect_releases_inference_and_closes_worker(self):
        original = self.guard.process
        connection = socket.create_connection(self.server.server_address)
        body = json.dumps({"query": "hang", "texts": ["relevant"]}).encode()
        connection.sendall(b"POST /rerank HTTP/1.1\r\nHost: localhost\r\nContent-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body)
        wait_for(lambda: self.guard.gate.locked())
        connection.close()
        wait_for(lambda: self.guard.status()["counters"]["cancelled"] == 1)
        wait_for(lambda: self.guard.status()["ready"])
        self.assertFalse(original.is_alive())
        self.assertEqual(self.call("POST", "/rerank", {"query": "q", "texts": ["relevant"]})[0], 200)

    def test_connection_cap_and_slow_body_timeout(self):
        sockets = [socket.create_connection(self.server.server_address) for _ in range(3)]
        try:
            wait_for(lambda: self.server.slots._value == 0)
            self.assertEqual(self.call("GET", "/health")[0], 503)
            for connection in sockets:
                connection.sendall(b"POST /rerank HTTP/1.1\r\nHost: localhost\r\nContent-Length: 10\r\n\r\n{")
            for connection in sockets:
                self.assertIn(b"408", connection.recv(4096))
            wait_for(lambda: self.server.slots._value == 3)
            self.assertEqual(self.call("GET", "/ready")[0], 200)
        finally:
            for connection in sockets:
                connection.close()

    def test_trickling_body_has_an_absolute_read_deadline(self):
        connection = socket.create_connection(self.server.server_address)
        try:
            connection.sendall(b"POST /rerank HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\n{")
            started = time.monotonic()
            for _ in range(3):
                time.sleep(0.05)  # shorter than the idle timeout; simulate a slow writer
                connection.sendall(b" ")
            self.assertIn(b"408", connection.recv(4096))
            self.assertLess(time.monotonic() - started, 0.32)
        finally:
            connection.close()

    def test_unready_is_distinct_from_liveness(self):
        self.guard.close()
        self.assertEqual(self.call("GET", "/health")[0], 200)
        code, _, body = self.call("GET", "/ready")
        self.assertEqual(code, 503)
        self.assertFalse(json.loads(body)["ready"])


class StartupTests(unittest.TestCase):
    def test_hung_cold_start_is_reaped_at_startup_deadline(self):
        guard = InferenceGuard(HungLoadingEngine, startup_timeout=0.15, cooldown=0)
        try:
            started = time.monotonic()
            guard.start()
            guard.recovery.join(2)
            self.assertFalse(guard.status()["ready"])
            self.assertIsNone(guard.process)
            self.assertLess(time.monotonic() - started, 1)
        finally:
            guard.close()

    def test_startup_failure_remains_unready_and_has_no_child(self):
        guard = InferenceGuard(BrokenEngine, startup_timeout=1, cooldown=0)
        try:
            guard.start()
            guard.recovery.join(3)
            self.assertFalse(guard.status()["ready"])
            self.assertIsNone(guard.process)
        finally:
            guard.close()


if __name__ == "__main__":
    unittest.main()
