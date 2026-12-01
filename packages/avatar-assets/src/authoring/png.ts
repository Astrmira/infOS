import { PNG } from 'pngjs'
import type { Pixels } from './texture'

/** Node 端只编码最终的 RGBA 像素，桌宠加载入口无需引入 PNG 编码器。 */
export function encodePng(pixels: Pixels): Buffer {
  const image = new PNG({ width: pixels.width, height: pixels.height })
  image.data = Buffer.from(pixels.data)
  return PNG.sync.write(image)
}
