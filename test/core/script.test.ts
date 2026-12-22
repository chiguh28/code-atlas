import { beforeAll, describe, expect, it } from 'vitest';
import type { ProjectModel } from '../../src/core/model';
import { accessesOf, callsFrom, fnId, load, varId } from './helpers';

let py: ProjectModel, js: ProjectModel, ts: ProjectModel;
beforeAll(async () => { py = await load('python'); js = await load('js'); ts = await load('ts'); });

describe('Python', () => {
  it('self のメソッド、型の分かるレシーバ、継承', () => {
    expect(callsFrom(py, 'step')).toEqual(expect.arrayContaining(['read:method:certain', 'report:method:certain']));
    expect(callsFrom(py, 'read', 'sensor.py')).toContain('calibrate:method:certain');
    expect(callsFrom(py, 'main')).toEqual(expect.arrayContaining(['__init__:method:certain', 'step:method:certain', 'read_all:callback:possible']));
  });
  it('global と self.x の読み書き', () => {
    expect(accessesOf(py, 'COUNT')).toEqual(expect.arrayContaining(['step:readwrite:direct:certain', 'report:read:direct:certain']));
    expect(accessesOf(py, 'state')).toContain('step:write:direct:certain');
    expect(accessesOf(py, 'RESULTS')).toContain('step:readwrite:direct:certain');
    expect(py.variables[varId(py, 'state')].scope).toBe('field');
  });
  it('クラスと入口', () => {
    const sensor = Object.values(py.classes).find((c) => c.name === 'Sensor')!;
    expect(sensor.bases).toEqual(['Base']);
    expect(sensor.fields.map((f) => f.name)).toEqual(['name', 'offset']);
    expect(Object.values(py.functions).find((f) => f.isModule && f.file === 'app.py')?.entry?.kind).toBe('main');
    expect(py.functions[fnId(py, 'read_all')].entry?.kind).toBe('task');
  });
  it('外部呼び出しは unresolved', () => {
    expect(callsFrom(py, 'report')).toEqual(['print:direct:unresolved']);
  });
});

describe('JavaScript', () => {
  it('require 先の関数、クラスのメソッド、コールバック', () => {
    expect(callsFrom(js, 'main')).toEqual(expect.arrayContaining(['push:method:certain', 'drain:method:certain', 'handle:callback:possible', 'log:method:certain']));
    expect(callsFrom(js, 'log')).toContain('format:direct:certain');
  });
  it('モジュール変数の読み書き', () => {
    expect(accessesOf(js, 'processed')).toEqual(expect.arrayContaining(['handle:readwrite:direct:certain', 'main:read:direct:certain']));
    expect(accessesOf(js, 'items')).toEqual(expect.arrayContaining(['constructor:write:direct:certain', 'push:readwrite:direct:certain']));
  });
});

describe('TypeScript', () => {
  it('型注釈からレシーバを解決する', () => {
    expect(callsFrom(ts, 'find')).toContain('load:method:certain');
  });
  it('クラス・interface・enum・継承', () => {
    const c = Object.values(ts.classes);
    expect(c.map((x) => `${x.kind}:${x.name}`).sort()).toEqual(['class:BaseRepository', 'class:Repository', 'class:UserService', 'enum:Mode', 'interface:User']);
    expect(c.find((x) => x.name === 'Repository')!.bases).toEqual(['BaseRepository']);
    expect(c.find((x) => x.name === 'UserService')!.fields.map((f) => f.name)).toEqual(['cache', 'repo']);
  });
  it('継承したフィールドへの書き込み', () => {
    expect(accessesOf(ts, 'count')).toContain('load:readwrite:direct:certain');
    expect(accessesOf(ts, 'cacheHits')).toContain('find:readwrite:direct:certain');
  });
});
