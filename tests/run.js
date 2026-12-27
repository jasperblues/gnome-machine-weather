// Unit tests for weather.js. Run: gjs -m tests/run.js
import {cpuPercent, gb, judge, judgeLoad, judgeMemory, ms, mbps, parseCpu, parseHeavyLock, parseInflight, parseMeminfo,
    parseStat, pickDisk, recentMean, reserveBytes, waitReason, worst, MIN_WRITES} from '../weather.js';
import System from 'system';

let failed = 0;
function eq(name, got, want) {
    const g = JSON.stringify(got), w = JSON.stringify(want);
    if (g !== w) {
        failed++;
        print(`FAIL ${name}: got ${g}, want ${w}`);
    }
}

// Real lines from a 32-thread Linux box, 2026-12-27.
const STAT = '248676125  5764574 28075308251 566225160 404648279  9553718 13416584538 1059671341      362 79727576 1652923265  2811837        0 13582916272  8911889 10021083 18114873\n';
eq('parseStat', parseStat(STAT), {writes: 404648279, sectors: 13416584538, ticks: 1059671341});
eq('parseStat old kernel (11 fields)', parseStat('1 2 3 4 5 6 7 8 9 10 11'), {writes: 5, sectors: 7, ticks: 8});
let threw = false;
try { parseStat('garbage'); } catch { threw = true; }
eq('parseStat rejects garbage', threw, true);
threw = false;
try { parseStat('1 2 3 4 x 6 7 8 9 10 11'); } catch { threw = true; }
eq('parseStat rejects a non-numeric field', threw, true);
eq('parseInflight', parseInflight('       0       87\n'), 87);
eq('parseInflight malformed', parseInflight('0\n'), null);

// Only the job lists; the header fields have their own tests below.
const jobs = r => ({running: r.running, waiting: r.waiting});
const STATUS = `box heavy lock HELD (83 of 121 GB free)
  cpu (12 cores): label=app-gate caller=me@box pid=2846257 mem=28GB since=2026-12-27T08:54:14+10:00
  gpu: label=model-nightly caller=me@box pid=1 since=2026-12-27T09:00:00+10:00
  cpu declared: 12 of 62 cores (32 threads x 2, less 2)
  waiting, in order:
    gpuquiet e2e-ab-quiet: timing A/B needs quiet CPU
    gpu voice-render
  left running by jobs that have ended (stop yours: systemctl --user stop UNIT):
    heavy-lock-2522267.scope: 1 process, 0.9 GB, pid 2522716 java
`;
eq('parseHeavyLock', jobs(parseHeavyLock(STATUS)), {
    running: [{kind: 'cpu (12 cores)', label: 'app-gate'}, {kind: 'gpu', label: 'model-nightly'}],
    waiting: [{kind: 'gpu (quiet)', label: 'e2e-ab-quiet: timing A/B needs quiet CPU'}, {kind: 'gpu', label: 'voice-render'}],
});
eq('parseHeavyLock free', jobs(parseHeavyLock('box heavy lock free (100 of 121 GB free)\n  cpu declared: 0 of 62 cores (32 threads x 2, less 2)\n')), {running: [], waiting: []});

eq('parseHeavyLock waiting kinds', parseHeavyLock('x\n  waiting, in order:\n    light gradle\n    light+io copy\n    cpu bench\n    exclusive big\n').waiting,
    [{kind: 'cpu', label: 'gradle'}, {kind: 'cpu', label: 'copy', io: true}, {kind: 'cpu (quiet)', label: 'bench'}, {kind: 'exclusive', label: 'big'}]);

// Quiet holders have a colon inside the kind (heavy-lock's `shown` names).
eq('parseHeavyLock quiet holders', parseHeavyLock(`box heavy lock HELD
  gpu (quiet: no cpu job beside it): label=timing caller=a@b pid=1 since=x
  cpu (quiet: no other cpu job): label=bench caller=a@b pid=2 since=x
  exclusive: label=big caller=a@b pid=3 since=x  IDLE 15 min (no CPU): maybe hung
`).running, [{kind: 'gpu (quiet)', label: 'timing'}, {kind: 'cpu (quiet)', label: 'bench'}, {kind: 'exclusive', label: 'big'}]);

// Labels are the job's argument as given: they can hold spaces. A waiter whose turn has come may
// wait for the disk, noted after its label; the status also has disk lines with no label=.
eq('parseHeavyLock labels with spaces, waiting for the disk', jobs(parseHeavyLock(`box heavy lock HELD
  cpu (4 cores): label=nightly A/B run caller=a@b pid=1 mem=6GB io=heavy since=x
  cpu declared: 4 of 62 cores (32 threads x 2, less 2)
  disk-heavy (--io heavy): 1 of 1 running
  disk: nvme0n1 takes 412 ms per write (37 writes in 2.1 s; limit 250 ms); choked: jobs that start now wait for it (at most 10 min)
  disk signal: write latency of nvme0n1
  waiting, in order:
    light+io big copy  (waiting for the disk, at most 7 min more)
    gpu render
`)), {
    running: [{kind: 'cpu (4 cores)', label: 'nightly A/B run', io: true}],
    waiting: [{kind: 'cpu', label: 'big copy', disk: true, io: true}, {kind: 'gpu', label: 'render'}],
});

// heavy-lock v10, as printed on 2026-12-27 (user, host and job labels renamed): fractional-second since=, io=heavy
// on holders, the disk's write latency and the signal it comes from, and +io waiters.
const V10 = `box heavy lock HELD (72 of 121 GB free)
  cpu (12 cores): label=app-gate caller=me@box pid=27146 mem=28GB io=heavy since=2026-12-27T12:55:40.147888+10:00
  cpu (6 cores): label=ui-unit-tests caller=me@box pid=45975 mem=8GB since=2026-12-27T12:58:15.615297+10:00
  cpu (4 cores): label=gradle-tests caller=me@box pid=91846 mem=6GB since=2026-12-27T13:05:33.295477+10:00
  cpu declared: 34 of 62 cores (32 threads x 2, less 2)
  disk-heavy (--io heavy): 1 of 1 running
  disk: nvme0n1 takes 3.1 ms per write (2245 writes in 2.0 s; limit 250 ms)
  disk signal: write latency of nvme0n1
  waiting, in order:
    light+io gpu-band
    light+io cache-prune
`;
const v10 = parseHeavyLock(V10);
eq('parseHeavyLock v10 jobs', jobs(v10), {
    running: [{kind: 'cpu (12 cores)', label: 'app-gate', io: true},
        {kind: 'cpu (6 cores)', label: 'ui-unit-tests'}, {kind: 'cpu (4 cores)', label: 'gradle-tests'}],
    waiting: [{kind: 'cpu', label: 'gpu-band', io: true}, {kind: 'cpu', label: 'cache-prune', io: true}],
});
eq('parseHeavyLock v10 memory', v10.memory, {free: 72, total: 121});
eq('parseHeavyLock v10 cores', v10.cores, {declared: 34, budget: 62});
eq('waitReason v10 io waiter behind io holder', waitReason(v10.waiting[0], v10.running, v10.waiting), 'waiting for a disk-heavy job');

// v10's other disk lines (too few writes, a stall, the IO-pressure fallback, the check off), an idle
// holder, a gpu+io waiter at its turn waiting for the disk, and jobs left running: none is a job but the
// holder and the waiters.
eq('parseHeavyLock v10 other disk lines', jobs(parseHeavyLock(`box heavy lock HELD (90 of 121 GB free)
  gpu: label=model-nightly caller=me via ssh@box pid=7 mem=40GB io=heavy since=2026-12-27T22:30:00.5+10:00  IDLE 12 min (no CPU): maybe hung
  cpu declared: 0 of 62 cores (32 threads x 2, less 2)
  disk-heavy (--io heavy): 1 of 1 running
  disk: nvme0n1 finished 3 writes in 2.0 s, too few to judge
  disk: nvme0n1 has 64 writes in flight and finished none in 2.1 s; choked: jobs that start now wait for it (at most 10 min)
  disk: IO pressure 81% (full, avg60; limit 30%)
  disk signal: IO pressure (the fallback: can't read /sys/block for the drive under /)
  disk: the disk check is off (HEAVY_LOCK_IO_WRITE_MS=0)
  waiting, in order:
    gpu+io render  (waiting for the disk, at most 9 min more)
    exclusive+io rebuild all
  left running by jobs that have ended (stop yours: systemctl --user stop UNIT):
    heavy-lock-2522267.scope: 1 process, 0.9 GB, pid 2522716 java
`)), {
    running: [{kind: 'gpu', label: 'model-nightly', io: true}],
    waiting: [{kind: 'gpu', label: 'render', disk: true, io: true}, {kind: 'exclusive', label: 'rebuild all', io: true}],
});

eq('pickDisk prefers NVMe over an SD card', pickDisk(['loop0', 'mmcblk0', 'sda', 'nvme0n1', 'zram0']), 'nvme0n1');
eq('pickDisk SATA before SD', pickDisk(['mmcblk0', 'sdb', 'sda']), 'sda');
eq('pickDisk virtio', pickDisk(['dm-0', 'vda']), 'vda');
eq('pickDisk eMMC only', pickDisk(['mmcblk0boot0', 'mmcblk0']), 'mmcblk0');
eq('pickDisk none', pickDisk(['loop0', 'dm-0', 'zram0', 'sr0', 'nvme0n1p2']), null);

// Samples every 3 s; perWrite ms per write, n writes per sample.
function series(count, n, perWrite, inflight = 1) {
    const out = [];
    for (let i = 0; i < count; i++)
        out.push({t: i * 3, writes: i * n, sectors: i * n * 8, ticks: i * n * perWrite, inflight});
    return out;
}
eq('measuring', judge([], 100, 500).state, 'measuring');
eq('measuring one sample', judge(series(1, 100, 10), 100, 500).state, 'measuring');
eq('healthy', judge(series(16, 100, 10), 100, 500).state, 'ok');
eq('healthy ms', judge(series(16, 100, 10), 100, 500).msPerWrite, 10);
eq('struggling', judge(series(16, 100, 240), 100, 500).state, 'warn');
eq('warn at threshold', judge(series(16, 100, 100), 100, 500).state, 'warn');
eq('choked', judge(series(16, 100, 1300, 87), 100, 500).state, 'crit');
eq('quiet', judge(series(16, 0, 0, 0), 100, 500).state, 'quiet');
eq('idle with one write stuck is a stall', judge(series(16, 0, 0, 1), 100, 500).state, 'stalled');
eq('quiet below MIN_WRITES', judge([{t: 0, writes: 0, sectors: 0, ticks: 0, inflight: 0}, {t: 45, writes: MIN_WRITES - 1, sectors: 8, ticks: 9000, inflight: 0}], 100, 500).state, 'quiet');
// The kernel prints write ticks as a 32-bit ms count, so it wraps; the window must not go negative.
const wrap = series(16, 100, 10).map(s => ({...s, ticks: (s.ticks + 2 ** 32 - 8000) % 2 ** 32}));
eq('ticks wrap', judge(wrap, 100, 500).msPerWrite, 10);
// No inflight reading: can't call it a stall.
eq('no inflight is not a stall', judge(series(16, 0, 0, null), 100, 500).state, 'quiet');
// 4 KiB per write, 100 writes per 3 s: 100*8*512/3 bytes/s.
eq('mbps', Math.round(judge(series(16, 100, 10), 100, 500).mbps * 1000), Math.round(100 * 8 * 512 / 3 / 1e3));

// Two samples at the same moment: no speed to report, not a division by zero.
eq('mbps with no time passed', judge([{t: 5, writes: 0, sectors: 0, ticks: 0, inflight: 0}, {t: 5, writes: 20, sectors: 160, ticks: 200, inflight: 0}], 100, 500).mbps, 0);

// Writes finish for a while, then stop with writes still in flight.
const stall = series(10, 100, 300, 50);
const top = stall[stall.length - 1];
for (let i = 1; i <= 4; i++)
    stall.push({...top, t: top.t + i * 3, inflight: 60});
eq('stalled', judge(stall, 100, 500).state, 'stalled');
// The same pause with nothing in flight is just quiet time; the window still has plenty of slow writes.
const pause = stall.map((s, i) => (i >= 10 ? {...s, inflight: 0} : s));
eq('pause is not a stall', judge(pause, 100, 500).state, 'warn');
// Under STALL_S of no progress is not yet a stall.
eq('short pause', judge(stall.slice(0, 13), 100, 500).state, 'warn');

// A write in flight for only the first few seconds of samples is not yet a stall.
eq('just started is not a stall', judge(series(2, 0, 0, 1), 100, 500).state, 'quiet');
eq('choked at threshold', judge(series(16, 100, 500), 100, 500).state, 'crit');

// Few writes finishing, about one every 9 s, while writes wait in every sample: never 10 s without
// one finishing, so not stalled, but a disk this slow isn't quiet either.
const crawl = series(16, 0, 0, 4).map(s => ({...s, writes: Math.floor(s.t / 9), ticks: Math.floor(s.t / 9) * 9000}));
eq('few writes, always queued, is judged', judge(crawl, 100, 500).state, 'crit');
// The same few writes with the queue empty at times: too little to judge.
eq('few writes, sometimes idle, is quiet', judge(crawl.map((s, i) => (i % 2 ? {...s, inflight: 0} : s)), 100, 500).state, 'quiet');
// Under STALL_S of samples: too soon to call the queue busy.
eq('few writes, just started, is quiet', judge(crawl.slice(0, 4), 100, 500).state, 'quiet');

eq('ms small', ms(8.6), '8.6 ms');
eq('ms mid', ms(240.4), '240 ms');
eq('ms big', ms(1300), '1.3 s');
eq('ms null', ms(null), '–');
eq('mbps small', mbps(5.12), '5.1 MB/s');
eq('mbps big', mbps(42.4), '42 MB/s');

// CPU, memory and load judgements.
const CPU1 = 'cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 2 3 4\n';
const CPU2 = 'cpu  400 0 50 1300 50 0 0 0 7 7\ncpu0 1 2 3 4\n';
eq('parseCpu', parseCpu(CPU1), {busy: 150, total: 1000});
eq('cpuPercent', cpuPercent(parseCpu(CPU1), parseCpu(CPU2)), 37.5);
eq('cpuPercent no prev', cpuPercent(null, parseCpu(CPU1)), null);
eq('cpuPercent no time', cpuPercent(parseCpu(CPU1), parseCpu(CPU1)), null);
threw = false;
try { parseCpu('intr 1 2 3'); } catch { threw = true; }
eq('parseCpu rejects garbage', threw, true);
threw = false;
try { parseCpu('cpu  1 2 x\n'); } catch { threw = true; }
eq('parseCpu rejects a short or non-numeric cpu line', threw, true);
eq('parseCpu without iowait (4 fields)', parseCpu('cpu 10 0 5 85\n'), {busy: 15, total: 100});

const MEMINFO = 'MemTotal:       127385940 kB\nMemFree:         1000 kB\nMemAvailable:   94644080 kB\n';
eq('parseMeminfo', parseMeminfo(MEMINFO), {total: 127385940 * 1024, available: 94644080 * 1024});
threw = false;
try { parseMeminfo('MemTotal: 1 kB\n'); } catch { threw = true; }
eq('parseMeminfo needs MemAvailable', threw, true);
const G = 2 ** 30;
eq('reserve big machine', reserveBytes(128 * G), 16 * G);
eq('reserve small machine', reserveBytes(32 * G), 4 * G);
eq('memory ok', judgeMemory({total: 128 * G, available: 40 * G}), 'ok');
eq('memory warn under twice the reserve', judgeMemory({total: 128 * G, available: 31 * G}), 'warn');
eq('memory crit under the reserve', judgeMemory({total: 128 * G, available: 15 * G}), 'crit');
eq('load ok', judgeLoad(50, 90), 'ok');
eq('load warn', judgeLoad(90, 90), 'warn');
eq('load measuring', judgeLoad(null, 90), 'measuring');
eq('recentMean', recentMean([100, null, 10, 20], 3), 15);
eq('recentMean empty', recentMean([null], 3), null);
eq('worst crit', worst(['ok', 'warn', 'crit']), 'crit');
eq('worst stalled', worst(['ok', 'stalled']), 'crit');
eq('worst warn', worst(['measuring', 'warn', 'quiet']), 'warn');
eq('worst none', worst(['ok', 'quiet', 'measuring']), null);
eq('gb small', gb(3.5 * G), '3.5 GB');
eq('gb big', gb(121.4 * G), '121 GB');

// heavy-lock: the header's memory and the declared cores.
const HL = parseHeavyLock(STATUS);
eq('parseHeavyLock memory', HL.memory, {free: 83, total: 121});
eq('parseHeavyLock cores', HL.cores, {declared: 12, budget: 62});
eq('parseHeavyLock free has no holders', parseHeavyLock('box heavy lock free (100 of 121 GB free)\n').memory, {free: 100, total: 121});
// heavy-lock leaves the memory out when it can't read it; older versions have no declared cores.
const bare = parseHeavyLock('box heavy lock HELD\n  gpu: label=r caller=a@b pid=1 since=x\n');
eq('parseHeavyLock no memory', bare.memory, null);
eq('parseHeavyLock no cores', bare.cores, null);
eq('parseHeavyLock io-heavy gpu waiter', parseHeavyLock('x\n  waiting, in order:\n    gpu+io render\n').waiting,
    [{kind: 'gpu', label: 'render', io: true}]);
const gpuHeld = [{kind: 'gpu', label: 'render'}];
eq('waitReason disk', waitReason({kind: 'cpu', label: 'x', disk: true}, gpuHeld), 'waiting for the disk');
eq('waitReason gpu', waitReason({kind: 'gpu', label: 'x'}, gpuHeld), 'waiting for the GPU');
eq('waitReason quiet gpu with gpu held', waitReason({kind: 'gpu (quiet)', label: 'x'}, gpuHeld), 'waiting for the GPU');
eq('waitReason quiet gpu, gpu free', waitReason({kind: 'gpu (quiet)', label: 'x'}, []), 'needs a quiet CPU');
eq('waitReason exclusive', waitReason({kind: 'exclusive', label: 'x'}, []), 'needs the machine alone');
eq('waitReason quiet cpu', waitReason({kind: 'cpu (quiet)', label: 'x'}, []), 'needs a quiet CPU');
eq('waitReason cpu', waitReason({kind: 'cpu', label: 'x'}, []), 'waiting for cores or memory');
eq('waitReason gpu, gpu free', waitReason({kind: 'gpu', label: 'x'}, []), 'waiting');
// An exclusive holder has the GPU and every core: that's what everyone waits for.
const alone = [{kind: 'exclusive', label: 'big'}];
eq('waitReason gpu behind exclusive', waitReason({kind: 'gpu', label: 'x'}, alone), 'waiting for a job running alone');
eq('waitReason cpu behind exclusive', waitReason({kind: 'cpu', label: 'x'}, alone), 'waiting for a job running alone');
// --io heavy jobs run one at a time: a disk-heavy waiter waits for the disk-heavy holder.
eq('waitReason io heavy behind io heavy', waitReason({kind: 'cpu', label: 'x', io: true}, [{kind: 'cpu (4 cores)', label: 'y', io: true}]), 'waiting for a disk-heavy job');
eq('waitReason io heavy, none running', waitReason({kind: 'cpu', label: 'x', io: true}, [{kind: 'cpu (4 cores)', label: 'y'}]), 'waiting for cores or memory');

// A quiet job holds the whole CPU: shared CPU jobs wait for it, not for cores or memory.
for (const kind of ['cpu (quiet)', 'gpu (quiet)'])
    eq(`waitReason cpu behind ${kind}`, waitReason({kind: 'cpu', label: 'x'}, [{kind, label: 'y'}]), 'waiting for a quiet job');
// Nothing passes an exclusive job at the head of the queue, even with the GPU and cores free.
const queue = [{kind: 'exclusive', label: 'big'}, {kind: 'cpu', label: 'x'}, {kind: 'gpu', label: 'r'}];
eq('waitReason head exclusive waiter', waitReason(queue[0], [], queue), 'needs the machine alone');
eq('waitReason cpu behind exclusive waiter', waitReason(queue[1], [], queue), 'queued behind a job that needs the machine');
eq('waitReason gpu behind exclusive waiter', waitReason(queue[2], [], queue), 'queued behind a job that needs the machine');

// iowait can go backwards between readings: the percentage stays within 0 to 100.
eq('cpuPercent clamps high', cpuPercent({busy: 0, total: 0}, {busy: 20, total: 10}), 100);
eq('cpuPercent clamps low', cpuPercent({busy: 20, total: 0}, {busy: 0, total: 10}), 0);

// Any note heavy-lock prints after a waiter is its own reason, and is shown as is.
const noted = parseHeavyLock('x\n  waiting, in order:\n    light gradle  (waiting for memory: 20 GB short)\n').waiting;
eq('parseHeavyLock waiter note', noted, [{kind: 'cpu', label: 'gradle', note: 'waiting for memory: 20 GB short'}]);
eq('waitReason uses heavy-lock note', waitReason(noted[0], [{kind: 'exclusive', label: 'big'}]), 'waiting for memory: 20 GB short');
// A label may itself contain brackets; only a two-space note counts.
eq('parseHeavyLock bracket in label', parseHeavyLock('x\n  waiting, in order:\n    gpu render (4k)\n').waiting, [{kind: 'gpu', label: 'render (4k)'}]);

print(failed ? `${failed} failed` : 'all passed');
System.exit(failed ? 1 : 0);
