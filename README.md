# TSNotes Capture

本地视频笔记扩展的开发版。普通视频网页可用 Chrome 原生侧栏或悬浮窗口，一个视频对应一份草稿。

## 构建与加载

使用 Node.js 26 或兼容版本。执行 `npm ci`、`npm run check`、`npm test`、`npm run build`。在 Chromium 扩展管理页面加载解压缩的 `dist/`，然后在普通视频标签页点击 TSNotes Capture 图标。初次运行需由浏览器操作授权当前标签页。

点击侧栏的「切为浮窗」可把编辑权交给当前网页的浮窗。拖动浮窗标题移动，拖动右下角缩放。「收起」后仍可展开。「切回侧栏」恢复在侧栏编辑。「关闭」结束当前浮窗。两个界面的编辑器、截图、草稿和导出格式相同。另一个编辑器正在写入时，界面以只读方式显示，并提供「在此编辑」。切换前会保存，已有草稿版本与交接状态一致时恢复选区、折叠、滚动和撤销。

用侧栏或浮窗记录列表、插入时间戳和截图。点击时间戳控制该视频。草稿索引支持搜索、编辑、打开原视频、导出和删除。普通 ZIP 包含相对图片路径。TSNotes 格式 ZIP 生成正式时间戳链接和 Obsidian 图片引用，需要手动导入及检查附件路径。

同一浏览器 Profile 和稳定扩展 ID 下保留 IndexedDB 数据。卸载、清除扩展数据、换 Profile 或更改扩展 ID 可能丢失草稿。建议定期导出。图片资源保存在扩展本地，删除整份草稿同时清理其附件。编辑器撤销依赖当前打开的编辑会话。

## 输入与截图

Enter 创建同级列表项，⌘ Enter 同时采样时间戳，Shift Enter 在同一项内换行。Tab 和 Shift Tab 移动列表项及子树。截图放在所属列表项，时间戳显示于图注。空稿截图建立顶层列表项。有子内容的条目用箭头代替圆点。单击箭头或按 ⌘ Option L 切换当前项，折叠菜单支持批量操作。点击图片可选中整块图注，按 Backspace 删除。粘贴普通图片保留图片与图注结构，并且没有视频时间戳。

当前版本直接从顶层网页的 HTML 视频取帧。跨域图片污染、受保护视频、播放器未就绪或视频身份无法确定时捕获失败。尚未接入可见页裁剪、跨域 frame、手动视频身份匹配。百度、B 站、YouTube 识别规则仍需实际浏览器验收。

## Keyboard Maestro

从扩展入口打开侧栏并成功绑定视频后，本次视频会话可接收 KM 命令。「更多操作」可结束或恢复本次 KM 采集。浏览器需支持 Apple Events，并且已经允许「Allow JavaScript from Apple Events」。[KM AppleScript 示例](examples/keyboard-maestro.applescript) 可粘贴到 KM 的 Execute AppleScript 动作，在前台浏览器的活动标签页发送命令。已用 KM Engine 临时动作实测 status、insertTimestamp 与 captureScreenshot。测试从 DevTools 执行以下内容，需先让目标标签与窗口处于活动状态。

```js
const requestId = crypto.randomUUID()
window.addEventListener('TSNotesCapture.ExternalCommandResult.v1', event => {
  if (event.detail.requestId === requestId) console.log(event.detail.ok)
}, {once: true})
window.dispatchEvent(new CustomEvent('TSNotesCapture.ExternalCommand.v1', {
  detail: { action: 'captureScreenshot', payload: { pause: 'auto' }, requestId }
}))
```

支持 `status`、`insertTimestamp`、`captureScreenshot`、`newBulletWithTimestamp`、`newBulletWithScreenshot` 和 `togglePlayback`。`status` 检查就绪状态，无需写入。脚本可用 `expectedVideoFragment` 限制目标，避免向另一个视频发送命令。可选暂停值为 `auto`、`always` 和 `never`。页面重载后需要重新激活页面权限。换片时旧视频请求会被拒绝，可见编辑器确认新视频后更新绑定。网页也可能派送该事件。只有用户明确开启的活动采集会话接受请求，响应仅包含请求标识、成功标记和状态码。`not_enabled` 表示当前视频还未启用 KM，`unfocused_window` 表示目标窗口不在前台，`target_changed` 表示目标变化。正式采集以收到 `saved` 为准。若没有回执，请先检查草稿中是否已有结果，以免重复执行。现有 KM 生产宏需由用户自行适配。

## 源码来源

`src/tsnotes-url.ts` 和 `src/time-format.ts` 源自同级 TSNotes 的同名模块。导入路径已适配 Node.js 测试。图注使用 Live Image Editor Peng 已有的 `live-image-figure:v1` 格式。