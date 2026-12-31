// 设备管理器: 用一个内存里的假适配器 (不碰网络) 验证后台轮询、健康状态、缓存与实时读取、设备增删改。

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DeviceManager, HEALTH } from '../src/core/manager.mjs';
import { AppError } from '../src/core/errors.mjs';
import { makeWorld } from '../testkit/fake-adapter.mjs';
import { openDeviceStore } from '../src/core/store/devices.mjs';
import { readJson } from '../src/core/store/json-file.mjs';
import { openUnsaved } from '../src/core/store/unsaved.mjs';
import { openVault } from '../src/core/store/vault.mjs';

const failsWith = (code, re) => (err) => {
  assert.ok(err instanceof AppError, `应抛 AppError, 实际是 ${err}`);
  assert.equal(err.code, code);
  if (re) assert.match(err.message, re);
  return true;
};

const FAST = { get: () => ({ pollIntervalSec: 0.2, statsIntervalSec: 0.2 }) };

function makeManager(world, { settings, unsaved = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'netpanel-mgr-'));
  const store = openDeviceStore(join(dir, 'devices.json'), openVault(join(dir, 'secret.key')), { adapterExists: (id) => world.registry.has(id) });
  const mgr = new DeviceManager({
    store,
    adapters: world.registry,
    settings: settings ?? FAST,
    ...(unsaved ? { unsaved: openUnsaved(join(dir, 'unsaved.json'), { log: () => {} }) } : {}),
  });
  return { mgr, store, dir };
}

const cleanup = (ctx) => {
  rmSync(ctx.dir, { recursive: true, force: true });
};

test('添加设备: 先识别 (型号 / 固件 / 端口数), 识别成功才保存; 描述里有能力和适配器信息', async () => {
  const world = makeWorld();
  const ctx = makeManager(world);
  try {
    const d = world.makeDevice('http://192.0.2.10', { model: 'FAKE-24', ports: Array.from({ length: 24 }, (_, i) => ({ id: i + 1 })) });
    world.devices.set(d.url, d);
    const rec = await ctx.mgr.add({ name: '机房', url: 'http://192.0.2.10', adapter: 'auto', username: 'admin', password: 'pw', tags: ['lab'] });
    assert.equal(rec.model, 'FAKE-24');
    assert.equal(rec.portCount, 24);
    assert.equal(rec.identified.firmware, 'fw-1.0');
    assert.equal(rec.health, HEALTH.UNKNOWN); // 还没轮询
    assert.equal(rec.adapter, 'fake');
    assert.equal(rec.adapterMaturity, 'verified');
    assert.deepEqual(rec.capabilities.reads, ['overview', 'stats', 'system', 'loop']);
    assert.deepEqual(rec.tags, ['lab']);
    assert.equal(rec.hasSecret, true);
    assert.equal(rec.secret, undefined);
    assert.equal(ctx.store.list().length, 1);
    assert.equal(d.logouts, 1, '识别完应当立刻释放设备上的会话');
  } finally {
    cleanup(ctx);
  }
});

test('密码错误时添加失败, 且不会留下半条设备记录', async () => {
  const world = makeWorld();
  const ctx = makeManager(world);
  try {
    const d = world.makeDevice('http://192.0.2.11');
    world.devices.set(d.url, d);
    await assert.rejects(ctx.mgr.add({ name: 'x', url: d.url, adapter: 'fake', username: 'admin', password: 'wrong' }), failsWith('BAD_CREDENTIALS', /192\.0\.2\.11/));
    assert.deepEqual(ctx.store.list(), []);
    // 地址上没有可识别的设备
    await assert.rejects(ctx.mgr.add({ name: 'x', url: 'http://192.0.2.99', username: 'admin', password: 'pw' }), failsWith('UNSUPPORTED', /认不出/));
    await assert.rejects(ctx.mgr.add({ name: 'x', url: 'http://192.0.2.99', adapter: 'nope', username: 'admin', password: 'pw' }), failsWith('NOT_FOUND'));
  } finally {
    cleanup(ctx);
  }
});

test('刷新: 读概览和统计, 更新健康状态与历史; 之后 overview / stats 走缓存, live 才打设备', async () => {
  const world = makeWorld();
  const ctx = makeManager(world);
  try {
    const d = world.makeDevice('http://192.0.2.10');
    world.devices.set(d.url, d);
    const rec = await ctx.mgr.add({ name: 'A', url: d.url, adapter: 'fake', username: 'admin', password: 'pw' });
    d.reads.length = 0;

    const after = await ctx.mgr.refresh(rec.id);
    assert.equal(after.health, HEALTH.ONLINE);
    assert.equal(after.portsUp, 3);
    assert.equal(after.rxKbps, 100 * 36); // 100+200+...+800
    assert.equal(after.txKbps, 10 * 36);
    assert.deepEqual(after.portStates.slice(0, 4), [
      { id: 1, enabled: true, speedAct: 6 }, { id: 2, enabled: true, speedAct: 6 }, { id: 3, enabled: true, speedAct: 6 }, { id: 4, enabled: true, speedAct: 0 },
    ]);
    assert.deepEqual(d.reads, ['overview', 'stats']);
    assert.equal(ctx.mgr.history(rec.id).length, 1);

    d.reads.length = 0;
    const cached = await ctx.mgr.read(rec.id, 'overview');
    assert.equal(cached.cached, true);
    assert.deepEqual(d.reads, [], '缓存新鲜时不应再打设备');
    const live = await ctx.mgr.read(rec.id, 'overview', { live: true });
    assert.equal(live.cached, false);
    assert.deepEqual(d.reads, ['overview']);
    const sys = await ctx.mgr.read(rec.id, 'system');
    assert.equal(sys.data.model, 'FAKE-8');
    await assert.rejects(ctx.mgr.read(rec.id, 'vlan8021q'), failsWith('UNSUPPORTED', /不支持读取/));
  } finally {
    cleanup(ctx);
  }
});

test('健康状态: 偶发一次连不上不算离线, 连续失败才标离线; 恢复后回到在线', async () => {
  const world = makeWorld();
  const ctx = makeManager(world);
  try {
    const d = world.makeDevice('http://192.0.2.10');
    world.devices.set(d.url, d);
    const rec = await ctx.mgr.add({ name: 'A', url: d.url, adapter: 'fake', username: 'admin', password: 'pw' });
    await ctx.mgr.refresh(rec.id);
    d.online = false;
    await ctx.mgr.refresh(rec.id);
    assert.equal(ctx.mgr.describe(rec.id).health, HEALTH.ONLINE, '第一次失败仍视为在线');
    await ctx.mgr.refresh(rec.id);
    assert.equal(ctx.mgr.describe(rec.id).health, HEALTH.OFFLINE);
    assert.match(ctx.mgr.describe(rec.id).lastError, /无法连接/);
    d.online = true;
    await ctx.mgr.refresh(rec.id);
    assert.equal(ctx.mgr.describe(rec.id).health, HEALTH.ONLINE);
    assert.equal(ctx.mgr.describe(rec.id).lastError, null);
  } finally {
    cleanup(ctx);
  }
});

test('凭据失效: 标成 auth 并给出明确报错; 改对密码后恢复', async () => {
  const world = makeWorld();
  const ctx = makeManager(world);
  try {
    const d = world.makeDevice('http://192.0.2.10');
    world.devices.set(d.url, d);
    const rec = await ctx.mgr.add({ name: 'A', url: d.url, adapter: 'fake', username: 'admin', password: 'pw' });
    await ctx.mgr.refresh(rec.id);
    d.password = 'changed-on-device';
    await ctx.mgr.refresh(rec.id);
    assert.equal(ctx.mgr.describe(rec.id).health, HEALTH.AUTH);
    await assert.rejects(ctx.mgr.read(rec.id, 'system', { live: true }), failsWith('BAD_CREDENTIALS'));

    await ctx.mgr.update(rec.id, { password: 'changed-on-device' });
    assert.equal(ctx.mgr.describe(rec.id).health, HEALTH.UNKNOWN, '改了凭据后要重新轮询才能确认');
    await ctx.mgr.refresh(rec.id);
    assert.equal(ctx.mgr.describe(rec.id).health, HEALTH.ONLINE);
    assert.equal(ctx.store.credentials(rec.id).password, 'changed-on-device');
  } finally {
    cleanup(ctx);
  }
});

test('写操作: 先过能力检查和参数校验, 不合法的不会发到设备', async () => {
  const world = makeWorld();
  const ctx = makeManager(world);
  try {
    const d = world.makeDevice('http://192.0.2.10');
    world.devices.set(d.url, d);
    const rec = await ctx.mgr.add({ name: 'A', url: d.url, adapter: 'fake', username: 'admin', password: 'pw' });
    await assert.rejects(ctx.mgr.submit(rec.id, 'system.reboot', { save: true, confirm: true }), failsWith('UNSUPPORTED', /不支持操作/));
    await assert.rejects(ctx.mgr.submit(rec.id, 'loop.set', { enabled: 'yes' }), failsWith('BAD_PARAM'));
    await assert.rejects(ctx.mgr.submit(rec.id, 'nope', {}), failsWith('NOT_FOUND'));
    assert.deepEqual(d.submits, []);
    const res = await ctx.mgr.submit(rec.id, 'loop.set', { enabled: true });
    assert.equal(res.ok, true);
    assert.equal(res.tip, 'ok');
    assert.equal(res.fresh.loop.enabled, false); // 提交后回读受影响的页面 (规范里 loop.set 还会回读概览)
    assert.ok(res.fresh.overview?.ports);
    assert.deepEqual(d.submits, [['loop.set', { enabled: true }]]);
  } finally {
    cleanup(ctx);
  }
});

test('停用: 不再访问设备并释放会话; 启用后恢复', async () => {
  const world = makeWorld();
  const ctx = makeManager(world);
  try {
    const d = world.makeDevice('http://192.0.2.10');
    world.devices.set(d.url, d);
    const rec = await ctx.mgr.add({ name: 'A', url: d.url, adapter: 'fake', username: 'admin', password: 'pw' });
    await ctx.mgr.refresh(rec.id);
    const logoutsBefore = d.logouts;
    const off = await ctx.mgr.update(rec.id, { enabled: false });
    assert.equal(off.health, HEALTH.DISABLED);
    assert.equal(d.logouts, logoutsBefore + 1);
    await assert.rejects(ctx.mgr.read(rec.id, 'overview', { live: true }), failsWith('DISABLED'));
    await ctx.mgr.update(rec.id, { enabled: true });
    assert.equal((await ctx.mgr.refresh(rec.id)).health, HEALTH.ONLINE);
  } finally {
    cleanup(ctx);
  }
});

test('删除设备: 释放设备上的会话并清掉记录', async () => {
  const world = makeWorld();
  const ctx = makeManager(world);
  try {
    const d = world.makeDevice('http://192.0.2.10');
    world.devices.set(d.url, d);
    const rec = await ctx.mgr.add({ name: 'A', url: d.url, adapter: 'fake', username: 'admin', password: 'pw' });
    await ctx.mgr.refresh(rec.id);
    const logoutsBefore = d.logouts;
    await ctx.mgr.remove(rec.id);
    assert.equal(d.logouts, logoutsBefore + 1);
    assert.deepEqual(ctx.store.list(), []);
    assert.throws(() => ctx.mgr.describe(rec.id), failsWith('NOT_FOUND'));
    await assert.rejects(ctx.mgr.remove(rec.id), failsWith('NOT_FOUND'));
  } finally {
    cleanup(ctx);
  }
});

test('多台设备: 总览汇总各设备状态; 一台离线不影响另一台', async () => {
  const world = makeWorld();
  const ctx = makeManager(world);
  try {
    const a = world.makeDevice('http://192.0.2.10', { model: 'FAKE-8' });
    const b = world.makeDevice('http://192.0.2.11', { model: 'FAKE-24', ports: Array.from({ length: 24 }, (_, i) => ({ id: i + 1, enabled: true, speedAct: i < 5 ? 6 : 0, rxKbps: 1, txKbps: 2 })) });
    world.devices.set(a.url, a);
    world.devices.set(b.url, b);
    const ra = await ctx.mgr.add({ name: 'A', url: a.url, adapter: 'fake', username: 'admin', password: 'pw' });
    const rb = await ctx.mgr.add({ name: 'B', url: b.url, adapter: 'auto', username: 'admin', password: 'pw' });
    await ctx.mgr.refresh(ra.id);
    await ctx.mgr.refresh(rb.id);
    b.online = false;
    await ctx.mgr.refresh(rb.id);
    await ctx.mgr.refresh(rb.id);
    const dash = ctx.mgr.dashboard();
    assert.equal(dash.totals.total, 2);
    assert.equal(dash.totals.online, 1);
    assert.equal(dash.totals.offline, 1);
    assert.equal(dash.totals.ports, 32);
    assert.equal(dash.totals.portsUp, 3);
    assert.equal(dash.devices.find((x) => x.name === 'A').health, HEALTH.ONLINE);
    assert.equal(dash.devices.find((x) => x.name === 'B').health, HEALTH.OFFLINE);
    assert.equal(dash.devices[0].history.length, 1);
    // 自动探测: 地址上没有可识别的设备 → 认不出
    await assert.rejects(ctx.mgr.add({ name: 'C', url: 'http://192.0.2.12', username: 'admin', password: 'pw' }), failsWith('UNSUPPORTED', /认不出/));
    // 手动指定了适配器: 不探测, 直接去连 → 连不上就是离线
    await assert.rejects(ctx.mgr.add({ name: 'C', url: 'http://192.0.2.12', adapter: 'fake', username: 'admin', password: 'pw' }), failsWith('OFFLINE', /192\.0\.2\.12/));
    // 离线的那台并没有影响另一台设备的访问
    assert.equal((await ctx.mgr.read(ra.id, 'system')).data.model, 'FAKE-8');
  } finally {
    cleanup(ctx);
  }
});

test('test / probe: 不保存就能验证一台设备', async () => {
  const world = makeWorld();
  const ctx = makeManager(world);
  try {
    const d = world.makeDevice('http://192.0.2.10');
    world.devices.set(d.url, d);
    const probed = await ctx.mgr.probe({ url: d.url });
    assert.equal(probed.adapter.id, 'fake');
    assert.equal((await ctx.mgr.probe({ url: 'http://192.0.2.99' })).adapter, null);
    const ok = await ctx.mgr.test({ url: d.url, adapter: 'auto', username: 'admin', password: 'pw' });
    assert.equal(ok.identified.model, 'FAKE-8');
    await assert.rejects(ctx.mgr.test({ url: d.url, username: 'admin', password: 'bad' }), failsWith('BAD_CREDENTIALS'));
    await assert.rejects(ctx.mgr.test({ url: d.url, username: '', password: '' }), failsWith('BAD_PARAM', /账号和密码/));
    assert.deepEqual(ctx.store.list(), []);
  } finally {
    cleanup(ctx);
  }
});

test('后台轮询: start() 之后自己按间隔刷新, stop() 后停止并释放会话', async () => {
  const world = makeWorld();
  const ctx = makeManager(world);
  try {
    const d = world.makeDevice('http://192.0.2.10');
    world.devices.set(d.url, d);
    const rec = await ctx.mgr.add({ name: 'A', url: d.url, adapter: 'fake', username: 'admin', password: 'pw' });
    await ctx.mgr.start();
    await delay(3600); // 启动 300ms 后第一次, 之后约每秒一次
    const overviewReads = d.reads.filter((k) => k === 'overview').length;
    assert.ok(overviewReads >= 3, `应已轮询多次, 实际 ${overviewReads}`);
    assert.equal(ctx.mgr.describe(rec.id).health, HEALTH.ONLINE);
    assert.ok(ctx.mgr.history(rec.id).length >= 2);
    await ctx.mgr.stop();
    const after = d.reads.length;
    await delay(1300);
    assert.equal(d.reads.length, after, 'stop() 之后不应再有读取');
    assert.ok(d.logouts >= 1);
  } finally {
    cleanup(ctx);
  }
});

// ── 未保存的修改 ──────────────────────────────────────────────────────

/** 一个"改完要另外保存"的假世界: 能改环回保护、保存配置、重启, 另有不动配置的 MAC 搜索。 */
const makeSaveWorld = () => makeWorld({ features: ['statsDetail', 'needsSave'], writes: ['loop.set', 'config.save', 'system.reboot', 'mac.search'] });

/** 面板重启: 同一个数据目录, 一切重新打开。 */
function reopen(ctx, world) {
  const store = openDeviceStore(join(ctx.dir, 'devices.json'), openVault(join(ctx.dir, 'secret.key')), { adapterExists: (id) => world.registry.has(id) });
  return new DeviceManager({ store, adapters: world.registry, settings: FAST, unsaved: openUnsaved(join(ctx.dir, 'unsaved.json'), { log: () => {} }) });
}

const bind = (ctx, world, url = 'http://192.0.2.10') => {
  const d = world.makeDevice(url);
  world.devices.set(d.url, d);
  return ctx.mgr.add({ name: 'A', url: d.url, adapter: 'fake', username: 'admin', password: 'pw' }).then((rec) => ({ d, rec }));
};

test('未保存的修改: 改动配置的操作各记一笔, 查询类的不记; 设备拒绝的不算; 保存成功之后清掉', async () => {
  const world = makeSaveWorld();
  const ctx = makeManager(world, { unsaved: true });
  try {
    const { d, rec } = await bind(ctx, world);
    assert.equal(rec.needsSave, true);
    assert.equal(rec.unsaved, null);

    await ctx.mgr.submit(rec.id, 'mac.search', { mac: 'aa:bb:cc:dd:ee:ff', vid: '' }); // 只是查询
    assert.equal(ctx.mgr.describe(rec.id).unsaved, null);

    await ctx.mgr.submit(rec.id, 'loop.set', { enabled: true });
    const first = ctx.mgr.describe(rec.id).unsaved;
    assert.deepEqual(Object.keys(first).sort(), ['last', 'ops', 'since']);
    assert.equal(first.ops.length, 1);
    assert.deepEqual(Object.keys(first.ops[0]).sort(), ['at', 'op', 'title']);
    assert.equal(first.ops[0].op, 'loop.set');
    assert.equal(first.ops[0].title, '设置环回保护');
    assert.ok(Math.abs(first.since - Date.now()) < 5000);

    await ctx.mgr.submit(rec.id, 'loop.set', { enabled: false });
    const two = ctx.mgr.describe(rec.id).unsaved;
    assert.deepEqual(two.ops.map((o) => o.op), ['loop.set', 'loop.set']);
    assert.equal(two.since, first.since, 'since 是最早那处修改的时间');
    assert.ok(two.last >= two.since);

    d.reject = 'loop.set';
    await assert.rejects(ctx.mgr.submit(rec.id, 'loop.set', { enabled: true }), failsWith('REJECTED'));
    await assert.rejects(ctx.mgr.submit(rec.id, 'loop.set', { enabled: 'yes' }), failsWith('BAD_PARAM'));
    assert.equal(ctx.mgr.describe(rec.id).unsaved.ops.length, 2, '设备没有接受 (或根本没发出去) 的操作不算修改');

    d.reject = 'config.save';
    await assert.rejects(ctx.mgr.submit(rec.id, 'config.save', {}), failsWith('REJECTED'));
    assert.equal(ctx.mgr.describe(rec.id).unsaved.ops.length, 2, '保存失败了, 修改还是没保存');

    d.reject = null;
    await ctx.mgr.submit(rec.id, 'config.save', {});
    assert.equal(ctx.mgr.describe(rec.id).unsaved, null, '保存成功之后清掉');

    // 返回给调用方的是副本: 改它不会影响记录本身
    await ctx.mgr.submit(rec.id, 'loop.set', { enabled: true });
    ctx.mgr.describe(rec.id).unsaved.ops.length = 0;
    assert.equal(ctx.mgr.describe(rec.id).unsaved.ops.length, 1);
  } finally {
    cleanup(ctx);
  }
});

test('未保存的修改: 记录在数据目录里, 面板重启后还在; 设备重启过就清掉', async () => {
  const world = makeSaveWorld();
  const ctx = makeManager(world, { unsaved: true });
  try {
    const { d, rec } = await bind(ctx, world);
    await ctx.mgr.submit(rec.id, 'loop.set', { enabled: true });

    // 设备一直在运行 (运行时间正常增长) → 不清
    d.uptime = 3600;
    await ctx.mgr.refresh(rec.id);
    assert.equal(ctx.mgr.describe(rec.id).unsaved.ops.length, 1);

    // 面板重启: 同一个数据目录里重新打开, 记录还在
    await ctx.mgr.stop();
    const again = reopen(ctx, world);
    try {
      assert.equal(again.describe(rec.id).unsaved?.ops.length, 1);
      d.uptime = 3700;
      await again.refresh(rec.id);
      assert.equal(again.describe(rec.id).unsaved?.ops.length, 1, '设备没有重启过, 记录保留');

      // 设备重启了 (断电, 或者在原厂页面上重启): 运行时间比上一次短
      d.uptime = 20;
      await again.refresh(rec.id);
      assert.equal(again.describe(rec.id).unsaved, null, '运行配置已经回到启动时的配置, 未保存的修改不复存在');
    } finally {
      await again.stop();
    }
  } finally {
    cleanup(ctx);
  }
});

test('未保存的修改: 面板没开着的时候设备重启过, 第一次轮询就能发现', async () => {
  const world = makeSaveWorld();
  const ctx = makeManager(world, { unsaved: true });
  try {
    const { d, rec } = await bind(ctx, world);
    const unsaved = openUnsaved(join(ctx.dir, 'unsaved.json'));
    // 一小时前做的修改, 而设备是十分钟前才开机的 → 修改是在这次开机之前做的, 已经丢了
    unsaved.add(rec.id, 'loop.set', '设置环回保护', Date.now() - 3600_000);
    d.uptime = 600;
    const mgr = reopen(ctx, world);
    try {
      await mgr.refresh(rec.id);
      assert.equal(mgr.describe(rec.id).unsaved, null);

      // 修改是两分钟前做的, 设备已经开了两小时 → 设备在那之后没有重启过, 记录保留
      unsaved.add(rec.id, 'loop.set', '设置环回保护', Date.now() - 120_000);
      d.uptime = 7200;
      await mgr.refresh(rec.id);
      assert.equal(mgr.describe(rec.id).unsaved?.ops[0].op, 'loop.set');
    } finally {
      await mgr.stop();
    }
  } finally {
    cleanup(ctx);
  }
});

test('未保存的修改: 重启之后不存在了; 用户可以手动清掉提醒; 删除设备时记录一并清掉', async () => {
  const world = makeSaveWorld();
  const ctx = makeManager(world, { unsaved: true });
  try {
    const { rec } = await bind(ctx, world);
    const file = join(ctx.dir, 'unsaved.json');

    await ctx.mgr.submit(rec.id, 'loop.set', { enabled: true });
    await ctx.mgr.submit(rec.id, 'system.reboot', { save: true, confirm: true });
    assert.equal(ctx.mgr.describe(rec.id).unsaved, null, '重启之后不存在没保存的修改 (保存了的还在, 没保存的已经丢了)');

    await ctx.mgr.submit(rec.id, 'loop.set', { enabled: true });
    assert.equal(ctx.mgr.dismissUnsaved(rec.id).unsaved, null, '在原厂页面上保存过了: 由用户清掉提醒');

    await ctx.mgr.submit(rec.id, 'loop.set', { enabled: true });
    assert.deepEqual(Object.keys(readJson(file, {})), [rec.id]);
    await ctx.mgr.remove(rec.id);
    assert.deepEqual(readJson(file, {}), {}, '设备删除后它的记录也删掉');
  } finally {
    cleanup(ctx);
  }
});

test('不需要另外保存的设备 (适配器没有 needsSave 能力): 不跟踪', async () => {
  const world = makeWorld();
  const ctx = makeManager(world, { unsaved: true });
  try {
    const { rec } = await bind(ctx, world);
    await ctx.mgr.submit(rec.id, 'loop.set', { enabled: true });
    const d = ctx.mgr.describe(rec.id);
    assert.equal(d.needsSave, false);
    assert.equal(d.unsaved, null);
    assert.deepEqual(readJson(join(ctx.dir, 'unsaved.json'), {}), {});
  } finally {
    cleanup(ctx);
  }
});

// Hold a connection in memory so these tests never open a socket.
async function withSampleDevice(t) {
  const world = makeWorld();
  const ctx = makeManager(world, { settings: { get: () => ({ pollIntervalSec: 5, statsIntervalSec: 15 }) } });
  const mgr = ctx.mgr;
  t.after(async () => { await mgr.stop(); cleanup(ctx); });
  const d = world.makeDevice('http://192.0.2.40');
  world.devices.set(d.url, d);
  const { id } = await mgr.add({ name: '模拟设备', url: d.url, adapter: 'fake', username: 'admin', password: 'pw' });
  await mgr.refresh(id);
  d.reads.length = 0;
  return { mgr, d, id, conn: world.connections.at(-1) };
}

test('概览采样时间独立于连通性和统计，过期样本不参加合计', async (t) => {
  const { mgr, d, id } = await withSampleDevice(t);
  const first = mgr.metricsSnapshot()[0].overviewAt;
  let now = first + 10_001;
  t.mock.method(Date, 'now', () => now);
  await mgr.ping(id);
  const snapshot = mgr.metricsSnapshot()[0];
  assert.equal(snapshot.device.lastOk, now);
  assert.equal(snapshot.overviewAt, first);
  assert.equal(snapshot.device.overviewFresh, false);
  assert.equal(snapshot.device.statsFresh, true);
  const { totals } = mgr.dashboard();
  assert.equal(totals.online, 1);
  assert.equal(totals.stale, 1);
  assert.equal(totals.portsUp, 0);
  assert.equal(totals.rxKbps, 0);
  assert.equal((await mgr.read(id, 'overview')).cached, false);
  assert.equal((await mgr.read(id, 'stats')).cached, true);
  assert.deepEqual(d.reads, ['overview']);
  now += 21_000;
  await mgr.read(id, 'overview', { live: true });
  assert.equal(mgr.describe(id).statsFresh, false);
  now = first - 30_000;
  assert.equal((await mgr.read(id, 'overview')).cached, false, '系统时间回拨时不得返回负缓存年龄');
});

test('同一设备同类实时采样跨标签页和后台共享，不合并后续调用或不同页面', async (t) => {
  const { mgr, d, id } = await withSampleDevice(t);
  const live = key => mgr.read(id, key, { live: true });
  const results = await Promise.all([mgr.refresh(id), ...Array.from({ length: 24 }, () => live('overview')),
    ...Array.from({ length: 12 }, () => live('stats')), live('system'), live('system')]);
  assert.equal(results[1].data.ports.length, d.ports.length);
  assert.equal(results.at(25).data.ports[0].rxGood, 1);
  assert.deepEqual(d.reads.sort(), ['overview', 'stats', 'system', 'system']);
  await live('overview');
  assert.equal(d.reads.filter(key => key === 'overview').length, 2);
});

test('同类读取失败一起结束，下一次可独立重试', async (t) => {
  const { mgr, conn, id } = await withSampleDevice(t);
  const read = conn.read.bind(conn);
  let count = 0;
  conn.read = async key => {
    count++;
    if (count === 1) throw new AppError('模拟超时', 'TIMEOUT');
    return read(key);
  };
  const load = () => mgr.read(id, 'overview', { live: true });
  const attempts = await Promise.allSettled([load(), load(), load()]);
  assert.deepEqual(attempts.map(item => item.reason?.code), ['TIMEOUT', 'TIMEOUT', 'TIMEOUT']);
  assert.equal((await load()).cached, false);
  assert.equal(count, 2);
  assert.equal(mgr.describe(id).health, HEALTH.ONLINE);
});

test('停用期间到达的旧采样不再更新端口、统计或健康状态', async (t) => {
  const { mgr, conn, id } = await withSampleDevice(t);
  let release, started;
  const wait = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  const read = conn.read.bind(conn);
  conn.read = async key => { started(); await wait; return read(key); };
  const pending = mgr.read(id, 'overview', { live: true });
  await ready;
  await mgr.update(id, { enabled: false });
  release();
  await assert.rejects(pending, failsWith('CONFLICT'));
  const snapshot = mgr.metricsSnapshot()[0];
  assert.equal(snapshot.device.health, HEALTH.DISABLED);
  assert.equal(snapshot.overviewAt, null);
  assert.deepEqual(snapshot.ports, []);
  assert.deepEqual(snapshot.stats, []);
  await mgr.update(id, { enabled: true });
  assert.equal((await mgr.read(id, 'overview')).cached, false);
});

test('已停用的后台轮询不覆盖新连接的采样，改名保留样本', async (t) => {
  const { mgr, d, id, conn } = await withSampleDevice(t);
  let release, started;
  const wait = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  const read = conn.read.bind(conn);
  conn.read = async key => {
    const data = await read(key);
    started();
    await wait;
    return data;
  };
  const old = mgr.refresh(id);
  await ready;
  await mgr.update(id, { enabled: false });
  await mgr.update(id, { enabled: true });
  d.ports = [];
  assert.equal((await mgr.refresh(id)).portsUp, 0);
  release();
  await old;
  await mgr.update(id, { name: '新名称' });
  assert.equal((await mgr.read(id, 'overview')).cached, true);
  assert.equal(mgr.describe(id).portsUp, 0);
  assert.equal(mgr.describe(id).name, '新名称');
});
