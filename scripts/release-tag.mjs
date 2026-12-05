import fs from 'node:fs'
import { t } from './i18n.mjs'

// 桌面包读取根版本；镜像、Compose 与 GitHub Release 必须指向同一份代码版本。
const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const tag = process.env.GITHUB_REF_NAME ?? ''
const match = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version)
if (!match || match[1]?.split('.').some(id => /^0\d+$/.test(id)) || version.length > 128 ||
    (tag !== version && tag !== `v${version}`)) {
  throw new Error(t('scripts.generate-release-notes', '发行标签 {0} 与项目版本 {1} 不匹配', [tag, version]))
}
fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\nprerelease=${Boolean(match[1])}\n`)
