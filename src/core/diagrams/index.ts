import type { Diagram, ProjectModel } from '../model';
import { DEFAULT_OPTIONS, type DiagramOptions, type DiagramTarget } from './common';
import { callGraph, impact } from './calls';
import { accessDiagram, pointerDiagram } from './data';
import { communicationDiagram, overviewDiagram, sequenceDiagram } from './sequence';
import { activityDiagram, stateDiagram } from './control';
import { timingDiagram } from './timing';
import { classDiagram, componentDiagram, compositeDiagram, deploymentDiagram, objectDiagram, packageDiagram, profileDiagram, usecaseDiagram } from './structure';

export * from './common';
export type DiagramKind = 'callBoth' | 'callees' | 'callers' | 'sequence' | 'activity' | 'timing' | 'impact' | 'access' | 'pointer' | 'state'
  | 'class' | 'object' | 'package' | 'component' | 'composite' | 'communication' | 'overview' | 'usecase' | 'deployment' | 'profile';
/** function: 関数が対象 / variable: 変数が対象 / any: どちらでも / scope: フォルダ・ファイル(省略で全体) */
export type Needs = 'function' | 'variable' | 'any' | 'scope';
type Builder = (m: ProjectModel, t: DiagramTarget, o: DiagramOptions) => Diagram;

export const DIAGRAMS: { kind: DiagramKind; label: string; needs: Needs; build: Builder }[] = [
  { kind: 'callBoth', label: '呼び出しグラフ(両方)', needs: 'function', build: (m, t, o) => callGraph(m, t, o, 'both') },
  { kind: 'callees', label: '呼び出しグラフ(呼ぶ先)', needs: 'function', build: (m, t, o) => callGraph(m, t, o, 'callees') },
  { kind: 'callers', label: '呼び出しグラフ(呼ぶ元)', needs: 'function', build: (m, t, o) => callGraph(m, t, o, 'callers') },
  { kind: 'sequence', label: 'シーケンス図', needs: 'function', build: sequenceDiagram },
  { kind: 'activity', label: 'フローチャート(アクティビティ図)', needs: 'function', build: activityDiagram },
  { kind: 'timing', label: 'タイミングチャート', needs: 'any', build: timingDiagram },
  { kind: 'impact', label: '影響範囲', needs: 'any', build: impact },
  { kind: 'access', label: '変数の読み書き図', needs: 'variable', build: accessDiagram },
  { kind: 'pointer', label: 'ポインタ参照図', needs: 'variable', build: pointerDiagram },
  { kind: 'state', label: '状態遷移図', needs: 'any', build: stateDiagram },
  { kind: 'class', label: 'クラス図', needs: 'scope', build: classDiagram },
  { kind: 'object', label: 'オブジェクト図', needs: 'scope', build: objectDiagram },
  { kind: 'package', label: 'パッケージ図', needs: 'scope', build: packageDiagram },
  { kind: 'component', label: 'コンポーネント図', needs: 'scope', build: componentDiagram },
  { kind: 'composite', label: '複合構造図', needs: 'scope', build: compositeDiagram },
  { kind: 'communication', label: 'コミュニケーション図', needs: 'function', build: communicationDiagram },
  { kind: 'overview', label: '相互作用概要図', needs: 'scope', build: overviewDiagram },
  { kind: 'usecase', label: 'ユースケース図(推定)', needs: 'scope', build: usecaseDiagram },
  { kind: 'deployment', label: '配置図(推定)', needs: 'scope', build: deploymentDiagram },
  { kind: 'profile', label: 'プロファイル図(推定)', needs: 'scope', build: profileDiagram },
];

export function buildDiagram(m: ProjectModel, kind: DiagramKind, target: DiagramTarget, options: Partial<DiagramOptions> = {}): Diagram {
  const d = DIAGRAMS.find((x) => x.kind === kind);
  if (!d) throw new Error(`未対応の図です: ${kind}`);
  if (d.needs === 'function' && !m.functions[target.functionId ?? '']) throw new Error(`${d.label}は関数を指定してください`);
  if (d.needs === 'variable' && !m.variables[target.variableId ?? '']) throw new Error(`${d.label}は変数を指定してください`);
  if (d.needs === 'any' && !m.functions[target.functionId ?? ''] && !m.variables[target.variableId ?? '']) throw new Error(`${d.label}は関数か変数を指定してください`);
  const out = d.build(m, target, { ...DEFAULT_OPTIONS, ...options });
  if (out.truncated) out.warnings.push(`${out.truncated.shown}/${out.truncated.total} 件を表示しています`);
  return out;
}
