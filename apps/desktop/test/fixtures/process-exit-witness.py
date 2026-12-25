"""Wait for exit notifications for the original members of an isolated test group."""

import errno
import json
import math
import os
import select
import subprocess
import sys
import time


def process_rows(group, pids):
    listing = subprocess.run(
        ["/bin/ps", "-ax", "-o", "pid=,pgid=,stat="],
        capture_output=True,
        check=True,
        text=True,
        timeout=1,
    )
    rows = []
    for row in listing.stdout.splitlines():
        raw_pid, raw_group, state = row.split()
        pid, pgid = int(raw_pid), int(raw_group)
        if pgid == group or pid in pids:
            rows.append({"pid": pid, "group": pgid, "state": state})
    return rows


def watch_darwin(pids):
    queue = select.kqueue()
    registered = set()
    for pid in pids:
        change = select.kevent(
            pid,
            filter=select.KQ_FILTER_PROC,
            flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
            fflags=select.KQ_NOTE_EXIT,
        )
        try:
            queue.control([change], 0, 0)
        except ProcessLookupError:
            continue
        registered.add(pid)

    def next_exits(timeout):
        return {event.ident for event in queue.control([], len(registered), timeout)}

    return registered, next_exits


def watch_linux(pids):
    poll = select.poll()
    descriptors = {}
    for pid in pids:
        try:
            fd = os.pidfd_open(pid)
        except ProcessLookupError:
            continue
        poll.register(fd, select.POLLIN)
        descriptors[fd] = pid

    def next_exits(timeout):
        exited = set()
        for fd, events in poll.poll(math.ceil(timeout * 1000)):
            if not events & (select.POLLIN | select.POLLHUP):
                raise OSError(errno.EIO, f"unexpected pidfd event {events}")
            exited.add(descriptors[fd])
            poll.unregister(fd)
            os.close(fd)
        return exited

    return set(descriptors.values()), next_exits


def main():
    args = json.loads(sys.argv[1])
    pids = set(args["pids"])
    group = args.get("group")
    members = process_rows(group, pids)
    found = {row["pid"] for row in members}
    if not pids <= found or (group is not None and not any(row["group"] == group for row in members)):
        raise RuntimeError(f"missing processes before arming exit witness: {args}, saw {members}")

    watch = watch_darwin if sys.platform == "darwin" else watch_linux
    watched = {row["pid"] for row in members if not row["state"].startswith("Z")}
    pending, next_exits = watch(watched)
    print(json.dumps({"members": members}), flush=True)

    # If the requesting test dies before beginning the fault, stdin EOF wakes us.
    ready, _, _ = select.select([sys.stdin], [], [], 8)
    if not ready:
        return
    request = sys.stdin.readline().strip()
    if not request:
        return
    # libuv's high-resolution clock uses MONOTONIC_RAW on Darwin and
    # MONOTONIC on Linux. This is the same clock as the requesting test.
    clock = time.CLOCK_MONOTONIC_RAW if sys.platform == "darwin" else time.CLOCK_MONOTONIC
    deadline = int(request)
    deadline = min(deadline, time.clock_gettime_ns(clock) + 2_000_000_000)
    while pending:
        remaining = (deadline - time.clock_gettime_ns(clock)) / 1_000_000_000
        if remaining <= 0:
            break
        exited = next_exits(remaining)
        if time.clock_gettime_ns(clock) > deadline:
            break
        pending.difference_update(exited)

    # The kernel events identify exited processes even if their parent has not
    # collected the exit status. Check the whole group for additional live rows.
    final = process_rows(group, found)
    print(json.dumps({"pending": sorted(pending), "rows": final}), flush=True)


if __name__ == "__main__":
    main()
