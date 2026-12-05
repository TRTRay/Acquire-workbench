import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { segment } from './fleet.js';
import { InputError } from './plan.js';
import { AtomJsonStore } from './store.js';

export function validateScenario(value) {
  const name = segment(value?.name, 'scenario name');
  if (value.description !== undefined && typeof value.description !== 'string') throw new InputError('场景说明须为字符串');
  for (const [key, size] of [['vert_walls',3], ['hori_walls',3], ['invalid_block',4]]) {
    if (!Array.isArray(value[key]) || !value[key].every(row => Array.isArray(row) && row.length === size && row.every(Number.isFinite))) {
      throw new InputError(key + ' 每行需要 ' + size + ' 个有限数值');
    }
  }
  return { name, ...(value.description !== undefined && { description: value.description }),
    vert_walls: value.vert_walls, hori_walls: value.hori_walls, invalid_block: value.invalid_block };
}

export function loadScenario(dir, name) {
  // Legacy profiles also allow descriptive scenario labels.
  try { segment(name, 'scenario name'); } catch { return null; }
  const store = new AtomJsonStore(join(dir, name + '.json'));
  if (!existsSync(store.path)) return null;
  const scenario = validateScenario(store.load());
  if (name !== scenario.name) throw new InputError('场景名称与文件名不一致');
  return scenario;
}

export function listScenarios(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(file => file.endsWith('.json')).map(file => {
    const scene = loadScenario(dir, file.slice(0,-5));
    if (!scene) throw new InputError('无效的场景文件名');
    return scene;
  }).sort((a,b) => a.name.localeCompare(b.name,'en'));
}

export function saveScenario(dir, value, name) {
  const scene = validateScenario(value);
  if (name !== undefined && name !== scene.name) throw new InputError('场景名称与请求不一致');
  const store = new AtomJsonStore(join(dir, scene.name + '.json'));
  const exists = existsSync(store.path);
  if (name === undefined && exists) throw new InputError('场景已存在', 409);
  if (name !== undefined && !exists) throw new InputError('未找到场景', 404);
  store.save(scene);
  return scene;
}
