#!/usr/bin/env python3
"""Synthetic UDP load generator for a RuView server.

This verifies packet ingestion and HTTP readiness under a repeatable synthetic
load. It does not measure occupancy accuracy or real-radio collision rates.
"""

from __future__ import annotations

import argparse
import asyncio
import math
import os
import random
import socket
import struct
import time
import urllib.error
import urllib.request
from dataclasses import dataclass

CHANNELS = (1, 6, 11)
NODE_COUNT = 40
PERSON_COUNT = 200
ZONE_COUNT = 25
WORKDAY_MINUTES = 13 * 60
CSI_MAGIC = 0xC5110001
CSI_SUBCARRIERS = 56
CSI_HEADER = struct.Struct("<IBBHIIbbBB")


def channel_for_node(node_id: int) -> int:
    return CHANNELS[node_id % len(CHANNELS)]


@dataclass(frozen=True)
class Workday:
    """Deterministic synthetic staff movement, regenerated from a fixed seed."""

    seed: int = 20261216

    def zone_counts(self) -> list[list[int]]:
        rng = random.Random(self.seed)
        assignments = [rng.randrange(ZONE_COUNT) for _ in range(PERSON_COUNT)]
        snapshots: list[list[int]] = []
        for minute in range(WORKDAY_MINUTES + 1):
            if minute and minute % 5 == 0:
                move_count = max(1, PERSON_COUNT // 10)
                for _ in range(move_count):
                    person = rng.randrange(PERSON_COUNT)
                    assignments[person] = rng.randrange(ZONE_COUNT)
            counts = [0] * ZONE_COUNT
            for zone in assignments:
                counts[zone] += 1
            snapshots.append(counts)
        return snapshots


def build_csi_packet(node_id: int, sequence: int, channel: int, occupants: int, motion: float) -> bytes:
    """Build the firmware's 20-byte CSI header plus signed I/Q pairs."""
    frequency_mhz = 2412 + (channel - 1) * 5
    header = CSI_HEADER.pack(
        CSI_MAGIC, node_id, 1, CSI_SUBCARRIERS, frequency_mhz,
        sequence & 0xFFFFFFFF, -50, -95, 0, 0,
    )
    iq = bytearray()
    amplitude = min(110.0, 25.0 + occupants * 0.4 + motion * 18.0)
    for subcarrier in range(CSI_SUBCARRIERS):
        phase = subcarrier * 0.17 + sequence * 0.031 + motion * 0.2
        i_value = max(-127, min(127, round(amplitude * math.cos(phase))))
        q_value = max(-127, min(127, round(amplitude * math.sin(phase))))
        iq.extend(struct.pack("<bb", i_value, q_value))
    return header + iq


def percentile(values: list[float], quantile: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = max(0, math.ceil(quantile * len(ordered)) - 1)
    return ordered[index]


async def probe_readiness(url: str, interval: float, latencies: list[float], failures: list[str], stop: asyncio.Event) -> None:
    token = os.environ.get("RUVIEW_API_TOKEN")
    while not stop.is_set():
        request = urllib.request.Request(url)
        if token:
            request.add_header("Authorization", "Bearer " + token)
        started = time.perf_counter()
        try:
            await asyncio.to_thread(lambda: urllib.request.urlopen(request, timeout=2).read())
            latencies.append((time.perf_counter() - started) * 1000.0)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            failures.append(str(exc))
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except asyncio.TimeoutError:
            pass


async def run_load(args: argparse.Namespace) -> int:
    loop = asyncio.get_running_loop()
    target = (args.host, args.udp_port)
    sockets: list[socket.socket] = []
    for _ in range(NODE_COUNT):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setblocking(False)
        sock.connect(target)
        sockets.append(sock)

    schedule = Workday(seed=args.seed).zone_counts()
    probe_latencies: list[float] = []
    probe_failures: list[str] = []
    stop_probe = asyncio.Event()
    probe_task = asyncio.create_task(
        probe_readiness(args.readiness_url, args.probe_interval, probe_latencies, probe_failures, stop_probe)
    )
    sent = 0
    send_errors = 0
    sequence = [0] * NODE_COUNT
    started = time.perf_counter()
    deadline = started + args.duration
    packet_period = 1.0 / args.packet_hz
    virtual_minutes_per_second = WORKDAY_MINUTES / args.duration

    try:
        while time.perf_counter() < deadline:
            tick_started = time.perf_counter()
            minute = min(WORKDAY_MINUTES, int((tick_started - started) * virtual_minutes_per_second))
            for node_id, sock in enumerate(sockets):
                zone = node_id % ZONE_COUNT
                occupants = schedule[minute][zone]
                motion = 1.0 if minute % 3 == 0 else 0.25
                packet = build_csi_packet(node_id + 1, sequence[node_id], channel_for_node(node_id), occupants, motion)
                sequence[node_id] += 1
                try:
                    await loop.sock_sendall(sock, packet)
                    sent += 1
                except OSError:
                    send_errors += 1
            remaining = packet_period - (time.perf_counter() - tick_started)
            if remaining > 0:
                await asyncio.sleep(remaining)
    finally:
        stop_probe.set()
        await probe_task
        for sock in sockets:
            sock.close()

    p95 = percentile(probe_latencies, 0.95)
    print(f"profile=SYNTHETIC nodes={NODE_COUNT} people={PERSON_COUNT} zones={ZONE_COUNT}")
    print(f"duration_s={args.duration:.1f} packet_rate_hz_per_node={args.packet_hz:.2f}")
    print(f"udp_datagrams_sent={sent} udp_send_errors={send_errors}")
    print(f"readiness_samples={len(probe_latencies)} readiness_failures={len(probe_failures)} p95_ms={p95:.1f}")
    print("Limit: simulated CSI and HTTP readiness do not measure occupancy accuracy or RF performance.")
    if probe_failures:
        print("first_readiness_error=" + probe_failures[0])
    return 0 if not send_errors and not probe_failures and p95 <= args.max_p95_ms else 1


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1", help="server UDP address")
    parser.add_argument("--udp-port", type=int, default=5005)
    parser.add_argument("--readiness-url", default="http://127.0.0.1:3000/health/ready")
    parser.add_argument("--duration", type=float, default=300.0, help="wall-clock seconds; scales a 13-hour synthetic workday")
    parser.add_argument("--packet-hz", type=float, default=20.0, help="per-node frame rate")
    parser.add_argument("--probe-interval", type=float, default=1.0)
    parser.add_argument("--max-p95-ms", type=float, default=500.0)
    parser.add_argument("--seed", type=int, default=20261216)
    args = parser.parse_args()
    if not (0 < args.duration <= 86400 and 0 < args.packet_hz <= 100 and args.udp_port in range(1, 65536)):
        parser.error("duration, packet rate, or UDP port is outside the supported range")
    if not (0 < args.probe_interval <= 60 and args.max_p95_ms > 0):
        parser.error("probe interval and latency threshold must be positive and bounded")
    return args


if __name__ == "__main__":
    raise SystemExit(asyncio.run(run_load(parse_args())))
