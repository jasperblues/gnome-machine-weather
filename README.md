# Machine Weather

A GNOME Shell extension that shows how your machine is coping, right in the top bar: CPU, GPU, memory and disk. It's one quiet icon that only changes colour when something needs attention, so you can see a disk choke or a memory squeeze coming before your apps freeze.

![Machine Weather's menu open in the GNOME top bar (demo data)](docs/screenshot.png)

## What it shows

**In the top bar:** just a chip icon, in the same colour as the other status icons. It turns yellow or red only when something needs attention. Click it for the details.

| Resource | Yellow | Red |
| --- | --- | --- |
| Disk | writes take 100 ms or more each | writes take 500 ms or more each, or stall |
| Memory | free memory under twice heavy-lock's reserve | free memory under heavy-lock's reserve |
| CPU | 90% busy or more, over 30 s | never |
| GPU | 90% busy or more, over 30 s | never |

A busy CPU or GPU only slows jobs down, so it's worth a yellow icon at most. A choking disk or a memory squeeze freezes things, so those turn it red.

**In the menu:** each resource with its figure now and a trend line for the last two minutes:

- **CPU:** percent busy and the load average.
- **GPU:** percent busy, and VRAM and GTT in use. On machines with unified memory, such as AMD's Strix Halo, most of what the GPU uses is GTT: system memory it has borrowed.
- **Memory:** how much is free (Linux's MemAvailable), and the reserve heavy-lock keeps free.
- **Disk:** time per write (see below), writes in flight, write speed, the drive's temperature and free space.
- **[Heavy jobs](#heavy-lock):** what heavy-lock sees, if you use it.

## Why time per write

The disk's colour follows one number: **the average time each write takes to finish**, over the last 45 seconds. That's what you feel when apps hang: every app that saves a file, or syncs one to disk, waits that long for each write.

How fast the disk writes, in MB/s, doesn't tell you much: a choked disk can still write a few MB/s, and a busy healthy one can be writing hundreds. QLC SSDs are a common case: once their fast cache fills, writes slow down a lot, and every app that saves something waits in the queue. Machine Weather started as a disk monitor on a day when a QLC NVMe drive took 1.3 seconds per write at about 5 MB/s, and the desktop froze. On a good day the same drive takes about 10 ms.

| Time per write | Menu says | What it's like |
| --- | --- | --- |
| under 100 ms | Healthy | An idle NVMe drive takes well under 10 ms. |
| 100 ms or more | Struggling | Saves and syncs lag, and apps start to stutter. |
| 500 ms or more | Choked | Apps that write freeze for seconds at a time. |

The disk also counts as red if writes are in flight for 10 seconds and none of them finish (**Stalled**). If fewer than 10 writes finish in the window, there's too little to judge, and the menu says **Quiet**, unless writes were waiting in every sample: then those few slow writes set the colour.

A few notes on the other disk figures:

- **Temperature** is the hottest of the drive's sensors: an NVMe drive's "Composite" reading can be well below its hottest one.
- **Free space** is for the filesystem holding your home folder.

## heavy-lock

If you share a machine's CPU, GPU and memory between jobs with `heavy-lock`, the menu shows what it sees:

- the cores its jobs have declared, out of its budget
- free memory and the reserve it keeps
- whether the GPU is free
- the jobs running, and the ones waiting, with why they wait: for the GPU, the disk, another disk-heavy job, cores or memory, a quiet CPU or a quiet job, the whole machine, a job that has it, or a job queued first that needs it

heavy-lock itself only says why a job waits when it's waiting for the disk. For the rest, Machine Weather works the reason out from heavy-lock's rules, so treat it as a good guess. If heavy-lock prints a reason of its own after a waiting job, the menu shows that instead.

Machine Weather runs `heavy-lock status` only while the menu is open, about every 30 seconds, and gives up on it after 10 seconds. If heavy-lock isn't installed, that part of the menu doesn't appear.

The memory colour uses heavy-lock's reserve rule even without heavy-lock: 16 GB, or an eighth of the RAM on a smaller machine.

## Requirements

- GNOME Shell 50 or 51.
- Linux. The GPU part needs the amdgpu driver (its `gpu_busy_percent` file); on other GPUs the menu leaves the GPU out. Disk temperature needs a drive that reports one through hwmon: NVMe drives do, and SATA drives do with the `drivetemp` module.

## Install

```sh
git clone https://github.com/jasperblues/gnome-machine-weather.git \
  ~/.local/share/gnome-shell/extensions/machine-weather@jasperblues.github.io
glib-compile-schemas ~/.local/share/gnome-shell/extensions/machine-weather@jasperblues.github.io/schemas
```

Log out and back in (GNOME on Wayland only discovers new extensions at login), then:

```sh
gnome-extensions enable machine-weather@jasperblues.github.io
```

## Settings

There's no preferences window yet. Use `gsettings`:

```sh
schemas=~/.local/share/gnome-shell/extensions/machine-weather@jasperblues.github.io/schemas

# Which disk to watch, by its name in /sys/block (default: the first NVMe, SATA, virtio or SD disk)
gsettings --schemadir $schemas set org.gnome.shell.extensions.machine-weather device nvme0n1

# When the disk turns the icon yellow and red, in ms per write (defaults: 100 and 500)
gsettings --schemadir $schemas set org.gnome.shell.extensions.machine-weather warn-ms 50
gsettings --schemadir $schemas set org.gnome.shell.extensions.machine-weather crit-ms 300

# When a busy CPU or GPU turns the icon yellow, in percent (default: 90 for both)
gsettings --schemadir $schemas set org.gnome.shell.extensions.machine-weather cpu-warn-percent 95
gsettings --schemadir $schemas set org.gnome.shell.extensions.machine-weather gpu-warn-percent 100

# Where heavy-lock is, if it isn't in ~/.local/bin or on your PATH
gsettings --schemadir $schemas set org.gnome.shell.extensions.machine-weather heavy-lock-path /opt/heavy-lock/heavy-lock
```

Changes apply immediately. Watch a disk, not a partition: `nvme0n1`, not `nvme0n1p2`. Under LUKS or LVM, watch the physical disk underneath.

## How it works

Machine Weather reads files the kernel already keeps up to date. It runs no tools except `heavy-lock status`, and reads everything asynchronously, so a stuck disk can't freeze the shell. These files live in memory, so reading them doesn't touch the disk.

- Every 3 seconds: `/proc/stat` and `/proc/loadavg` (CPU), `/proc/meminfo` (memory), the amdgpu card's `gpu_busy_percent` and `mem_info_*` files, and `/sys/block/<disk>/stat` and `inflight`. Time per write is the change in the disk's write-ticks counter divided by the change in writes completed.
- While the menu is open, about every 30 seconds: the drive's hwmon temperatures, free space, and `heavy-lock status`.

## Development

`tools/nested-shot.sh` starts the extension in a throwaway headless GNOME Shell and saves screenshots of the top bar and the open menu to `tools/out/`. Your own session and settings aren't affected. It needs `mutter-devkit`. If [Headroom](https://github.com/jasperblues/gnome-headroom) is checked out at `~/projects/gnome-headroom`, it runs alongside with its demo data, to show the two icons side by side.

```sh
tools/nested-shot.sh               # your real machine
tools/nested-shot.sh --demo crit   # fake numbers: normal, warn or crit (used for the README screenshot)
tools/nested-shot.sh --demo all    # all three
```

The parsing and the decisions about colour live in `weather.js`, with no GNOME Shell imports, and have tests:

```sh
gjs -m tests/run.js
```

## See also

- [Headroom](https://github.com/jasperblues/gnome-headroom): AI plan limits and daily token usage in the top bar.
- [Roomy Panel](https://github.com/jasperblues/gnome-roomy-panel): macOS-style spacing in the top bar.
- [Polite Focus](https://github.com/jasperblues/gnome-polite-focus): macOS-style focus for windows that ask for attention, with a mute list.

## License

MIT. See [LICENSE](LICENSE).
