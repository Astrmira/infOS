import manifest from './ysm.json'
import main from './animations/main.animation.json'
import arm from './animations/arm.animation.json'
import en from './lang/en_us.json'
import zh from './lang/zh_cn.json'
import { buildSkullHoodieGirl } from './model'
import type { PackSource } from '../../src/authoring/pack'

export function skullHoodieGirl(): PackSource {
  return {
    model: buildSkullHoodieGirl(),
    manifest,
    animations: { main, arm },
    languages: { zh_cn: zh, en_us: en },
    previewFrame: { file: 'main', clip: 'gui', seconds: 0.6 },
  }
}
