// Machine Weather: how your machine is coping (CPU, GPU, memory, disk), in the GNOME top bar.
// SPDX-License-Identifier: MIT
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    WINDOW_S, cpuPercent, gb, judge, judgeLoad, judgeMemory, mbps, ms, parseCpu, parseHeavyLock, parseInflight,
    parseMeminfo, parseStat, pickDisk, recentMean, reserveBytes, waitReason, worst,
} from './weather.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.File.prototype, 'query_filesystem_info_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'close_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const HOME = GLib.get_home_dir();
const GiB = 2 ** 30;

const SAMPLE_EVERY_S = 3;
const HISTORY = 40;           // samples kept for the menu's trends: 2 minutes
const LOAD_SAMPLES = 10;      // CPU and GPU colour: the mean of the last 30 s
const DETAILS_EVERY_S = 30;   // temperature, free space and heavy-lock: only while the menu is open
const JOBS_TIMEOUT_S = 10;    // a choked disk can stall heavy-lock's own start-up
const MAX_JOBS = 6;
const DISK_TREND_MAX_MS = 2000;   // the disk trend is log-scaled from 1 ms to this

const DISK_TEXT = {
    measuring: 'Measuring…',
    quiet: 'Quiet',
    ok: 'Healthy',
    warn: 'Struggling',
    crit: 'Choked',
    stalled: 'Stalled',
};

// Fixed numbers for screenshots and testing (the demo setting), shaped like a busy 32-thread workstation with 121 GB of RAM.
const DEMO = {
    normal: {cpu: 23, load: 4.2, gpu: 7, free: 88 * GiB, disk: {msPerWrite: 8.6, inflight: 1, mbps: 42}, temp: 52},
    warn: {cpu: 97, load: 31.5, gpu: 41, free: 28 * GiB, disk: {msPerWrite: 240, inflight: 24, mbps: 18}, temp: 63},
    crit: {cpu: 97, load: 44.8, gpu: 98, free: 12 * GiB, disk: {msPerWrite: 1300, inflight: 87, mbps: 5.1}, temp: 68},
};
const DEMO_TOTAL = 121 * GiB;
const DEMO_GPU_MEM = {vramUsed: 3.3 * GiB, vramTotal: 4 * GiB, gttUsed: 41.2 * GiB, gttTotal: 60.7 * GiB};
const DEMO_SPACE = {free: 420 * GiB, size: 1905 * GiB};

// A made-up but plausible trend for the demo, ending on `end`.
function wave(end, spread, phase, max = 100) {
    const out = [];
    for (let i = 0; i < HISTORY; i++) {
        const back = (HISTORY - 1 - i) / (HISTORY - 1);
        const v = end + spread * back * Math.sin(i / 3.3 + phase) - spread * back * 0.5;
        out.push(Math.max(0, Math.min(max, v)));
    }
    return out;
}

function push(history, value) {
    history.push(value);
    if (history.length > HISTORY)
        history.shift();
}

function isCancelled(e) {
    return e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

async function readText(path, cancellable) {
    const [bytes] = await Gio.File.new_for_path(path).load_contents_async(cancellable);
    return new TextDecoder().decode(bytes);
}

async function listDir(path, cancellable) {
    const dir = Gio.File.new_for_path(path);
    const en = await dir.enumerate_children_async('standard::name', Gio.FileQueryInfoFlags.NONE,
        GLib.PRIORITY_DEFAULT, cancellable);
    const names = [];
    for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const infos = await en.next_files_async(64, GLib.PRIORITY_DEFAULT, cancellable);
        if (!infos.length)
            break;
        names.push(...infos.map(i => i.get_name()));
    }
    await en.close_async(GLib.PRIORITY_DEFAULT, null);
    return names;
}

// Runs a command and returns its stdout, killing it if it takes longer than timeoutS.
async function run(argv, cancellable, timeoutS) {
    const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    let timedOut = false;
    const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeoutS, () => {
        timedOut = true;
        proc.force_exit();
        return GLib.SOURCE_REMOVE;
    });
    try {
        const [stdout] = await proc.communicate_utf8_async(null, cancellable);
        if (timedOut)
            throw new Error(`${GLib.path_get_basename(argv[0])} took over ${timeoutS} s`);
        // get_exit_status() is only valid for a process that exited, not one killed by a signal.
        if (!proc.get_successful()) {
            throw new Error(`${GLib.path_get_basename(argv[0])} ${proc.get_if_exited()
                ? `exited with ${proc.get_exit_status()}` : `was killed by signal ${proc.get_term_sig()}`}`);
        }
        return stdout;
    } catch (e) {
        if (isCancelled(e))
            proc.force_exit();
        throw e;
    } finally {
        if (!timedOut)
            GLib.source_remove(timer);
    }
}

function isExecutable(path) {
    return path && GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE);
}

function findHeavyLock(configured) {
    if (configured)
        return isExecutable(configured) ? configured : null;
    const local = `${HOME}/.local/bin/heavy-lock`;
    return isExecutable(local) ? local : GLib.find_program_in_path('heavy-lock');
}

function label(text, styleClass, props = {}) {
    return new St.Label({text, style_class: styleClass ?? '', ...props});
}

function note(text) {
    const l = label(text, 'mw-dim mw-note');
    l.clutter_text.line_wrap = true;
    l.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return l;
}

function row(left, right, leftClass, rightClass) {
    const box = new St.BoxLayout({x_expand: true});
    box.add_child(label(left, leftClass, {x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
    box.add_child(label(right, rightClass ?? 'mw-value', {y_align: Clutter.ActorAlign.CENTER}));
    return box;
}

// A non-interactive menu item holding a vertical stack of widgets we rebuild on each refresh.
const Card = GObject.registerClass(
class Card extends PopupMenu.PopupBaseMenuItem {
    _init(styleClass = 'mw-card') {
        // Stay reactive so St doesn't apply :insensitive (dimmed) styling, but never hover or activate.
        super._init({reactive: true, activate: false, hover: false, can_focus: false});
        this.box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: styleClass, x_expand: true});
        this.add_child(this.box);
    }

    syncSensitive() {
        this.reactive = true;
        this.can_focus = false;
        return true;
    }

    reset(...children) {
        this.box.destroy_all_children();
        for (const c of children)
            this.box.add_child(c);
    }
});

// A resource's recent history as a filled line, drawn in the menu where there's room for it.
// The newest sample is at the right edge; gaps (null) break the line. The colour is the widget's CSS
// colour, so the stylesheet decides it per state and for light mode.
const Trend = GObject.registerClass(
class Trend extends St.DrawingArea {
    _init(values, {max = 100, log = false} = {}, state = null) {
        super._init({style_class: `mw-trend${state ? ` ${state}` : ''}`, x_expand: true});
        this._values = values;
        this._max = max;
        this._log = log;
    }

    _fraction(v) {
        const f = this._log
            ? Math.log10(Math.max(1, v)) / Math.log10(this._max)
            : v / this._max;
        return Math.max(0, Math.min(1, f));
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [w, h] = this.get_surface_size();
        const c = this.get_theme_node().get_foreground_color();
        const step = w / (HISTORY - 1);
        const x0 = w - (this._values.length - 1) * step;
        const segments = [];
        let run = [];
        this._values.forEach((v, i) => {
            if (v === null || v === undefined) {
                if (run.length)
                    segments.push(run);
                run = [];
                return;
            }
            run.push([x0 + i * step, h - 1 - this._fraction(v) * (h - 2)]);
        });
        if (run.length)
            segments.push(run);

        // A faint baseline, so an idle resource still shows where its trend is.
        cr.setSourceRGBA(c.red / 255, c.green / 255, c.blue / 255, 0.25);
        cr.rectangle(0, h - 1, w, 1);
        cr.fill();
        for (const seg of segments) {
            cr.moveTo(seg[0][0], h);
            for (const [x, y] of seg)
                cr.lineTo(x, y);
            cr.lineTo(seg[seg.length - 1][0], h);
            cr.closePath();
            cr.setSourceRGBA(c.red / 255, c.green / 255, c.blue / 255, 0.22);
            cr.fill();
            cr.moveTo(...seg[0]);
            for (const [x, y] of seg.slice(1))
                cr.lineTo(x, y);
            cr.setSourceRGBA(c.red / 255, c.green / 255, c.blue / 255, 1);
            cr.setLineWidth(1.5);
            cr.stroke();
        }
        cr.$dispose();
    }
});

const MachineWeather = GObject.registerClass(
class MachineWeather extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'Machine Weather');
        // Match the tray icons beside it (AppIndicator's compact mode: 10px), not the wider
        // padding a panel-wide theme such as Roomy Panel gives every button.
        this.add_style_class_name('mw-button');
        this._settings = ext.getSettings();
        this._cancellable = new Gio.Cancellable();
        this._sampling = false;
        // CPU
        this._cpuPrev = null;
        this._cpu = [];
        this._load = null;
        this._cpuError = null;
        // Memory
        this._mem = null;
        this._memUsed = [];
        this._memError = null;
        // GPU (amdgpu sysfs): undefined until looked for, null if there is none
        this._gpuDir = undefined;
        this._gpu = [];
        this._gpuMem = null;
        // Disk
        this._device = null;
        this._deviceError = null;
        this._samples = [];
        this._disk = [];
        this._diskError = null;
        // Menu-only details
        this._temp = null;
        this._hwmon = undefined;   // undefined: not looked for yet; null: the disk has none
        this._space = null;
        this._jobs = null;
        this._jobsError = null;
        this._detailsAt = 0;
        this._detailsBusy = false;

        this._icon = new St.Icon({
            gicon: Gio.icon_new_for_string(`${ext.path}/icons/machine-symbolic.svg`),
            style_class: 'system-status-icon mw-icon',
        });
        this.add_child(this._icon);

        this.menu.box.add_style_class_name('mw-menu');
        St.Settings.get().connectObject(
            'notify::color-scheme', () => this._syncStyleVariant(),
            'notify::high-contrast', () => this._syncStyleVariant(), this);
        this._syncStyleVariant();
        this._resourcesCard = new Card();
        this._jobsSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this._jobsCard = new Card('mw-card mw-jobs');
        this.menu.addMenuItem(this._resourcesCard);
        this.menu.addMenuItem(this._jobsSeparator);
        this.menu.addMenuItem(this._jobsCard);

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._renderMenu();
                this._refreshDetails(DETAILS_EVERY_S);
            }
        });

        this._settings.connectObject('changed', (_s, key) => {
            if (key === 'device') {
                this._device = null;
                this._hwmon = undefined;
                this._temp = null;
                this._samples = [];
                this._disk = [];
                this._findDevice();
            } else if (key === 'heavy-lock-path' || key === 'demo') {
                this._jobs = null;
                this._jobsError = null;
                this._detailsAt = 0;
                // Sampling pauses in demo mode: old samples would stretch the windows over the pause.
                if (key === 'demo') {
                    this._samples = [];
                    this._disk = [];
                    this._cpu = [];
                    this._cpuPrev = null;
                    this._gpu = [];
                    this._memUsed = [];
                }
                if (this.menu.isOpen)
                    this._refreshDetails(0);
            }
            this._render();
        }, this);

        this._render();
        this._findDevice();
        this._sampleTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SAMPLE_EVERY_S, () => {
            this._sample();
            return GLib.SOURCE_CONTINUE;
        });
        this._detailsTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, DETAILS_EVERY_S, () => {
            // Not if opening the menu refreshed them moments ago: heavy-lock is a process to start.
            if (this.menu.isOpen)
                this._refreshDetails(DETAILS_EVERY_S / 2);
            return GLib.SOURCE_CONTINUE;
        });
    }

    // A class rather than stylesheet-light.css: GNOME ranks rules from an @import below other
    // extensions' rules. GNOME's high-contrast theme is dark even in light mode.
    _syncStyleVariant() {
        const light = Main.getStyleVariant() === 'light' && !St.Settings.get().high_contrast;
        for (const actor of [this, this.menu.box]) {
            if (light)
                actor.add_style_class_name('mw-light');
            else
                actor.remove_style_class_name('mw-light');
        }
    }

    _demo() {
        const d = this._settings.get_string('demo');
        return DEMO[d] ? d : null;
    }

    async _findDevice() {
        const configured = this._settings.get_string('device').trim();
        try {
            if (configured)
                this._device = configured;
            else
                this._device = pickDisk(await listDir('/sys/block', this._cancellable));
            this._deviceError = this._device ? null : 'No disk found in /sys/block. Set one with the device setting.';
        } catch (e) {
            if (isCancelled(e))
                return;
            this._deviceError = e.message;
        }
        // listDir closes its enumerator without the cancellable, so it can finish after destroy().
        if (this._cancellable.is_cancelled())
            return;
        this._sample();
    }

    // The first amdgpu card that reports how busy it is. Other drivers don't have gpu_busy_percent,
    // so on them the menu leaves the GPU out.
    // No /sys/class/drm (a VM or container without a GPU) means no GPU, not a failed sample: an error
    // here would stop the CPU, memory and disk samples that share _sample with it.
    async _findGpu() {
        let names;
        try {
            names = await listDir('/sys/class/drm', this._cancellable);
        } catch (e) {
            if (isCancelled(e))
                throw e;
            return null;
        }
        const cards = names.filter(n => /^card\d+$/.test(n)).sort();
        for (const card of cards) {
            const dir = `/sys/class/drm/${card}/device`;
            // eslint-disable-next-line no-await-in-loop
            if (await this._tryRead(`${dir}/gpu_busy_percent`) !== null)
                return dir;
        }
        return null;
    }

    // A file's text, or null if it can't be read (missing, or the driver refuses).
    async _tryRead(path) {
        try {
            return await readText(path, this._cancellable);
        } catch (e) {
            if (isCancelled(e))
                throw e;
            return null;
        }
    }

    async _sample() {
        if (this._sampling || this._demo())
            return;
        this._sampling = true;
        try {
            if (this._gpuDir === undefined)
                this._gpuDir = await this._findGpu();
            await Promise.all([this._sampleCpu(), this._sampleMemory(), this._sampleGpu(), this._sampleDisk()]);
        } catch (e) {
            if (isCancelled(e))
                return;
            logError(e, 'Machine Weather');
        } finally {
            this._sampling = false;
        }
        this._render();
    }

    async _sampleCpu() {
        const [stat, loadavg] = await Promise.all([this._tryRead('/proc/stat'), this._tryRead('/proc/loadavg')]);
        try {
            if (stat === null)
                throw new Error("Can't read /proc/stat");
            const cur = parseCpu(stat);
            const pct = cpuPercent(this._cpuPrev, cur);
            this._cpuPrev = cur;
            if (pct !== null)
                push(this._cpu, pct);
            this._load = loadavg === null ? null : Number(loadavg.split(' ')[0]);
            this._cpuError = null;
        } catch (e) {
            this._cpuError = e.message;
        }
    }

    async _sampleMemory() {
        const text = await this._tryRead('/proc/meminfo');
        try {
            if (text === null)
                throw new Error("Can't read /proc/meminfo");
            this._mem = parseMeminfo(text);
            push(this._memUsed, (1 - this._mem.available / this._mem.total) * 100);
            this._memError = null;
        } catch (e) {
            this._mem = null;
            this._memError = e.message;
        }
    }

    async _sampleGpu() {
        const dir = this._gpuDir;
        if (!dir)
            return;
        const names = ['gpu_busy_percent', 'mem_info_vram_used', 'mem_info_vram_total', 'mem_info_gtt_used', 'mem_info_gtt_total'];
        const [busy, vramUsed, vramTotal, gttUsed, gttTotal] = (await Promise.all(names.map(n => this._tryRead(`${dir}/${n}`))))
            .map(t => (t === null ? null : Number(t.trim())))
            .map(v => (Number.isFinite(v) ? v : null));
        // The GPU can refuse a reading while it's asleep: a gap in the trend, not a zero.
        push(this._gpu, busy);
        this._gpuMem = {vramUsed, vramTotal, gttUsed, gttTotal};
    }

    async _sampleDisk() {
        const dev = this._device;
        if (!dev)
            return;
        try {
            const [stat, inflight] = await Promise.all([
                readText(`/sys/block/${dev}/stat`, this._cancellable),
                readText(`/sys/block/${dev}/inflight`, this._cancellable),
            ]);
            if (dev !== this._device)
                return;
            const s = {t: GLib.get_monotonic_time() / 1e6, ...parseStat(stat), inflight: parseInflight(inflight)};
            const prev = this._samples[this._samples.length - 1];
            if (prev && s.writes < prev.writes) {
                this._samples = [];   // the counters went back: the disk was replaced or reset
                this._disk = [];
            }
            // This tick's own time per write, for the trend; null when no write finished.
            const last = this._samples[this._samples.length - 1];
            if (last)
                push(this._disk, judge([last, s], 0, 0).msPerWrite);
            this._samples.push(s);
            // Keep one sample at or before the window's start, so the window spans the full WINDOW_S.
            while (this._samples.length > 2 && this._samples[1].t <= s.t - WINDOW_S)
                this._samples.shift();
            this._diskError = null;
        } catch (e) {
            if (isCancelled(e))
                throw e;
            this._diskError = `Can't read /sys/block/${dev}: ${e.message}`;
            this._samples = [];
            this._disk = [];
        }
    }

    // Temperature, free space and heavy-lock jobs: shown only in the menu, so read only while it's open.
    async _refreshDetails(staleS) {
        if (this._detailsBusy || Date.now() / 1000 - this._detailsAt < staleS)
            return;
        this._detailsBusy = true;
        try {
            await Promise.all([this._readTemp(), this._readSpace(), this._readJobs()]);
        } finally {
            this._detailsBusy = false;
        }
        this._detailsAt = Date.now() / 1000;
        this._renderMenu();
    }

    // The hottest of the disk's sensors: an NVMe's "Composite" reading can sit well below its hottest one.
    async _readTemp() {
        if (this._demo() || !this._device)
            return;
        const dev = this._device;
        try {
            if (this._hwmon === undefined) {
                const base = `/sys/block/${dev}/device`;
                const names = await listDir(base, this._cancellable);
                let hwmon = names.find(n => /^hwmon\d+$/.test(n));
                if (hwmon) {
                    hwmon = `${base}/${hwmon}`;
                } else if (names.includes('hwmon')) {   // SATA drives with the drivetemp module
                    const inner = (await listDir(`${base}/hwmon`, this._cancellable)).find(n => /^hwmon\d+$/.test(n));
                    hwmon = inner ? `${base}/hwmon/${inner}` : null;
                }
                if (dev !== this._device)
                    return;   // the device setting changed while we looked: don't keep the old disk's sensor
                this._hwmon = hwmon ?? null;
            }
            if (!this._hwmon) {
                this._temp = null;
                return;
            }
            const inputs = (await listDir(this._hwmon, this._cancellable)).filter(n => /^temp\d+_input$/.test(n));
            const readings = await Promise.all(inputs.map(n => this._tryRead(`${this._hwmon}/${n}`)
                .then(t => (t === null ? NaN : Number(t.trim()) / 1000))));
            const valid = readings.filter(v => Number.isFinite(v) && v > -40 && v < 200);
            this._temp = valid.length ? Math.max(...valid) : null;
        } catch (e) {
            if (!isCancelled(e))
                this._temp = null;
        }
    }

    async _readSpace() {
        if (this._demo()) {
            this._space = DEMO_SPACE;
            return;
        }
        try {
            const info = await Gio.File.new_for_path(HOME).query_filesystem_info_async(
                'filesystem::size,filesystem::free', GLib.PRIORITY_DEFAULT, this._cancellable);
            this._space = {
                free: info.get_attribute_uint64('filesystem::free'),
                size: info.get_attribute_uint64('filesystem::size'),
            };
        } catch (e) {
            if (!isCancelled(e))
                this._space = null;
        }
    }

    async _readJobs() {
        const path = findHeavyLock(this._settings.get_string('heavy-lock-path'));
        if (!path) {
            this._jobs = null;
            this._jobsError = null;
            return;
        }
        try {
            const out = await run([path, 'status'], this._cancellable, JOBS_TIMEOUT_S);
            this._jobs = parseHeavyLock(out);
            this._jobsError = null;
        } catch (e) {
            if (isCancelled(e))
                return;
            this._jobsError = e.message;
        }
    }

    // Everything the panel and menu show, from the samples or from the demo.
    _views() {
        const demoName = this._demo();
        const d = demoName ? DEMO[demoName] : null;
        const cpuWarn = this._settings.get_uint('cpu-warn-percent');
        const gpuWarn = this._settings.get_uint('gpu-warn-percent');

        const cpuHistory = d ? wave(d.cpu, 30, 0.5) : this._cpu;
        const cpuNow = cpuHistory[cpuHistory.length - 1];
        const load = d ? d.load : this._load;
        const cpu = {
            name: 'CPU',
            state: this._cpuError && !d ? 'measuring' : judgeLoad(recentMean(cpuHistory, LOAD_SAMPLES), cpuWarn),
            value: cpuNow === undefined ? '…' : `${Math.round(cpuNow)}%`,
            history: cpuHistory,
            details: [this._cpuError && !d ? this._cpuError : load !== null && `Load average ${load.toFixed(1)}`],
        };

        let gpu = null;
        if (d || this._gpuDir) {
            const history = d ? wave(d.gpu, 25, 2.1) : this._gpu;
            const now = history[history.length - 1];
            const m = d ? DEMO_GPU_MEM : this._gpuMem ?? {};
            const pair = (name, used, total) => (used !== null && used !== undefined && total
                ? `${name} ${gb(used).replace(' GB', '')} of ${gb(total)}` : null);
            gpu = {
                name: 'GPU',
                state: judgeLoad(recentMean(history, LOAD_SAMPLES), gpuWarn),
                value: now === undefined || now === null ? '…' : `${Math.round(now)}%`,
                history,
                details: [[pair('VRAM', m.vramUsed, m.vramTotal), pair('GTT', m.gttUsed, m.gttTotal)]
                    .filter(Boolean).join(' · ')],
            };
        }

        const mem = d ? {total: DEMO_TOTAL, available: d.free} : this._mem;
        const memory = {
            name: 'Memory',
            state: mem ? judgeMemory(mem) : 'measuring',
            value: mem ? `${gb(mem.available)} free` : '…',
            history: d ? wave((1 - d.free / DEMO_TOTAL) * 100, 8, 1.2) : this._memUsed,
            details: [mem ? `of ${gb(mem.total)} · heavy-lock keeps ${gb(reserveBytes(mem.total))} free`
                : this._memError],
        };

        const diskView = d
            ? {...d.disk, state: demoName === 'normal' ? 'ok' : demoName}
            : judge(this._samples, this._settings.get_uint('warn-ms'), this._settings.get_uint('crit-ms'));
        const diskError = d ? null : this._deviceError ?? this._diskError;
        const temp = d ? d.temp : this._temp;
        let diskValue = DISK_TEXT[diskView.state];
        if (['ok', 'warn', 'crit'].includes(diskView.state))
            diskValue = `${ms(diskView.msPerWrite)} per write`;
        const flow = diskView.state === 'measuring' ? null
            : `${diskView.inflight ?? '–'} in flight · writing ${mbps(diskView.mbps)}`;
        const extras = [
            temp !== null && temp !== undefined && `${Math.round(temp)} °C`,
            this._space?.size && `${gb(this._space.free)} free`,
        ].filter(Boolean).join(' · ');
        const disk = {
            name: 'Disk',
            state: diskError ? 'measuring' : diskView.state,
            value: diskError ? '–' : diskValue,
            history: d ? wave(d.disk.msPerWrite, d.disk.msPerWrite * 0.7, 0.3, DISK_TREND_MAX_MS) : this._disk,
            trend: {max: DISK_TREND_MAX_MS, log: true},
            details: diskError ? [diskError] : [
                [d ? 'nvme0n1' : this._device, DISK_TEXT[diskView.state], flow].filter(Boolean).join(' · '),
                extras,
            ],
        };
        return [cpu, gpu, memory, disk].filter(Boolean);
    }

    _render() {
        if (!this._icon)
            return;
        const views = this._views();
        const sev = worst(views.map(v => v.state));
        this._icon.remove_style_class_name('warn');
        this._icon.remove_style_class_name('crit');
        if (sev)
            this._icon.add_style_class_name(sev);
        const attention = views.filter(v => stateClass(v.state)).map(v => `${v.name.toLowerCase()} ${v.value}`);
        this.accessible_name = `Machine Weather: ${attention.length ? attention.join(', ') : 'all clear'}`;
        if (this.menu.isOpen)
            this._renderMenu(views);
    }

    _renderMenu(views) {
        // Details can arrive after destroy(), when there are no settings left to build the views from.
        if (!this._icon)
            return;
        const blocks = (views ?? this._views()).map(v => {
            const block = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'mw-block', x_expand: true});
            const cls = stateClass(v.state);
            block.add_child(row(v.name, v.value, 'mw-heading', `mw-value${cls ? ` ${cls}` : ''}`));
            block.add_child(new Trend(v.history, v.trend, cls));
            for (const line of v.details.filter(Boolean))
                block.add_child(note(line));
            return block;
        });
        this._resourcesCard.reset(...blocks);
        this._renderJobs();
    }

    _renderJobs() {
        const shown = !!(this._jobs || this._jobsError);
        this._jobsSeparator.visible = shown;
        this._jobsCard.visible = shown;
        if (!shown)
            return;
        if (!this._jobs) {
            this._jobsCard.reset(label('Heavy jobs', 'mw-heading'), note(this._jobsError));
            return;
        }
        const {running, waiting, memory, cores} = this._jobs;
        const children = [row('Heavy jobs', cores ? `${cores.declared} of ${cores.budget} cores declared` : '',
            'mw-heading', 'mw-dim')];
        const total = this._demo() ? DEMO_TOTAL : this._mem?.total;
        // A GPU holder is in the list below, marked gpu (or exclusive); say so only when the GPU is free.
        const gpuHeld = running.some(j => j.kind.startsWith('gpu') || j.kind === 'exclusive');
        const facts = [
            memory && `${memory.free} of ${memory.total} GB free`,
            total && `reserve ${gb(reserveBytes(total))}`,
            !gpuHeld && 'GPU free',
        ].filter(Boolean).join(' · ');
        if (facts)
            children.push(label(facts, 'mw-dim'));

        const items = [
            ...running.map(j => [j.label, j.kind, false]),
            ...waiting.map(j => [j.label, waitReason(j, running, waiting), true]),
        ];
        if (items.length)
            children.push(new St.Widget({style_class: 'mw-gap'}));
        for (const [name, kind, waits] of items.slice(0, MAX_JOBS)) {
            const r = row(name, kind, `mw-job${waits ? ' mw-dim' : ''}`, 'mw-dim');
            r.get_first_child().clutter_text.ellipsize = Pango.EllipsizeMode.END;
            children.push(r);
        }
        if (items.length > MAX_JOBS)
            children.push(label(`and ${items.length - MAX_JOBS} more`, 'mw-dim'));
        if (this._jobsError)
            children.push(note(`⚠ ${this._jobsError}`));
        this._jobsCard.reset(...children);
    }

    destroy() {
        this._cancellable.cancel();
        this._settings.disconnectObject(this);
        this._settings = null;
        for (const id of [this._sampleTimer, this._detailsTimer]) {
            if (id)
                GLib.source_remove(id);
        }
        this._sampleTimer = this._detailsTimer = 0;
        this._icon = null;
        super.destroy();
    }
});

// The style class for a state that needs attention: warn, crit, or none.
function stateClass(state) {
    return worst([state]);
}

export default class MachineWeatherExtension extends Extension {
    enable() {
        this._indicator = new MachineWeather(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
