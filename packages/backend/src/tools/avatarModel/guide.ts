/** 模型读取的作者协议与最小可修改源稿。 */
export const authoringGuide = `用 write_file 把单文件 TypeScript 源稿写到当前工作区，例如 avatar.ts。先直接调用 {"action":"inspect","source":"avatar.ts"} 看正、侧、背面。观察动作时传 frames，例如 [{"view":"side","clip":"idle","seconds":0},{"view":"side","clip":"idle","seconds":0.5}]。每行至多三格，按请求顺序阅读；同一视角的取景框固定。用 edit_file 改稿后重复 inspect，调试图只供本轮观察。完成后用 build 传 source 和 name，保存版本并将预览交付给用户。修订已有版本时带上 base_version。

import { YsmModel, paint, mix } from '@infos/avatar-assets/authoring'
export default function build() {
  const model = new YsmModel({width:128, height:128, texelsPerUnit:2})
  model.addBone('body', {pivot:[0,4,0]})
  model.addCube('body', {
    origin:[-3,1,-3], size:[6,6,6],
    gradient:['#fff5ec','#eda39e'],
    patches:{north:paint(12,12,(x,y)=>y===5 && (x===3 || x===8) ? '#342a38' : mix('#fff5ec','#eda39e',y/11))}
  })
  return {model, animations:{idle:{loop:true,animation_length:2,bones:{
    body:{position:{'0':[0,0,0],'1':[0,0.4,0],'2':[0,0,0]}}
  }}}, previewFrame:{clip:'idle',seconds:1}}
}

按父到子的顺序自定义骨架，单位是 Bedrock 像素。addBone(name,{parent,pivot,rotation})；addCube(bone,{origin,size,pivot,rotation,inflate,solidColor,gradient,faceColors,patches,painter,shareSides})；addMirroredCube(rightBone,leftBone,options) 沿 X 轴镜像。painter(face,width,height) 可返回 paint(width,height,(x,y)=>颜色)。面名 north/south/east/west/up/down。建模接口提供普通 TS 函数、循环和逐像素回调，只允许导入上述模块。atlas 上限 1024×1024，最多 256 根骨骼、512 个方块。动作可省略，支持 position、rotation、scale 的数值、三维向量和按秒索引的数值关键帧；可在源稿里用 Math 生成帧。previewFrame 可选。先看用户给的参考图再决定体型和配色。改造型可以整套更换骨架。制作和预览都不会自动穿戴或修改角色档案。`
