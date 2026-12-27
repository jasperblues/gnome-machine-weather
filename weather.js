// Machine Weather's pure logic: parsing what the kernel and heavy-lock report, and judging each resource.
// No GNOME Shell imports, so tests/run.js can load it in plain gjs.
// SPDX-License-Identifier: MIT

export const WINDOW_S = 45;          // the disk's colour follows the average over this long
export const MIN_WRITES = 10;        // fewer writes than this in the window: too few to judge, call it quiet
export const STALL_S = 10;           // writes in flight this long with none finishing: stalled

// The disk to watch from the names in /sys/block: NVMe first, then SATA, virtio and SD/eMMC, so a
// card in the reader ("mmcblk0" sorts before "nvme0n1") isn't picked over the system drive.
// Partitions, loop, zram, dm and the rest don't match.
export function pickDisk(names) {
    for (const kind of [/^nvme\d+n\d+$/, /^sd[a-z]+$/, /^vd[a-z]+$/, /^mmcblk\d+$/]) {
        const found = names.filter(n => kind.test(n)).sort();
        if (found.length)
            return found[0];
    }
    return null;
}

// /sys/block/<dev>/stat, see Documentation/admin-guide/iostats.rst. Counters only grow.
export function parseStat(text) {
    const f = text.trim().split(/\s+/).map(Number);
    if (f.length < 11 || f.some(Number.isNaN))
        throw new Error('unexpected stat format');
    return {writes: f[4], sectors: f[6], ticks: f[7]};
}

// /sys/block/<dev>/inflight: "reads writes".
export function parseInflight(text) {
    const f = text.trim().split(/\s+/).map(Number);
    return Number.isFinite(f[1]) ? f[1] : null;
}

// Waiters are listed by heavy-lock's internal kind; show them in the words holders use.
const WAITING_KINDS = {light: 'cpu', cpu: 'cpu (quiet)', gpuquiet: 'gpu (quiet)'};

// `heavy-lock status`: holders are two-space lines with label=; waiters are four-space lines under
// "waiting, in order:", as "<kind> <label...>". Labels are the job's argument as given, so they can
// hold spaces; the holder's label ends at " caller=".
export function parseHeavyLock(text) {
    const running = [];
    const waiting = [];
    let memory = null;
    let cores = null;
    let section = null;
    for (const line of text.split('\n')) {
        const mem = /^\S.* heavy lock \w+ \(([\d.]+) of ([\d.]+) GB free\)/.exec(line);
        if (mem)
            memory = {free: Number(mem[1]), total: Number(mem[2])};
        const declared = /^ {2}cpu declared: (\d+) of (\d+) cores/.exec(line);
        if (declared)
            cores = {declared: Number(declared[1]), budget: Number(declared[2])};
        if (/^ {2}waiting, in order:/.test(line)) {
            section = 'waiting';
            continue;
        }
        if (/^ {2}\S/.test(line)) {
            section = null;
            // The kind can hold a colon inside brackets: "gpu (quiet: no cpu job beside it)".
            const m = /^ {2}([^:(]+(?:\([^)]*\))?): .*\blabel=(.+?) caller=/.exec(line);
            if (m) {
                running.push({kind: m[1].replace(/\(quiet:[^)]*\)/, '(quiet)').trim(), label: m[2],
                    ...(/ io=heavy /.test(line) ? {io: true} : {})});
            }
            continue;
        }
        if (section === 'waiting') {
            // heavy-lock can note why a waiter waits, after two spaces: today only "(waiting for the
            // disk, at most N min more)", but any note it prints is its own word and beats our guess.
            const m = /^ {4}(\S+) (.+?)(?: {2}\(([^)]*)\))?$/.exec(line);
            if (m) {
                const kind = m[1].replace(/\+.*/, '');   // "light+io": the --io mark isn't a kind
                const disk = m[3]?.startsWith('waiting for the disk');
                waiting.push({kind: WAITING_KINDS[kind] ?? kind, label: m[2].trim(),
                    ...(disk ? {disk: true} : m[3] ? {note: m[3].trim()} : {}),
                    ...(m[1].endsWith('+io') ? {io: true} : {})});
            }
        }
    }
    return {running, waiting, memory, cores};
}

// The disk's state over the window. samples: oldest first, {t, writes, sectors, ticks, inflight}.
export function judge(samples, warnMs, critMs) {
    if (samples.length < 2)
        return {state: 'measuring'};
    const last = samples[samples.length - 1];
    const first = samples[0];
    const writes = last.writes - first.writes;
    const span = last.t - first.t;
    const view = {
        writes,
        inflight: last.inflight,
        mbps: span > 0 ? (last.sectors - first.sectors) * 512 / 1e6 / span : 0,
        // The kernel prints write ticks as an unsigned 32-bit ms count, which wraps after ~49 days of
        // summed write time (hours under a deep queue); writes and sectors are 64-bit and don't.
        msPerWrite: writes > 0 ? (last.ticks - first.ticks + 2 ** 32) % 2 ** 32 / writes : null,
    };
    // Write ticks are only counted when a write finishes, so a disk that finishes none would look
    // fine. Writes in flight for STALL_S in every sample, with none finishing, is the worst case.
    const recent = samples.filter(s => s.t >= last.t - STALL_S);
    const base = samples.filter(s => s.t < last.t - STALL_S).pop() ?? recent[0];
    if (last.t - base.t >= STALL_S && last.writes === base.writes && recent.every(s => s.inflight > 0))
        return {...view, state: 'stalled'};
    // Few writes finishing while writes wait in every sample for STALL_S or more is a disk too slow
    // to finish them, not a quiet one: judge it on the writes it did finish.
    const queued = writes > 0 && span >= STALL_S && samples.every(s => s.inflight > 0);
    if (writes < MIN_WRITES && !queued)
        return {...view, state: 'quiet'};
    if (view.msPerWrite >= critMs)
        return {...view, state: 'crit'};
    if (view.msPerWrite >= warnMs)
        return {...view, state: 'warn'};
    return {...view, state: 'ok'};
}

export function ms(v) {
    if (v === null || v === undefined)
        return '–';
    if (v >= 1000)
        return `${(v / 1000).toFixed(1)} s`;
    return v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`;
}

export function mbps(v) {
    return v < 10 ? `${v.toFixed(1)} MB/s` : `${Math.round(v)} MB/s`;
}

// Why a waiting job waits, in a few words. heavy-lock's own note wins when it gives one (today only
// for the disk). Otherwise this is a best guess from its rules, and the place to make it exact is
// heavy-lock's status output, not here. The guess: it follows
// from its rules: GPU jobs take turns, quiet and exclusive jobs need the CPU or machine to themselves,
// and shared CPU jobs wait for cores, memory or a quiet job. An exclusive holder has the GPU and every core, and
// --io heavy jobs (marked io) run one at a time by default.
export function waitReason(job, running, waiting = []) {
    if (job.disk)
        return 'waiting for the disk';
    if (job.note)
        return job.note;
    if (running.some(r => r.kind === 'exclusive'))
        return 'waiting for a job running alone';
    if (job.kind.startsWith('gpu') && running.some(r => r.kind.startsWith('gpu')))
        return 'waiting for the GPU';
    if (job.io && running.some(r => r.io))
        return 'waiting for a disk-heavy job';
    // Nothing passes an exclusive job at the head of the queue.
    if (waiting[0]?.kind === 'exclusive' && waiting[0] !== job)
        return 'queued behind a job that needs the machine';
    if (job.kind === 'exclusive')
        return 'needs the machine alone';
    if (job.kind.endsWith('(quiet)'))
        return 'needs a quiet CPU';
    // A quiet job holds the whole CPU, whatever cores are declared.
    if (job.kind === 'cpu' && running.some(r => r.kind.endsWith('(quiet)')))
        return 'waiting for a quiet job';
    if (job.kind === 'cpu')
        return 'waiting for cores or memory';
    return 'waiting';
}

// /proc/stat's first line: CPU time in ticks since boot. Busy is everything but idle and iowait.
// Guest time is already counted in user and nice, so only the first eight fields add up.
export function parseCpu(text) {
    const m = /^cpu\s+(.*)$/m.exec(text);
    if (!m)
        throw new Error('no cpu line in /proc/stat');
    const f = m[1].trim().split(/\s+/).slice(0, 8).map(Number);
    if (f.length < 4 || f.some(Number.isNaN))
        throw new Error('unexpected /proc/stat format');
    const total = f.reduce((a, b) => a + b, 0);
    const idle = f[3] + (f[4] ?? 0);
    return {busy: total - idle, total};
}

// Percent busy between two parseCpu readings, or null if no time passed.
export function cpuPercent(prev, cur) {
    if (!prev)
        return null;
    const total = cur.total - prev.total;
    if (total <= 0)
        return null;
    return Math.max(0, Math.min(100, (cur.busy - prev.busy) / total * 100));
}

// /proc/meminfo: total and available, in bytes.
export function parseMeminfo(text) {
    const field = name => {
        const m = new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text);
        return m ? Number(m[1]) * 1024 : null;
    };
    const total = field('MemTotal');
    const available = field('MemAvailable');
    if (total === null || available === null)
        throw new Error('unexpected /proc/meminfo format');
    return {total, available};
}

const GiB = 2 ** 30;

// heavy-lock's memory reserve: a job may not start if it would leave less than this free.
// Same rule as heavy-lock's reserve_gb(): 16 GiB, or an eighth of RAM on a smaller machine.
export function reserveBytes(total) {
    return Math.min(16 * GiB, total / 8);
}

// Memory needs attention as free memory nears heavy-lock's reserve: yellow under twice the reserve,
// red under it (heavy-lock itself starts holding jobs back there).
export function judgeMemory({total, available}) {
    const reserve = reserveBytes(total);
    if (available < reserve)
        return 'crit';
    if (available < 2 * reserve)
        return 'warn';
    return 'ok';
}

// CPU or GPU busy, averaged: saturated is worth a yellow icon, never red. A full CPU only slows
// jobs down; it's the disk choking or memory running out that freezes things.
export function judgeLoad(average, warnPercent) {
    if (average === null || average === undefined)
        return 'measuring';
    return average >= warnPercent ? 'warn' : 'ok';
}

// Mean of the non-null values among the last n, or null if there are none.
export function recentMean(values, n) {
    const recent = values.slice(-n).filter(v => v !== null && v !== undefined);
    return recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : null;
}

// The state that most needs attention: crit beats warn beats everything else.
export function worst(states) {
    if (states.includes('crit') || states.includes('stalled'))
        return 'crit';
    return states.includes('warn') ? 'warn' : null;
}

// Bytes as GB (2^30, as heavy-lock and most system monitors count), one decimal under 100.
export function gb(bytes) {
    const v = bytes / GiB;
    return v < 100 ? `${v.toFixed(1)} GB` : `${Math.round(v)} GB`;
}
