#!/usr/bin/env python3
import argparse
import re
import socket
import struct
import sys

SERVERDATA_AUTH = 3
SERVERDATA_EXECCOMMAND = 2
SERVERDATA_RESPONSE_VALUE = 0


class RconError(Exception):
    pass


class RconClient:
    def __init__(self, host: str, port: int, password: str, timeout: float = 5.0):
        self.host = host
        self.port = port
        self.password = password
        self.timeout = timeout
        self.request_id = 0

    def __enter__(self):
        self.sock = socket.create_connection((self.host, self.port), self.timeout)
        self.sock.settimeout(self.timeout)
        self._authenticate()
        return self

    def __exit__(self, exc_type, exc, traceback):
        self.sock.close()

    def command(self, command: str) -> str:
        request_id = self._send(SERVERDATA_EXECCOMMAND, command)
        response_id, _, payload = self._receive()
        if response_id != request_id:
            raise RconError("Unexpected RCON response id")
        return payload

    def _authenticate(self) -> None:
        request_id = self._send(SERVERDATA_AUTH, self.password)
        while True:
            response_id, response_type, _ = self._receive()
            if response_type == SERVERDATA_RESPONSE_VALUE:
                continue
            if response_id == -1:
                raise RconError("RCON authentication failed")
            if response_id != request_id:
                raise RconError("Unexpected RCON auth response")
            return

    def _send(self, packet_type: int, payload: str) -> int:
        self.request_id += 1
        body = struct.pack("<ii", self.request_id, packet_type)
        body += payload.encode("utf-8") + b"\x00\x00"
        self.sock.sendall(struct.pack("<i", len(body)) + body)
        return self.request_id

    def _receive(self):
        size_bytes = self._recv_exact(4)
        size = struct.unpack("<i", size_bytes)[0]
        packet = self._recv_exact(size)
        response_id, response_type = struct.unpack("<ii", packet[:8])
        payload = packet[8:-2].decode("utf-8", errors="replace")
        return response_id, response_type, payload

    def _recv_exact(self, size: int) -> bytes:
        data = b""
        while len(data) < size:
            chunk = self.sock.recv(size - len(data))
            if not chunk:
                raise RconError("RCON connection closed")
            data += chunk
        return data


def parse_player_count(output: str) -> int:
    match = re.search(r"There are (\d+) of a max", output)
    if not match:
        raise RconError(f"Unable to parse player count from: {output}")
    return int(match.group(1))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", required=True)
    parser.add_argument("--port", required=True, type=int)
    parser.add_argument("--password", required=True)
    parser.add_argument("mode", choices=["command", "players"])
    parser.add_argument("command", nargs="?")
    args = parser.parse_args()

    command = args.command if args.mode == "command" else "list"
    if command is None:
        parser.error("command mode requires a command")

    try:
        with RconClient(args.host, args.port, args.password) as client:
            output = client.command(command)
    except (OSError, RconError) as exc:
        print(str(exc), file=sys.stderr)
        return 1

    if args.mode == "players":
        print(parse_player_count(output))
    else:
        print(output)

    return 0


if __name__ == "__main__":
    sys.exit(main())
