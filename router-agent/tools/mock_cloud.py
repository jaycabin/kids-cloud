#!/usr/bin/env python3
"""Mock cloud: send a kids-cloud command over MQTT and read the result.

纯标准库实现 MQTT 3.1.1（CONNECT/SUBSCRIBE/PUBLISH/PUBACK/PINGREQ），
不依赖 paho；用于在没有云端的情况下验证路由器 agent 的指令闭环。

用法:
  python3 tools/mock_cloud.py --host 192.168.1.1 --port 1883 \
      --device-id KIDS-TEST01 --action quiz.grade.set --params '{"grade":"g5"}'

  # 真实中继（TLS）
  python3 tools/mock_cloud.py --host mqtt.example.com --port 8883 --tls \
      --cafile certs/client-ca.crt --username usr:u1 --password '...' \
      --device-id KIDS-TEST01 --action quiz.enable

  # 只监听状态/结果
  python3 tools/mock_cloud.py --host 192.168.1.1 --device-id KIDS-TEST01 --listen --wait 30
"""

import argparse
import json
import os
import socket
import ssl
import struct
import sys
import time
import uuid


def enc_len(n):
    out = bytearray()
    while True:
        b = n % 128
        n //= 128
        out.append(b | (0x80 if n else 0))
        if not n:
            return bytes(out)


def str_field(s):
    b = s.encode()
    return struct.pack(">H", len(b)) + b


def packet(header, body=b""):
    return bytes([header]) + enc_len(len(body)) + body


def recv_exact(sock, n):
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("connection closed")
        buf += chunk
    return buf


def read_packet(sock):
    h = recv_exact(sock, 1)[0]
    mult, length = 1, 0
    while True:
        b = recv_exact(sock, 1)[0]
        length += (b & 0x7F) * mult
        if not b & 0x80:
            break
        mult *= 128
    body = recv_exact(sock, length) if length else b""
    return h, body


def connect(sock, client_id, username=None, password=None, keepalive=60):
    flags = 0x02  # clean session
    if username:
        flags |= 0x80
    if password:
        flags |= 0x40
    body = str_field("MQTT") + bytes([4, flags]) + struct.pack(">H", keepalive)
    body += str_field(client_id)
    if username:
        body += str_field(username)
    if password:
        body += str_field(password)
    sock.sendall(packet(0x10, body))
    h, _ = read_packet(sock)
    return h == 0x20


def subscribe(sock, topics):
    body = struct.pack(">H", 1)
    for t in topics:
        body += str_field(t) + b"\x01"
    sock.sendall(packet(0x82, body))
    h, _ = read_packet(sock)
    return h == 0x90


def publish(sock, topic, payload, packet_id):
    body = str_field(topic) + struct.pack(">H", packet_id) + payload.encode()
    sock.sendall(packet(0x32, body))


def parse_publish(body):
    tlen = struct.unpack(">H", body[:2])[0]
    topic = body[2:2 + tlen].decode(errors="replace")
    idx = 2 + tlen
    qos = 1
    if qos:
        pid = struct.unpack(">H", body[idx:idx + 2])[0]
        idx += 2
    else:
        pid = None
    return topic, pid, body[idx:]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", required=True)
    ap.add_argument("--port", type=int, default=1883)
    ap.add_argument("--device-id")
    ap.add_argument("--action")
    ap.add_argument("--params", default="{}")
    ap.add_argument("--params-file", help="从文件读取 params JSON（绕开 Windows 命令行引号问题）")
    ap.add_argument("--ttl", type=int, default=60)
    ap.add_argument("--wait", type=float, default=10.0)
    ap.add_argument("--listen", action="store_true")
    ap.add_argument("--tls", action="store_true")
    ap.add_argument("--cafile")
    ap.add_argument("--username")
    ap.add_argument("--password")
    args = ap.parse_args()

    params_text = args.params
    if args.params_file:
        try:
            params_text = open(args.params_file, encoding="utf-8").read()
        except OSError as exc:
            print(f"读取 params 文件失败: {exc}", file=sys.stderr)
            return 2
    try:
        params = json.loads(params_text)
    except json.JSONDecodeError as exc:
        print(f"params 不是合法 JSON: {exc}", file=sys.stderr)
        return 2

    sock = socket.create_connection((args.host, args.port), timeout=args.wait)
    if args.tls:
        ctx = ssl.create_default_context(cafile=args.cafile)
        sock = ctx.wrap_socket(sock, server_hostname=args.host)

    client_id = f"mock-{uuid.uuid4().hex[:10]}"
    if not connect(sock, client_id, args.username, args.password):
        print("CONNACK 失败（拒绝连接）", file=sys.stderr)
        return 1

    topics = []
    if args.device_id:
        topics = [f"kids/{args.device_id}/cmd/result", f"kids/{args.device_id}/status"]
    if not subscribe(sock, topics):
        print("SUBACK 失败", file=sys.stderr)
        return 1
    print(f"connected client_id={client_id} subscribed={topics}")

    if not args.listen:
        if not args.device_id or not args.action:
            print("发送指令需要 --device-id 和 --action", file=sys.stderr)
            return 2
        cmd = {
            "v": 1,
            "id": uuid.uuid4().hex[:16],
            "ts": int(time.time()),
            "action": args.action,
            "params": params,
            "ttl": args.ttl,
        }
        payload = json.dumps(cmd, ensure_ascii=False, separators=(",", ":"))
        print(f"> kids/{args.device_id}/cmd {payload}")
        publish(sock, f"kids/{args.device_id}/cmd", payload, 1)

    deadline = time.time() + args.wait
    last_ping = time.time()
    sock.settimeout(1.0)
    try:
        while time.time() < deadline:
            if time.time() - last_ping > 25:
                sock.sendall(packet(0xC0))
                last_ping = time.time()
            try:
                h, body = read_packet(sock)
            except socket.timeout:
                continue
            if h is None:
                break
            kind = h >> 4
            if kind == 3:  # PUBLISH
                topic, pid, data = parse_publish(body)
                print(f"< {topic} {data.decode(errors='replace')}")
                if pid is not None:
                    sock.sendall(packet(0x40, struct.pack(">H", pid)))
            elif kind == 0x0B:
                pass
    except KeyboardInterrupt:
        pass
    finally:
        try:
            sock.sendall(packet(0xE0))
            sock.close()
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
