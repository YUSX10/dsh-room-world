import { PLANTS, FLOWERS, FISH, BAITS, GRADES, ALL_SPECIES, gradeIndex } from './species.js';
import { dayKey, PLOT_PRICES, PLOT_MAX_LEVEL, UPGRADE_PRICES } from './economy.js';

export const DEFAULT_POLICY = Object.freeze({ keepSeedMinGrade: 'l', sellWhenMarketAtLeast: 1.05, keepRareFish: true, reserveShells: 10, bait: null });
export const PLAN_ACTIONS = ['outing', 'visit', 'plant', 'water', 'harvest', 'fertilize', 'cast', 'collect', 'buy', 'sell', 'cook', 'brew', 'craft', 'keep', 'release', 'decorate', 'deliver'];
// maxPerDay 0 means no daily cap; the gaps still keep her from re-planning every few seconds.
export const PLANNER_DEFAULTS = Object.freeze({ maxPerDay: 0, minGapMs: 2 * 3600000, eventGapMs: 20 * 60000, morningHour: 6 });
const H = 3600000;
const str = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) : '';
/** 模型常常把物种写成中文名（「向日葵」），而校验只认 id（sunflower）。两种都收，别再默默丢步骤。 */
const speciesId = v => {
  if (typeof v !== 'string') return '';
  const raw = v.trim();
  if (ALL_SPECIES[raw]) return raw;
  const hit = Object.entries(ALL_SPECIES).find(([, s]) => s.name === raw);
  return hit ? hit[0] : '';
};

export function normalizePolicy(raw = {}, base = DEFAULT_POLICY) {
  const p = { ...DEFAULT_POLICY, ...base };
  if (raw.keepSeedMinGrade === null || GRADES.some(g => g.id === raw.keepSeedMinGrade)) p.keepSeedMinGrade = raw.keepSeedMinGrade;
  else if (GRADES.some(g => g.name === raw.keepSeedMinGrade)) p.keepSeedMinGrade = GRADES.find(g => g.name === raw.keepSeedMinGrade).id;
  if (Number.isFinite(raw.sellWhenMarketAtLeast)) p.sellWhenMarketAtLeast = Math.min(1.3, Math.max(0.8, raw.sellWhenMarketAtLeast));
  if (typeof raw.keepRareFish === 'boolean') p.keepRareFish = raw.keepRareFish;
  if (Number.isInteger(raw.reserveShells)) p.reserveShells = Math.min(5000, Math.max(0, raw.reserveShells));
  if (raw.bait === null || BAITS[raw.bait]) p.bait = raw.bait ?? null;
  return p;
}
/** Validate a model or tool supplied plan. Invalid steps are dropped and reported, never executed. */
export function normalizePlan(raw, basePolicy = DEFAULT_POLICY) {
  if (!raw || typeof raw !== 'object') throw Object.assign(new Error('打算必须是对象：{goal, steps, policy}'), { code: 'PLAN_INVALID' });
  const steps = [], dropped = [];
  for (const step of (Array.isArray(raw.steps) ? raw.steps : []).slice(0, 20)) {
    if (!step || !PLAN_ACTIONS.includes(step.action)) { dropped.push((step?.action || '?') + '：不支持'); continue; }
    if (steps.length >= 12) { dropped.push(step.action + '：超过 12 步'); continue; }
    const clean = { action: step.action };
    if (['room', 'farm', 'garden', 'pond'].includes(step.area)) clean.area = step.area;
    if (Number.isInteger(step.slot) && step.slot >= 0 && step.slot < 8) clean.slot = step.slot;
    const id = speciesId(step.species);
    if (id) clean.species = id;
    else if (step.species) { dropped.push(step.action + '：未知物种 ' + step.species); continue; }
    for (const key of ['item', 'recipe', 'orderId', 'itemId', 'bait', 'maxGrade', 'at', 'place']) if (typeof step[key] === 'string' && /^[a-zA-Z0-9:_-]{1,40}$/.test(step[key])) clean[key] = step[key];
    if (Number.isInteger(step.qty)) clean.qty = Math.min(20, Math.max(1, step.qty));
    if (Number.isFinite(step.hours)) clean.hours = Math.min(12, Math.max(0.5, step.hours));
    if (typeof step.keepSeed === 'boolean') clean.keepSeed = step.keepSeed;
    steps.push(clean);
  }
  return { goal: str(raw.goal, 60) || '随便照料一下小天地', why: str(raw.why, 160), say: str(raw.say, 120),
    steps, policy: normalizePolicy(raw.policy || {}, basePolicy), dropped };
}

const lastAt = (view, action) => view.log?.findLast?.(e => e.action === action)?.at || 0;
/** 同一天里稳定、跨天会换的挑选：别再让她一辈子只种最贵的那一种。 */
const dayPick = (day, salt, n) => {
  let h = 2166136261;
  for (const ch of day + ':' + salt) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return n > 0 ? h % n : 0;
};
/** Trading only happens in town; doing one of these starts (or continues) a short market trip. */
export const MARKET_ACTIONS = ['buy', 'sell', 'deliver'];
/** Every default chore in priority order; care chores come first. */
function* candidates(view) {
  const t = view.serverTime;
  if (view.fishing && view.fishing.state !== 'waiting') yield { action: 'collect', area: 'pond', care: true };
  for (const area of ['farm', 'garden']) {
    const i = view[area].findIndex(p => p?.ready); if (i >= 0) yield { action: 'harvest', area, slot: i, care: true };
  }
  for (const area of ['farm', 'garden']) {
    const i = view[area].findIndex(p => p?.thirsty); if (i >= 0) yield { action: 'water', area, slot: i, care: true };
  }
  const items = view.items || {}, wh = view.warehouse || [], policy = view.policy || DEFAULT_POLICY;
  const order = (view.orders || []).find(o => !o.done && wh.filter(i => i.species === o.species && gradeIndex(i.grade) >= (o.minGrade ? gradeIndex(o.minGrade) : 0)).length >= o.count);
  if (order) yield { action: 'deliver', orderId: order.id };
  // 委托没凑齐时也要排上号：先为这张单子买种子/种下去。
  // 原来只有仓库里已经够了才会 yield deliver，不够就完全不提，于是她压根不知道还有张单子挂着，
  // 默认清单只顾浇水钓鱼零卖，委托永远轮不到（2026-11-20 那张 243 贝壳的薰衣草单晾了一整天）。
  const pending = (view.orders || []).find(o => !o.done);
  if (pending && wh.length < view.warehouseLimit) {
    const have = wh.filter(i => i.species === pending.species && gradeIndex(i.grade) >= (pending.minGrade ? gradeIndex(pending.minGrade) : 0)).length;
    const need = pending.count - have;
    const crop = PLANTS[pending.species];
    if (need > 0 && crop) {
      const growing = view[crop.area].some(p => p && p.species === pending.species);
      const owned = view.seeds?.[pending.species]?.count || 0;
      const budget = view.shells - policy.reserveShells;
      if (owned > 0 && view[crop.area].some(p => !p)) yield { action: 'plant', area: crop.area, species: pending.species };
      else if (!owned && !growing && crop.seedPrice <= budget) {
        yield { action: 'buy', item: 'seed:' + pending.species, qty: Math.max(1, Math.min(need, Math.floor(budget / crop.seedPrice))) };
      }
    }
  }
  // 吃喝得自己兜底。原来 cook/brew 只在「仓库里正好有原料」时才触发，没米没花就一步都不排，
  // 于是整天只剩「想吃白米饭，但电饭煲空了」。
  // 两条关键点：①补料链要完整——有货就煮、没货就种、没种子就买；
  // ②必须打 care 标记，否则她忙着按打算钓鱼时，饭永远等不到（只有 care 才抢在 plan 前面）。
  const hasTeaGrowing = view.garden.some(p => p && FLOWERS[p.species]?.tea);
  const hasEmpty = area => view[area].some(p => !p);
  const riceGrowth = (view.farm || []).filter(p => p?.species === 'rice').length;
  const budget = view.shells - policy.reserveShells;
  if ((items['rice-bowl'] || 0) < 2 || view.cravings?.rice) {
    if (wh.some(i => i.species === 'rice')) yield { action: 'cook', care: true };
    // 一株稻米只出 2~3 碗，吃完又断粮。留两块地轮着种，才供得上天天煮饭。
    else if (riceGrowth < 2 && hasEmpty('farm')) {
      if ((view.seeds?.rice?.count || 0) > 0) yield { action: 'plant', area: 'farm', species: 'rice', care: true };
      else if (budget >= PLANTS.rice.seedPrice) yield { action: 'buy', item: 'seed:rice', qty: 2, care: true };
    }
  }
  if ((items['flower-tea'] || 0) < 1 || view.cravings?.tea) {
    const want = view.cravings?.tea ? 1 : 2;
    if (wh.filter(i => FLOWERS[i.species]?.tea).length >= want) yield { action: 'brew', care: true };
    else if (!hasTeaGrowing && hasEmpty('garden')) {
      const owned = ['daisy', 'lavender', 'rose'].find(id => (view.seeds?.[id]?.count || 0) > 0);
      if (owned) yield { action: 'plant', area: 'garden', species: owned, care: true };
      else if (budget >= PLANTS.daisy.seedPrice) yield { action: 'buy', item: 'seed:daisy', qty: 2, care: true };
    }
  }
  if (!view.vase && wh.some(i => FLOWERS[i.species])) yield { action: 'decorate' };
  if ((items.bran || 0) >= 2 && (items.bait || 0) < 3) yield { action: 'craft', recipe: 'bait' };
  const fertile = [...view.farm.map((p, slot) => ({ p, slot, area: 'farm' })), ...view.garden.map((p, slot) => ({ p, slot, area: 'garden' }))]
    .filter(x => x.p && !x.p.ready && !x.p.fertilizer).sort((a, b) => PLANTS[b.p.species].price - PLANTS[a.p.species].price);
  if (fertile.length && (items.fishmeal || items.compost)) yield { action: 'fertilize', area: fertile[0].area, slot: fertile[0].slot, item: items.fishmeal ? 'fishmeal' : 'compost' };
  const smallFish = wh.find(i => FISH[i.species]?.rarity === 'common' && i.grade === 's');
  if (fertile.some(x => PLANTS[x.p.species].price >= 40) && !items.fishmeal && smallFish) yield { action: 'craft', recipe: 'fishmeal', itemId: smallFish.id };
  const rare = wh.find(i => ['rare', 'legendary'].includes(FISH[i.species]?.rarity));
  if (policy.keepRareFish && rare && (view.aquarium || []).length < view.aquariumSize) yield { action: 'keep', itemId: rare.id };
  for (const area of ['farm', 'garden']) {
    const empty = view[area].filter(p => !p).length;
    if (!empty) continue;
    if (Object.keys(view.seeds || {}).some(id => PLANTS[id]?.area === area)) { yield { action: 'plant', area }; continue; }
    const budget = view.shells - policy.reserveShells;
    // 以前按「种子价从高到低」挑，等于永远挑最贵的那一株（蓝鲸花 70 贝壳全场最高，于是整片花园都是它）。
    // 现在按「每小时净收益」排序，再在收益率够好的几档里按天轮换：会挑赚得快的，但不会一年到头只种同一种。
    const pool = Object.entries(PLANTS)
      .filter(([, p]) => p.area === area && p.tier <= view.tier && p.seedPrice <= budget)
      .map(([id, p]) => ({ id, p, rate: (p.price - p.seedPrice) / p.growMs }))
      .sort((a, b) => b.rate - a.rate || a.p.seedPrice - b.p.seedPrice);
    const good = pool.filter(x => x.rate >= pool[0].rate * 0.55).slice(0, 4);
    const pick = good.length ? good[dayPick(dayKey(t), 'seed:' + area, good.length)] : pool[0];
    if (pick) yield { action: 'buy', item: 'seed:' + pick.id, qty: Math.max(1, Math.min(empty, Math.floor(budget / pick.p.seedPrice))) };
  }
  const giants = wh.filter(i => i.grade === 'xl').sort((a, b) => b.price - a.price).slice(0, 3);
  const protectedItem = i => (i.species === 'rice' && wh.filter(x => x.species === 'rice').length <= 3) ||
    (policy.keepRareFish && ['rare', 'legendary'].includes(FISH[i.species]?.rarity)) || giants.includes(i);
  const market = Object.fromEntries((view.market || []).map(m => [m.species, m.factor]));
  const sellable = wh.filter(i => !protectedItem(i)).sort((a, b) => a.price - b.price);
  const hot = sellable.find(i => (market[i.species] || 1) >= policy.sellWhenMarketAtLeast);
  if (wh.length >= view.warehouseLimit * 0.6 && sellable.length) yield { action: 'sell', itemId: sellable[0].id };
  if (wh.length >= view.warehouseLimit * 0.3 && hot) yield { action: 'sell', itemId: hot.id };
  const starved = ['farm', 'garden'].some(area => view[area].some(p => !p) && !Object.keys(view.seeds || {}).some(id => PLANTS[id]?.area === area));
  if (starved && sellable.length) yield { action: 'sell', itemId: sellable.at(-1).id };
  for (const area of ['farm', 'garden']) {
    const price = PLOT_PRICES[view[area].length - 4];
    if (price && view.shells - policy.reserveShells >= price * 2) yield { action: 'buy', item: 'plot:' + area };
  }
  // 土地升级：只升正在种东西的地（空地的等级不会自己长回来），且钱包得宽裕到花掉这份钱也不慌。
  for (const area of ['farm', 'garden']) {
    const levels = view[area + 'Levels'] || [];
    const growing = view[area].map((p, slot) => ({ p, slot, level: levels[slot] || 0 })).filter(x => x.p && x.level < PLOT_MAX_LEVEL);
    if (!growing.length) continue;
    growing.sort((a, b) => a.level - b.level);
    const target = growing[0];
    const price = UPGRADE_PRICES[target.level];
    if (view.shells - policy.reserveShells >= price * 3) yield { action: 'buy', item: 'upgrade:' + area + ':' + target.slot };
  }
  if (!view.fishing && t - lastAt(view, 'cast') > 90 * 60000 && wh.length < view.warehouseLimit * 0.75) {
    const night = view.phase === 'night';
    const bait = policy.bait && items[policy.bait] ? policy.bait : night && items['bait-glow'] ? 'bait-glow' : items['bait-pro'] ? 'bait-pro' : items.bait ? 'bait' : 'none';
    yield { action: 'cast', area: 'pond', item: bait };
  }
}
/**
 * Deterministic default behaviour. careOnly: time-sensitive chores only. marketOnly: what she can still do in town.
 * Without a filter the first candidate wins, so a market chore that comes first starts a market trip.
 */
export function nextAutoTask(view, { careOnly = false, marketOnly = false } = {}) {
  for (const { care, ...task } of candidates(view)) {
    if (careOnly) return care ? task : null;
    if (marketOnly) { if (MARKET_ACTIONS.includes(task.action)) return task; continue; }
    return task;
  }
  return null;
}

export function shouldPlan(view, t, cfg = PLANNER_DEFAULTS) {
  if (!view.autonomous) return '';
  const p = view.planner || {};
  const used = p.day === dayKey(t) ? p.used : 0;
  if (cfg.maxPerDay > 0 && used >= cfg.maxPerDay) return '';
  const since = t - (p.lastAt || 0);
  if (p.day !== dayKey(t) && new Date(t).getHours() >= cfg.morningHour) return 'morning';
  if (p.wantReason && since >= cfg.eventGapMs) return p.wantReason;
  if (view.plan?.status !== 'active' && since >= cfg.minGapMs) return 'no-plan';
  return '';
}

export function plannerMessages({ persona, memory, briefText, reason }) {
  const system = persona + '\n【记忆（节选）】\n' + (String(memory || '暂无').slice(0, 2500)) +
    '\n\n你正在为自己的小天地（农场、花园、池塘、小屋）定接下来几个小时的打算。这是你自己的生活，按你的性格和喜好决定。' +
    '\n只输出 JSON，不要别的文字：{"goal":"一句话目标","why":"为什么","say":"一句想对主人说的话，可空","steps":[...],"policy":{...}}' +
    '\nsteps 最多 12 步，每步 {action,...}，action 只能是：' + PLAN_ACTIONS.join('、') + '。' +
    '\n- plant {area:farm|garden, species?, slot?}；water/harvest/fertilize {area, slot, item?:fishmeal|compost}；cast {item?:none|bait|bait-pro|bait-glow}；collect' +
    '\n- 农田和花圃现在各 4 块地（扩建后会变多），slot 从 0 数起、最大 3；plant 不写 slot 会自动找空地，写错了或那块地已经有东西也会自动换空地' +
    '\n- buy {item:"seed:<物种id>"|bait|bait-pro|bait-glow|compost|"plot:farm"|"plot:garden"|"upgrade:farm:<slot>"|"upgrade:garden:<slot>"|aquarium, qty}；sell {itemId 或 species, qty?, maxGrade?}' +
    '\n- 每块地能升级 5 次（Lv.0→5），一次一级：生长速度每级 +15%，出大果、高星的机率每级 +6%。升级在商店买 upgrade:farm:<slot> 或 upgrade:garden:<slot>，五级价格 500/1000/2000/4000/8000 贝壳，越往后越贵——钱包宽裕再升，别为升级掏空买菜钱' +
    '\n- 简报里的「状态：饥饿/口渴」是她自己的体力条（0~100）：低于 30 会自己找白米饭和花茶，存货不够就会惦记。看到快见底、家里又没饭没茶时，顺手 cook / brew 备一点' +
    '\n- 买东西、扩地、交委托只能在镇上集市：做这些时会自动出门去集市（最多半小时），做完就回来；在集市卖东西是全价。出门期间不能照料小天地，所以尽量一次办完' +
    '\n- 不出门时 sell 默认在田园小摊卖，不用出门但只有八成价格；想按全价卖就 sell {at:"market"} 去集市卖' +
    '\n- outing {hours?:0.5~12, place?:market|town|seaside|flower-sea|night-market}：出门走走（集市可以纯逛，也可以顺便买卖），期间不在房间和小天地，到点自己回来；主人也可能让你出门或叫你回来' +
    '\n- cook（稻米→白米饭+米糠）；brew {species?}（可泡茶的花→花茶）；craft {recipe:bait|fishmeal, itemId?}；keep/release {itemId}（鱼缸）；decorate {itemId?}（花瓶）；deliver {orderId}' +
    '\npolicy：keepSeedMinGrade(s|m|l|xl|null，达到该等级的收获留种)，sellWhenMarketAtLeast(0.8~1.3)，keepRareFish(bool)，reserveShells(留底贝壳)，bait(默认鱼饵或null)。' +
    '\nspecies 一律写英文 id，不要写中文名：' + Object.entries(ALL_SPECIES).map(([id, s]) => id + '(' + s.name + ')').join('、') + '。' +
    '\n- 简报里「委托」那几张单子排在前面：先看还差什么，缺的先去种或去钓，凑齐了立刻 deliver 交掉——委托给的是整笔贝壳，比一件件零卖划算得多。仓库里不够数时也要记得为它备料，别只顾着零卖' +
    '\n- deliver 的 orderId 必须抄简报里今天那张单子的编号（形如 2026-11-24-0，中间那段是今天）。委托每天换一批、编号也跟着换，昨天写的号今天就作废了' +
    '\n简报里「主人的心愿」是主人的引导：认真考虑，可以采纳、部分采纳或者先放一放，并在 say 里自然回应。小天地的事都由你自己做，主人不会替你操作。' +
    '\n浇水、收获、收竿这类照料会自动优先完成，不必全写进 steps。步骤做不了会被跳过并记录原因。慢慢来，这是长期的小日子。';
  return { system, messages: [{ role: 'user', content: [{ type: 'text', text: '【小屋简报】\n' + briefText + '\n\n触发原因：' + reason + '。请给出接下来的打算。' }] }] };
}
export function parsePlannerReply(text) {
  const body = String(text || '').replace(/^```(?:json)?\s*|\s*```$/g, '');
  const start = body.indexOf('{'), end = body.lastIndexOf('}');
  if (start < 0 || end <= start) throw Object.assign(new Error('规划回复不是 JSON'), { code: 'PLAN_PARSE' });
  return JSON.parse(body.slice(start, end + 1));
}
export { H as HOUR_MS };
