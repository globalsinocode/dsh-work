"""dsh-work 执行容器出站代理（执行容器出站白名单方案 5.2）。

只用 Python 标准库，在执行镜像里以只读根文件系统、非 root 运行。与服务端只经挂载目录交换数据：

  <dir>/allowlist.json   当前白名单 {"targets": [{"host", "ports"}]}，服务端写，代理只读
  <dir>/config.json      {"blocked_cidrs": [...]}：当前 Docker 网络的地址段，服务端写，代理只读
  <dir>/tokens/<sha256>.json
                         每个 Attempt 一个：{"attempt_id", "subnet", "expires_at", "snapshot", "upload_limit_bytes"}
  <dir>/log/<attempt_id>.jsonl
                         代理唯一可写的位置：每个连接结束（或被拒绝）追加一行，带唯一 id 供服务端去重

放行判断（每个连接）：令牌有效且来源地址属于令牌的 Attempt 网络 → 主机与端口同时在快照与当前白名单中 →
自己解析域名，只连接不在禁止地址段中的地址（只连检查过的那个 IP） → 未超过上行上限。
已建立的连接每秒复查：令牌删除、条目或端口从白名单去掉时立即断开并记录原因。
"""

import argparse
import asyncio
import base64
import hashlib
import ipaddress
import json
import os
import socket
import sys
import time
import uuid

HEAD_LIMIT = 16 * 1024
WATCH_INTERVAL = 1.0
CONNECT_TIMEOUT = 10.0
FIXED_BLOCKED = [
    "0.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "224.0.0.0/4", "255.255.255.255/32",
    "::/128", "::1/128", "fe80::/10", "ff00::/8",
]


def normalize_host(raw):
    host = raw.strip()
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    try:
        return str(ipaddress.ip_address(host))
    except ValueError:
        pass
    host = host.rstrip(".").lower()
    try:
        return host.encode("idna").decode("ascii")
    except UnicodeError:
        return None


def plain_ip(address):
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


class State:
    def __init__(self, root, allow_loopback):
        self.root = root
        self.allow_loopback = allow_loopback
        self.allowlist = []
        self.allowlist_mtime = None
        self.blocked = []
        self.config_mtime = None
        self.upload_used = {}
        self.connections = set()
        self.reload()
        self.restore_usage()

    def reload(self):
        path = os.path.join(self.root, "allowlist.json")
        try:
            mtime = os.stat(path).st_mtime_ns
        except FileNotFoundError:
            self.allowlist, self.allowlist_mtime = [], None
        else:
            if mtime != self.allowlist_mtime:
                with open(path, encoding="utf-8") as handle:
                    self.allowlist = json.load(handle).get("targets", [])
                self.allowlist_mtime = mtime
        path = os.path.join(self.root, "config.json")
        try:
            mtime = os.stat(path).st_mtime_ns
        except FileNotFoundError:
            mtime = None
        if mtime != self.config_mtime or not self.blocked:
            extra = []
            if mtime is not None:
                with open(path, encoding="utf-8") as handle:
                    extra = json.load(handle).get("blocked_cidrs", [])
            fixed = [c for c in FIXED_BLOCKED if not (self.allow_loopback and c in ("127.0.0.0/8", "::1/128"))]
            self.blocked = [ipaddress.ip_network(c, strict=False) for c in fixed + extra]
            self.config_mtime = mtime

    def restore_usage(self):
        log_dir = os.path.join(self.root, "log")
        if not os.path.isdir(log_dir):
            return
        for name in os.listdir(log_dir):
            if not name.endswith(".jsonl"):
                continue
            attempt = name[:-6]
            total = 0
            with open(os.path.join(log_dir, name), encoding="utf-8") as handle:
                for line in handle:
                    try:
                        total += int(json.loads(line).get("bytes_up", 0))
                    except (ValueError, TypeError):
                        continue
            self.upload_used[attempt] = total

    def token(self, secret):
        digest = hashlib.sha256(secret.encode("utf-8")).hexdigest()
        path = os.path.join(self.root, "tokens", digest + ".json")
        try:
            with open(path, encoding="utf-8") as handle:
                data = json.load(handle)
        except (FileNotFoundError, ValueError):
            return None, path
        if float(data.get("expires_at", 0)) < time.time():
            return None, path
        return data, path

    def in_allowlist(self, targets, host, port):
        return any(t.get("host") == host and port in t.get("ports", []) for t in targets)

    def host_listed(self, host):
        return any(t.get("host") == host for t in self.allowlist)

    def is_blocked(self, address):
        ip = plain_ip(address)
        return any(ip.version == net.version and ip in net for net in self.blocked)

    def log(self, attempt_id, record):
        if not attempt_id:
            return
        log_dir = os.path.join(self.root, "log")
        os.makedirs(log_dir, exist_ok=True)
        record = {"id": uuid.uuid4().hex, **record}
        with open(os.path.join(log_dir, attempt_id + ".jsonl"), "a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")


class Connection:
    def __init__(self, state, token, token_path, host, port, ip, client_writer, upstream_writer):
        self.state = state
        self.token = token
        self.token_path = token_path
        self.attempt_id = token["attempt_id"]
        self.host, self.port, self.ip = host, port, ip
        self.client_writer = client_writer
        self.upstream_writer = upstream_writer
        self.bytes_up = 0
        self.bytes_down = 0
        self.started = time.time()
        self.closed_reason = None

    def cut(self, reason):
        if self.closed_reason is None:
            self.closed_reason = reason
        for writer in (self.client_writer, self.upstream_writer):
            try:
                writer.close()
            except Exception:
                pass

    def recheck(self):
        if not os.path.exists(self.token_path) or float(self.token.get("expires_at", 0)) < time.time():
            return "attempt_ended"
        if not self.state.in_allowlist(self.state.allowlist, self.host, self.port):
            return "port_removed" if self.state.host_listed(self.host) else "removed_from_allowlist"
        return None


def deny_response(status, reason):
    phrase = {400: "Bad Request", 403: "Forbidden", 407: "Proxy Authentication Required", 502: "Bad Gateway"}[status]
    body = ("egress denied: " + reason + "\n").encode("utf-8")
    extra = 'Proxy-Authenticate: Basic realm="dsh-work-egress"\r\n' if status == 407 else ""
    return (
        f"HTTP/1.1 {status} {phrase}\r\nX-Egress-Reason: {reason}\r\n{extra}"
        f"Content-Type: text/plain; charset=utf-8\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    ).encode("ascii") + body


def parse_head(head):
    lines = head.decode("latin-1").split("\r\n")
    parts = lines[0].split(" ")
    if len(parts) != 3:
        return None
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            key, value = line.split(":", 1)
            headers[key.strip().lower()] = value.strip()
    return parts[0].upper(), parts[1], parts[2], headers, lines


def split_authority(authority, default_port):
    if authority.startswith("["):
        end = authority.find("]")
        if end < 0:
            return None, None
        host, rest = authority[1:end], authority[end + 1:]
        port = rest[1:] if rest.startswith(":") else str(default_port)
    elif authority.count(":") == 1:
        host, port = authority.split(":")
    else:
        host, port = authority, str(default_port)
    if not port.isdigit() or not 1 <= int(port) <= 65535:
        return None, None
    return host, int(port)


def proxy_secret(headers):
    value = headers.get("proxy-authorization", "")
    if not value.lower().startswith("basic "):
        return None
    try:
        decoded = base64.b64decode(value[6:].strip()).decode("utf-8")
    except Exception:
        return None
    return decoded.split(":", 1)[1] if ":" in decoded else decoded


async def resolve_allowed(state, host, port):
    """解析并去掉禁止地址段中的地址；返回检查过的地址列表，连接只在其中依次尝试。"""
    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        return None, "resolve_failed"
    addresses = []
    for info in infos:
        address = info[4][0]
        if address not in addresses:
            addresses.append(address)
    allowed = [a for a in addresses if not state.is_blocked(a)]
    if not allowed:
        return None, "resolved_blocked"
    return allowed, None


async def open_checked(addresses, port):
    for address in addresses:
        try:
            reader, writer = await asyncio.wait_for(asyncio.open_connection(address, port), timeout=CONNECT_TIMEOUT)
            return address, reader, writer
        except (OSError, asyncio.TimeoutError):
            continue
    return None, None, None


async def pump(reader, writer, connection, direction, limit):
    try:
        while True:
            chunk = await reader.read(65536)
            if not chunk:
                break
            if direction == "up":
                connection.bytes_up += len(chunk)
                used = connection.state.upload_used.get(connection.attempt_id, 0) + len(chunk)
                connection.state.upload_used[connection.attempt_id] = used
                if limit is not None and used > limit:
                    connection.cut("upload_limit")
                    break
            else:
                connection.bytes_down += len(chunk)
            writer.write(chunk)
            await writer.drain()
    except (ConnectionError, OSError, asyncio.IncompleteReadError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def handle(state, client_reader, client_writer):
    peer = client_writer.get_extra_info("peername")
    peer_ip = peer[0] if peer else None
    attempt_id = None
    host = port = ip = None
    started = time.time()

    async def deny(status, reason):
        # 先记录再答复：客户端提前断开时拒绝仍有记录。
        state.log(attempt_id, {
            "started_at": started, "ended_at": time.time(), "host": host, "port": port, "ip": ip,
            "bytes_up": 0, "bytes_down": 0, "result": "denied", "reason": reason,
        })
        try:
            client_writer.write(deny_response(status, reason))
            await client_writer.drain()
        except (ConnectionError, OSError):
            pass
        finally:
            client_writer.close()

    try:
        head = await asyncio.wait_for(client_reader.readuntil(b"\r\n\r\n"), timeout=30)
    except (asyncio.LimitOverrunError, asyncio.IncompleteReadError, asyncio.TimeoutError, ConnectionError):
        client_writer.close()
        return
    if len(head) > HEAD_LIMIT:
        await deny(400, "bad_request")
        return
    parsed = parse_head(head)
    if not parsed:
        await deny(400, "bad_request")
        return
    method, target, version, headers, lines = parsed

    secret = proxy_secret(headers)
    token, token_path = state.token(secret) if secret else (None, None)
    if token is None:
        await deny(407, "invalid_token")
        return
    attempt_id = token["attempt_id"]
    try:
        in_subnet = peer_ip is not None and plain_ip(peer_ip) in ipaddress.ip_network(token["subnet"], strict=False)
    except ValueError:
        in_subnet = False
    if not in_subnet:
        await deny(403, "wrong_network")
        return

    if method == "CONNECT":
        raw_host, port = split_authority(target, 443)
        forward_head = None
    elif target.lower().startswith("http://"):
        rest = target[7:]
        slash = rest.find("/")
        authority, path = (rest, "/") if slash < 0 else (rest[:slash], rest[slash:])
        raw_host, port = split_authority(authority, 80)
        kept = [line for line in lines[1:] if line and not line.lower().startswith(("proxy-authorization:", "proxy-connection:", "connection:"))]
        forward_head = ("\r\n".join([f"{method} {path} {version}"] + kept + ["Connection: close", "", ""])).encode("latin-1")
    else:
        await deny(400, "bad_request")
        return
    host = normalize_host(raw_host) if raw_host else None
    if not host or port is None:
        await deny(400, "bad_request")
        return

    state.reload()
    if not state.in_allowlist(token.get("snapshot", []), host, port) or not state.in_allowlist(state.allowlist, host, port):
        await deny(403, "not_in_allowlist")
        return
    limit = token.get("upload_limit_bytes")
    if limit is not None and state.upload_used.get(attempt_id, 0) >= limit:
        await deny(403, "upload_limit")
        return
    addresses, reason = await resolve_allowed(state, host, port)
    if reason:
        await deny(403, reason)
        return
    ip, upstream_reader, upstream_writer = await open_checked(addresses, port)
    if ip is None:
        await deny(502, "connect_failed")
        return

    connection = Connection(state, token, token_path, host, port, ip, client_writer, upstream_writer)
    state.connections.add(connection)
    try:
        if forward_head is None:
            client_writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await client_writer.drain()
        else:
            # 转发的请求头同样计入上行上限。
            connection.bytes_up += len(forward_head)
            used = state.upload_used.get(attempt_id, 0) + len(forward_head)
            state.upload_used[attempt_id] = used
            if limit is not None and used > limit:
                connection.cut("upload_limit")
                return
            upstream_writer.write(forward_head)
            await upstream_writer.drain()
        await asyncio.gather(
            pump(client_reader, upstream_writer, connection, "up", limit),
            pump(upstream_reader, client_writer, connection, "down", None),
        )
    finally:
        state.connections.discard(connection)
        reason = connection.closed_reason
        state.log(attempt_id, {
            "started_at": connection.started, "ended_at": time.time(), "host": host, "port": port, "ip": ip,
            "bytes_up": connection.bytes_up, "bytes_down": connection.bytes_down,
            "result": "closed" if reason else "allowed", "reason": reason,
        })


async def watch(state):
    while True:
        await asyncio.sleep(WATCH_INTERVAL)
        try:
            state.reload()
        except (OSError, ValueError):
            continue
        for connection in list(state.connections):
            reason = connection.recheck()
            if reason:
                connection.cut(reason)


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", required=True)
    parser.add_argument("--listen", default="0.0.0.0:3128")
    parser.add_argument("--test-allow-loopback", action="store_true", help="只供本机单元测试；平台启动时从不传")
    args = parser.parse_args()
    state = State(args.dir, args.test_allow_loopback)
    listen_host, listen_port = args.listen.rsplit(":", 1)
    server = await asyncio.start_server(lambda r, w: handle(state, r, w), listen_host, int(listen_port), limit=HEAD_LIMIT * 2)
    port = server.sockets[0].getsockname()[1]
    print(json.dumps({"listening": port}), flush=True)
    asyncio.get_running_loop().create_task(watch(state))
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
