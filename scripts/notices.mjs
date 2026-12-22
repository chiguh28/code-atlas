// 同梱するライブラリのライセンス表記を node_modules から作る
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const LICENSE_FILE = /^(licen[sc]e|copying|notice|third[-_]?party[-_]?(notices?|licen[sc]es?))(\..*)?$/i;

export function thirdPartyNotices(names, root = 'node_modules') {
  const parts = [...new Set(names)].sort().map((name) => {
    const dir = join(root, name);
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const texts = readdirSync(dir).filter((f) => LICENSE_FILE.test(f)).sort().map((f) => readFileSync(join(dir, f), 'utf8').trim());
    const license = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type ?? '記載なし';
    const body = texts.length ? texts.join('\n\n') : '(パッケージにライセンス本文のファイルがありません。上のライセンス名を参照してください)';
    return `## ${name} ${pkg.version}\nLicense: ${license}\n\n${body}`;
  });
  return `この拡張機能には次のライブラリが含まれます。\n\n${parts.join('\n\n----\n\n')}\n`;
}

/** esbuild の metafile に載った入力ファイルから、パッケージ名を取り出す */
export function bundledPackages(metafiles) {
  const names = new Set();
  for (const meta of metafiles) {
    for (const input of Object.keys(meta.inputs)) {
      const m = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
      if (m) names.add(input.slice(input.indexOf('node_modules/') + 'node_modules/'.length, m[0].length - 1));
    }
  }
  return [...names];
}
