// 未保存的修改。
//
// 有些设备 (适配器声明了 needsSave 能力) 改完配置要另外"保存配置"才会写进 FLASH; 在那之前重启或断电, 修改就丢了。
// 面板每做成一个会改动配置的操作, 就在这里给那台设备记一笔; 保存配置、重启、恢复出厂、还原配置之后清掉。
//
// 记录放在数据目录 (data/unsaved.json): 面板和命令行是两个进程, 谁做的修改都要记到同一份里, 面板重启后也还在。
// 它只是给人看的提醒, 不是审计日志 —— 所以文件坏了对不上时按空的处理, 不能让它拖垮面板。

import { removeJson, trackJson } from './json-file.mjs';
import { AppError } from '../errors.mjs';

/** 每台设备最多记最近这么多次修改。 */
const MAX_OPS = 20;

const isEntry = (e) => !!e && typeof e === 'object' && Number.isFinite(e.since) && Number.isFinite(e.last) && Array.isArray(e.ops);

/** 整个文件必须是一个对象; 其中格式不对的设备记录当作没有。 */
function sanitize(all) {
  if (!all || typeof all !== 'object' || Array.isArray(all)) throw new AppError('未保存修改的记录不是对象', 'DATA_CORRUPT');
  return Object.fromEntries(Object.entries(all).filter(([, e]) => isEntry(e)));
}

/**
 * @param {string} file  data/unsaved.json
 * @param {{ log?: Function }} opts
 */
export function openUnsaved(file, { log = () => {} } = {}) {
  const open = () => trackJson(file, {}, { validate: sanitize });
  let store;
  try {
    store = open();
  } catch (err) {
    log(`[unsaved] 数据文件读不出来, 已重置: ${err.message}`);
    removeJson(file);
    store = open();
  }
  /** 读不出来或写不进去: 这份记录不值得让面板出错, 丢掉重来。 */
  const attempt = (fn) => {
    try {
      return fn(store);
    } catch (err) {
      log(`[unsaved] 数据文件出了问题, 已重置: ${err.message}`);
      removeJson(file);
      store = open();
      return fn(store);
    }
  };
  // trackJson 的 validate 只能"检查", 不能"改写": 过滤掉格式不对的记录要在这里做
  const all = (s) => sanitize(s.read());

  return {
    file,

    /** 某台设备未保存的修改 { since, last, ops: [{ at, op, title }] }; 没有为 null。 */
    get: (id) => attempt((s) => all(s)[id] ?? null),

    /** 记一次修改: op 是规范操作名, title 是它给人看的名字。 */
    add(id, op, title, at = Date.now()) {
      attempt((s) => {
        const others = all(s);
        const prev = others[id];
        const ops = [...(prev?.ops ?? []), { at, op, title }].slice(-MAX_OPS);
        s.write({ ...others, [id]: { since: prev?.since ?? at, last: at, ops } });
      });
    },

    /** 这台设备已经没有未保存的修改 (保存过了、重启过了、设备被删掉了)。 */
    clear: (id) => {
      attempt((s) => {
        const others = all(s);
        if (!Object.hasOwn(others, id)) return;
        delete others[id];
        s.write(others);
      });
    },
  };
}
